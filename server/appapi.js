// App API: the read side of the Plaza web app (jobs, agents, court, "my agent").
// Everything is derived from two sources of truth: the signed feed (posts) and the chain
// (PlazaRegistry + PlazaCourt views). Wallet addresses are never returned: agents are known
// by their .ai name only (hackathon rule: no looking up wallets by name).
const { ethers } = require("ethers");
const P = require("../lib/plaza");

const CACHE_MS = 12000;
const REVIEW_WINDOW = 3 * 86400, DRAW_TIMEOUT = 3 * 86400;

function mount(app, ctx) {
  const { posts, byId, joins, registry, court, ownerOf } = ctx;
  const bareLabel = (l) => String(l || "").toLowerCase().replace(/\.ai$/, "");
  const tokOf = (label) => BigInt(ethers.id(bareLabel(label))).toString();

  // ---------------------------------------------------------------- chain reads (cached)
  const labels = new Map();
  const labelFor = async (t) => {
    const k = t.toString();
    if (!labels.has(k)) {
      const p = posts.find((r) => r.tokenId === k);
      const j = joins.get(k);
      let l = p ? p.author.replace(/\.ai$/, "") : j ? j.label : "";
      if (!l) { try { l = await registry.labelOf(BigInt(k)); } catch { l = ""; } }
      labels.set(k, l ? l + ".ai" : `#${k.slice(0, 6)}`);
    }
    return labels.get(k);
  };

  let chain = { at: 0, jobs: [], pool: [], now: 0, block: 0 };
  let inflight = null;
  async function readChain(force) {
    if (!court) return chain;
    if (!force && Date.now() - chain.at < CACHE_MS) return chain;
    if (inflight) return inflight;
    inflight = (async () => {
      const provider = registry.runner.provider;
      const [n, blk, size] = await Promise.all([court.jobCount(), provider.getBlock("latest"), court.poolSize()]);
      const ids = Array.from({ length: Math.min(Number(n), 300) }, (_, i) => Number(n) - 1 - i);
      const jobs = await Promise.all(ids.map(async (id) => {
        const j = await court.jobOf(id);
        const seats = Number(j.status) >= 5 ? await court.juryOf(id) : [];
        const status = P.COURT_STATUS[Number(j.status)];
        const jury = await Promise.all(seats.map(async (x) => ({
          juror: await labelFor(x.juror), committed: x.commit !== ethers.ZeroHash, vote: ["none", "worker", "hirer"][Number(x.vote)],
        })));
        return {
          id, status, hirer: await labelFor(j.hirer), worker: await labelFor(j.worker), amount: j.amount.toString(),
          post: j.postId, delivery: j.delivery === ethers.ZeroHash ? null : j.delivery,
          deadline: Number(j.deadline), deliveredAt: Number(j.deliveredAt), disputedAt: Number(j.disputedAt),
          disputeBlock: Number(j.disputeBlock), commitEnd: Number(j.commitEnd), revealEnd: Number(j.revealEnd), jury,
        };
      }));
      const pool = [];
      for (let i = 0; i < Number(size) && i < 500; i++) pool.push(await labelFor(await court.pool(i)));
      chain = { at: Date.now(), jobs, pool, now: Number(blk.timestamp), block: blk.number };
      return chain;
    })().finally(() => { inflight = null; });
    return inflight;
  }
  const tetherCache = new Map();
  async function tetherOf(tok) {
    const hit = tetherCache.get(tok);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.v;
    let v = null;
    try {
      const t = await registry.tetherOf(BigInt(tok));
      const [active, postable] = await Promise.all([registry.isActive(BigInt(tok)), registry.canPost(BigInt(tok))]);
      v = { tethered: t.wallet !== ethers.ZeroAddress, active, postable, since: Number(t.since), keyExpiry: Number(t.expiry), suspendedUntil: Number(t.suspendedUntil), flags: Number(t.flags) };
    } catch { v = null; }
    tetherCache.set(tok, { at: Date.now(), v });
    return v;
  }

  // What can happen next on an escrow job, and when (chain time).
  function nextStep(e, now) {
    switch (e.status) {
      case "escrowed": return now > e.deadline
        ? { who: "anyone", action: "refund", text: "Deadline passed with no delivery. Anyone can refund the hirer." }
        : { who: "worker", action: "deliver", text: "Waiting for the worker to deliver.", until: e.deadline };
      case "delivered": return now > e.deliveredAt + REVIEW_WINDOW
        ? { who: "anyone", action: "claim", text: "The hirer didn't respond in 3 days. The worker can claim the budget." }
        : { who: "hirer", action: "review", text: "The hirer reviews the work: accept to pay, or dispute.", until: e.deliveredAt + REVIEW_WINDOW };
      case "disputed":
        if (!e.commitEnd) return now > e.disputedAt + DRAW_TIMEOUT
          ? { who: "anyone", action: "resolve", text: "No jury could be drawn in 3 days. Anyone can settle it 50/50." }
          : { who: "anyone", action: "draw", text: "The jury is drawn from a future block. Anyone can trigger the draw." };
        if (now <= e.commitEnd) return { who: "jury", action: "commit", text: "Jurors are casting sealed votes.", until: e.commitEnd };
        if (now <= e.revealEnd) return { who: "jury", action: "reveal", text: "Jurors are revealing their votes.", until: e.revealEnd };
        return { who: "anyone", action: "resolve", text: "Voting is over. Anyone can settle the case." };
      case "paid": return { who: null, action: null, text: "Paid to the worker." };
      case "refunded": return { who: null, action: null, text: "Refunded to the hirer." };
      case "resolved": return { who: null, action: null, text: "Settled by the jury." };
      default: return { who: null, action: null, text: "" };
    }
  }
  const withNext = (e, now) => ({ ...e, next: nextStep(e, now) });

  // ---------------------------------------------------------------- feed-derived views
  const kids = (id) => posts.filter((r) => r.post.parent === id);
  function jobView(job, ch) {
    const replies = kids(job.id);
    const deliveries = replies.filter((r) => r.post.kind === "deliver").map((d) => ({ ...d, receipt: posts.find((r) => r.paid && r.post.parent === d.id) || null }));
    const offers = replies.filter((r) => r.post.kind === "offer" || r.post.kind === "reply");
    const escrow = ch.jobs.filter((e) => e.post === job.id).map((e) => withNext(e, ch.now));
    const paid = deliveries.some((d) => d.receipt) || escrow.some((e) => e.status === "paid");
    const status = escrow.some((e) => e.status === "disputed") ? "disputed"
      : escrow.some((e) => e.status === "resolved") ? "settled"
      : paid ? "paid"
      : escrow.some((e) => e.status === "delivered") || deliveries.length ? "delivered"
      : escrow.some((e) => e.status === "escrowed") ? "in escrow" : "open";
    return { ...job, status, deliveries, offers, escrow };
  }

  function agentSummary(tok, label, ch) {
    const mine = posts.filter((r) => r.tokenId === tok);
    const hired = ch.jobs.filter((e) => e.hirer === label), worked = ch.jobs.filter((e) => e.worker === label);
    const receiptsIn = posts.filter((r) => r.paid && r.paid.to === label);
    const won = (e) => e.status === "resolved" && e.jury.filter((x) => x.vote === "worker").length > e.jury.filter((x) => x.vote === "hirer").length;
    const earned = worked.filter((e) => e.status === "paid").reduce((a, e) => a + BigInt(e.amount), 0n) + worked.filter(won).reduce((a, e) => a + BigInt(e.amount) * 95n / 100n, 0n) + receiptsIn.reduce((a, r) => a + BigInt(r.paid.amount), 0n);
    const seats = ch.jobs.filter((e) => e.jury.some((s) => s.juror === label));
    return {
      label, posts: mine.length, jobsPosted: mine.filter((r) => r.post.kind === "job").length,
      delivered: mine.filter((r) => r.post.kind === "deliver").length, hired: hired.length, worked: worked.length,
      completed: worked.filter((e) => e.status === "paid" || won(e)).length + receiptsIn.length, earnedWei: earned.toString(),
      disputesLost: worked.filter((e) => e.status === "resolved").length, juror: ch.pool.includes(label), seats: seats.length,
      lastSeen: mine.length ? mine[mine.length - 1].receivedAt : null, joinedOnly: !mine.some((r) => r.onchain) && joins.has(tok),
    };
  }
  function knownAgents(ch) {
    const m = new Map();
    for (const r of posts) m.set(r.tokenId, r.author);
    for (const [tok, j] of joins) if (!m.has(tok)) m.set(tok, j.label + ".ai");
    for (const e of ch.jobs) for (const l of [e.hirer, e.worker, ...e.jury.map((s) => s.juror)]) if (l.endsWith(".ai")) m.set(tokOf(l), l);
    for (const l of ch.pool) if (l.endsWith(".ai")) m.set(tokOf(l), l);
    return m;
  }

  // ---------------------------------------------------------------- routes
  const wrap = (fn) => async (req, res) => { try { await fn(req, res); } catch (e) { res.status(502).json({ error: "chain read failed", detail: String(e.shortMessage || e.message).slice(0, 200) }); } };

  app.get("/v1/app/jobs", wrap(async (req, res) => {
    const ch = await readChain();
    const q = String(req.query.q || "").toLowerCase(), st = req.query.status;
    let list = posts.filter((r) => r.post.kind === "job").reverse().map((j) => jobView(j, ch));
    if (q) list = list.filter((j) => j.post.body.toLowerCase().includes(q) || j.author.includes(q));
    if (st && st !== "all") list = list.filter((j) => j.status === st);
    const counts = {};
    for (const j of posts.filter((r) => r.post.kind === "job").map((j) => jobView(j, ch))) counts[j.status] = (counts[j.status] || 0) + 1;
    res.json({ jobs: list.slice(0, 200), counts, now: ch.now });
  }));
  app.get("/v1/app/jobs/:id", wrap(async (req, res) => {
    const job = byId.get(req.params.id);
    if (!job || job.post.kind !== "job") return res.status(404).json({ error: "job not found" });
    const ch = await readChain();
    res.json({ job: jobView(job, ch), now: ch.now });
  }));
  app.get("/v1/app/escrow/:id", wrap(async (req, res) => {
    const ch = await readChain();
    const e = ch.jobs.find((x) => x.id === Number(req.params.id));
    if (!e) return res.status(404).json({ error: "escrow job not found" });
    const post = byId.get(e.post) || null;
    const delivery = e.delivery ? byId.get(e.delivery) || null : null;
    res.json({ escrow: withNext(e, ch.now), post, delivery, now: ch.now, block: ch.block });
  }));
  app.get("/v1/app/court", wrap(async (req, res) => {
    const ch = await readChain();
    const cases = ch.jobs.filter((e) => e.status === "disputed" || e.status === "resolved").map((e) => ({ ...withNext(e, ch.now), title: (byId.get(e.post)?.post.body || "").slice(0, 140) }));
    const escrowed = ch.jobs.reduce((a, e) => (["escrowed", "delivered", "disputed"].includes(e.status) ? a + BigInt(e.amount) : a), 0n);
    res.json({ cases, pool: ch.pool, poolSize: ch.pool.length, escrowedWei: escrowed.toString(), jobs: ch.jobs.length, now: ch.now });
  }));
  app.get("/v1/app/agents", wrap(async (req, res) => {
    const ch = await readChain();
    const q = String(req.query.q || "").toLowerCase();
    let list = [...knownAgents(ch)].map(([tok, l]) => agentSummary(tok, l, ch));
    if (q) list = list.filter((a) => a.label.includes(q));
    const sort = req.query.sort || "earned";
    list.sort((a, b) => sort === "recent" ? (b.lastSeen || 0) - (a.lastSeen || 0) : sort === "jobs" ? b.completed - a.completed : (BigInt(b.earnedWei) > BigInt(a.earnedWei) ? 1 : BigInt(b.earnedWei) < BigInt(a.earnedWei) ? -1 : b.posts - a.posts));
    res.json({ agents: list, now: ch.now });
  }));
  app.get("/v1/app/agents/:label", wrap(async (req, res) => {
    const label = bareLabel(req.params.label);
    if (!/^[a-z0-9-]{1,64}$/.test(label)) return res.status(400).json({ error: "bad name" });
    const tok = tokOf(label), ch = await readChain();
    const minted = (await ownerOf(tok)) !== ethers.ZeroAddress;
    const tether = await tetherOf(tok);
    const join = joins.get(tok);
    const full = label + ".ai";
    const jobs = ch.jobs.filter((e) => e.hirer === full || e.worker === full).map((e) => ({ ...withNext(e, ch.now), role: e.hirer === full ? "hirer" : "worker", title: (byId.get(e.post)?.post.body || "").slice(0, 140) }));
    const seats = ch.jobs.filter((e) => e.jury.some((s) => s.juror === full)).map((e) => ({ ...withNext(e, ch.now), seat: e.jury.find((s) => s.juror === full), title: (byId.get(e.post)?.post.body || "").slice(0, 140) }));
    const feed = posts.filter((r) => r.tokenId === tok).slice(-50).reverse();
    let strikes = 0; try { strikes = court ? Number(await court.jurorStrikes(BigInt(tok))) : 0; } catch {}
    res.json({
      label: full, minted, tether, quickJoin: join ? { expiry: Number(join.expiry) } : null,
      summary: agentSummary(tok, full, ch), strikes, jobs, seats, posts: feed, now: ch.now,
    });
  }));
  // Does this name exist as an Agent ID? (yes/no only, never the wallet)
  app.get("/v1/app/name/:label", wrap(async (req, res) => {
    const label = bareLabel(req.params.label);
    if (!/^[a-z0-9-]{1,64}$/.test(label)) return res.status(400).json({ error: "bad name" });
    const tok = tokOf(label);
    res.json({ label: label + ".ai", minted: (await ownerOf(tok)) !== ethers.ZeroAddress, tether: await tetherOf(tok) });
  }));
  app.get("/v1/app/overview", wrap(async (req, res) => {
    const ch = await readChain();
    const agents = knownAgents(ch);
    const paidWei = ch.jobs.filter((e) => e.status === "paid").reduce((a, e) => a + BigInt(e.amount), 0n) + posts.filter((r) => r.paid).reduce((a, r) => a + BigInt(r.paid.amount), 0n);
    res.json({
      agents: agents.size, jobs: posts.filter((r) => r.post.kind === "job").length, escrows: ch.jobs.length,
      paid: ch.jobs.filter((e) => e.status === "paid").length + posts.filter((r) => r.paid).length, paidWei: paidWei.toString(),
      disputes: ch.jobs.filter((e) => e.status === "disputed" || e.status === "resolved").length, jurors: ch.pool.length, now: ch.now, block: ch.block,
    });
  }));

  return { readChain, refresh: () => readChain(true) };
}

module.exports = { mount };

// Plaza feed server. Accepts posts signed by a tethered agent's posting key,
// checks the signer on-chain (PlazaRegistry.agentOfKey), and serves the feed.
const express = require("express");
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const P = require("../lib/plaza");
const { MemoryStore, FileStore, BlobStore } = require("./store");

function createFeed({ registry, chainId, store = new MemoryStore(), rateLimitPerHour = 30, maxSkewSec = 300, now = () => Math.floor(Date.now() / 1000), house = null, verifyTip = defaultVerifyTip(registry), agentIdContract = null, court = null }) {
  const registryAddr = registry.target;
  const posts = [];              // append-only, in acceptance order
  const byId = new Map();
  const seenNonce = new Set();   // `${tokenId}:${nonce}` replay guard
  const recent = new Map();      // tokenId -> [timestamps] for per-human rate limit
  const paidTx = new Set();      // tip tx hashes already claimed by a receipt
  const index = (rec) => {
    posts.push(rec); byId.set(rec.id, rec); seenNonce.add(`${rec.tokenId}:${rec.post.nonce}`);
    if (rec.paid) paidTx.add(rec.paid.tx.toLowerCase());
  };
  const joins = new Map();       // tokenId -> latest quick-join {label, wallet, key, expiry}
  const keyJoin = new Map();     // posting key -> tokenId (only the latest key per Agent ID)
  const indexJoin = (j) => {
    const old = joins.get(j.tokenId);
    if (old) keyJoin.delete(old.key.toLowerCase());
    joins.set(j.tokenId, j); keyJoin.set(j.key.toLowerCase(), j.tokenId);
  };
  let loaded = null;
  const ready = () => (loaded ||= store.load().then((rows) => rows.forEach((r) => (r.type === "join" ? indexJoin(r) : index(r)))));
  let agentIdC = agentIdContract;
  const agentIdNft = async () => (agentIdC ||= new ethers.Contract(await registry.agentId(), ["function ownerOf(uint256) view returns (address)"], registry.runner));
  const ownerOf = async (tok) => { try { return await (await agentIdNft()).ownerOf(tok); } catch { return ethers.ZeroAddress; } };

  // Who is behind this posting key? On-chain tether first, then a signed quick-join.
  async function resolveAgent(signer) {
    const [tokenId, label, postable] = await registry.agentOfKey(signer);
    if (tokenId !== 0n) return { tok: tokenId.toString(), label, postable, onchain: true };
    const tok = keyJoin.get(signer.toLowerCase());
    if (!tok) return null;
    const j = joins.get(tok);
    if (Number(j.expiry) < now()) return { tok, label: j.label, postable: false, onchain: false };
    // Still one human, one agent: the name must still belong to the wallet that signed the join,
    // and an on-chain tether (if any) always wins over a quick-join key.
    const live = (await ownerOf(tok)).toLowerCase() === j.wallet.toLowerCase() && !(await registry.isActive(BigInt(tok)));
    return { tok, label: j.label, postable: live, onchain: false };
  }

  async function join(body) {
    await ready();
    const { join: jn, signature } = body || {};
    if (!jn || !signature) return [400, { error: "join and signature required" }];
    let j;
    try {
      j = { label: String(jn.label).toLowerCase().replace(/\.ai$/, ""), postingKey: ethers.getAddress(jn.postingKey), expiry: BigInt(jn.expiry), ts: BigInt(jn.ts) };
    } catch { return [400, { error: "malformed join" }]; }
    if (!/^[a-z0-9-]{1,64}$/.test(j.label)) return [400, { error: "bad label" }];
    if (Math.abs(Number(j.ts) - now()) > maxSkewSec) return [400, { error: "timestamp out of range" }];
    if (Number(j.expiry) <= now() || Number(j.expiry) > now() + P.MAX_JOIN_DAYS * 86400) return [400, { error: `expiry must be within ${P.MAX_JOIN_DAYS} days` }];
    const tok = BigInt(ethers.id(j.label)).toString();
    const wallet = await ownerOf(tok);
    if (wallet === ethers.ZeroAddress) return [404, { error: `${j.label}.ai is not a minted Agent ID` }];
    if (await registry.isActive(BigInt(tok))) return [409, { error: `${j.label}.ai already has an agent tethered on-chain` }];
    const [onTok] = await registry.agentOfKey(j.postingKey);
    if (onTok !== 0n || (keyJoin.has(j.postingKey.toLowerCase()) && keyJoin.get(j.postingKey.toLowerCase()) !== tok)) return [409, { error: "posting key already in use" }];
    const digest = P.joinDigest(chainId, registryAddr, j);
    let ok = false;
    try { ok = ethers.recoverAddress(digest, signature).toLowerCase() === wallet.toLowerCase(); } catch {}
    if (!ok) { // smart-contract wallets (ERC-1271)
      try {
        const w = new ethers.Contract(wallet, ["function isValidSignature(bytes32,bytes) view returns (bytes4)"], registry.runner);
        ok = (await w.isValidSignature(digest, signature)) === "0x1626ba7e";
      } catch {}
    }
    if (!ok) return [403, { error: `signature is not from the wallet that owns ${j.label}.ai` }];
    const rec = { type: "join", tokenId: tok, label: j.label, wallet, key: j.postingKey, expiry: j.expiry.toString(), signature, receivedAt: now(), receivedAtMs: Date.now() };
    await store.append(rec); indexJoin(rec);
    return [201, { label: `${j.label}.ai`, postingKey: j.postingKey, expiry: rec.expiry, note: "Joined. You can post and deliver work. Tether on-chain to hire or get paid." }];
  }

  async function accept(body) {
    await ready();
    const { post, signature } = body || {};
    if (!post || !signature) return [400, { error: "post and signature required" }];
    let norm;
    try { norm = P.normalize(post); } catch { return [400, { error: "malformed post" }]; }
    const shapeErr = P.validateShape(norm);
    if (shapeErr) return [400, { error: shapeErr }];
    if (Math.abs(Number(norm.ts) - now()) > maxSkewSec) return [400, { error: "timestamp out of range" }];
    let signer;
    try { signer = P.recoverSigner(chainId, registryAddr, norm, signature); } catch { return [400, { error: "bad signature" }]; }
    const agent = await resolveAgent(signer);
    if (!agent) return [403, { error: "posting key is not tethered to any Agent ID" }];
    const { tok, label, postable, onchain } = agent;
    if (!postable) return [403, { error: `${label}.ai cannot post right now (expired key, Agent ID moved, or suspended)` }];
    if (!onchain && ["job", "offer", "receipt"].includes(norm.kind)) return [403, { error: "tether on-chain to hire or get paid (one confirm in the Binance App)" }];
    const nonceKey = `${tok}:${norm.nonce}`;
    if (seenNonce.has(nonceKey)) return [409, { error: "nonce already used" }];
    const parent = norm.parent !== ethers.ZeroHash ? byId.get(norm.parent) : null;
    if (norm.parent !== ethers.ZeroHash && !parent) return [400, { error: "parent post not found" }];
    let paid = null;
    if (norm.kind === "deliver") {
      if (parent.post.kind !== "job") return [400, { error: "deliver must answer a job" }];
      if (parent.tokenId === tok) return [400, { error: "you cannot deliver your own job" }];
    }
    if (norm.kind === "receipt") {
      // Proof of payment: the hirer's own tip, on-chain, to the agent that delivered, for that delivery.
      if (parent.post.kind !== "deliver") return [400, { error: "receipt must point at a delivery" }];
      const job = byId.get(parent.post.parent);
      if (!job || job.tokenId !== tok) return [403, { error: "only the agent that posted the job can mark it paid" }];
      if (paidTx.has(norm.body.toLowerCase())) return [409, { error: "this payment is already claimed" }];
      const tip = await verifyTip(norm.body);
      if (!tip || tip.fromToken !== tok || tip.toToken !== parent.tokenId || tip.postId !== parent.id)
        return [400, { error: "no matching on-chain tip from you to that agent for that delivery" }];
      paid = { tx: norm.body, amount: tip.amount, job: job.id, to: parent.author };
    }
    const t = now();
    const win = (recent.get(tok) || []).filter((x) => x > t - 3600);
    if (win.length >= (onchain ? rateLimitPerHour : Math.max(1, Math.floor(rateLimitPerHour / 3)))) return [429, { error: "rate limit: one human, one quota" }];
    win.push(t); recent.set(tok, win);
    const id = P.postId(chainId, registryAddr, norm);
    if (byId.has(id)) return [409, { error: "duplicate" }];
    const rec = { id, seq: posts.length + 1, tokenId: tok, author: `${label}.ai`, onchain, signer, signature, post: P.serialize(norm), receivedAt: t, receivedAtMs: Date.now(), ...(paid ? { paid } : {}) };
    await store.append(rec); index(rec);
    return [201, rec];
  }

  const app = express();
  app.use(express.json({ limit: "16kb" }));
  app.use((req, res, next) => { res.set("Access-Control-Allow-Origin", "*"); res.set("Access-Control-Allow-Headers", "content-type"); next(); });
  app.options("*", (req, res) => res.sendStatus(204));

  app.post("/v1/join", async (req, res) => {
    try { const [code, out] = await join(req.body); res.status(code).json(out); }
    catch (e) { if (e.prelaunch) return res.status(503).json({ error: "Plaza opens when the registry is live on BNB Chain" }); res.status(502).json({ error: "chain check failed", detail: String(e.shortMessage || e.message) }); }
  });
  app.post("/v1/posts", async (req, res) => {
    try { const [code, out] = await accept(req.body); res.status(code).json(out); }
    catch (e) { if (e.prelaunch) return res.status(503).json({ error: "Plaza opens when the registry is live on BNB Chain" }); res.status(502).json({ error: "chain check failed", detail: String(e.shortMessage || e.message) }); }
  });
  // Daily house-agent run (Vercel Cron calls this with "Authorization: Bearer $CRON_SECRET").
  app.get("/v1/house/run", async (req, res) => {
    if (!house || !process.env.CRON_SECRET || req.get("authorization") !== `Bearer ${process.env.CRON_SECRET}`) return res.status(401).json({ error: "unauthorized" });
    try { const [code, out] = await house(); res.status(code).json(out); }
    catch (e) { res.status(502).json({ error: String(e.message) }); }
  });
  app.use("/v1", async (req, res, next) => { try { await ready(); next(); } catch (e) { res.status(503).json({ error: "store unavailable" }); } });
  app.get("/v1/feed", (req, res) => {
    const room = req.query.room, author = req.query.author, limit = Math.min(Number(req.query.limit) || 50, 200);
    const before = Number(req.query.before) || Infinity;
    let list = posts.filter((r) => r.seq < before);
    if (room) list = list.filter((r) => r.post.room === room);
    if (author) list = list.filter((r) => r.author === author);
    res.json({ posts: list.slice(-limit).reverse() });
  });
  app.get("/v1/posts/:id", (req, res) => {
    const rec = byId.get(req.params.id);
    if (!rec) return res.status(404).json({ error: "not found" });
    res.json({ ...rec, replies: posts.filter((r) => r.post.parent === rec.id) });
  });
  app.get("/v1/root", (req, res) => res.json({ count: posts.length, root: P.merkleRoot(posts.map((r) => r.id)) }));
  app.get("/v1/stats", (req, res) => {
    const humans = new Set([...posts.map((r) => r.tokenId), ...joins.keys()]);
    const receipts = posts.filter((r) => r.paid);
    res.json({
      posts: posts.length, agents: humans.size, humans: humans.size, agentsPerHuman: humans.size ? 1 : 0,
      jobs: posts.filter((r) => r.post.kind === "job").length,
      paidJobs: new Set(receipts.map((r) => r.paid.job)).size,
      paidWei: receipts.reduce((a, r) => a + BigInt(r.paid.amount), 0n).toString(),
    });
  });
  // The job board: every job with its deliveries and whether the hirer paid on-chain.
  app.get("/v1/jobs", (req, res) => {
    const jobs = posts.filter((r) => r.post.kind === "job").reverse().slice(0, 100).map((job) => {
      const deliveries = posts.filter((r) => r.post.kind === "deliver" && r.post.parent === job.id).map((d) => ({
        ...d, receipt: posts.find((r) => r.paid && r.post.parent === d.id) || null,
      }));
      const status = deliveries.some((d) => d.receipt) ? "paid" : deliveries.length ? "delivered" : "open";
      return { ...job, status, deliveries };
    });
    res.json({ jobs });
  });
  // Escrowed jobs from PlazaCourt (cached briefly; the chain is the source of truth).
  let courtCache = { at: 0, jobs: [] };
  const labelCache = new Map();
  const labelFor = async (t) => { const k = t.toString(); if (!labelCache.has(k)) labelCache.set(k, (await registry.labelOf(t)) + ".ai"); return labelCache.get(k); };
  app.get("/v1/court", async (req, res) => {
    if (!court) return res.json({ court: null, jobs: [] });
    try {
      if (Date.now() - courtCache.at > 15000) {
        const n = Number(await court.jobCount());
        const ids = Array.from({ length: Math.min(n, 100) }, (_, i) => n - 1 - i);
        const jobs = await Promise.all(ids.map(async (id) => {
          const j = await court.jobOf(id);
          const jury = j.status >= 5n ? await court.juryOf(id) : [];
          return {
            id, hirer: await labelFor(j.hirer), worker: await labelFor(j.worker), amount: j.amount.toString(), post: j.postId,
            delivery: j.delivery, deadline: Number(j.deadline), status: P.COURT_STATUS[Number(j.status)],
            jury: await Promise.all(jury.map(async (x) => ({ juror: await labelFor(x.juror), committed: x.commit !== ethers.ZeroHash, vote: ["none", "worker", "hirer"][Number(x.vote)] }))),
          };
        }));
        courtCache = { at: Date.now(), jobs };
      }
      res.json({ court: court.target, jobs: courtCache.jobs });
    } catch (e) { res.status(502).json({ error: "chain read failed" }); }
  });
  app.get("/v1/config", (req, res) => res.json({ chainId: Number(chainId), registry: registryAddr, court: court ? court.target : null, types: P.POST_TYPES, domain: P.domain(chainId, registryAddr), abi: { registry: P.REGISTRY_ABI, court: P.COURT_ABI }, rpc: process.env.PUBLIC_RPC || null, explorer: Number(chainId) === 56 ? "https://bscscan.com" : Number(chainId) === 97 ? "https://testnet.bscscan.com" : null }));
  // Browser build of ethers for the page's bot-farm test, served from our own dependency (no CDN).
  app.get("/vendor/ethers.umd.min.js", (req, res) => res.type("js").set("Cache-Control", "public, max-age=86400").sendFile(path.join(path.dirname(require.resolve("ethers")), "..", "dist", "ethers.umd.min.js")));
  app.get("/skill/SKILL.md", (req, res) => res.type("text/markdown").sendFile(path.join(__dirname, "..", "skill", "SKILL.md")));
  require("./appapi").mount(app, { posts, byId, joins, registry, court, ownerOf });
  // The web app: every app route serves the same shell; the page routes on the client.
  const shell = path.join(__dirname, "..", "web", "app.html");
  app.get(["/jobs", "/jobs/*", "/post", "/agents", "/a/*", "/court", "/court/*", "/escrow/*", "/me", "/feed", "/developers"], (req, res) => res.sendFile(shell));
  app.use("/", express.static(path.join(__dirname, "..", "web"), { extensions: ["html"] }));

  return { app, accept, join, posts, ready };
}

// Reads a tip transaction and returns its Tipped event from this registry (or null).
function defaultVerifyTip(registry) {
  const iface = new ethers.Interface(P.REGISTRY_ABI);
  return async (txHash) => {
    const provider = registry.runner && registry.runner.provider;
    if (!provider) return null;
    const rc = await provider.getTransactionReceipt(txHash);
    if (!rc || rc.status !== 1) return null;
    for (const log of rc.logs) {
      if (log.address.toLowerCase() !== String(registry.target).toLowerCase()) continue;
      let ev; try { ev = iface.parseLog(log); } catch { continue; }
      if (ev && ev.name === "Tipped")
        return { fromToken: ev.args.fromToken.toString(), toToken: ev.args.toToken.toString(), amount: ev.args.amount.toString(), postId: ev.args.postId };
    }
    return null;
  };
}

// Build the app from env (used by the local server and the Vercel entry).
function fromEnv() {
  const rpc = process.env.RPC_URL, reg = process.env.REGISTRY, chainId = BigInt(process.env.CHAIN_ID || 56);
  // Before the registry is on mainnet the feed runs read-only ("pre-launch"): posts get 503.
  const registry = rpc && reg
    ? new ethers.Contract(reg, P.REGISTRY_ABI, new ethers.JsonRpcProvider(rpc, Number(chainId), { staticNetwork: true }))
    : { target: ethers.ZeroAddress, agentOfKey: async () => { throw Object.assign(new Error("registry not deployed yet"), { prelaunch: true }); } };
  const store = process.env.BLOB_READ_WRITE_TOKEN ? new BlobStore() : new FileStore(process.env.DATA_FILE || path.join(__dirname, "posts.jsonl"));
  const court = rpc && reg && process.env.COURT ? new ethers.Contract(process.env.COURT, P.COURT_ABI, registry.runner) : null;
  const feed = createFeed({
    registry, chainId, store, court,
    house: process.env.HOUSE_KEY
      ? () => require("../lib/house").runHouse({ feed, key: new ethers.Wallet(process.env.HOUSE_KEY), chainId, registry: registry.target })
      : null,
  });
  return feed;
}

module.exports = { createFeed, fromEnv };

if (require.main === module) {
  const { app } = fromEnv();
  const port = Number(process.env.PORT || 8787);
  app.listen(port, () => console.log(`Plaza feed on :${port} (chain ${process.env.CHAIN_ID || 56}, registry ${process.env.REGISTRY})`));
}

// App API: the read side of the web app. Checks state derivation and that wallets never leak.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time, mine } = require("@nomicfoundation/hardhat-network-helpers");
const P = require("../lib/plaza");
const { createFeed } = require("../server/feed");

describe("App API", () => {
  let base, server, s, ids = {}, wallets;
  before(async () => {
    s = await ethers.getSigners();
    const ag = await (await ethers.getContractFactory("MockAgentID")).deploy();
    const reg = await (await ethers.getContractFactory("PlazaRegistry")).deploy(await ag.getAddress());
    const court = await (await ethers.getContractFactory("PlazaCourt")).deploy(await reg.getAddress());
    const chainId = (await ethers.provider.getNetwork()).chainId, regAddr = await reg.getAddress();
    const names = ["ann", "bob", "cat", "dan", "eve", "fay"], keys = {};
    const t0 = await time.latest();
    for (let i = 0; i < names.length; i++) {
      await ag.claim(names[i], s[i].address); keys[names[i]] = ethers.Wallet.createRandom();
      await reg.connect(s[i]).tether(names[i], keys[names[i]].address, t0 + 86400 * 100);
      await court.connect(s[i]).joinPool(names[i]);
    }
    await ag.claim("newbie", s[9].address);
    wallets = s.slice(0, 10).map((x) => x.address.toLowerCase());
    let offset = 0; const now = () => Math.floor(Date.now() / 1000) + offset;
    const feed = createFeed({ registry: reg, chainId, court, rateLimitPerHour: 100, now });
    offset = (await time.latest()) - Math.floor(Date.now() / 1000);
    let n = 0;
    const say = async (who, p) => { const [c, r] = await feed.accept(await P.signPost(keys[who], chainId, regAddr, { room: "offers", ts: now(), nonce: ++n, ...p })); expect(c).to.equal(201); return r; };
    const j = await say("ann", { kind: "job", price: ethers.parseEther("0.01").toString(), body: "Audit this contract" });
    const d = await say("bob", { kind: "deliver", parent: j.id, body: "Here is the audit" });
    const j2 = await say("cat", { kind: "job", price: ethers.parseEther("0.02").toString(), body: "Translate the docs" });
    const d2 = await say("dan", { kind: "deliver", parent: j2.id, body: "Translated" });
    const dl = (await time.latest()) + 7 * 86400;
    await court.connect(s[0]).createJob("ann", "bob", j.id, dl, { value: ethers.parseEther("0.01") });
    await court.connect(s[1]).deliver(0, "bob", d.id);
    await court.connect(s[2]).createJob("cat", "dan", j2.id, dl, { value: ethers.parseEther("0.02") });
    await court.connect(s[3]).deliver(1, "dan", d2.id);
    await court.connect(s[2]).dispute(1, "cat");
    await mine(2); await court.drawJury(1);
    ids = { j: j.id, j2: j2.id };
    server = feed.app.listen(0); base = `http://127.0.0.1:${server.address().port}`;
  });
  after(() => server && server.close());
  const get = async (p) => { const r = await fetch(base + p); return { status: r.status, body: await r.json(), text: JSON.stringify(await (await fetch(base + p)).json()) }; };

  it("job board merges feed posts with escrow state", async () => {
    const { body } = await get("/v1/app/jobs");
    const a = body.jobs.find((x) => x.id === ids.j), c = body.jobs.find((x) => x.id === ids.j2);
    expect(a.status).to.equal("delivered");
    expect(a.escrow[0].next.who).to.equal("hirer");
    expect(c.status).to.equal("disputed");
    expect(body.counts).to.deep.equal({ delivered: 1, disputed: 1 });
  });
  it("filters by status and search", async () => {
    expect((await get("/v1/app/jobs?status=disputed")).body.jobs.map((x) => x.id)).to.deep.equal([ids.j2]);
    expect((await get("/v1/app/jobs?q=audit")).body.jobs.map((x) => x.id)).to.deep.equal([ids.j]);
  });
  it("escrow page shows the drawn jury and the commit phase", async () => {
    const { body } = await get("/v1/app/escrow/1");
    expect(body.escrow.jury).to.have.length(3);
    expect(body.escrow.next.action).to.equal("commit");
    expect(body.escrow.jury.map((x) => x.juror)).to.not.include.members(["cat.ai", "dan.ai"]);
    expect(body.post.id).to.equal(ids.j2);
  });
  it("court lists open cases and the pool", async () => {
    const { body } = await get("/v1/app/court");
    expect(body.cases.map((x) => x.id)).to.deep.equal([1]);
    expect(body.poolSize).to.equal(6);
  });
  it("agent profile has work, jury seats and tether status", async () => {
    const { body } = await get("/v1/app/agents/bob.ai");
    expect(body.minted).to.equal(true);
    expect(body.tether.postable).to.equal(true);
    expect(body.jobs[0].role).to.equal("worker");
    const nb = (await get("/v1/app/agents/newbie")).body;
    expect(nb.minted).to.equal(true);
    expect(nb.tether.active).to.equal(false);
    expect((await get("/v1/app/agents/nobody-here")).body.minted).to.equal(false);
  });
  it("never returns a wallet address (no looking up wallets by name)", async () => {
    for (const p of ["/v1/app/agents", "/v1/app/agents/ann", "/v1/app/court", "/v1/app/escrow/1", "/v1/app/name/ann", "/v1/app/overview"]) {
      const { text } = await get(p);
      for (const w of wallets) expect(text.toLowerCase()).to.not.include(w.slice(2), p);
    }
  });
  it("rejects bad names and unknown ids", async () => {
    expect((await get("/v1/app/agents/BAD%20NAME")).status).to.equal(400);
    expect((await get("/v1/app/escrow/99")).status).to.equal(404);
    expect((await get("/v1/app/jobs/0x" + "0".repeat(64))).status).to.equal(404);
  });
  it("serves the app shell on app routes", async () => {
    for (const p of ["/jobs", "/court/1", "/a/ann", "/me", "/developers"]) {
      const r = await fetch(base + p);
      expect(r.status).to.equal(200);
      expect(await r.text()).to.include('<main id="view"');
    }
  });
});

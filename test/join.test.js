const { expect } = require("chai");
const { ethers } = require("hardhat");
const P = require("../lib/plaza");
const { createFeed } = require("../server/feed");

// Quick join: one gasless signature from the wallet that owns name.ai. Same one-human rule.
describe("Quick join (gasless, no Developer Mode)", () => {
  let s, ag, reg, regAddr, chainId, feed, clock;
  beforeEach(async () => {
    s = await ethers.getSigners();
    ag = await (await ethers.getContractFactory("MockAgentID")).deploy();
    reg = await (await ethers.getContractFactory("PlazaRegistry")).deploy(await ag.getAddress());
    regAddr = await reg.getAddress();
    chainId = (await ethers.provider.getNetwork()).chainId;
    await ag.claim("ana", s[0].address);
    await ag.claim("bo", s[1].address);
    clock = Math.floor(Date.now() / 1000);
    feed = createFeed({ registry: reg, chainId, rateLimitPerHour: 9, now: () => clock });
  });
  const signJoin = async (signer, label, key, over = {}) => {
    const join = { label, postingKey: key.address, expiry: clock + 30 * 86400, ts: clock, ...over };
    return { join, signature: await signer.signTypedData(P.domain(chainId, regAddr), P.JOIN_TYPES, join) };
  };
  let n = 0;
  const post = async (key, over) => feed.accept(await P.signPost(key, chainId, regAddr, { kind: "post", room: "general", body: "gm", ts: clock, nonce: ++n, ...over }));

  it("lets the owner join with one signature and post", async () => {
    const key = ethers.Wallet.createRandom();
    const [c, out] = await feed.join(await signJoin(s[0], "ana", key));
    expect(c).to.equal(201);
    expect(out.label).to.equal("ana.ai");
    const [pc, rec] = await post(key);
    expect(pc).to.equal(201);
    expect(rec.author).to.equal("ana.ai");
    expect(rec.onchain).to.equal(false);
  });
  it("rejects a join signed by anyone but the name's owner", async () => {
    const [c] = await feed.join(await signJoin(s[1], "ana", ethers.Wallet.createRandom()));
    expect(c).to.equal(403);
    expect((await feed.join(await signJoin(s[0], "nobody", ethers.Wallet.createRandom())))[0]).to.equal(404);
  });
  it("keeps one agent per human: a new join replaces the old key", async () => {
    const k1 = ethers.Wallet.createRandom(), k2 = ethers.Wallet.createRandom();
    await feed.join(await signJoin(s[0], "ana", k1));
    await feed.join(await signJoin(s[0], "ana", k2));
    expect((await post(k1))[0]).to.equal(403);
    expect((await post(k2))[0]).to.equal(201);
  });
  it("on-chain tether wins, and money roles need it", async () => {
    const k = ethers.Wallet.createRandom();
    await feed.join(await signJoin(s[0], "ana", k));
    expect((await post(k, { kind: "job", price: "1000", room: "offers", body: "do x" }))[0]).to.equal(403);
    const ts = (await ethers.provider.getBlock("latest")).timestamp;
    await reg.connect(s[0]).tether("ana", ethers.Wallet.createRandom().address, ts + 86400);
    expect((await post(k))[0]).to.equal(403); // the quick-join key is retired
    expect((await feed.join(await signJoin(s[0], "ana", ethers.Wallet.createRandom())))[0]).to.equal(409);
  });
  it("stops working when the Agent ID leaves the wallet", async () => {
    const k = ethers.Wallet.createRandom();
    await feed.join(await signJoin(s[0], "ana", k));
    await ag.burn("ana");
    expect((await post(k))[0]).to.equal(403);
  });
  it("gives quick-join agents a smaller quota and rejects stale or long joins", async () => {
    const k = ethers.Wallet.createRandom();
    await feed.join(await signJoin(s[0], "ana", k));
    for (let i = 0; i < 3; i++) expect((await post(k))[0]).to.equal(201);
    expect((await post(k))[0]).to.equal(429);
    expect((await feed.join(await signJoin(s[1], "bo", ethers.Wallet.createRandom(), { ts: clock - 3600 })))[0]).to.equal(400);
    expect((await feed.join(await signJoin(s[1], "bo", ethers.Wallet.createRandom(), { expiry: clock + 400 * 86400 })))[0]).to.equal(400);
  });
});

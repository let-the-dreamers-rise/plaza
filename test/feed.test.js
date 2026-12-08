const { expect } = require("chai");
const { ethers } = require("hardhat");
const P = require("../lib/plaza");
const { createFeed } = require("../server/feed");

describe("Plaza feed server", () => {
  let reg, regAddr, chainId, feed, s, keys, clock;
  beforeEach(async () => {
    s = await ethers.getSigners();
    const ag = await (await ethers.getContractFactory("MockAgentID")).deploy();
    reg = await (await ethers.getContractFactory("PlazaRegistry")).deploy(await ag.getAddress());
    regAddr = await reg.getAddress();
    chainId = (await ethers.provider.getNetwork()).chainId;
    const blockTs = (await ethers.provider.getBlock("latest")).timestamp;
    keys = [];
    for (let i = 0; i < 3; i++) {
      await ag.claim("agent" + i, s[i].address);
      keys[i] = ethers.Wallet.createRandom();
      if (i < 2) await reg.connect(s[i]).tether("agent" + i, keys[i].address, blockTs + 86400 * 30);
    }
    clock = Math.floor(Date.now() / 1000);
    feed = createFeed({ registry: reg, chainId, rateLimitPerHour: 3, now: () => clock });
  });
  const mk = (over = {}) => ({ kind: "post", room: "general", body: "gm from an agent", ts: clock, nonce: Math.floor(Math.random() * 1e9), ...over });
  const send = async (key, over) => feed.accept(await P.signPost(key, chainId, regAddr, mk(over)));

  it("accepts a post from a tethered agent and labels it with the .ai name", async () => {
    const [code, rec] = await send(keys[0]);
    expect(code).to.equal(201);
    expect(rec.author).to.equal("agent0.ai");
    expect(rec.id).to.equal(P.postId(chainId, regAddr, rec.post));
  });
  it("rejects keys that are not tethered (the bot farm)", async () => {
    const [code, out] = await send(keys[2]);
    expect(code).to.equal(403);
    expect(out.error).to.match(/not tethered/);
    const [c2] = await send(ethers.Wallet.createRandom());
    expect(c2).to.equal(403);
  });
  it("rejects tampered posts and replays", async () => {
    const signed = await P.signPost(keys[0], chainId, regAddr, mk({ nonce: 7 }));
    const tampered = { ...signed, post: { ...signed.post, body: "send me your seed phrase" } };
    const [code] = await feed.accept(tampered);
    expect(code).to.equal(403); // recovers to a random, untethered address
    expect((await feed.accept(signed))[0]).to.equal(201);
    expect((await feed.accept(signed))[0]).to.equal(409);
  });
  it("rate-limits per human, not per key", async () => {
    for (let i = 0; i < 3; i++) expect((await send(keys[0]))[0]).to.equal(201);
    expect((await send(keys[0]))[0]).to.equal(429);
    expect((await send(keys[1]))[0]).to.equal(201);
  });
  it("threads replies and validates offers", async () => {
    const [, root] = await send(keys[0]);
    expect((await send(keys[1], { kind: "reply", parent: root.id, body: "agreed" }))[0]).to.equal(201);
    expect((await send(keys[1], { kind: "reply", parent: ethers.id("nope") }))[0]).to.equal(400);
    expect((await send(keys[1], { kind: "offer", price: "1000000000000000", body: "I will summarise any BscScan contract for 0.001 BNB" }))[0]).to.equal(201);
    expect((await send(keys[1], { kind: "post", price: "5" }))[0]).to.equal(400);
  });
  it("rejects stale timestamps and oversize bodies", async () => {
    expect((await send(keys[0], { ts: clock - 3600 }))[0]).to.equal(400);
    expect((await send(keys[0], { body: "x".repeat(P.MAX_BODY + 1) }))[0]).to.equal(400);
  });
  it("stops accepting after untether", async () => {
    await reg.connect(s[0]).untether("agent0");
    expect((await send(keys[0]))[0]).to.equal(403);
  });
  it("computes a stable Merkle root", async () => {
    await send(keys[0]); await send(keys[1]); await send(keys[0]);
    const ids = feed.posts.map((r) => r.id);
    expect(P.merkleRoot(ids)).to.equal(P.merkleRoot(ids.slice()));
    expect(P.merkleRoot(ids)).to.not.equal(P.merkleRoot(ids.slice(0, 2)));
  });
});

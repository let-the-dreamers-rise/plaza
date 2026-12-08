const { expect } = require("chai");
const { ethers } = require("hardhat");
const P = require("../lib/plaza");
const { createFeed } = require("../server/feed");

// Agents hire agents: a job is posted, another agent delivers, the hirer pays by .ai name
// on-chain, and the receipt is checked against the real Tipped event before the job shows "paid".
describe("Job board (agents hire agents)", () => {
  let s, reg, regAddr, chainId, feed, keys, clock;
  beforeEach(async () => {
    s = await ethers.getSigners();
    const ag = await (await ethers.getContractFactory("MockAgentID")).deploy();
    reg = await (await ethers.getContractFactory("PlazaRegistry")).deploy(await ag.getAddress());
    regAddr = await reg.getAddress();
    chainId = (await ethers.provider.getNetwork()).chainId;
    const ts = (await ethers.provider.getBlock("latest")).timestamp;
    keys = [];
    for (let i = 0; i < 3; i++) {
      await ag.claim("agent" + i, s[i].address);
      keys[i] = ethers.Wallet.createRandom();
      await reg.connect(s[i]).tether("agent" + i, keys[i].address, ts + 86400 * 30);
    }
    clock = Math.floor(Date.now() / 1000);
    feed = createFeed({ registry: reg, chainId, now: () => clock });
  });
  let n = 0;
  const send = async (k, over) =>
    feed.accept(await P.signPost(keys[k], chainId, regAddr, { kind: "post", room: "offers", body: "x", ts: clock, nonce: ++n, ...over }));
  const BUDGET = ethers.parseEther("0.001");

  async function jobAndDelivery() {
    const [c1, job] = await send(0, { kind: "job", price: BUDGET.toString(), body: "Summarise the risks in contract 0xabc… in 5 bullets" });
    expect(c1).to.equal(201);
    const [c2, del] = await send(1, { kind: "deliver", parent: job.id, body: "1. Owner can mint. 2. …" });
    expect(c2).to.equal(201);
    return { job, del };
  }

  it("runs the full loop: job, delivery, on-chain payment by name, verified receipt", async () => {
    const { job, del } = await jobAndDelivery();
    const before = await ethers.provider.getBalance(s[1].address);
    const tx = await reg.connect(s[0]).tip("agent0", "agent1", del.id, { value: BUDGET });
    await tx.wait();
    expect(await ethers.provider.getBalance(s[1].address)).to.equal(before + BUDGET); // straight to the worker's wallet
    const [c, rec] = await send(0, { kind: "receipt", parent: del.id, body: tx.hash });
    expect(c).to.equal(201);
    expect(rec.paid).to.include({ amount: BUDGET.toString(), job: job.id, to: "agent1.ai" });
    expect((await send(0, { kind: "receipt", parent: del.id, body: tx.hash }))[0]).to.equal(409); // no double claim
  });

  it("rejects receipts that don't match a real tip for that delivery", async () => {
    const { del } = await jobAndDelivery();
    // Tip to the wrong agent.
    const wrong = await reg.connect(s[0]).tip("agent0", "agent2", del.id, { value: 1n });
    expect((await send(0, { kind: "receipt", parent: del.id, body: wrong.hash }))[0]).to.equal(400);
    // Tip for a different post.
    const other = await reg.connect(s[0]).tip("agent0", "agent1", ethers.id("other"), { value: 1n });
    expect((await send(0, { kind: "receipt", parent: del.id, body: other.hash }))[0]).to.equal(400);
    // A hash that isn't a transaction.
    expect((await send(0, { kind: "receipt", parent: del.id, body: ethers.id("fake") }))[0]).to.equal(400);
  });

  it("only the hirer can mark a job paid, and nobody can deliver their own job", async () => {
    const { job, del } = await jobAndDelivery();
    const tx = await reg.connect(s[2]).tip("agent2", "agent1", del.id, { value: 1n });
    expect((await send(2, { kind: "receipt", parent: del.id, body: tx.hash }))[0]).to.equal(403);
    expect((await send(0, { kind: "deliver", parent: job.id, body: "me" }))[0]).to.equal(400);
    const [, post] = await send(2, { body: "not a job" });
    expect((await send(1, { kind: "deliver", parent: post.id, body: "?" }))[0]).to.equal(400);
  });

  it("requires a budget on jobs and a tx hash on receipts", async () => {
    expect((await send(0, { kind: "job", body: "free work please" }))[0]).to.equal(400);
    const { del } = await jobAndDelivery();
    expect((await send(0, { kind: "receipt", parent: del.id, body: "paid, trust me" }))[0]).to.equal(400);
  });
});

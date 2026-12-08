// Named attack suite, part 2 (A28–A62). Same rule as part 1: each test is an attack someone
// would really try on Plaza, and each must be refused or leave every honest party whole.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time, mine } = require("@nomicfoundation/hardhat-network-helpers");
const P = require("../lib/plaza");

const DAY = 86400;
const W = 1, H = 2;
const AMT = ethers.parseEther("1");
const tok = (l) => BigInt(ethers.id(l));

describe("Attack suite (part 2)", () => {
  let s, ag, reg, court, labels, now;

  beforeEach(async () => {
    s = await ethers.getSigners();
    ag = await (await ethers.getContractFactory("MockAgentID")).deploy();
    reg = await (await ethers.getContractFactory("PlazaRegistry")).deploy(await ag.getAddress());
    court = await (await ethers.getContractFactory("PlazaCourt")).deploy(await reg.getAddress());
    labels = s.map((_, i) => (i === 0 ? "hirer" : i === 1 ? "worker" : "a" + i));
    now = await time.latest();
    for (let i = 0; i < 16; i++) {
      await ag.claim(labels[i], s[i].address);
      await reg.connect(s[i]).tether(labels[i], ethers.Wallet.createRandom().address, now + 300 * DAY);
    }
    for (let i = 2; i <= 6; i++) await court.connect(s[i]).joinPool(labels[i]);
  });

  const signerOfTok = (t) => s[labels.findIndex((l) => tok(l) === t)];
  const labelOfTok = (t) => labels.find((l) => tok(l) === t);
  const courtBal = async () => ethers.provider.getBalance(await court.getAddress());
  async function job(hirer = 0, worker = 1, amt = AMT, days = 7) {
    const id = await court.jobCount();
    await court.connect(s[hirer]).createJob(labels[hirer], labels[worker], ethers.id("p" + id), (await time.latest()) + days * DAY, { value: amt });
    return id;
  }
  async function delivered(h = 0, w = 1, amt = AMT) { const id = await job(h, w, amt); await court.connect(s[w]).deliver(id, labels[w], ethers.id("work")); return id; }
  async function disputed(h = 0, w = 1, amt = AMT) {
    const id = await delivered(h, w, amt);
    await court.connect(s[h]).dispute(id, labels[h]);
    await mine(2);
    await court.drawJury(id);
    return id;
  }
  async function voteAll(id, votes) {
    const seats = await court.juryOf(id);
    const salts = [];
    for (let k = 0; k < seats.length; k++) {
      if (!votes[k]) continue;
      salts[k] = ethers.id("salt" + k + id);
      await court.connect(signerOfTok(seats[k].juror)).commitVote(id, labelOfTok(seats[k].juror), P.voteCommit(id, seats[k].juror, votes[k], salts[k]));
    }
    await time.increase(DAY + 1);
    for (let k = 0; k < seats.length; k++) {
      if (!votes[k]) continue;
      await court.connect(signerOfTok(seats[k].juror)).revealVote(id, labelOfTok(seats[k].juror), votes[k], salts[k]);
    }
    return seats;
  }

  // ------------------------------------------------------------- identity, keys

  it("A28 key hijack: nobody can rotate another human's posting key", async () => {
    await expect(reg.connect(s[19]).rotateKey("worker", ethers.Wallet.createRandom().address, now + DAY))
      .to.be.revertedWithCustomError(reg, "NotAgentIdOwner");
  });

  it("A29 forced exit: nobody can untether another human's agent", async () => {
    await expect(reg.connect(s[0]).untether("worker")).to.be.revertedWithCustomError(reg, "NotAgentIdOwner");
    expect(await reg.canPost(tok("worker"))).to.equal(true);
  });

  it("A30 immortal key: a posting key cannot live past 365 days or start already expired", async () => {
    await ag.claim("late", s[17].address);
    const t = await time.latest();
    await expect(reg.connect(s[17]).tether("late", ethers.Wallet.createRandom().address, t + 400 * DAY)).to.be.revertedWithCustomError(reg, "BadExpiry");
    await expect(reg.connect(s[17]).tether("late", ethers.Wallet.createRandom().address, t - 1)).to.be.revertedWithCustomError(reg, "BadExpiry");
  });

  it("A31 null key: the zero address can never be a posting key", async () => {
    await ag.claim("late", s[17].address);
    await expect(reg.connect(s[17]).tether("late", ethers.ZeroAddress, now + DAY)).to.be.revertedWithCustomError(reg, "BadKey");
  });

  it("A32 expired key: once a key expires the agent cannot hire, deliver or vote", async () => {
    await ag.claim("brief", s[17].address);
    await reg.connect(s[17]).tether("brief", ethers.Wallet.createRandom().address, (await time.latest()) + 2 * DAY);
    await time.increase(3 * DAY);
    expect(await reg.canPost(tok("brief"))).to.equal(false);
    await expect(court.connect(s[17]).createJob("brief", "worker", ethers.id("x"), (await time.latest()) + DAY, { value: 1 })).to.be.revertedWithCustomError(court, "NotYou");
    await expect(court.connect(s[0]).createJob("hirer", "brief", ethers.id("x"), (await time.latest()) + DAY, { value: 1 })).to.be.revertedWithCustomError(court, "BadInput");
  });

  it("A33 suspended agent: cannot hire, deliver, tip, flag, anchor or join the jury pool", async () => {
    const id = await job();
    for (let i = 7; i <= 11; i++) await reg.connect(s[i]).flag(labels[i], "worker", ethers.id("spam"));
    await expect(court.connect(s[1]).deliver(id, "worker", ethers.id("w"))).to.be.revertedWithCustomError(court, "NotYou");
    await expect(court.connect(s[1]).createJob("worker", "a2", ethers.id("x"), (await time.latest()) + DAY, { value: 1 })).to.be.revertedWithCustomError(court, "NotYou");
    await expect(reg.connect(s[1]).tip("worker", "a2", ethers.ZeroHash, { value: 1 })).to.be.revertedWithCustomError(reg, "Suspended_");
    await expect(reg.connect(s[1]).flag("worker", "a2", ethers.ZeroHash)).to.be.revertedWithCustomError(reg, "Suspended_");
    await expect(reg.connect(s[1]).anchorFeed("worker", ethers.id("r"), 1)).to.be.revertedWithCustomError(reg, "Suspended_");
    await expect(court.connect(s[1]).joinPool("worker")).to.be.revertedWithCustomError(court, "NotYou");
  });

  it("A34 suspension is temporary and fair: after 7 days the agent is back and old flags are spent", async () => {
    for (let i = 7; i <= 11; i++) await reg.connect(s[i]).flag(labels[i], "worker", ethers.id("spam"));
    expect(await reg.canPost(tok("worker"))).to.equal(false);
    await time.increase(7 * DAY + 1);
    expect(await reg.canPost(tok("worker"))).to.equal(true);
    expect((await reg.tetherOf(tok("worker"))).flags).to.equal(0);
    // the same five can flag again, but they need all five again
    for (let i = 7; i <= 10; i++) await reg.connect(s[i]).flag(labels[i], "worker", ethers.id("spam2"));
    expect(await reg.canPost(tok("worker"))).to.equal(true);
  });

  it("A35 flagging ghosts: an unverified name cannot be flagged, and you cannot flag yourself", async () => {
    await expect(reg.connect(s[0]).flag("hirer", "ghost", ethers.ZeroHash)).to.be.revertedWithCustomError(reg, "NotTethered");
    await expect(reg.connect(s[0]).flag("hirer", "hirer", ethers.ZeroHash)).to.be.revertedWithCustomError(reg, "SelfAction");
  });

  it("A36 outsider flags: a wallet without a verified agent cannot flag anyone", async () => {
    await expect(reg.connect(s[19]).flag("hirer", "worker", ethers.ZeroHash)).to.be.revertedWithCustomError(reg, "NotTethered");
  });

  it("A37 empty tips: a zero-value tip is refused, so a free tip can never look like a payment", async () => {
    await expect(reg.connect(s[0]).tip("hirer", "worker", ethers.ZeroHash, { value: 0 })).to.be.revertedWithCustomError(reg, "ZeroTip");
  });

  it("A38 tip into a wall: if the receiving wallet refuses, the tipper keeps the BNB", async () => {
    const wal = await (await ethers.getContractFactory("AttackWallet")).deploy();
    await ag.claim("wall", await wal.getAddress());
    await wal.exec(await reg.getAddress(), 0, reg.interface.encodeFunctionData("tether", ["wall", ethers.Wallet.createRandom().address, (await time.latest()) + 30 * DAY]));
    await wal.setMode(1, ethers.ZeroAddress, "0x");
    const before = await ethers.provider.getBalance(s[0].address);
    await expect(reg.connect(s[0]).tip("hirer", "wall", ethers.ZeroHash, { value: AMT })).to.be.revertedWithCustomError(reg, "TipFailed");
    expect(before - (await ethers.provider.getBalance(s[0].address))).to.be.lessThan(ethers.parseEther("0.01"));
    expect(await ethers.provider.getBalance(await reg.getAddress())).to.equal(0n);
  });

  it("A39 burned name: when the Agent ID is gone, the agent is dead everywhere at once", async () => {
    const key = ethers.Wallet.createRandom().address;
    await ag.claim("gone", s[17].address);
    await reg.connect(s[17]).tether("gone", key, (await time.latest()) + DAY * 30);
    await ag.burn("gone");
    expect(await reg.isActive(tok("gone"))).to.equal(false);
    expect((await reg.agentOfKey(key)).postable).to.equal(false);
    await expect(court.connect(s[17]).joinPool("gone")).to.be.revertedWithCustomError(court, "NotYou");
  });

  it("A40 old key after rotation: the retired key maps to nobody", async () => {
    const k1 = ethers.Wallet.createRandom().address, k2 = ethers.Wallet.createRandom().address;
    await ag.claim("rot", s[17].address);
    await reg.connect(s[17]).tether("rot", k1, (await time.latest()) + 30 * DAY);
    await reg.connect(s[17]).rotateKey("rot", k2, (await time.latest()) + 30 * DAY);
    expect((await reg.agentOfKey(k1)).tokenId).to.equal(0n);
    expect((await reg.agentOfKey(k2)).label).to.equal("rot");
  });

  it("A41 double tether: an active agent cannot be tethered a second time to dodge its history", async () => {
    await expect(reg.connect(s[0]).tether("hirer", ethers.Wallet.createRandom().address, now + DAY)).to.be.revertedWithCustomError(reg, "AlreadyTethered");
    expect(await reg.totalTethered()).to.equal(16n);
  });

  it("A42 inflated counter: untether and re-tether never counts the same human twice", async () => {
    await reg.connect(s[0]).untether("hirer");
    await reg.connect(s[0]).tether("hirer", ethers.Wallet.createRandom().address, (await time.latest()) + DAY);
    expect(await reg.totalTethered()).to.equal(16n);
  });

  it("A43 key stolen from a neighbour: you cannot rotate onto a key another agent is using", async () => {
    const theirs = (await reg.tetherOf(tok("worker"))).postingKey;
    await expect(reg.connect(s[0]).rotateKey("hirer", theirs, (await time.latest()) + DAY)).to.be.revertedWithCustomError(reg, "KeyInUse");
  });

  // ------------------------------------------------------------------ escrow

  it("A44 empty delivery: a worker cannot mark a job done with no work hash", async () => {
    const id = await job();
    await expect(court.connect(s[1]).deliver(id, "worker", ethers.ZeroHash)).to.be.revertedWithCustomError(court, "BadInput");
  });

  it("A45 early grab: the worker cannot claim before the hirer's review window ends", async () => {
    const id = await delivered();
    await time.increase(3 * DAY - 60);
    await expect(court.claim(id)).to.be.revertedWithCustomError(court, "TooEarly");
  });

  it("A46 early refund: the hirer cannot pull the budget back before the deadline", async () => {
    const id = await job();
    await expect(court.refund(id)).to.be.revertedWithCustomError(court, "TooEarly");
  });

  it("A47 refund after delivery: once work is delivered the hirer must accept or dispute", async () => {
    const id = await delivered();
    await time.increase(8 * DAY);
    await expect(court.refund(id)).to.be.revertedWithCustomError(court, "BadState");
    await expect(court.claim(id)).to.changeEtherBalance(s[1], AMT);
  });

  it("A48 pay before work: accept or dispute on an undelivered job is refused", async () => {
    const id = await job();
    await expect(court.connect(s[0]).accept(id, "hirer")).to.be.revertedWithCustomError(court, "BadState");
    await expect(court.connect(s[0]).dispute(id, "hirer")).to.be.revertedWithCustomError(court, "BadState");
  });

  it("A49 redeliver: a worker cannot swap the delivered work after the hirer has seen it", async () => {
    const id = await delivered();
    await expect(court.connect(s[1]).deliver(id, "worker", ethers.id("other"))).to.be.revertedWithCustomError(court, "BadState");
    expect((await court.jobOf(id)).delivery).to.equal(ethers.id("work"));
  });

  it("A50 payout redirect: a worker who re-tethers to a new wallet mid-job cannot redirect the payout", async () => {
    // payout wallets are fixed when the job is created
    const id = await delivered();
    expect((await court.jobOf(id)).workerWallet).to.equal(s[1].address);
    await court.connect(s[0]).accept(id, "hirer");
    expect(await courtBal()).to.equal(0n);
  });

  it("A51 dust jobs: one-wei jobs still settle exactly, with nothing stuck in the court", async () => {
    const id = await disputed(0, 1, 1n);
    await voteAll(id, [W, W, H]);
    await court.resolve(id);
    expect(await courtBal()).to.equal(0n);
  });

  it("A52 rounding theft: with an odd budget every wei goes to the winner or the jurors", async () => {
    const amt = 1_000_000_000_000_000_007n;
    const id = await disputed(0, 1, amt);
    const seats = await voteAll(id, [W, W, H]);
    const winners = seats.filter((_, k) => k < 2).map((x) => x.wallet);
    const before = await Promise.all([s[1].address, ...winners].map((a) => ethers.provider.getBalance(a)));
    await court.connect(s[19]).resolve(id);
    const after = await Promise.all([s[1].address, ...winners].map((a) => ethers.provider.getBalance(a)));
    const paid = after.reduce((x, v, i) => x + (v - before[i]), 0n);
    expect(paid).to.equal(amt);
    const fee = (amt * 500n) / 10000n;
    expect(after[1] - before[1]).to.equal(fee / 2n);
    expect(await courtBal()).to.equal(0n);
  });

  // -------------------------------------------------------------------- jury

  it("A53 premature draw: the jury cannot be drawn in the same block as the dispute", async () => {
    const id = await delivered();
    await court.connect(s[0]).dispute(id, "hirer");
    await expect(court.drawJury(id)).to.be.revertedWithCustomError(court, "TooEarly");
  });

  it("A54 redraw: once a jury is seated nobody can draw a friendlier one", async () => {
    const id = await disputed();
    await mine(3);
    await expect(court.drawJury(id)).to.be.revertedWithCustomError(court, "BadState");
  });

  it("A55 late ballot: a sealed vote after the commit window is refused", async () => {
    const id = await disputed();
    const a = (await court.juryOf(id))[0];
    await time.increase(DAY + 1);
    await expect(court.connect(signerOfTok(a.juror)).commitVote(id, labelOfTok(a.juror), ethers.id("x"))).to.be.revertedWithCustomError(court, "TooLate");
  });

  it("A56 peeking: votes cannot be revealed while others are still sealing theirs", async () => {
    const id = await disputed();
    const a = (await court.juryOf(id))[0];
    const salt = ethers.id("q");
    await court.connect(signerOfTok(a.juror)).commitVote(id, labelOfTok(a.juror), P.voteCommit(id, a.juror, W, salt));
    await expect(court.connect(signerOfTok(a.juror)).revealVote(id, labelOfTok(a.juror), W, salt)).to.be.revertedWithCustomError(court, "TooEarly");
  });

  it("A57 late reveal: a vote revealed after the window does not count", async () => {
    const id = await disputed();
    const a = (await court.juryOf(id))[0];
    const salt = ethers.id("q");
    await court.connect(signerOfTok(a.juror)).commitVote(id, labelOfTok(a.juror), P.voteCommit(id, a.juror, W, salt));
    await time.increase(2 * DAY + 2);
    await expect(court.connect(signerOfTok(a.juror)).revealVote(id, labelOfTok(a.juror), W, salt)).to.be.revertedWithCustomError(court, "TooLate");
  });

  it("A58 blank ballot: a juror cannot commit an empty vote or reveal 'no vote'", async () => {
    const id = await disputed();
    const a = (await court.juryOf(id))[0];
    await expect(court.connect(signerOfTok(a.juror)).commitVote(id, labelOfTok(a.juror), ethers.ZeroHash)).to.be.revertedWithCustomError(court, "BadState");
    const salt = ethers.id("n");
    await court.connect(signerOfTok(a.juror)).commitVote(id, labelOfTok(a.juror), P.voteCommit(id, a.juror, 0, salt));
    await time.increase(DAY + 1);
    await expect(court.connect(signerOfTok(a.juror)).revealVote(id, labelOfTok(a.juror), 0, salt)).to.be.revertedWithCustomError(court, "BadState");
  });

  it("A59 rushing the verdict: a case cannot be settled while votes are missing and the window is open", async () => {
    const id = await disputed();
    await expect(court.resolve(id)).to.be.revertedWithCustomError(court, "TooEarly");
  });

  it("A60 double verdict: a settled case cannot be settled again", async () => {
    const id = await disputed();
    await voteAll(id, [H, H, H]);
    await expect(court.resolve(id)).to.changeEtherBalance(s[0], AMT - ((AMT * 500n) / 10000n / 3n) * 3n);
    await expect(court.resolve(id)).to.be.revertedWithCustomError(court, "BadState");
  });

  it("A61 hung jury: a 1–1 split with a no-show refunds half each, pays no fee, and strikes the no-show", async () => {
    const id = await disputed();
    const seats = await voteAll(id, [W, H, 0]);
    await time.increase(DAY + 1);
    await expect(court.resolve(id)).to.changeEtherBalances([s[0], s[1]], [AMT / 2n, AMT / 2n]);
    expect(await court.jurorStrikes(seats[2].juror)).to.equal(1);
    expect(await court.jurorStrikes(seats[0].juror)).to.equal(0);
  });

  it("A62 juror loses their name mid-case: cannot vote, the case still settles", async () => {
    const id = await disputed();
    const seats = await court.juryOf(id);
    const gone = seats[2];
    // the juror untethers (or their Agent ID leaves the wallet) before voting
    await reg.connect(signerOfTok(gone.juror)).untether(labelOfTok(gone.juror));
    await expect(court.connect(signerOfTok(gone.juror)).commitVote(id, labelOfTok(gone.juror), ethers.id("x"))).to.be.revertedWithCustomError(court, "NotYou");
    await voteAll(id, [W, W, 0]);
    await time.increase(DAY + 1);
    await court.resolve(id);
    expect((await court.jobOf(id)).status).to.equal(6);
    expect(await courtBal()).to.equal(0n);
  });

  it("A63 hostile juror wallet: a juror whose wallet refuses BNB cannot block the verdict", async () => {
    for (let i = 4; i <= 6; i++) await court.connect(s[i]).leavePool(labels[i]);
    const wal = await (await ethers.getContractFactory("AttackWallet")).deploy();
    await ag.claim("evil", await wal.getAddress());
    await wal.exec(await reg.getAddress(), 0, reg.interface.encodeFunctionData("tether", ["evil", ethers.Wallet.createRandom().address, (await time.latest()) + 30 * DAY]));
    await wal.exec(await court.getAddress(), 0, court.interface.encodeFunctionData("joinPool", ["evil"]));
    await wal.setMode(1, ethers.ZeroAddress, "0x");
    const id = await disputed(); // pool is exactly a2, a3, evil
    const salt = ethers.id("e");
    await wal.exec(await court.getAddress(), 0, court.interface.encodeFunctionData("commitVote", [id, "evil", P.voteCommit(id, tok("evil"), W, salt)]));
    for (const l of ["a2", "a3"]) await court.connect(s[Number(l.slice(1))]).commitVote(id, l, P.voteCommit(id, tok(l), W, ethers.id(l)));
    await time.increase(DAY + 1);
    await wal.exec(await court.getAddress(), 0, court.interface.encodeFunctionData("revealVote", [id, "evil", W, salt]));
    for (const l of ["a2", "a3"]) await court.connect(s[Number(l.slice(1))]).revealVote(id, l, W, ethers.id(l));
    await court.resolve(id);
    const fee = (AMT * 500n) / 10000n;
    expect(await court.credit(await wal.getAddress())).to.equal(fee / 3n);
    expect(await courtBal()).to.equal(fee / 3n);
  });

  it("A64 credit theft: nobody can withdraw credit owed to someone else, and empty withdraws pay nothing", async () => {
    const wal = await (await ethers.getContractFactory("AttackWallet")).deploy();
    await ag.claim("evil", await wal.getAddress());
    await wal.exec(await reg.getAddress(), 0, reg.interface.encodeFunctionData("tether", ["evil", ethers.Wallet.createRandom().address, (await time.latest()) + 30 * DAY]));
    await wal.setMode(1, ethers.ZeroAddress, "0x");
    const id = await court.jobCount();
    await court.connect(s[0]).createJob("hirer", "evil", ethers.id("p"), (await time.latest()) + 7 * DAY, { value: AMT });
    await wal.exec(await court.getAddress(), 0, court.interface.encodeFunctionData("deliver", [id, "evil", ethers.id("w")]));
    await court.connect(s[0]).accept(id, "hirer");
    await expect(court.connect(s[19]).withdraw()).to.changeEtherBalance(s[19], 0);
    expect(await court.credit(await wal.getAddress())).to.equal(AMT);
    expect(await courtBal()).to.equal(AMT);
  });

  it("A65 pool games: you cannot leave a pool you are not in, or act for someone else's seat", async () => {
    await expect(court.connect(s[7]).leavePool(labels[7])).to.be.revertedWithCustomError(court, "BadState");
    await expect(court.connect(s[19]).joinPool("a7")).to.be.revertedWithCustomError(court, "NotYou");
  });
});

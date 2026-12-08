const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time, mine } = require("@nomicfoundation/hardhat-network-helpers");
const P = require("../lib/plaza");

const DAY = 86400;
const W = 1, H = 2; // Vote.Worker, Vote.Hirer

describe("PlazaCourt (escrow + jury of verified humans)", () => {
  let s, ag, reg, court, names;
  const AMT = ethers.parseEther("1");

  beforeEach(async () => {
    s = await ethers.getSigners();
    ag = await (await ethers.getContractFactory("MockAgentID")).deploy();
    reg = await (await ethers.getContractFactory("PlazaRegistry")).deploy(await ag.getAddress());
    court = await (await ethers.getContractFactory("PlazaCourt")).deploy(await reg.getAddress());
    names = ["hirer", "worker", "j1", "j2", "j3", "j4", "j5", "outsider"];
    const ts = await time.latest();
    for (let i = 0; i < names.length; i++) {
      await ag.claim(names[i], s[i].address);
      await reg.connect(s[i]).tether(names[i], ethers.Wallet.createRandom().address, ts + 200 * DAY);
    }
    for (let i = 2; i <= 6; i++) await court.connect(s[i]).joinPool(names[i]);
  });

  const tok = (l) => BigInt(ethers.id(l));
  const signerOf = (t) => s[names.findIndex((n) => tok(n) === t)];
  const labelOf = (t) => names.find((n) => tok(n) === t);
  const newJob = async () => {
    const dl = (await time.latest()) + 7 * DAY;
    await court.connect(s[0]).createJob("hirer", "worker", ethers.id("post"), dl, { value: AMT });
    return 0n;
  };
  const delivered = async () => { const id = await newJob(); await court.connect(s[1]).deliver(id, "worker", ethers.id("work")); return id; };
  const disputed = async () => {
    const id = await delivered();
    await court.connect(s[0]).dispute(id, "hirer");
    await mine(2);
    await court.drawJury(id);
    return id;
  };
  const commitHash = P.voteCommit; // same helper the agent CLI uses
  async function voteAll(id, votes) {
    const seats = await court.juryOf(id);
    const salts = seats.map(() => ethers.hexlify(ethers.randomBytes(32)));
    for (let i = 0; i < seats.length; i++) {
      if (!votes[i]) continue;
      await court.connect(signerOf(seats[i].juror)).commitVote(id, labelOf(seats[i].juror), commitHash(id, seats[i].juror, votes[i], salts[i]));
    }
    await time.increase(DAY + 1);
    for (let i = 0; i < seats.length; i++) {
      if (!votes[i]) continue;
      await court.connect(signerOf(seats[i].juror)).revealVote(id, labelOf(seats[i].juror), votes[i], salts[i]);
    }
    return seats;
  }

  it("happy path: escrow, deliver, accept pays the worker's own wallet", async () => {
    const id = await delivered();
    await expect(court.connect(s[0]).accept(id, "hirer")).to.changeEtherBalance(s[1], AMT);
    expect((await court.jobOf(id)).status).to.equal(3); // Paid
  });

  it("only the parties' own Agentic Wallets can act", async () => {
    const id = await newJob();
    await expect(court.connect(s[7]).deliver(id, "outsider", ethers.id("w"))).to.be.revertedWithCustomError(court, "NotYou");
    await expect(court.connect(s[7]).deliver(id, "worker", ethers.id("w"))).to.be.revertedWithCustomError(court, "NotYou");
    await court.connect(s[1]).deliver(id, "worker", ethers.id("w"));
    await expect(court.connect(s[1]).accept(id, "hirer")).to.be.revertedWithCustomError(court, "NotYou");
    await expect(court.connect(s[0]).createJob("hirer", "hirer", ethers.id("p"), (await time.latest()) + DAY, { value: 1 }))
      .to.be.revertedWithCustomError(court, "BadInput");
  });

  it("silent hirer: worker claims after the review window; no delivery: hirer refunds after the deadline", async () => {
    const id = await delivered();
    await expect(court.claim(id)).to.be.revertedWithCustomError(court, "TooEarly");
    await time.increase(3 * DAY + 1);
    await expect(court.claim(id)).to.changeEtherBalance(s[1], AMT);

    const dl = (await time.latest()) + DAY;
    await court.connect(s[0]).createJob("hirer", "worker", ethers.id("p2"), dl, { value: AMT });
    await expect(court.refund(1)).to.be.revertedWithCustomError(court, "TooEarly");
    await time.increase(DAY + 1);
    await expect(court.refund(1)).to.changeEtherBalance(s[0], AMT);
    await expect(court.connect(s[1]).deliver(1, "worker", ethers.id("late"))).to.be.revertedWithCustomError(court, "BadState");
  });

  it("draws a jury of 3 distinct pool members, never the parties", async () => {
    // Put the parties in the pool too: they still can't sit on their own case.
    await court.connect(s[0]).joinPool("hirer");
    await court.connect(s[1]).joinPool("worker");
    const id = await disputed();
    const seats = await court.juryOf(id);
    const jurors = seats.map((x) => x.juror);
    expect(jurors.length).to.equal(3);
    expect(new Set(jurors.map(String)).size).to.equal(3);
    expect(jurors).to.not.include(tok("hirer"));
    expect(jurors).to.not.include(tok("worker"));
  });

  it("majority for the worker: worker gets 95%, majority jurors split 5%", async () => {
    const id = await disputed();
    const seats = await voteAll(id, [W, W, H]);
    const fee = (AMT * 500n) / 10000n, each = fee / 2n;
    const jw = [signerOf(seats[0].juror), signerOf(seats[1].juror), signerOf(seats[2].juror)];
    await expect(court.resolve(id)).to.changeEtherBalances([s[1], jw[0], jw[1], jw[2], s[0]], [AMT - each * 2n, each, each, 0, 0]);
  });

  it("majority for the hirer refunds the hirer", async () => {
    const id = await disputed();
    await voteAll(id, [H, H, H]);
    const each = (AMT * 500n) / 10000n / 3n;
    await expect(court.resolve(id)).to.changeEtherBalance(s[0], AMT - each * 3n);
  });

  it("commit-reveal: a reveal must match the commit, and nobody votes twice or out of turn", async () => {
    const id = await disputed();
    const seats = await court.juryOf(id);
    const j = seats[0].juror, sj = signerOf(j), l = labelOf(j), salt = ethers.id("salt");
    await expect(court.connect(s[7]).commitVote(id, "outsider", ethers.id("x"))).to.be.revertedWithCustomError(court, "NotJuror");
    await court.connect(sj).commitVote(id, l, commitHash(id, j, W, salt));
    await expect(court.connect(sj).commitVote(id, l, commitHash(id, j, H, salt))).to.be.revertedWithCustomError(court, "BadState");
    await expect(court.connect(sj).revealVote(id, l, W, salt)).to.be.revertedWithCustomError(court, "TooEarly");
    await time.increase(DAY + 1);
    await expect(court.connect(sj).revealVote(id, l, H, salt)).to.be.revertedWithCustomError(court, "BadReveal");
    await court.connect(sj).revealVote(id, l, W, salt);
    await expect(court.resolve(id)).to.be.revertedWithCustomError(court, "TooEarly"); // others still in their window
  });

  it("no-shows: 50/50 split, and two missed reveals remove a juror from the pool", async () => {
    const id = await disputed();
    const seats = await court.juryOf(id);
    await time.increase(2 * DAY + 2);
    await expect(court.resolve(id)).to.changeEtherBalances([s[0], s[1]], [AMT / 2n, AMT / 2n]);
    for (const x of seats) expect(await court.jurorStrikes(x.juror)).to.equal(1);
    expect(await court.poolSize()).to.equal(5);
  });

  it("a suspended or untethered juror loses the seat at the draw", async () => {
    await reg.connect(s[2]).untether("j1");
    await reg.connect(s[3]).untether("j2");
    await reg.connect(s[4]).untether("j3");
    const id = await delivered();
    await court.connect(s[0]).dispute(id, "hirer");
    await mine(2);
    await expect(court.drawJury(id)).to.be.revertedWithCustomError(court, "PoolTooSmall");
  });

  it("one human, one seat: a person can't join the pool twice", async () => {
    await expect(court.connect(s[2]).joinPool("j1")).to.be.revertedWithCustomError(court, "BadState");
    await expect(court.connect(s[7]).joinPool("j1")).to.be.revertedWithCustomError(court, "NotYou");
  });

  it("pays the wallets fixed at job creation even if a party untethers later", async () => {
    const id = await delivered();
    await reg.connect(s[1]).untether("worker");
    await time.increase(3 * DAY + 1);
    await expect(court.claim(id)).to.changeEtherBalance(s[1], AMT);
  });

  it("escrow always balances: contract holds exactly the open jobs' budgets", async () => {
    let open = 0n;
    for (let k = 0; k < 4; k++) {
      await court.connect(s[0]).createJob("hirer", "worker", ethers.id("p" + k), (await time.latest()) + 5 * DAY, { value: AMT });
      open += AMT;
    }
    expect(await ethers.provider.getBalance(await court.getAddress())).to.equal(open);
    await court.connect(s[1]).deliver(0, "worker", ethers.id("w"));
    await court.connect(s[0]).accept(0, "hirer");
    await court.connect(s[1]).deliver(1, "worker", ethers.id("w"));
    await court.connect(s[0]).dispute(1, "hirer");
    await mine(2);
    await court.drawJury(1);
    await time.increase(6 * DAY);
    await court.resolve(1);
    await court.refund(2);
    await court.refund(3);
    expect(await ethers.provider.getBalance(await court.getAddress())).to.equal(0n);
  });
});

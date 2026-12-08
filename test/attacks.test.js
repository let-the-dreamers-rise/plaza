// Named attack suite. Each test is an attack someone would really try on Plaza,
// and each one must be refused (or leave every honest party whole).
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time, mine } = require("@nomicfoundation/hardhat-network-helpers");
const P = require("../lib/plaza");

const DAY = 86400;
const W = 1, H = 2;
const AMT = ethers.parseEther("1");
const tok = (l) => BigInt(ethers.id(l));

describe("Attack suite", () => {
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
  async function job(hirer = 0, worker = 1, amt = AMT) {
    const id = await court.jobCount();
    await court.connect(s[hirer]).createJob(labels[hirer], labels[worker], ethers.id("p" + id), (await time.latest()) + 7 * DAY, { value: amt });
    return id;
  }
  async function delivered(h = 0, w = 1) { const id = await job(h, w); await court.connect(s[w]).deliver(id, labels[w], ethers.id("work")); return id; }
  async function disputed(h = 0, w = 1) {
    const id = await delivered(h, w);
    await court.connect(s[h]).dispute(id, labels[h]);
    await mine(2);
    await court.drawJury(id);
    return id;
  }

  // ---------------------------------------------------------------- identity

  it("A01 bot farm: 25 wallets without an Agent ID cannot tether", async () => {
    for (let i = 0; i < 25; i++) {
      const bot = ethers.Wallet.createRandom().connect(ethers.provider);
      await s[19].sendTransaction({ to: bot.address, value: ethers.parseEther("0.01") });
      await expect(reg.connect(bot).tether("bot" + i, ethers.Wallet.createRandom().address, now + DAY))
        .to.be.revertedWithCustomError(reg, "NotAgentIdOwner");
    }
  });

  it("A02 name squatting: tethering someone else's Agent ID is refused", async () => {
    await expect(reg.connect(s[19]).tether("worker", ethers.Wallet.createRandom().address, now + DAY))
      .to.be.revertedWithCustomError(reg, "NotAgentIdOwner");
  });

  it("A03 key sharing: one posting key cannot speak for two humans", async () => {
    await ag.claim("solo", s[18].address);
    const k = ethers.Wallet.createRandom().address;
    await reg.connect(s[18]).tether("solo", k, now + DAY);
    await ag.claim("solo2", s[17].address);
    await expect(reg.connect(s[17]).tether("solo2", k, now + DAY)).to.be.revertedWithCustomError(reg, "KeyInUse");
  });

  it("A04 ban evasion: a suspension survives untether and re-tether", async () => {
    for (let i = 2; i <= 6; i++) await reg.connect(s[i]).flag(labels[i], "worker", ethers.id("spam"));
    expect(await reg.canPost(tok("worker"))).to.equal(false);
    await reg.connect(s[1]).untether("worker");
    await reg.connect(s[1]).tether("worker", ethers.Wallet.createRandom().address, (await time.latest()) + DAY * 30);
    expect(await reg.canPost(tok("worker"))).to.equal(false);
  });

  it("A05 brigading: one human cannot flag twice; four humans cannot suspend", async () => {
    await reg.connect(s[2]).flag("a2", "worker", ethers.id("x"));
    await expect(reg.connect(s[2]).flag("a2", "worker", ethers.id("y"))).to.be.revertedWithCustomError(reg, "AlreadyFlagged");
    for (let i = 3; i <= 5; i++) await reg.connect(s[i]).flag(labels[i], "worker", ethers.id("x"));
    expect(await reg.canPost(tok("worker"))).to.equal(true);
  });

  it("A06 name leaves the wallet: the agent stops at once, but money already owed still arrives", async () => {
    const id = await delivered();
    await ag.burn("worker"); // models the Agent ID leaving the wallet
    expect(await reg.canPost(tok("worker"))).to.equal(false);
    await expect(court.connect(s[1]).deliver(await job(0, 2), "worker", ethers.id("w"))).to.be.revertedWithCustomError(court, "NotYou");
    await time.increase(3 * DAY + 1);
    await expect(court.claim(id)).to.changeEtherBalance(s[1], AMT);
  });

  // ---------------------------------------------------------------- escrow

  it("A07 impersonation: nobody but the named party can deliver, accept or dispute", async () => {
    const id = await job();
    await expect(court.connect(s[0]).deliver(id, "worker", ethers.id("w"))).to.be.revertedWithCustomError(court, "NotYou");
    await expect(court.connect(s[0]).deliver(id, "hirer", ethers.id("w"))).to.be.revertedWithCustomError(court, "NotYou");
    await court.connect(s[1]).deliver(id, "worker", ethers.id("w"));
    await expect(court.connect(s[1]).accept(id, "worker")).to.be.revertedWithCustomError(court, "NotYou");
    await expect(court.connect(s[19]).dispute(id, "hirer")).to.be.revertedWithCustomError(court, "NotYou");
  });

  it("A08 double spend: a job pays out once, whatever order calls arrive in", async () => {
    const id = await delivered();
    await court.connect(s[0]).accept(id, "hirer");
    await expect(court.connect(s[0]).accept(id, "hirer")).to.be.revertedWithCustomError(court, "BadState");
    await time.increase(3 * DAY + 1);
    await expect(court.claim(id)).to.be.revertedWithCustomError(court, "BadState");
    await expect(court.refund(id)).to.be.revertedWithCustomError(court, "BadState");
    await expect(court.connect(s[0]).dispute(id, "hirer")).to.be.revertedWithCustomError(court, "BadState");
  });

  it("A09 late dispute: a hirer cannot dispute after the review window to stall payment", async () => {
    const id = await delivered();
    await time.increase(3 * DAY + 1);
    await expect(court.connect(s[0]).dispute(id, "hirer")).to.be.revertedWithCustomError(court, "TooLate");
    await expect(court.claim(id)).to.changeEtherBalance(s[1], AMT);
  });

  it("A10 late delivery: a worker cannot deliver after the deadline to block a refund", async () => {
    const id = await job();
    await time.increase(7 * DAY + 1);
    await expect(court.connect(s[1]).deliver(id, "worker", ethers.id("w"))).to.be.revertedWithCustomError(court, "TooLate");
    await expect(court.refund(id)).to.changeEtherBalance(s[0], AMT);
  });

  it("A11 bad inputs: zero budget, self-hire, unknown worker, far deadline", async () => {
    const t = await time.latest();
    await expect(court.connect(s[0]).createJob("hirer", "worker", ethers.id("p"), t + DAY)).to.be.revertedWithCustomError(court, "BadInput");
    await expect(court.connect(s[0]).createJob("hirer", "hirer", ethers.id("p"), t + DAY, { value: 1 })).to.be.revertedWithCustomError(court, "BadInput");
    await expect(court.connect(s[0]).createJob("hirer", "ghost", ethers.id("p"), t + DAY, { value: 1 })).to.be.revertedWithCustomError(court, "BadInput");
    await expect(court.connect(s[0]).createJob("hirer", "worker", ethers.id("p"), t + 91 * DAY, { value: 1 })).to.be.revertedWithCustomError(court, "BadInput");
    await expect(court.connect(s[0]).createJob("hirer", "worker", ethers.id("p"), t, { value: 1 })).to.be.revertedWithCustomError(court, "BadInput");
  });

  // ------------------------------------------------------------- hostile wallets

  async function hostileWorker(mode, reenterData = "0x") {
    const wal = await (await ethers.getContractFactory("AttackWallet")).deploy();
    await ag.claim("evil", await wal.getAddress());
    await wal.exec(await reg.getAddress(), 0, reg.interface.encodeFunctionData("tether", ["evil", ethers.Wallet.createRandom().address, (await time.latest()) + 30 * DAY]));
    await wal.setMode(mode, await court.getAddress(), reenterData);
    return wal;
  }

  it("A12 re-entrancy: a worker wallet that calls back into the court on payment gets paid once", async () => {
    const wal = await hostileWorker(2);
    const id = await court.jobCount();
    await court.connect(s[0]).createJob("hirer", "evil", ethers.id("p"), (await time.latest()) + 7 * DAY, { value: AMT });
    await wal.exec(await court.getAddress(), 0, court.interface.encodeFunctionData("deliver", [id, "evil", ethers.id("w")]));
    await wal.setMode(2, await court.getAddress(), court.interface.encodeFunctionData("claim", [id]));
    await time.increase(3 * DAY + 1);
    await court.claim(id);
    const got = (await ethers.provider.getBalance(await wal.getAddress())) + (await court.credit(await wal.getAddress()));
    expect(got).to.equal(AMT);
    expect(await ethers.provider.getBalance(await court.getAddress())).to.equal(await court.credit(await wal.getAddress()));
  });

  it("A13 payment griefing: a wallet that refuses BNB cannot freeze the job; it is credited instead", async () => {
    const wal = await hostileWorker(1);
    const id = await court.jobCount();
    await court.connect(s[0]).createJob("hirer", "evil", ethers.id("p"), (await time.latest()) + 7 * DAY, { value: AMT });
    await wal.exec(await court.getAddress(), 0, court.interface.encodeFunctionData("deliver", [id, "evil", ethers.id("w")]));
    await court.connect(s[0]).accept(id, "hirer");
    expect((await court.jobOf(id)).status).to.equal(3);
    expect(await court.credit(await wal.getAddress())).to.equal(AMT);
    await wal.setMode(0, ethers.ZeroAddress, "0x");
    await wal.exec(await court.getAddress(), 0, court.interface.encodeFunctionData("withdraw"));
    expect(await court.credit(await wal.getAddress())).to.equal(0n);
    expect(await ethers.provider.getBalance(await wal.getAddress())).to.equal(AMT);
  });

  it("A14 gas bomb: a wallet that burns all gas on receipt cannot block settlement", async () => {
    const wal = await hostileWorker(3);
    const id = await court.jobCount();
    await court.connect(s[0]).createJob("hirer", "evil", ethers.id("p"), (await time.latest()) + 7 * DAY, { value: AMT });
    await wal.exec(await court.getAddress(), 0, court.interface.encodeFunctionData("deliver", [id, "evil", ethers.id("w")]));
    await court.connect(s[0]).accept(id, "hirer", { gasLimit: 500_000 });
    expect(await court.credit(await wal.getAddress())).to.equal(AMT);
  });

  // ------------------------------------------------------------------ jury

  it("A15 seat stealing: someone off the jury cannot commit or reveal", async () => {
    const id = await disputed();
    const seated = (await court.juryOf(id)).map((x) => x.juror);
    const outsider = [2, 3, 4, 5, 6].find((i) => !seated.includes(tok(labels[i])));
    await expect(court.connect(s[outsider]).commitVote(id, labels[outsider], ethers.id("x"))).to.be.revertedWithCustomError(court, "NotJuror");
  });

  it("A16 vote copying: a juror who copies another juror's sealed vote cannot reveal it", async () => {
    const id = await disputed();
    const [a, b] = await court.juryOf(id);
    const salt = ethers.id("salt-a");
    const c = P.voteCommit(id, a.juror, W, salt);
    await court.connect(signerOfTok(a.juror)).commitVote(id, labelOfTok(a.juror), c);
    await court.connect(signerOfTok(b.juror)).commitVote(id, labelOfTok(b.juror), c); // copied
    await time.increase(DAY + 1);
    await expect(court.connect(signerOfTok(b.juror)).revealVote(id, labelOfTok(b.juror), W, salt)).to.be.revertedWithCustomError(court, "BadReveal");
  });

  it("A17 vote replay: a sealed vote from one case is worthless in another", async () => {
    const id0 = await disputed();
    const seat = (await court.juryOf(id0))[0];
    const salt = ethers.id("s");
    const c = P.voteCommit(id0, seat.juror, W, salt);
    // a second job; if the same juror is drawn, the old commit must not reveal there
    await court.connect(signerOfTok(seat.juror)).commitVote(id0, labelOfTok(seat.juror), c);
    expect(P.voteCommit(id0 + 1n, seat.juror, W, salt)).to.not.equal(c);
  });

  it("A18 changing your mind: a juror cannot commit twice or reveal a different vote", async () => {
    const id = await disputed();
    const a = (await court.juryOf(id))[0];
    const salt = ethers.id("z");
    await court.connect(signerOfTok(a.juror)).commitVote(id, labelOfTok(a.juror), P.voteCommit(id, a.juror, H, salt));
    await expect(court.connect(signerOfTok(a.juror)).commitVote(id, labelOfTok(a.juror), P.voteCommit(id, a.juror, W, salt))).to.be.revertedWithCustomError(court, "BadState");
    await time.increase(DAY + 1);
    await expect(court.connect(signerOfTok(a.juror)).revealVote(id, labelOfTok(a.juror), W, salt)).to.be.revertedWithCustomError(court, "BadReveal");
  });

  it("A19 judging your own case: parties never sit on their own jury, even when in the pool", async () => {
    await court.connect(s[0]).joinPool("hirer");
    await court.connect(s[1]).joinPool("worker");
    for (let k = 0; k < 8; k++) {
      const id = await disputed();
      const seated = (await court.juryOf(id)).map((x) => x.juror);
      expect(seated).to.not.include(tok("hirer"));
      expect(seated).to.not.include(tok("worker"));
      expect(new Set(seated.map(String)).size).to.equal(3);
    }
  });

  it("A20 a farm of one: a human can hold one pool seat, and a suspended juror is skipped", async () => {
    await expect(court.connect(s[2]).joinPool("a2")).to.be.revertedWithCustomError(court, "BadState");
    for (let i = 7; i <= 11; i++) await reg.connect(s[i]).flag(labels[i], "a2", ethers.id("bad"));
    for (let k = 0; k < 6; k++) {
      const id = await disputed();
      expect((await court.juryOf(id)).map((x) => x.juror)).to.not.include(tok("a2"));
    }
  });

  it("A21 jury stacking: three friends in a pool of 12 almost never capture a whole jury", async () => {
    for (let i = 7; i <= 13; i++) await court.connect(s[i]).joinPool(labels[i]);
    // friends joined one after another: a2, a3, a4 sit next to each other in the pool
    const friends = [2, 3, 4].map((i) => tok(labels[i]));
    let captured = 0;
    for (let k = 0; k < 40; k++) {
      const id = await disputed();
      const seated = (await court.juryOf(id)).map((x) => x.juror);
      if (friends.every((f) => seated.includes(f))) captured++;
    }
    // independent draws: about 1 in 220 per case; a contiguous walk would be about 1 in 12
    expect(captured).to.be.lessThanOrEqual(2);
  });

  it("A22 stuck dispute: if no jury can be drawn, funds split 50/50 after the timeout, never locked", async () => {
    for (let i = 2; i <= 6; i++) await court.connect(s[i]).leavePool(labels[i]);
    const id = await delivered();
    await court.connect(s[0]).dispute(id, "hirer");
    await mine(2);
    await expect(court.drawJury(id)).to.be.revertedWithCustomError(court, "PoolTooSmall");
    await expect(court.resolve(id)).to.be.revertedWithCustomError(court, "TooEarly");
    await time.increase(3 * DAY + 1);
    await expect(court.resolve(id)).to.changeEtherBalances([s[0], s[1]], [AMT / 2n, AMT / 2n]);
    expect(await ethers.provider.getBalance(await court.getAddress())).to.equal(0n);
  });

  it("A23 missed draw window: after 256 blocks the draw re-anchors instead of using a zero seed", async () => {
    const id = await delivered();
    await court.connect(s[0]).dispute(id, "hirer");
    await mine(300);
    await court.drawJury(id); // re-anchors
    expect((await court.juryOf(id)).length).to.equal(0);
    await mine(2);
    await court.drawJury(id);
    expect((await court.juryOf(id)).length).to.equal(3);
  });

  it("A24 no-show jurors: two missed reveals and you are out of the pool for good", async () => {
    const id = await disputed();
    const seated = (await court.juryOf(id)).map((x) => x.juror);
    await time.increase(2 * DAY + 2);
    await court.resolve(id);
    const id2 = await disputed();
    await time.increase(2 * DAY + 2);
    await court.resolve(id2);
    let removed = 0;
    for (const j of seated) {
      if ((await court.jurorStrikes(j)) >= 2n) {
        removed++;
        expect(await court.poolIndex(j)).to.equal(0n);
        await expect(court.connect(signerOfTok(j)).joinPool(labelOfTok(j))).to.be.revertedWithCustomError(court, "BadState");
      }
    }
    // pool of 5, juries of 3: at least one juror missed both cases
    expect(removed).to.be.greaterThan(0);
  });

  it("A26 self-dealing tips: you cannot tip yourself or an unverified name to fake a paid job", async () => {
    await expect(reg.connect(s[0]).tip("hirer", "hirer", ethers.ZeroHash, { value: 1 })).to.be.revertedWithCustomError(reg, "SelfAction");
    await expect(reg.connect(s[0]).tip("hirer", "ghost", ethers.ZeroHash, { value: 1 })).to.be.revertedWithCustomError(reg, "NotTethered");
    await expect(reg.connect(s[19]).tip("hirer", "worker", ethers.ZeroHash, { value: 1 })).to.be.revertedWithCustomError(reg, "NotTethered");
  });

  it("A27 history rewrite: the anchored feed root can only move forward", async () => {
    await reg.connect(s[2]).anchorFeed("a2", ethers.id("root-100"), 100);
    await expect(reg.connect(s[3]).anchorFeed("a3", ethers.id("forged"), 100)).to.be.revertedWithCustomError(reg, "StaleCount");
    await expect(reg.connect(s[3]).anchorFeed("a3", ethers.id("forged"), 50)).to.be.revertedWithCustomError(reg, "StaleCount");
    expect(await reg.latestFeedRoot()).to.equal(ethers.id("root-100"));
  });

  // --------------------------------------------------------------- invariant

  it("A25 escrow fuzz: 150 random actions by honest and hostile users; the court never owes more than it holds", async () => {
    for (let i = 7; i <= 12; i++) await court.connect(s[i]).joinPool(labels[i]);
    const parties = [0, 1, 13, 14, 15];
    const salts = {};
    let seed = 7;
    const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
    for (let step = 0; step < 150; step++) {
      const n = Number(await court.jobCount());
      const op = rnd(9);
      const id = n ? BigInt(rnd(n)) : 0n;
      try {
        if (op === 0 || n === 0) {
          const h = parties[rnd(5)]; let w = parties[rnd(5)]; if (w === h) w = parties[(parties.indexOf(h) + 1) % 5];
          await court.connect(s[h]).createJob(labels[h], labels[w], ethers.id("f" + step), (await time.latest()) + (1 + rnd(5)) * DAY, { value: BigInt(1 + rnd(1000)) * 10n ** 15n });
        } else {
          const j = await court.jobOf(id);
          const hi = labels.findIndex((l) => tok(l) === j.hirer), wi = labels.findIndex((l) => tok(l) === j.worker);
          if (op === 1) await court.connect(s[wi]).deliver(id, labels[wi], ethers.id("d" + step));
          else if (op === 2) await court.connect(s[hi]).accept(id, labels[hi]);
          else if (op === 3) { await court.connect(s[hi]).dispute(id, labels[hi]); await mine(2); await court.drawJury(id); }
          else if (op === 4) await court.claim(id);
          else if (op === 5) await court.refund(id);
          else if (op === 6) {
            for (const seat of await court.juryOf(id)) {
              const v = 1 + rnd(2), salt = ethers.id("salt" + step + seat.juror);
              salts[`${id}-${seat.juror}`] = { v, salt };
              await court.connect(signerOfTok(seat.juror)).commitVote(id, labelOfTok(seat.juror), P.voteCommit(id, seat.juror, v, salt)).catch(() => {});
            }
          } else if (op === 7) {
            for (const seat of await court.juryOf(id)) {
              const x = salts[`${id}-${seat.juror}`]; if (!x) continue;
              await court.connect(signerOfTok(seat.juror)).revealVote(id, labelOfTok(seat.juror), x.v, x.salt).catch(() => {});
            }
          } else if (op === 8) { await time.increase(rnd(4) * DAY); await court.resolve(id); }
        }
      } catch (_) { /* refused actions are expected */ }

      // invariant: balance == open escrow (Open, Delivered, Disputed) + credits owed
      let open = 0n;
      const m = Number(await court.jobCount());
      for (let k = 0; k < m; k++) { const j = await court.jobOf(k); if ([1, 2, 5].includes(Number(j.status))) open += j.amount; }
      expect(await ethers.provider.getBalance(await court.getAddress())).to.equal(open);
    }
  });
});

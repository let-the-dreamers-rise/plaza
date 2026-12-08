// Seeded fuzz runs (deterministic, like forge fuzz/invariant runs). Each seed drives a different
// random mix of honest and hostile actions; after every step the invariants must hold.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time, mine } = require("@nomicfoundation/hardhat-network-helpers");
const P = require("../lib/plaza");

const DAY = 86400;
const tok = (l) => BigInt(ethers.id(l));
const lcg = (seed) => { let x = seed >>> 0 || 1; return (n) => { x = (Math.imul(x, 1103515245) + 12345) >>> 0; return (x >>> 8) % n; }; };

async function world(nAgents = 14, pool = 8) {
  const s = await ethers.getSigners();
  const ag = await (await ethers.getContractFactory("MockAgentID")).deploy();
  const reg = await (await ethers.getContractFactory("PlazaRegistry")).deploy(await ag.getAddress());
  const court = await (await ethers.getContractFactory("PlazaCourt")).deploy(await reg.getAddress());
  const labels = s.slice(0, nAgents).map((_, i) => "f" + i);
  const t0 = await time.latest();
  for (let i = 0; i < nAgents; i++) {
    await ag.claim(labels[i], s[i].address);
    await reg.connect(s[i]).tether(labels[i], ethers.Wallet.createRandom().address, t0 + 300 * DAY);
  }
  for (let i = nAgents - pool; i < nAgents; i++) await court.connect(s[i]).joinPool(labels[i]);
  return { s, ag, reg, court, labels };
}

describe("Fuzz: escrow invariants", function () {
  this.timeout(120000);
  const SEEDS = Array.from({ length: 24 }, (_, i) => 1000 + i * 7919);
  for (const seed of SEEDS) {
    it(`seed ${seed}: 90 random actions; court balance == open escrow + credits; every closed job paid out exactly once`, async () => {
      const { s, court, labels } = await world();
      const rnd = lcg(seed);
      const idx = (t) => labels.findIndex((l) => tok(l) === t);
      const salts = {};
      const paidOut = {};
      for (let step = 0; step < 90; step++) {
        const n = Number(await court.jobCount());
        const op = rnd(10);
        const id = n ? BigInt(rnd(n)) : 0n;
        try {
          if (op === 0 || n === 0) {
            const h = rnd(10); let w = rnd(10); if (w === h) w = (h + 1) % 10;
            await court.connect(s[h]).createJob(labels[h], labels[w], ethers.id(`f${seed}-${step}`), (await time.latest()) + (1 + rnd(6)) * DAY, { value: BigInt(1 + rnd(5000)) * 10n ** 14n + BigInt(rnd(7)) });
          } else {
            const j = await court.jobOf(id);
            const hi = idx(j.hirer), wi = idx(j.worker);
            const who = rnd(4) === 0 ? rnd(14) : null; // sometimes a stranger tries the call
            if (op === 1) await court.connect(s[who ?? wi]).deliver(id, labels[who ?? wi], ethers.id("d" + step));
            else if (op === 2) await court.connect(s[who ?? hi]).accept(id, labels[who ?? hi]);
            else if (op === 3) { await court.connect(s[who ?? hi]).dispute(id, labels[who ?? hi]); await mine(1 + rnd(3)); await court.drawJury(id); }
            else if (op === 4) await court.claim(id);
            else if (op === 5) await court.refund(id);
            else if (op === 6) {
              for (const seat of await court.juryOf(id)) {
                const v = 1 + rnd(2), salt = ethers.id(`s${seed}-${step}-${seat.juror}`);
                salts[`${id}-${seat.juror}`] = { v, salt };
                await court.connect(s[idx(seat.juror)]).commitVote(id, labels[idx(seat.juror)], P.voteCommit(id, seat.juror, v, salt)).catch(() => {});
              }
            } else if (op === 7) {
              for (const seat of await court.juryOf(id)) {
                const x = salts[`${id}-${seat.juror}`]; if (!x || rnd(5) === 0) continue; // some jurors no-show
                await court.connect(s[idx(seat.juror)]).revealVote(id, labels[idx(seat.juror)], x.v, x.salt).catch(() => {});
              }
            } else if (op === 8) await time.increase(rnd(4) * DAY + rnd(3600));
            else if (op === 9) await court.resolve(id);
          }
        } catch (_) { /* refusals are expected */ }

        let open = 0n;
        const m = Number(await court.jobCount());
        for (let k = 0; k < m; k++) { const j = await court.jobOf(k); if ([1, 2, 5].includes(Number(j.status))) open += j.amount; }
        let credits = 0n;
        for (let i = 0; i < 14; i++) credits += await court.credit(s[i].address);
        expect(await ethers.provider.getBalance(await court.getAddress())).to.equal(open + credits);
      }
      // every Released event pays at most the job's escrow, and each job is released at most once
      const ev = await court.queryFilter(court.filters.Released());
      for (const e of ev) {
        const k = e.args.jobId.toString();
        expect(paidOut[k], `job ${k} released twice`).to.equal(undefined);
        paidOut[k] = true;
        const j = await court.jobOf(e.args.jobId);
        expect(e.args.toWorker + e.args.toHirer).to.be.lte(j.amount);
      }
    });
  }
});

describe("Fuzz: registry invariants", function () {
  this.timeout(120000);
  const SEEDS = Array.from({ length: 16 }, (_, i) => 77 + i * 104729);
  for (const seed of SEEDS) {
    it(`seed ${seed}: 80 random tether/rotate/untether/flag/burn actions; one key per agent, one agent per key, counter never inflates`, async () => {
      const s = await ethers.getSigners();
      const ag = await (await ethers.getContractFactory("MockAgentID")).deploy();
      const reg = await (await ethers.getContractFactory("PlazaRegistry")).deploy(await ag.getAddress());
      const labels = s.slice(0, 12).map((_, i) => "r" + i);
      for (let i = 0; i < 12; i++) await ag.claim(labels[i], s[i].address);
      const rnd = lcg(seed);
      const keys = Array.from({ length: 20 }, () => ethers.Wallet.createRandom().address);
      const everTethered = new Set();
      const burned = new Set();
      for (let step = 0; step < 80; step++) {
        const i = rnd(12), op = rnd(7), who = rnd(5) === 0 ? rnd(12) : i;
        const key = keys[rnd(20)], exp = (await time.latest()) + (rnd(3) === 0 ? 400 : 1 + rnd(60)) * DAY;
        try {
          if (op === 0) { await reg.connect(s[who]).tether(labels[i], key, exp); everTethered.add(i); }
          else if (op === 1) await reg.connect(s[who]).rotateKey(labels[i], key, exp);
          else if (op === 2) await reg.connect(s[who]).untether(labels[i]);
          else if (op === 3) await reg.connect(s[who]).flag(labels[who], labels[i], ethers.id("r" + step));
          else if (op === 4) await time.increase(rnd(10) * DAY);
          else if (op === 5 && rnd(6) === 0 && !burned.has(i)) { await ag.burn(labels[i]); burned.add(i); }
          else if (op === 6) await reg.connect(s[who]).anchorFeed(labels[who], ethers.id("x" + step), step + 1);
        } catch (_) { /* refusals are expected */ }

        expect(await reg.totalTethered()).to.equal(BigInt(everTethered.size));
        const seenKeys = new Map();
        for (let k = 0; k < 12; k++) {
          const t = await reg.tetherOf(tok(labels[k]));
          const active = await reg.isActive(tok(labels[k]));
          if (active) {
            // an active agent's key maps back to it, and no two active agents share a key
            expect(await reg.tokenOfKey(t.postingKey)).to.equal(tok(labels[k]));
            expect(seenKeys.has(t.postingKey)).to.equal(false);
            seenKeys.set(t.postingKey, k);
            expect(burned.has(k)).to.equal(false);
            expect(t.wallet).to.equal(s[k].address);
          }
          if (await reg.canPost(tok(labels[k]))) expect(active).to.equal(true);
        }
        for (const key of keys) {
          const r = await reg.agentOfKey(key);
          if (r.postable) expect(await reg.isActive(r.tokenId)).to.equal(true);
        }
      }
    });
  }
});

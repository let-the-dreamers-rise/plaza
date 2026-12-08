// Exhaustive state-machine test for PlazaCourt. For every escrow state × every entry point ×
// every kind of caller, the call must succeed exactly when the written spec below says so,
// and the court must stay solvent afterwards. The spec is written independently of the
// contract code, so a wrong guard anywhere shows up as a failing cell.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time, mine, loadFixture } = require("@nomicfoundation/hardhat-network-helpers");
const P = require("../lib/plaza");

const DAY = 86400;
const W = 1;
const AMT = ethers.parseEther("1");
const tok = (l) => BigInt(ethers.id(l));
const SALT = ethers.id("matrix-salt");

async function base() {
  const s = await ethers.getSigners();
  const ag = await (await ethers.getContractFactory("MockAgentID")).deploy();
  const reg = await (await ethers.getContractFactory("PlazaRegistry")).deploy(await ag.getAddress());
  const court = await (await ethers.getContractFactory("PlazaCourt")).deploy(await reg.getAddress());
  const labels = ["hirer", "worker", "a2", "a3", "a4", "a5", "a6", "stranger"];
  const t0 = await time.latest();
  for (let i = 0; i < labels.length; i++) {
    await ag.claim(labels[i], s[i].address);
    await reg.connect(s[i]).tether(labels[i], ethers.Wallet.createRandom().address, t0 + 300 * DAY);
  }
  for (let i = 2; i <= 6; i++) await court.connect(s[i]).joinPool(labels[i]);
  await court.connect(s[0]).createJob("hirer", "worker", ethers.id("job"), t0 + 7 * DAY, { value: AMT });
  return { s, reg, court, labels };
}
const deliver = async (w) => { await w.court.connect(w.s[1]).deliver(0, "worker", ethers.id("work")); return w; };
const dispute = async (w) => { await deliver(w); await w.court.connect(w.s[0]).dispute(0, "hirer"); await mine(2); return w; };
const drawn = async (w) => { await dispute(w); await w.court.drawJury(0); return w; };
const seat0 = async (w) => (await w.court.juryOf(0))[0].juror;
const sig = (w, t) => w.s[w.labels.findIndex((l) => tok(l) === t)];
const lab = (w, t) => w.labels.find((l) => tok(l) === t);
const commit0 = async (w) => { const j = await seat0(w); await w.court.connect(sig(w, j)).commitVote(0, lab(w, j), P.voteCommit(0n, j, W, SALT)); return w; };

// Each state is a fixture (built once, then restored from a snapshot for every cell).
const STATES = {
  escrowed: async () => base(),
  escrowedLate: async () => { const w = await base(); await time.increase(8 * DAY); return w; },
  delivered: async () => deliver(await base()),
  deliveredLate: async () => { const w = await deliver(await base()); await time.increase(3 * DAY + 1); return w; },
  disputedUndrawn: async () => dispute(await base()),
  disputedStale: async () => { const w = await dispute(await base()); await time.increase(3 * DAY + 1); return w; },
  commitPhase: async () => drawn(await base()),
  revealPhase: async () => { const w = await commit0(await drawn(await base())); await time.increase(DAY + 1); return w; },
  votingOver: async () => {
    const w = await commit0(await drawn(await base())); await time.increase(DAY + 1);
    const j = await seat0(w); await w.court.connect(sig(w, j)).revealVote(0, lab(w, j), W, SALT);
    await time.increase(DAY + 1); return w;
  },
  paid: async () => { const w = await deliver(await base()); await w.court.connect(w.s[0]).accept(0, "hirer"); return w; },
  refunded: async () => { const w = await base(); await time.increase(8 * DAY); await w.court.refund(0); return w; },
  resolved: async () => { const w = await STATES.votingOver(); await w.court.resolve(0); return w; },
};

// The spec: which (state, call, caller) cells must succeed. Everything else must revert.
const SPEC = {
  deliver: { escrowed: ["worker"] },
  accept: { delivered: ["hirer"], deliveredLate: ["hirer"] },
  claim: { deliveredLate: "anyone" },
  refund: { escrowedLate: "anyone" },
  dispute: { delivered: ["hirer"] },
  drawJury: { disputedUndrawn: "anyone", disputedStale: "anyone" },
  resolve: { disputedStale: "anyone", votingOver: "anyone" },
  commitVote: { commitPhase: ["juror"] },
  revealVote: { revealPhase: ["juror"] },
};
const CALLERS = ["hirer", "worker", "juror", "stranger", "outsider"];

async function callerOf(w, who) {
  const jury = await w.court.juryOf(0);
  if (who === "hirer") return { signer: w.s[0], label: "hirer" };
  if (who === "worker") return { signer: w.s[1], label: "worker" };
  if (who === "juror") {
    if (jury.length) return { signer: sig(w, jury[0].juror), label: lab(w, jury[0].juror), tok: jury[0].juror };
    return { signer: w.s[2], label: "a2", tok: tok("a2") };
  }
  if (who === "stranger") return { signer: w.s[7], label: "stranger", tok: tok("stranger") };
  return { signer: w.s[19], label: null, tok: null }; // no Agent ID at all
}

async function invoke(w, fn, who) {
  const c = await callerOf(w, who);
  const court = w.court.connect(c.signer);
  const jury = await w.court.juryOf(0);
  // an outsider impersonates whoever the call is meant for
  const as = (role) => c.label ?? (role === "juror" ? (jury.length ? lab(w, jury[0].juror) : "a2") : role);
  const jt = c.tok ?? (jury.length ? jury[0].juror : tok("a2"));
  switch (fn) {
    case "deliver": return court.deliver(0, as("worker"), ethers.id("work2"));
    case "accept": return court.accept(0, as("hirer"));
    case "claim": return court.claim(0);
    case "refund": return court.refund(0);
    case "dispute": return court.dispute(0, as("hirer"));
    case "drawJury": return court.drawJury(0);
    case "resolve": return court.resolve(0);
    case "commitVote": return court.commitVote(0, as("juror"), P.voteCommit(0n, jt, W, ethers.id("fresh")));
    case "revealVote": return court.revealVote(0, as("juror"), W, SALT);
    default: throw new Error(fn);
  }
}

async function solvent(w) {
  const j = await w.court.jobOf(0);
  const open = [1, 2, 5].includes(Number(j.status)) ? j.amount : 0n;
  let credits = 0n;
  for (let i = 0; i < 8; i++) credits += await w.court.credit(w.s[i].address);
  expect(await ethers.provider.getBalance(await w.court.getAddress())).to.equal(open + credits);
}

describe("State machine: every state × call × caller", function () {
  for (const [state, fixture] of Object.entries(STATES)) {
    describe(state, () => {
      for (const fn of Object.keys(SPEC)) {
        for (const who of CALLERS) {
          const rule = SPEC[fn][state];
          const ok = rule === "anyone" || (Array.isArray(rule) && rule.includes(who));
          it(`${fn} by ${who} ${ok ? "succeeds" : "is refused"}`, async () => {
            const w = await loadFixture(fixture);
            const before = await w.court.jobOf(0);
            if (ok) {
              await (await invoke(w, fn, who)).wait();
            } else {
              await expect(invoke(w, fn, who)).to.be.reverted;
              const after = await w.court.jobOf(0);
              expect(after.status).to.equal(before.status);
            }
            await solvent(w);
          });
        }
      }
    });
  }
});

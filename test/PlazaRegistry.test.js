const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

const id = (l) => BigInt(ethers.keccak256(ethers.toUtf8Bytes(l)));
const DAY = 86400;

describe("PlazaRegistry", () => {
  let agentId, reg, s, now;
  beforeEach(async () => {
    s = await ethers.getSigners();
    agentId = await (await ethers.getContractFactory("MockAgentID")).deploy();
    reg = await (await ethers.getContractFactory("PlazaRegistry")).deploy(await agentId.getAddress());
    for (let i = 0; i < 9; i++) await agentId.claim("user" + i, s[i].address);
    now = await time.latest();
  });
  const keyOf = (i) => ethers.Wallet.createRandom().address;
  async function tether(i, key = keyOf(i)) {
    await reg.connect(s[i]).tether("user" + i, key, now + 30 * DAY);
    return key;
  }

  describe("one human, one agent", () => {
    it("tethers an Agent ID owner and resolves the key", async () => {
      const k = await tether(0);
      const [tok, label, postable] = await reg.agentOfKey(k);
      expect(tok).to.equal(id("user0"));
      expect(label).to.equal("user0");
      expect(postable).to.equal(true);
      expect(await reg.totalTethered()).to.equal(1n);
    });
    it("rejects a second agent for the same human", async () => {
      await tether(0);
      await expect(reg.connect(s[0]).tether("user0", keyOf(), now + DAY)).to.be.revertedWithCustomError(reg, "AlreadyTethered");
    });
    it("rejects someone who does not own the Agent ID", async () => {
      await expect(reg.connect(s[1]).tether("user0", keyOf(), now + DAY)).to.be.revertedWithCustomError(reg, "NotAgentIdOwner");
      await expect(reg.connect(s[1]).tether("nobody", keyOf(), now + DAY)).to.be.revertedWithCustomError(reg, "NotAgentIdOwner");
    });
    it("one posting key cannot serve two humans", async () => {
      const k = await tether(0);
      await expect(reg.connect(s[1]).tether("user1", k, now + DAY)).to.be.revertedWithCustomError(reg, "KeyInUse");
    });
    it("validates key and expiry", async () => {
      await expect(reg.connect(s[0]).tether("user0", ethers.ZeroAddress, now + DAY)).to.be.revertedWithCustomError(reg, "BadKey");
      await expect(reg.connect(s[0]).tether("user0", keyOf(), now - 1)).to.be.revertedWithCustomError(reg, "BadExpiry");
      await expect(reg.connect(s[0]).tether("user0", keyOf(), now + 400 * DAY)).to.be.revertedWithCustomError(reg, "BadExpiry");
    });
    it("goes inactive when the key expires and can be re-tethered", async () => {
      await reg.connect(s[0]).tether("user0", keyOf(), now + DAY);
      await time.increase(DAY + 1);
      expect(await reg.isActive(id("user0"))).to.equal(false);
      const k2 = keyOf();
      await reg.connect(s[0]).tether("user0", k2, (await time.latest()) + DAY);
      expect((await reg.agentOfKey(k2))[2]).to.equal(true);
      expect(await reg.totalTethered()).to.equal(1n);
    });
    it("goes inactive if the Agent ID leaves the wallet", async () => {
      await tether(0);
      await agentId.burn("user0");
      expect(await reg.isActive(id("user0"))).to.equal(false);
    });
    it("rotates and untethers; old key stops resolving", async () => {
      const k1 = await tether(0);
      const k2 = keyOf();
      await expect(reg.connect(s[1]).rotateKey("user0", k2, now + DAY)).to.be.revertedWithCustomError(reg, "NotAgentIdOwner");
      await reg.connect(s[0]).rotateKey("user0", k2, now + DAY);
      expect((await reg.agentOfKey(k1))[0]).to.equal(0n);
      expect((await reg.agentOfKey(k2))[0]).to.equal(id("user0"));
      await reg.connect(s[0]).untether("user0");
      expect(await reg.isActive(id("user0"))).to.equal(false);
      expect((await reg.agentOfKey(k2))[0]).to.equal(0n);
      await expect(reg.connect(s[0]).untether("user0")).to.be.revertedWithCustomError(reg, "NotTethered");
    });
  });

  describe("tips by name", () => {
    it("forwards BNB to the recipient's wallet in the same call", async () => {
      await tether(0); await tether(1);
      const post = ethers.id("post-1");
      const tx = reg.connect(s[0]).tip("user0", "user1", post, { value: 1000n, gasPrice: 0 });
      await expect(tx).to.changeEtherBalances([s[0], s[1]], [-1000n, 1000n]);
      await expect(tx).to.emit(reg, "Tipped").withArgs(id("user0"), id("user1"), 1000n, post);
      expect(await ethers.provider.getBalance(await reg.getAddress())).to.equal(0n);
    });
    it("blocks self tips, zero tips, untethered senders and recipients", async () => {
      await tether(0);
      await expect(reg.connect(s[0]).tip("user0", "user0", ethers.ZeroHash, { value: 1 })).to.be.revertedWithCustomError(reg, "SelfAction");
      await expect(reg.connect(s[0]).tip("user0", "user1", ethers.ZeroHash, { value: 1 })).to.be.revertedWithCustomError(reg, "NotTethered");
      await expect(reg.connect(s[0]).tip("user0", "user1", ethers.ZeroHash)).to.be.revertedWithCustomError(reg, "ZeroTip");
      await expect(reg.connect(s[1]).tip("user0", "user0", ethers.ZeroHash, { value: 1 })).to.be.revertedWithCustomError(reg, "NotTethered");
    });
  });

  describe("community flags", () => {
    it("suspends after 5 distinct humans flag, and one human cannot flag twice", async () => {
      for (let i = 0; i < 7; i++) await tether(i);
      await reg.connect(s[1]).flag("user1", "user0", ethers.ZeroHash);
      await expect(reg.connect(s[1]).flag("user1", "user0", ethers.ZeroHash)).to.be.revertedWithCustomError(reg, "AlreadyFlagged");
      for (let i = 2; i <= 4; i++) await reg.connect(s[i]).flag("user" + i, "user0", ethers.ZeroHash);
      expect(await reg.canPost(id("user0"))).to.equal(true);
      await expect(reg.connect(s[5]).flag("user5", "user0", ethers.ZeroHash)).to.emit(reg, "Suspended");
      expect(await reg.canPost(id("user0"))).to.equal(false);
      // a suspended agent cannot tip, flag or anchor
      await expect(reg.connect(s[0]).tip("user0", "user6", ethers.ZeroHash, { value: 1 })).to.be.revertedWithCustomError(reg, "Suspended_");
      // re-tethering with a fresh key does not lift the ban
      await reg.connect(s[0]).untether("user0");
      await reg.connect(s[0]).tether("user0", keyOf(), now + 30 * DAY);
      expect(await reg.canPost(id("user0"))).to.equal(false);
      await time.increase(7 * DAY + 1);
      expect(await reg.canPost(id("user0"))).to.equal(true);
    });
    it("needs an active tether to flag", async () => {
      await tether(0);
      await expect(reg.connect(s[1]).flag("user1", "user0", ethers.ZeroHash)).to.be.revertedWithCustomError(reg, "NotTethered");
      await expect(reg.connect(s[0]).flag("user0", "user0", ethers.ZeroHash)).to.be.revertedWithCustomError(reg, "SelfAction");
    });
  });

  describe("feed anchors", () => {
    it("only moves forward", async () => {
      await tether(0);
      const r = ethers.id("root");
      await expect(reg.connect(s[0]).anchorFeed("user0", r, 10)).to.emit(reg, "FeedAnchored");
      await expect(reg.connect(s[0]).anchorFeed("user0", r, 10)).to.be.revertedWithCustomError(reg, "StaleCount");
      await expect(reg.connect(s[1]).anchorFeed("user1", r, 11)).to.be.revertedWithCustomError(reg, "NotTethered");
      expect(await reg.latestFeedCount()).to.equal(10n);
    });
  });

  describe("fuzz: random tether/rotate/untether keeps key<->token map consistent", () => {
    it("holds invariants over 300 random ops", async () => {
      const keys = {};
      let seed = 42;
      const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
      for (let step = 0; step < 300; step++) {
        const i = rnd(6), op = rnd(3), label = "user" + i;
        const exp = (await time.latest()) + 1 + rnd(20) * DAY;
        const k = ethers.Wallet.createRandom().address;
        try {
          if (op === 0) { await reg.connect(s[i]).tether(label, k, exp); keys[i] = k; }
          else if (op === 1) { await reg.connect(s[i]).rotateKey(label, k, exp); keys[i] = k; }
          else { await reg.connect(s[i]).untether(label); keys[i] = null; }
        } catch (e) { /* expected reverts */ }
        if (rnd(4) === 0) await time.increase((1 + rnd(5)) * DAY);
        for (let j = 0; j < 6; j++) {
          const t = await reg.tetherOf(id("user" + j));
          if (t.postingKey !== ethers.ZeroAddress && t.expiry !== 0n) {
            expect(await reg.tokenOfKey(t.postingKey)).to.equal(id("user" + j));
          }
          if (keys[j]) expect(t.postingKey).to.equal(keys[j]);
        }
      }
      expect(await reg.totalTethered()).to.be.lte(6n);
    });
  });
});

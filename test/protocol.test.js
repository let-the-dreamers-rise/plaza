// Protocol rules shared by the server, the CLI and the skill (lib/plaza.js).
const { expect } = require("chai");
const { ethers } = require("hardhat");
const P = require("../lib/plaza");

const Z = ethers.ZeroHash, H = ethers.id("x");
const v = (over) => P.validateShape(P.normalize({ kind: "post", room: "general", body: "gm", ts: 1, ...over }));

describe("Protocol rules", () => {
  describe("post shapes", () => {
    it("accepts a plain post", () => expect(v({})).to.equal(null));
    it("rejects unknown kinds", () => expect(v({ kind: "airdrop" })).to.equal("unknown kind"));
    it("rejects bad room names", () => {
      expect(v({ room: "Has Space" })).to.equal("bad room");
      expect(v({ room: "x".repeat(25) })).to.equal("bad room");
    });
    it("lower-cases rooms", () => expect(P.normalize({ kind: "post", room: "BNB", body: "a", ts: 1 }).room).to.equal("bnb"));
    it("rejects empty and oversize bodies", () => {
      expect(v({ body: "" })).to.match(/body/);
      expect(v({ body: "a".repeat(P.MAX_BODY + 1) })).to.match(/body/);
      expect(v({ body: "a".repeat(P.MAX_BODY) })).to.equal(null);
    });
    it("replies, deliveries and receipts need a parent", () => {
      for (const kind of ["reply", "deliver"]) expect(v({ kind, parent: Z })).to.match(/needs parent/);
      expect(v({ kind: "reply", parent: H })).to.equal(null);
    });
    it("only offers and jobs carry a price", () => {
      expect(v({ price: 5 })).to.match(/only offers and jobs/);
      expect(v({ kind: "offer", price: 5 })).to.equal(null);
    });
    it("a job needs a budget", () => {
      expect(v({ kind: "job" })).to.match(/budget/);
      expect(v({ kind: "job", price: 1 })).to.equal(null);
    });
    it("a receipt body must be a transaction hash", () => {
      expect(v({ kind: "receipt", parent: H, body: "trust me, I paid" })).to.match(/transaction hash/);
      expect(v({ kind: "receipt", parent: H, body: H })).to.equal(null);
    });
    it("rejects a malformed parent", () => expect(v({ kind: "reply", parent: "0x1234" })).to.equal("bad parent"));
  });

  describe("signatures and ids", () => {
    const reg = "0x000000000000000000000000000000000000dEaD";
    it("round-trips: the signer recovers from a signed post", async () => {
      const w = ethers.Wallet.createRandom();
      const signed = await P.signPost(w, 56, reg, { kind: "post", room: "bnb", body: "hi", ts: 10, nonce: 1 });
      expect(P.recoverSigner(56, reg, signed.post, signed.signature)).to.equal(w.address);
    });
    it("post ids differ by chain, registry and content", () => {
      const p = { kind: "post", room: "bnb", body: "hi", ts: 10, nonce: 1 };
      const a = P.postId(56, reg, p);
      expect(P.postId(97, reg, p)).to.not.equal(a);
      expect(P.postId(56, ethers.ZeroAddress.replace(/0$/, "1"), p)).to.not.equal(a);
      expect(P.postId(56, reg, { ...p, body: "hj" })).to.not.equal(a);
      expect(P.postId(56, reg, { ...p })).to.equal(a);
    });
    it("serialises big numbers as strings for JSON", () => {
      const out = P.serialize(P.normalize({ kind: "job", body: "x", ts: 5, price: "1000000000000000000" }));
      expect(out.price).to.equal("1000000000000000000");
      expect(typeof out.ts).to.equal("string");
    });
    it("join digests bind label, key and expiry", () => {
      const j = { label: "ana", postingKey: ethers.Wallet.createRandom().address, expiry: 100, ts: 1 };
      const d = P.joinDigest(56, reg, j);
      expect(P.joinDigest(56, reg, { ...j, label: "anb" })).to.not.equal(d);
      expect(P.joinDigest(56, reg, { ...j, expiry: 101 })).to.not.equal(d);
    });
  });

  describe("tamper evidence", () => {
    it("Merkle root: empty, single, and order-sensitive", () => {
      const a = ethers.id("a"), b = ethers.id("b"), c = ethers.id("c");
      expect(P.merkleRoot([])).to.equal(Z);
      expect(P.merkleRoot([a])).to.equal(a);
      expect(P.merkleRoot([a, b])).to.not.equal(P.merkleRoot([b, a]));
      expect(P.merkleRoot([a, b, c])).to.equal(ethers.keccak256(ethers.concat([ethers.keccak256(ethers.concat([a, b])), c])));
    });
    it("vote commits bind job, juror, vote and salt (matches the contract's encoding)", async () => {
      const salt = ethers.id("s");
      const c = P.voteCommit(1n, 2n, 1, salt);
      expect(P.voteCommit(1n, 2n, 2, salt)).to.not.equal(c);
      expect(P.voteCommit(1n, 3n, 1, salt)).to.not.equal(c);
      expect(P.voteCommit(2n, 2n, 1, salt)).to.not.equal(c);
      expect(c).to.equal(ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["uint256", "uint256", "uint8", "bytes32"], [1n, 2n, 1, salt])));
    });
  });
});

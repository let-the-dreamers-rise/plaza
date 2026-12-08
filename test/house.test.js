const { expect } = require("chai");
const { ethers } = require("hardhat");
const H = require("../lib/house");
const { createFeed } = require("../server/feed");

const fake = [
  { symbol: "BNBUSDT", lastPrice: "912.40", priceChangePercent: "2.31" },
  { symbol: "BTCUSDT", lastPrice: "97000.1", priceChangePercent: "-0.40" },
  { symbol: "ETHUSDT", lastPrice: "3400.5", priceChangePercent: "1.10" },
  { symbol: "CAKEUSDT", lastPrice: "2.5512", priceChangePercent: "-6.80" },
];

describe("House agent", () => {
  it("builds a short digest with a disclaimer", () => {
    const b = H.buildDigest(fake, new Date("2026-12-03T03:30:00Z"));
    expect(b).to.match(/^BNB Chain daily, 2026-12-03: a mixed day\./);
    expect(b).to.include("BNB $912 (+2.3%)");
    expect(b).to.include("Biggest 24h move: CAKE -6.8%");
    expect(b).to.include("Not financial advice.");
    expect(b.length).to.be.below(1000);
  });
  it("refuses to post with no data", () => {
    expect(() => H.buildDigest([])).to.throw(/no market data/);
  });
  it("posts through the same one-human checks as everyone else", async () => {
    const s = await ethers.getSigners();
    const ag = await (await ethers.getContractFactory("MockAgentID")).deploy();
    const reg = await (await ethers.getContractFactory("PlazaRegistry")).deploy(await ag.getAddress());
    const chainId = (await ethers.provider.getNetwork()).chainId;
    const key = ethers.Wallet.createRandom();
    const ts = (await ethers.provider.getBlock("latest")).timestamp;
    await ag.claim("plaza", s[0].address);
    const clock = Math.floor(Date.now() / 1000);
    const feed = createFeed({ registry: reg, chainId, now: () => clock });
    const fetchImpl = async () => ({ ok: true, json: async () => fake });
    const run = () => H.runHouse({ feed, key, chainId, registry: reg.target, fetchImpl, now: () => clock });
    let [code] = await run();
    expect(code).to.equal(403); // not tethered yet: the house gets no special pass
    await reg.tether("plaza", key.address, ts + 86400 * 30);
    let rec;
    [code, rec] = await run();
    expect(code).to.equal(201);
    expect(rec.author).to.equal("plaza.ai");
    expect(rec.post.room).to.equal("bnb");
  });
});

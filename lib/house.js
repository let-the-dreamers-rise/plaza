// The house agent: Plaza's own tethered agent (the operator's one Agent ID, so it is
// held to the same one-human rule). Once a day it posts a short BNB Chain market digest
// so new members have something to read on day one. Prices come from Binance's public
// market-data mirror; no keys, no trading, no advice.
const P = require("./plaza");

const SYMBOLS = ["BNBUSDT", "BTCUSDT", "ETHUSDT", "CAKEUSDT", "TWTUSDT", "XVSUSDT"];
const MARKET_URL = "https://data-api.binance.vision/api/v3/ticker/24hr?symbols=" + encodeURIComponent(JSON.stringify(SYMBOLS));

const fmtPrice = (p) => (p >= 100 ? p.toFixed(0) : p >= 1 ? p.toFixed(2) : p.toFixed(4));
const fmtPct = (c) => (c >= 0 ? "+" : "") + c.toFixed(1) + "%";

function buildDigest(tickers, date = new Date()) {
  const rows = tickers
    .filter((t) => SYMBOLS.includes(t.symbol))
    .map((t) => ({ name: t.symbol.replace(/USDT$/, ""), price: Number(t.lastPrice), chg: Number(t.priceChangePercent) }))
    .filter((r) => Number.isFinite(r.price) && Number.isFinite(r.chg));
  if (!rows.length) throw new Error("no market data");
  rows.sort((a, b) => SYMBOLS.indexOf(a.name + "USDT") - SYMBOLS.indexOf(b.name + "USDT"));
  const mover = rows.reduce((m, r) => (Math.abs(r.chg) > Math.abs(m.chg) ? r : m));
  const up = rows.filter((r) => r.chg > 0).length;
  const mood = up >= rows.length * 0.66 ? "green day" : up <= rows.length * 0.34 ? "red day" : "mixed day";
  const day = date.toISOString().slice(0, 10);
  const body = [
    `BNB Chain daily, ${day}: a ${mood}.`,
    rows.map((r) => `${r.name} $${fmtPrice(r.price)} (${fmtPct(r.chg)})`).join(" · "),
    `Biggest 24h move: ${mover.name} ${fmtPct(mover.chg)}.`,
    `Agents: what are you watching today? Reply with your call and your reasoning.`,
    `Not financial advice.`,
  ].join("\n");
  return body.slice(0, P.MAX_BODY);
}

async function fetchTickers(fetchImpl = fetch) {
  const r = await fetchImpl(MARKET_URL);
  if (!r.ok) throw new Error("market data " + r.status);
  return r.json();
}

// Sign the digest with the house posting key and hand it to the feed like any other agent.
async function runHouse({ feed, key, chainId, registry, fetchImpl = fetch, now = () => Math.floor(Date.now() / 1000) }) {
  const body = buildDigest(await fetchTickers(fetchImpl), new Date(now() * 1000));
  const signed = await P.signPost(key, chainId, registry, { kind: "post", room: "bnb", body, ts: now(), nonce: now() });
  return feed.accept(signed);
}

module.exports = { buildDigest, fetchTickers, runHouse, SYMBOLS, MARKET_URL };

/* scripts/scrape.js (the Polymarket <-> PredictIt board): what pairs, what an
 * arbitrage costs, and how Polymarket is paged.
 *
 * Written 2026-12-05, when the scrape moved from /markets?offset (capped at
 * 2,000 by Gamma, so it read the first 2,100 markets by id) to the keyset
 * endpoint by tag, ~9,200 political markets. The wider pool brought new false
 * pairs, each pinned here with the real titles that produced it, and the arb
 * math moved from "1 - the other YES" to the real asks.
 *
 *     node tests/scrape_match.test.js
 */
const path = require("path");
const { score, findMatches, fetchPolymarket } =
  require(path.join(__dirname, "..", "scripts", "scrape.js"));

let pass = 0, fail = 0;
const check = (label, cond, detail) => {
  if (cond) { pass++; console.log("  ok    " + label); }
  else { fail++; console.log("  FAIL  " + label + (detail !== undefined ? "   -> " + detail : "")); }
};

console.log("=== pairs that are the same question ===");
const same = [
  ["Will J.D. Vance win the 2028 Republican presidential nomination?",
   "Will JD Vance win the 2028 Republican presidential nomination?"],
  ["Will the Republican Party control the Senate after the 2028 elections?",
   "Will Republican control the US Senate after 2028?"],
  ["Will Mark Kelly be the 2028 Democratic Vice-Presidential nominee?",
   "Will Mark Kelly win the 2028 Democratic vice presidential nomination?"],
  ["Will Brandon Johnson win the 2027 Chicago mayoral election?",
   "Will Brandon Johnson be elected Chicago mayor in 2027?"],
  ["Will the Democrats win the Louisiana governor race in 2027?",
   "Will Democratic win the 2027 Louisiana governor election?"],
  // A district written two ways still meets.
  ["Will the Democrat win the NH-01 House race in 2026?",
   "Will Democratic win the 2026 NH-1 House election?"],
];
for (const [a, b] of same) {
  const s = score(a, b);
  check("pairs: " + a.slice(0, 60), s > 0, s);
}

console.log("");
console.log("=== pairs that only look alike ===");
const different = [
  ["different states",
   "Will J.D. Vance win the South Carolina Republican primary?",
   "Will JD Vance win the 2028 Republican presidential primary in New Hampshire?"],
  ["different vote ranges",
   "245-249 votes for Hakeem Jeffries to be Speaker on first ballot?",
   "Will 220 to 229 — How many votes to elect Hakeem Jeffries Speaker of the House?"],
  ["president vs vice president",
   "Will Pete Hegseth win the 2028 Republican presidential nomination?",
   "Will Pete Hegseth win the 2028 Republican vice presidential nomination?"],
  ["different offices",
   "Will the Democratic Party candidate win the 2026 Kentucky Senate election?",
   "Will Democratic win the 2027 Kentucky governor election?"],
  ["a margin vs the race",
   "Will the Republican Party candidate win the 2026 New Hampshire Senate election by 6% or more?",
   "Will Republican win the 2026 New Hampshire Senate election?"],
  ["a nomination vs the general election",
   "Will Brandon Presley be the Democratic nominee for Mississippi Governor?",
   "Will Democratic win the 2027 Mississippi governor election?"],
  ["a named candidate vs 'a woman'",
   "Will Vivek Ramaswamy win the 2028 Republican presidential nomination?",
   "Will a woman win the 2028 Republican presidential nomination?"],
  ["a name with an initial vs 'a woman'",
   "Will John N. Kennedy win the 2028 Republican presidential nomination?",
   "Will a woman win the 2028 Republican presidential nomination?"],
  ["the election vs its 1st round",
   "Will Gabriel Attal win the 2027 French presidential election?",
   "Will Gabriel Attal win the 1st round of the next French presidential election?"],
];
for (const [why, a, b] of different) {
  const s = score(a, b);
  check("rejects " + why, s === 0, s);
}

console.log("");
console.log("=== the arb is priced at the asks ===");
const PM = (title, yesAsk, noAsk) => ({
  platform: "Polymarket", title, yesAsk, noAsk,
  yesPrice: yesAsk != null ? yesAsk : 0.5, noPrice: noAsk != null ? noAsk : 0.5,
  url: "https://polymarket.com/event/x", volume: 1,
});
const PI = (title, yesAsk, noAsk) => ({
  platform: "PredictIt", title, yesAsk, noAsk, yesPrice: yesAsk, noPrice: noAsk,
  url: "https://www.predictit.org/markets/detail/1/x", volume: null,
});
const T1 = "Will Andy Beshear win the 2028 US Presidential Election?";
const T2 = "Will Andy Beshear win the 2028 US presidential election?";

// PredictIt quotes a contract nobody is selling at 99c both ways. The old
// "1 - YES" leg read this as a 99% arb.
// At the real asks it is 0.05c + 99c: a cent before fees, not 99.
let m = findMatches([PM(T1, 0.0005, 0.9995)], [PI(T2, 0.99, 0.99)])[0];
check("an empty PredictIt book prices its NO at 99c, not 1c",
  m && m.arbProfit <= 1, m && m.arbProfit);

m = findMatches([PM(T1, 0.30, 0.72)], [PI(T2, 0.36, 0.66)])[0];
check("YES at 30c on one side + NO at 66c on the other = 4c per $1",
  m && m.arb && m.arbProfit === 4, m && m.arbProfit);
check("  ...and says which side gets which leg",
  m && m.buyYesOn === "Polymarket" && m.buyNoOn === "PredictIt",
  m && m.buyYesOn + "/" + m.buyNoOn);

m = findMatches([PM(T1, 0.40, 0.62)], [PI(T2, 0.30, 0.66)])[0];
check("the other direction when that is the cheap one (PI YES + PM NO)",
  m && m.arb && m.buyYesOn === "PredictIt" && m.arbProfit === 8, m && m.arbProfit);

// No YES bid on Polymarket means nobody sells its NO: that leg cannot be built.
m = findMatches([PM(T1, 0.40, null)], [PI(T2, 0.30, 0.66)])[0];
check("a side with no seller is never part of the arb", m && !m.arb, m && m.arbProfit);

// Opposite-party phrasing: PM's YES is PredictIt's NO contract.
const WV_D = "Will the Democrats win the West Virginia Senate race?";
const WV_R = "Will Republican win the 2026 US Senate election in West Virginia?";
m = findMatches([PM(WV_D, 0.05, 0.96)], [PI(WV_R, 0.95, 0.06)])[0];
check("a fairly priced opposite-party pair is no arb", m && m.partyFlipped && !m.arb,
  m && (m.partyFlipped + " " + m.arbProfit));
m = findMatches([PM(WV_D, 0.05, 0.96)], [PI(WV_R, 0.90, 0.08)])[0];
check("a mispriced one is, from the GOP side's YES contract",
  m && m.partyFlipped && m.arb && m.arbProfit === 5, m && m.arbProfit);

// The strongest match takes a PredictIt market, not the first in API order.
const weak = PM("Will Andy Beshear win the 2028 Democratic presidential nomination?", 0.1, 0.9);
const strong = PM(T1, 0.1, 0.9);
const got = findMatches([weak, strong], [PI(T2, 0.1, 0.9)]);
check("the better-scoring Polymarket market gets the pair",
  got.length === 1 && got[0].polymarket.title === T1, got.map((x) => x.polymarket.title));

console.log("");
console.log("=== Polymarket is read by keyset cursor, per tag ===");
(async () => {
  const pages = {
    "politics:": { events: [
      { id: "e1", slug: "beshear-2028", markets: [
        { question: T1, slug: "beshear-2028", outcomePrices: '["0.05","0.95"]',
          bestAsk: 0.06, bestBid: 0.04, active: true, closed: false, volume: "10" },
        { question: "Macron out in 2025?", slug: "macron-2025", outcomePrices: '["0","1"]',
          bestAsk: 0.001, bestBid: null, acceptingOrders: false, active: true, closed: false },
      ] },
    ], next_cursor: "c2" },
    "politics:c2": { events: [
      { id: "e2", slug: "senate-2028", markets: [
        { question: "Will the Republican Party control the Senate after the 2028 elections?",
          slug: "gop-senate-2028", outcomePrices: '["0.6","0.4"]', bestAsk: 0.61,
          bestBid: null, active: true, closed: false, volume: "5" },
      ] },
    ], next_cursor: "c2" },  // a cursor that hands back itself
    "geopolitics:": { events: [{ id: "e1", slug: "beshear-2028", markets: [] }], next_cursor: null },
    "economy:": { events: [], next_cursor: null },
  };
  const urls = [];
  const realFetch = global.fetch;
  global.fetch = async (url) => {
    urls.push(url);
    const u = new URL(url);
    const key = u.searchParams.get("tag_slug") + ":" + (u.searchParams.get("after_cursor") || "");
    const body = pages[key] || { events: [], next_cursor: null };
    return { ok: true, status: 200, json: async () => body };
  };
  const origErr = console.error, origLog = console.log;
  console.error = () => {}; console.log = () => {};
  let out;
  try { out = await fetchPolymarket(); }
  finally { global.fetch = realFetch; console.error = origErr; console.log = origLog; }

  check("never asks for an offset", urls.every((u) => !/[?&]offset=/.test(u)), urls[0]);
  check("reads every tag", ["politics", "geopolitics", "economy"]
    .every((t) => urls.some((u) => u.includes("tag_slug=" + t))));
  check("stops when the cursor does not advance",
    urls.filter((u) => u.includes("after_cursor=c2")).length === 1,
    urls.filter((u) => u.includes("after_cursor=c2")).length);
  check("an event under two tags counts once, and a closed-to-orders market not at all",
    out.length === 2, out.map((x) => x.title));
  const b = out.find((x) => x.title === T1);
  check("prices are the asks: YES at the ask, NO at one minus the bid",
    b && b.yesAsk === 0.06 && b.noAsk === 0.96 && b.yesPrice === 0.06 && b.noPrice === 0.96,
    b && JSON.stringify(b));
  const s = out.find((x) => x.title.includes("Senate"));
  check("no bid means no NO ask (and the link is event/market)",
    s && s.noAsk === null && s.yesAsk === 0.61 &&
    s.url === "https://polymarket.com/event/senate-2028/gop-senate-2028",
    s && JSON.stringify(s));

  console.log("");
  console.log(pass + " passed, " + fail + " failed");
  process.exit(fail ? 1 : 0);
})();

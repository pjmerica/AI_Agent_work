/* Sorting the Book Spread table by its headers (2026-12-26).
 *
 * The table used to be fixed in gap order; the headers were plain labels, so
 * Proj and the rest could not be sorted (asked for 2026-12-26). It now sorts
 * like Vegas Projections. These checks load the real page and data, click the
 * real headers, and read the order back from the rendered rows.
 *
 *   node tests/spread_sort.test.js
 */
const fs = require("fs");
const path = require("path");
const { JSDOM } = require("jsdom");

const ROOT = process.env.REPO_ROOT || process.cwd();
const html = fs.readFileSync(path.join(ROOT, "lineup/index.html"), "utf8");
const appSrc = fs.readFileSync(path.join(ROOT, "lineup/app.js"), "utf8");
const dataDir = path.join(ROOT, "nfl-props");
const read = (f) => JSON.parse(fs.readFileSync(path.join(dataDir, f), "utf8"));

// Every kickoff ten minutes ahead, so the board is this week's whatever day
// the test runs (as in projections_view.test.js).
const soon = new Date(Date.now() + 10 * 60 * 1000).toISOString();
const gl = read("gamelines.json");
const fixKick = (d) => Object.assign({}, d, { players: (d.players || []).map((p) => {
  const q = Object.assign({}, p);
  if (typeof q.kickoff === "string" && /^\d{4}-\d{2}-\d{2}T/.test(q.kickoff)) q.kickoff = soon;
  if (typeof q.kickoffTime === "string") q.kickoffTime = soon;
  return q;
}) });

function fakeFetch(url) {
  const name = String(url).split("/").pop().split("?")[0];
  const file = path.join(dataDir, name);
  if (!fs.existsSync(file)) return Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve(null) });
  let data = read(name);
  if (name === "gamelines.json") {
    data = Object.assign({}, gl, { games: gl.games.map((g) => Object.assign({}, g, { kickoff: soon })) });
  }
  if (name === "weekly.json" || name === "oddsapi.json") data = fixKick(data);
  return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(data) });
}

const dom = new JSDOM(html, { runScripts: "outside-only", url: "https://example.test/lineup/#spread", pretendToBeVisual: true });
const { window } = dom;
window.fetch = fakeFetch;
const errors = [];
window.addEventListener("error", (e) => errors.push(String(e.error || e.message)));
try { window.eval(appSrc); } catch (e) { console.log("FATAL on load: " + e.message); process.exit(1); }

const doc = window.document;
const $ = (id) => doc.getElementById(id);
let pass = 0, fail = 0;
function check(label, cond, detail) {
  if (cond) { pass++; console.log("  ok    " + label); }
  else { fail++; console.log("  FAIL  " + label + (detail ? "   -> " + detail : "")); }
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const click = (el) => el.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
const rows = () => [...doc.querySelectorAll("#spread-output tbody tr")];
const cell = (tr, i) => tr.children[i].textContent.replace(/\s+/g, " ").trim();
// Columns: Player, Pos, Game, Proj, Gap, strip, Low · High.
const proj = (tr) => +cell(tr, 3);
const gap = (tr) => +cell(tr, 4);
const ends = (tr) => (cell(tr, 6).match(/-?\d+\.\d/g) || []).map(Number);
const btn = (k) => doc.querySelector('#spread-output .proj-sort[data-key="' + k + '"]');
const ariaOf = (k) => btn(k).closest("th").getAttribute("aria-sort");
const ordered = (xs, desc) => xs.every((v, i) => i === 0 || (desc ? xs[i - 1] >= v : xs[i - 1] <= v));
// Show every player, so a sort is checked over all of them, not the top 40.
function showAll() {
  const b = $("spread-all");
  if (b && /Show all/.test(b.textContent)) click(b);
}

(async () => {
  await wait(400);
  console.log("=== opens in gap order ===");
  check("spread view shown", !$("spread-view").classList.contains("hidden"));
  check("no script errors", errors.length === 0, errors.join(" | "));
  let r = rows();
  if (r.length < 5) {
    // Early in the week few players have three sources; nothing to sort.
    console.log("  skip  only " + r.length + " rows in this week's data");
    console.log("\n" + pass + " passed, " + fail + " failed");
    process.exit(fail ? 1 : 0);
  }
  check("sorted by gap, biggest first", ordered(r.map(gap), true), r.slice(0, 6).map(gap).join(", "));
  check("Gap header says descending", ariaOf("gap") === "descending");
  for (const k of ["name", "position", "game", "cons", "gap", "low", "high"]) {
    check("header " + k + " is a sort button", !!btn(k));
  }

  console.log("=== Proj ===");
  click(btn("cons"));
  // The click redraws the table; keyboard users keep their place.
  check("focus stays on the header", doc.activeElement === btn("cons"));
  showAll();
  r = rows();
  check("biggest projection first", ordered(r.map(proj), true), r.slice(0, 6).map(proj).join(", "));
  check("Proj header says descending, Gap none", ariaOf("cons") === "descending" && ariaOf("gap") === "none");
  const allProj = r.map(proj);
  click(btn("cons"));
  r = rows();
  check("second click flips it", ordered(r.map(proj), false) && ariaOf("cons") === "ascending",
    r.slice(0, 6).map(proj).join(", "));
  check("same players either way", r.length === allProj.length);

  console.log("=== the top 40 are the top 40 of the sort ===");
  if ($("spread-all")) {
    click(btn("cons"));                    // back to biggest first; all rows still shown
    click($("spread-all"));                // "Show top 40 only"
    const top = rows().map(proj);
    const best = Math.max(...allProj);
    check("cut to 40 after sorting, not before", top.length <= 40 && top[0] === best,
      "first " + top[0] + ", best " + best);
  } else {
    console.log("  skip  40 or fewer rows, no cut");
  }

  console.log("=== Player, Pos, Game sort A to Z first ===");
  for (const [k, i] of [["name", 0], ["position", 1], ["game", 2]]) {
    click(btn(k));
    showAll();
    const xs = rows().map((tr) => k === "name" ? tr.querySelector(".pname").textContent.toLowerCase() : cell(tr, i));
    check(k + " A to Z", xs.every((v, j) => j === 0 || xs[j - 1].localeCompare(v) <= 0) && ariaOf(k) === "ascending",
      xs.slice(0, 4).join(" | "));
  }

  console.log("=== Low and High ===");
  click(btn("low"));
  showAll();
  let lows = rows().map((tr) => ends(tr)[0]);
  check("lowest book's number, biggest first", ordered(lows, true), lows.slice(0, 6).join(", "));
  click(btn("high"));
  showAll();
  const highs = rows().map((tr) => ends(tr).slice(-1)[0]);
  check("highest book's number, biggest first", ordered(highs, true), highs.slice(0, 6).join(", "));
  check("Low/High header says descending", ariaOf("high") === "descending");

  console.log("=== the sort survives the other controls ===");
  click(btn("cons"));
  click(doc.querySelector('.spread-pos .chip[data-pos="WR"]'));
  r = rows();
  check("position filter keeps the Proj sort", r.length > 0 && r.every((tr) => cell(tr, 1) === "WR") &&
    ordered(r.map(proj), true) && ariaOf("cons") === "descending");
  const $num = $("spread-numbers");
  if ($num) {
    $num.checked = true;
    $num.dispatchEvent(new window.Event("change", { bubbles: true }));
    r = rows();
    check("numbers view keeps the sort", ordered(r.map(proj), true) && ariaOf("cons") === "descending");
  }
  // A dot click still opens its tooltip: the sort handler shares the listener.
  $num.checked = false;
  $num.dispatchEvent(new window.Event("change", { bubbles: true }));
  const dot = doc.querySelector("#spread-output .sp-g");
  if (dot) {
    dot.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    const tip = doc.querySelector(".spread-tip");
    check("a dot still opens its tooltip", tip && !tip.hidden && /pts/.test(tip.textContent));
  }
  console.log("=== Leave out touchdowns ===");
  const $td = $("spread-no-tds");
  check("the switch is on the page", !!$td);
  if ($td) {
    click(doc.querySelector('.spread-pos .chip[data-pos="ALL"]'));
    click(btn("gap"));
    if (ariaOf("gap") !== "descending") click(btn("gap"));
    showAll();
    const withTD = new Map(rows().map((tr) => [tr.querySelector(".pname").textContent, gap(tr)]));
    $td.checked = true;
    $td.dispatchEvent(new window.Event("change", { bubbles: true }));
    showAll();
    r = rows();
    const without = new Map(r.map((tr) => [tr.querySelector(".pname").textContent, gap(tr)]));
    check("same players listed", without.size === withTD.size, without.size + " vs " + withTD.size);
    // A player whose books priced only his touchdown has nothing left to
    // disagree on.
    const oa = read("oddsapi.json");
    const tdOnly = (oa.players || []).filter((p) => p.stats && Object.keys(p.stats).every((k) => k === "any_tds"))
      .map((p) => p.name).filter((n) => without.has(n));
    check("a touchdown-only player's gap is 0.0", tdOnly.every((n) => without.get(n) === 0),
      tdOnly.filter((n) => without.get(n) !== 0).slice(0, 3).join(", ") || (tdOnly.length + " checked"));
    const sum = (m) => [...m.values()].reduce((x, y) => x + y, 0);
    check("gaps shrink overall", sum(without) < sum(withTD), sum(without).toFixed(1) + " vs " + sum(withTD).toFixed(1));
    check("still in gap order", ordered(r.map(gap), true));
    $td.checked = false;
    $td.dispatchEvent(new window.Event("change", { bubbles: true }));
    showAll();
    const back = new Map(rows().map((tr) => [tr.querySelector(".pname").textContent, gap(tr)]));
    check("unticking puts the touchdowns back", [...withTD].every(([n, g]) => back.get(n) === g));
  }

  console.log("=== each book's touchdown margin is divided out ===");
  const tdm = appSrc.match(/function tdMargins\(found\)[\s\S]*?\n  \}/);
  check("tdMargins is in app.js", !!tdm);
  if (tdm) {
    const tdMargins = eval("(" + tdm[0] + ")");
    // Book "hi" prices every player 6% over the consensus; "lo" 2% under on
    // 19 players, too few to judge.
    const found = [];
    for (let i = 0; i < 30; i++) {
      const c = 0.2 + i * 0.02;
      const src = new Map([["hi", { lines: { any_tds: c * 1.06 } }], ["even", { lines: { any_tds: c } }]]);
      if (i < 19) src.set("lo", { lines: { any_tds: c * 0.98 } });
      found.push({ consensus: { any_tds: c }, src });
    }
    const m = tdMargins(found);
    check("a book 6% over every player has a 1.06 margin", Math.abs(m.get("hi") - 1.06) < 1e-9, String(m.get("hi")));
    check("an even book has 1", Math.abs(m.get("even") - 1) < 1e-9, String(m.get("even")));
    check("under 20 players: no margin applied", !m.has("lo"));
  }
  check("still no script errors", errors.length === 0, errors.join(" | "));

  console.log("\n" + pass + " passed, " + fail + " failed");
  process.exit(fail ? 1 : 0);
})();

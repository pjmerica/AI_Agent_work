/* A starter whose game is still going is not called final (2026-12-27).
 *
 * Sleeper's stats fill in live, so "has stats" means a game has started, not
 * that it is over. On Sunday 2026-12-27 Zay Flowers read "PLAYED ... final:
 * slot spent" with 2.3 points in the second quarter. The page now reads each
 * game's state from Sleeper's schedule (pre_game / in_game / complete).
 *
 * Drives the real page through a faked Sleeper sign-in, twice:
 *   - schedule read: A's game in_game, B's complete
 *       A -> "PLAYING", "in progress: points so far"; B -> "PLAYED", "final";
 *       the total says "so far (1 still playing)"; the played list marks A.
 *   - schedule unavailable: both "PLAYED", "slot spent" with no "final".
 * and Root For/Against, which dropped every starter with stats, so a player
 * left the list at his first catch while his game was on:
 *   - schedule read: A stays, tagged "playing, N so far"; B (final) is gone.
 *   - schedule unavailable: both gone, as before.
 *
 *   node tests/game_state_labels.test.js
 */
const fs = require("fs");
const path = require("path");
const { JSDOM } = require("jsdom");

const ROOT = process.env.REPO_ROOT || process.cwd();
const html = fs.readFileSync(path.join(ROOT, "lineup/index.html"), "utf8");
const appSrc = fs.readFileSync(path.join(ROOT, "lineup/app.js"), "utf8");
const dataDir = path.join(ROOT, "nfl-props");
const read = (f) => JSON.parse(fs.readFileSync(path.join(dataDir, f), "utf8"));

let pass = 0, fail = 0;
function check(label, cond, detail) {
  if (cond) { pass++; console.log("  ok    " + label); }
  else { fail++; console.log("  FAIL  " + label + (detail ? "   -> " + detail : "")); }
}

const oa = read("oddsapi.json"), wk = read("weekly.json"), pm = read("sleeper_players.json");
const key = (n) => n.toLowerCase().replace(/[.']/g, "").replace(/\s+(jr|sr|ii|iii|iv|v)$/, "").trim();
const idByKey = new Map(Object.entries(pm.players).map(([id, e]) => [key(e[0]), id]));
const TEAM = { JAX: "JAC", WSH: "WAS", LA: "LAR" };
const tk = (t) => TEAM[String(t).toUpperCase()] || String(t).toUpperCase();

const priced = (pos) => oa.players.map((p) => {
  const id = idByKey.get(key(p.name));
  const e = id && pm.players[id];
  if (!e || e[1] !== pos || !e[2]) return null;
  const yds = pos === "RB" ? p.stats.rush_yds : p.stats.rec_yds;
  return yds && yds.line != null ? { name: p.name, id, team: tk(e[2]) } : null;
}).filter(Boolean);
const rbs = priced("RB"), wrs = priced("WR");
const A = rbs[0];
const B = wrs.find((w) => w.team !== A.team);
const benchRB = rbs.find((r) => r.team !== A.team && r.team !== B.team);
const benchWR = wrs.find((w) => w.team !== A.team && w.team !== B.team && w.id !== B.id);
if (!A || !B || !benchRB || !benchWR || !wk.week) { console.log("SKIP: could not build a roster from the board"); process.exit(0); }
console.log("A " + A.name + " (" + A.team + ", in_game)  B " + B.name + " (" + B.team + ", complete)");
// C: the opponent's starter on B's team who recorded no stats: his game is
// over and he did not play, so he is nothing to root against (2026-12-27).
const C = Object.entries(pm.players).filter(([id, e]) => id !== B.id && ["RB", "WR", "TE"].includes(e[1]) &&
  e[2] && tk(e[2]) === B.team).map(([id, e]) => ({ id, name: e[0] }))[0];

const ids = [A.id, B.id, benchRB.id, benchWR.id];
const league = { league_id: "L1", name: "Test League", total_rosters: 2, status: "in_season",
  roster_positions: ["RB", "WR", "BN", "BN"], settings: {}, scoring_settings: { rec: 0.5, rush_yd: 0.1, rec_yd: 0.1 } };
const rosters = [
  { owner_id: "u1", roster_id: 1, players: ids, starters: [A.id, B.id] },
  { owner_id: "u2", roster_id: 2, players: [], starters: [] },
];
const stats = {
  [A.id]: { gp: 1, pts_half_ppr: 3.5, rush_yd: 30, rec: 1, rec_yd: 0 },
  [B.id]: { gp: 1, pts_half_ppr: 12, rec: 6, rec_yd: 90 },
};
const schedule = [
  { week: wk.week, home: A.team, away: "ZZA", status: "in_game", date: "2026-12-27", game_id: "1" },
  { week: wk.week, home: B.team, away: "ZZB", status: "complete", date: "2026-12-25", game_id: "2" },
  { week: wk.week + 1, home: A.team, away: "ZZC", status: "pre_game", date: "2027-01-03", game_id: "3" },
];

function run(scheduleOk, view) {
  const routes = [
    [/\/user\/tester$/, { user_id: "u1", username: "tester", display_name: "tester" }],
    [/\/user\/u1\/leagues\/nfl\/\d+$/, [league]],
    [/\/league\/L1\/rosters$/, rosters],
    [/\/league\/L1\/users$/, []],
    [/\/league\/L1\/matchups\/\d+$/, [
      { roster_id: 1, matchup_id: 1, starters: [A.id, B.id], points: 15 },
      { roster_id: 2, matchup_id: 1, starters: C ? [C.id] : [], points: 9 }]],
    [/\/stats\/nfl\/regular\//, stats],
  ];
  if (scheduleOk) routes.push([/\/schedule\/nfl\/regular\/\d+$/, schedule]);
  const dom = new JSDOM(html, { runScripts: "outside-only", url: "https://example.test/lineup/#" + view,
                                pretendToBeVisual: true });
  const { window } = dom;
  window.localStorage.setItem("nflprops.sleeperUser", "tester");
  window.fetch = async (u) => {
    const s = String(u);
    if (s.startsWith("https://api.sleeper.app")) {
      const hit = routes.find(([re]) => re.test(s.split("?")[0]));
      return hit ? { ok: true, status: 200, json: async () => hit[1] }
                 : { ok: false, status: 503, json: async () => null };
    }
    if (s.startsWith("https://api.sleeper.com")) return { ok: false, status: 503, json: async () => null };
    const name = s.split("/").pop().split("?")[0];
    const f = path.join(dataDir, name);
    if (fs.existsSync(f)) return { ok: true, status: 200, json: async () => read(name) };
    return { ok: false, status: 404, json: async () => null };
  };
  const errors = [];
  window.addEventListener("error", (e) => errors.push(String(e.error || e.message)));
  window.console.warn = () => {};
  window.eval(appSrc);
  return { window, errors };
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  for (const scheduleOk of [true, false]) {
    console.log(scheduleOk ? "=== schedule read ===" : "=== schedule unavailable ===");
    const { window, errors } = run(scheduleOk, "sleeper");
    await wait(1500);
    const $out = window.document.getElementById("sleeper-output");
    const rows = $out ? [...$out.querySelectorAll("table tbody tr")] : [];
    check("signed in and rendered a lineup", rows.length > 0, $out ? $out.textContent.slice(0, 160) : "no output");
    check("no script errors", errors.length === 0, errors.join(" | "));
    // The page title is the h1, so its sections are level 2: level 3 skipped
    // one, and axe flagged heading-order on every signed-in page (2026-12-27).
    const lv = [...window.document.querySelectorAll('[role="heading"]')].map((h) => h.getAttribute("aria-level"));
    check("section headings are level 2", lv.length > 0 && lv.every((l) => l === "2"), lv.join(","));
    const rowOf = (p) => rows.find((tr) => key((tr.querySelector(".pname") || {}).textContent || "") === key(p.name));
    const ra = rowOf(A), rb = rowOf(B);
    const txt = (r) => r ? r.textContent.replace(/\s+/g, " ") : "no row";
    check("both starters hold locked rows", ra && rb && ra.classList.contains("locked-row") && rb.classList.contains("locked-row"),
      txt(ra) + " | " + txt(rb));
    const total = ($out.querySelector(".sitstart-total") || {}).textContent || "";
    const heads = [...$out.querySelectorAll(".sitstart-section")].map((h) => h.textContent);
    const playedList = heads.some((h) => /this week/.test(h)) ? $out.textContent : "";
    if (scheduleOk) {
      check(A.name + " reads PLAYING, in progress", /PLAYING/.test(txt(ra)) && /in progress: points so far/.test(txt(ra)) && !/final/.test(txt(ra)), txt(ra));
      check(B.name + " reads PLAYED, final", /PLAYED/.test(txt(rb)) && /final: slot spent/.test(txt(rb)), txt(rb));
      check("the total says one is still playing", /so far \(1 still playing\)/.test(total), total);
      check("the played list is headed and marked for a game still going",
        heads.includes("Played or playing this week") && playedList.includes(A.name + " (RB, playing)"), heads.join(" / "));
    } else {
      check("without the schedule neither says final or in progress",
        /PLAYED/.test(txt(ra)) && /slot spent/.test(txt(ra)) && !/final|in progress|PLAYING/.test(txt(ra) + txt(rb)), txt(ra) + " | " + txt(rb));
      check("the total makes no claim about games still going", !/still playing/.test(total), total);
      check("the played list keeps its old heading", heads.includes("Already played this week"), heads.join(" / "));
    }
    window.close();
  }
  for (const scheduleOk of [true, false]) {
    console.log(scheduleOk ? "=== Root For/Against, schedule read ===" : "=== Root For/Against, schedule unavailable ===");
    const { window, errors } = run(scheduleOk, "rooting");
    await wait(1800);
    const $out = window.document.getElementById("rooting-output");
    const text = $out ? $out.textContent.replace(/\s+/g, " ") : "";
    check("rendered the rooting view", /Across all your matchups/.test(text), text.slice(0, 160));
    check("no script errors", errors.length === 0, errors.join(" | "));
    // The page title is the h1, so its sections are level 2: level 3 skipped
    // one, and axe flagged heading-order on every signed-in page (2026-12-27).
    const lv = [...window.document.querySelectorAll('[role="heading"]')].map((h) => h.getAttribute("aria-level"));
    check("section headings are level 2", lv.length > 0 && lv.every((l) => l === "2"), lv.join(","));
    const rowOf = (p) => $out && [...$out.querySelectorAll("tbody tr")].find((tr) => tr.textContent.includes(p.name));
    const ra = rowOf(A), rb = rowOf(B);
    if (scheduleOk) {
      check(A.name + " (game in progress) is still on the list, marked playing",
        ra && /playing, \d+\.\d so far/.test(ra.textContent), ra ? ra.textContent.replace(/\s+/g, " ") : "not listed");
      check(B.name + " (game final) is off the list", !rb, rb && rb.textContent);
      check("he counts among the players who can still move the number", /1 player can still move/.test(text), text.slice(0, 200));
      if (C) check(C.name + " (opponent's starter, no stats, game over) is off the list", !rowOf(C), rowOf(C) && rowOf(C).textContent);
    } else {
      check("without the schedule both are off the list, as before", !ra && !rb, (ra || rb || {}).textContent);
    }
    window.close();
  }
  console.log("\n" + pass + " passed, " + fail + " failed");
  process.exit(fail ? 1 : 0);
})();

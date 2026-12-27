/* A "not playing" status the sportsbooks contradict (2026-12-03).
 *
 * Thursday 2026-12-03: Start/Sit showed Kenneth Walker III as Out (Groin) and
 * left him out of the lineup two hours before he played on Thursday night,
 * with eight books pricing his rushing yards. Sleeper had cleared the status
 * the afternoon before; the site's player map was two days old and still
 * carried last week's designation, as it did for ~35 others.
 *
 * The page now lets a sportsbook prop overrule a sidelining status: two or
 * more books pricing a player for a game this week that has not kicked off
 * means the books expect him to play. This drives the real page through a
 * faked Sleeper sign-in and checks, on a real roster render:
 *
 *   - Out + many books   -> ranked in the lineup, tag says the books disagree
 *   - Out + one book     -> still left out (one slow book is not evidence)
 *   - Out + no book line -> still left out
 *   - Out + books, game already kicked off -> not ranked
 * The same rule for a free agent is in free_agents_played.test.js.
 *
 *   node tests/injury_market.test.js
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

// ---- data: every game three hours out, except one already under way --------
const gl = read("gamelines.json");
const soon = new Date(Date.now() + 3 * 3600 * 1000).toISOString();
const past = new Date(Date.now() - 3600 * 1000).toISOString();
const oa = read("oddsapi.json"), wk = read("weekly.json"), pm = read("sleeper_players.json");
const key = (n) => n.toLowerCase().replace(/[.']/g, "").replace(/\s+(jr|sr|ii|iii|iv|v)$/, "").trim();
const idByKey = new Map(Object.entries(pm.players).map(([id, e]) => [key(e[0]), id]));
const maxBooks = (p) => Math.max(0, ...Object.values(p.stats || {}).map((s) => (s && s.line != null && +s.books) || 0));
// This week's games only: gamelines also lists next week's, and moving every
// kickoff to "soon" would otherwise pull those onto this week's board.
const realKick = (gl.games || []).map((g) => Date.parse(g.kickoff)).filter(isFinite);
const firstKick = Math.min(...realKick);
const games = new Set((gl.games || []).filter((g) => Date.parse(g.kickoff) < firstKick + 6 * 86400e3)
  .map((g) => g.matchup));

// Candidates: book-priced players Sleeper knows, by position, most books first.
const seen = new Set();
const byPos = (pos) => oa.players.filter((p) => {
  const id = idByKey.get(key(p.name));
  if (!games.has(p.matchup) || !id || pm.players[id][1] !== pos || maxBooks(p) < 3) return false;
  if (seen.has(key(p.name) + pos)) return false;
  seen.add(key(p.name) + pos);
  return pos === "RB" ? !!p.stats.rush_yds : !!(p.stats.rec_yds || p.stats.pass_yds);
}).sort((a, b) => maxBooks(b) - maxBooks(a));
const rbs = byPos("RB"), wrs = byPos("WR"), qbs = byPos("QB"), tes = byPos("TE");
if (rbs.length < 5 || wrs.length < 4 || !qbs.length || !tes.length) {
  console.log("SKIP: the board is too thin today to build a roster (" +
    [rbs.length, wrs.length, qbs.length, tes.length].join("/") + ")");
  process.exit(0);
}
// Each test player must be in a different game from the "kicked off" one.
const startedGame = rbs[3].matchup;
const notIn = (list, game) => list.filter((p) => p.matchup !== game);
const [A, B, RB3] = notIn(rbs, startedGame);          // A: the Walker case; B: one book
const D = rbs[3];                                     // D: Out, books, game under way
const [WR1, WR2, C, E] = notIn(wrs, startedGame);     // C: Out, no book line at all
// E: Out, and only a touchdown price at three books (2026-12-26). In weeks
// 1-15, 86% of players quoted like that did not play.
const QB = notIn(qbs, startedGame)[0], TE = notIn(tes, startedGame)[0];
const roster = [QB, A, B, RB3, D, WR1, WR2, C, E, TE].filter(Boolean);
console.log("roster: " + roster.map((p) => p.name).join(", "));

// The map: every rostered player healthy except the four under test.
const out = new Set([A, B, C, D, E].filter(Boolean).map((p) => key(p.name)));
const pmFake = { ...pm, players: { ...pm.players } };
for (const p of roster) {
  const id = idByKey.get(key(p.name));
  const e = pm.players[id];
  pmFake.players[id] = out.has(key(p.name)) ? [e[0], e[1], e[2], "Out", "Groin"] : [e[0], e[1], e[2]];
}
// B: one book on every stat. C: no book line anywhere.
const oaFake = { ...oa, players: oa.players
  .filter((p) => key(p.name) !== key(C.name))
  .map((p) => key(p.name) !== key(B.name) ? p : { ...p, stats: Object.fromEntries(
    Object.entries(p.stats).map(([k, s]) => [k, { ...s, books: 1, quotes: (s.quotes || []).slice(0, 1) }])) })
  .map((p) => !E || key(p.name) !== key(E.name) ? p : { ...p, stats: {
    any_tds: { ...(p.stats.any_tds || { line: 0.3 }), books: 3,
               quotes: ((p.stats.any_tds || {}).quotes || []).slice(0, 3) } } }) };
const kick = (m) => (m === startedGame ? past : soon);
const glFake = { ...gl, games: gl.games.map((g) => ({ ...g, kickoff: kick(g.matchup) })) };
const fixKick = (d) => ({ ...d, players: (d.players || []).map((p) => {
  const q = { ...p };
  if (typeof q.kickoff === "string" && /^\d{4}-\d{2}-\d{2}T/.test(q.kickoff)) q.kickoff = kick(q.matchup);
  if (typeof q.kickoffTime === "string") q.kickoffTime = kick(q.matchup);
  return q;
}) });
const files = { "gamelines.json": glFake, "oddsapi.json": fixKick(oaFake), "weekly.json": fixKick(wk),
                "sleeper_players.json": pmFake };

// ---- Sleeper, faked ---------------------------------------------------------
const ids = roster.map((p) => idByKey.get(key(p.name)));
const slots = ["QB", "RB", "RB", "WR", "WR", "TE", "FLEX"];
const league = { league_id: "L1", name: "Test League", total_rosters: 2, status: "in_season",
  roster_positions: slots.concat(["BN", "BN", "BN"]), settings: {},
  scoring_settings: { rec: 0.5, pass_td: 4 } };
const rosters = [
  { owner_id: "u1", roster_id: 1, players: ids, starters: ids.slice(0, slots.length) },
  { owner_id: "u2", roster_id: 2, players: [], starters: [] },
];
const sleeperRoutes = [
  [/\/user\/tester$/, { user_id: "u1", username: "tester", display_name: "tester" }],
  [/\/user\/u1\/leagues\/nfl\/\d+$/, [league]],
  [/\/league\/L1\/rosters$/, rosters],
  [/\/league\/L1\/users$/, []],
  [/\/league\/L1\/matchups\/\d+$/, []],
  [/\/stats\/nfl\/regular\//, {}],
];

const dom = new JSDOM(html, { runScripts: "outside-only", url: "https://example.test/lineup/#sleeper",
                              pretendToBeVisual: true });
const { window } = dom;
window.localStorage.setItem("nflprops.sleeperUser", "tester");
window.fetch = async (u) => {
  const s = String(u);
  if (s.startsWith("https://api.sleeper.app")) {
    const hit = sleeperRoutes.find(([re]) => re.test(s.split("?")[0]));
    return hit ? { ok: true, status: 200, json: async () => hit[1] }
               : { ok: false, status: 404, json: async () => null };
  }
  const name = s.split("/").pop().split("?")[0];
  if (files[name]) return { ok: true, status: 200, json: async () => files[name] };
  const f = path.join(dataDir, name);
  if (fs.existsSync(f)) return { ok: true, status: 200, json: async () => read(name) };
  return { ok: false, status: 404, json: async () => null };
};
const errors = [];
window.addEventListener("error", (e) => errors.push(String(e.error || e.message)));
window.eval(appSrc);

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  await wait(1500);
  const $out = window.document.getElementById("sleeper-output");
  const text = $out ? $out.textContent.replace(/\s+/g, " ") : "";
  check("signed in and rendered a lineup", $out && $out.querySelector("table tbody tr"), text.slice(0, 160));
  check("no script errors", errors.length === 0, errors.join(" | "));

  // The ranked tables (lineup + bench), as opposed to the "Injured" list.
  // A locked row is a starter whose game has kicked off, not a ranking.
  const ranked = [...$out.querySelectorAll("table tbody tr:not(.locked-row)")];
  const lockedRows = [...$out.querySelectorAll("table tbody tr.locked-row")];
  // By key: Sleeper spells some names differently from the books ("Aaron
  // Jones Sr." against "Aaron Jones"), and the page shows Sleeper's.
  const rowOf = (p) => ranked.find((tr) => key((tr.querySelector(".pname") || {}).textContent || "") === key(p.name));
  const listed = (p) => key(injuredText).includes(key(p.name));
  const injuredBlock = [...$out.querySelectorAll(".sitstart-section")]
    .find((h) => /^Injured/.test(h.textContent));
  const injuredText = injuredBlock && injuredBlock.nextElementSibling
    ? injuredBlock.nextElementSibling.textContent : "";

  console.log("=== Out, but many books priced him (the Walker case) ===");
  const rowA = rowOf(A);
  check(A.name + " is ranked, not left out", !!rowA && !listed(A),
    rowA ? "" : "not in the lineup or bench tables");
  const tagA = rowA && rowA.querySelector(".injury-tag[title]");
  check("his tag still shows Sleeper's status", tagA && /Out \(Groin\)/.test(tagA.textContent), tagA && tagA.textContent);
  check("and says the books disagree, as visible text", tagA && /\d+ books priced him/.test(tagA.textContent), tagA && tagA.textContent);
  check("the tooltip explains it", tagA && /sportsbooks have posted his props/.test(tagA.title), tagA && tagA.title);

  console.log("=== Out, and only one book ===");
  check(B.name + " is still left out, listed as injured", !rowOf(B) && listed(B),
    rowOf(B) ? "ranked" : injuredText.slice(0, 120));

  console.log("=== Out, and only a TD price at three books ===");
  if (E) check(E.name + " is still left out, listed as injured", !rowOf(E) && listed(E),
    rowOf(E) ? "ranked" : injuredText.slice(0, 120));

  console.log("=== Out, and no book line ===");
  check(C.name + " is still left out, listed as injured", !rowOf(C) && listed(C),
    rowOf(C) ? "ranked" : injuredText.slice(0, 120));

  console.log("=== Out, books priced him, but his game has kicked off ===");
  check(D.name + " is not ranked", !rowOf(D), "ranked although his game is under way");
  // He started, so he holds his slot: Sleeper locked it at kickoff (2026-12-27).
  const lockD = lockedRows.find((tr) => key((tr.querySelector(".pname") || {}).textContent || "") === key(D.name));
  check("he holds his slot, marked as not having played", !!lockD && /did not play/i.test(lockD.textContent),
    lockD ? lockD.textContent.slice(0, 120) : "no locked row");

  // Free agents: free_agents_played.test.js runs the real freeAgentsFor.

  console.log("\n" + pass + " passed, " + fail + " failed");
  process.exit(fail ? 1 : 0);
})();

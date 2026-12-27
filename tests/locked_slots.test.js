/* A starter whose game has kicked off holds his slot, played or not (2026-12-27).
 *
 * Sunday 2026-12-27: in one league David Montgomery (IR) started at FLEX and
 * his team had played on Friday. The page treated his slot as open: it offered
 * to swap a bench running back into it, counted "3 changes", and every free
 * agent's gain was measured against an empty FLEX. Sleeper locks a slot at its
 * player's kickoff whether or not he plays, and the game lines drop a game once
 * it is over, so a teammate's Sleeper stats are what say his team has played.
 *
 * Drives the real page through a faked Sleeper sign-in:
 *   - X: starting RB on IR, his team's game over (gone from every line file,
 *        a teammate has stats)   -> locked row, "did not play", no swap into it
 *   - V: starting WR whose team has no game (a bye) -> slot stays open
 *   - Z: bench RB, priced        -> stays on the bench (X's slot is spent)
 *   - U: bench WR, priced        -> swapped into V's open slot
 *
 *   node tests/locked_slots.test.js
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

const gl = read("gamelines.json"), oa = read("oddsapi.json"), wk = read("weekly.json");
const pm = read("sleeper_players.json");
const key = (n) => n.toLowerCase().replace(/[.']/g, "").replace(/\s+(jr|sr|ii|iii|iv|v)$/, "").trim();
const idByKey = new Map(Object.entries(pm.players).map(([id, e]) => [key(e[0]), id]));
const TEAM = { JAX: "JAC", WSH: "WAS", LA: "LAR" };
const tk = (t) => TEAM[String(t).toUpperCase()] || String(t).toUpperCase();
const inGame = (mu, t) => mu && (mu.startsWith(t) || mu.endsWith(t));

const realKick = (gl.games || []).map((g) => Date.parse(g.kickoff)).filter(isFinite);
const firstKick = Math.min(...realKick);
const thisWeek = (gl.games || []).filter((g) => Date.parse(g.kickoff) < firstKick + 6 * 86400e3);
if (thisWeek.length < 4) { console.log("SKIP: too few games on the board"); process.exit(0); }

// Priced players Sleeper knows, by position, each with his team.
const priced = (pos) => oa.players.map((p) => {
  const id = idByKey.get(key(p.name));
  const e = id && pm.players[id];
  if (!e || e[1] !== pos || !e[2] || !thisWeek.some((g) => g.matchup === p.matchup)) return null;
  const yds = pos === "RB" ? p.stats.rush_yds : p.stats.rec_yds;
  return yds && yds.line != null ? { name: p.name, id, team: tk(e[2]), matchup: p.matchup } : null;
}).filter(Boolean);
const rbs = priced("RB"), wrs = priced("WR");

// X's game and V's game are taken off the board; Z and U must be elsewhere.
const X = rbs[0];
const V = wrs.find((w) => w.matchup !== X.matchup);
const goneGames = new Set([X.matchup, V && V.matchup]);
const Z = rbs.find((r) => !goneGames.has(r.matchup));
const U = wrs.find((w) => !goneGames.has(w.matchup));
if (!X || !V || !Z || !U) { console.log("SKIP: could not build a roster from today's board"); process.exit(0); }
// A teammate of X who is not on the roster: his stats say X's game has been played.
const mateId = Object.keys(pm.players).find((id) =>
  tk(pm.players[id][2] || "") === X.team && id !== X.id && ["WR", "TE", "QB"].includes(pm.players[id][1]));
console.log("X " + X.name + " (" + X.team + ")  V " + V.name + " (" + V.team + ")  Z " + Z.name + "  U " + U.name);

// V's team has no game this week (its game removed, no stats): a bye.
const soon = new Date(Date.now() + 3 * 3600 * 1000).toISOString();
const dropGone = (list, field) => (list || []).filter((p) => !goneGames.has(p[field]));
const files = {
  "gamelines.json": { ...gl, games: dropGone(gl.games, "matchup").map((g) => ({ ...g, kickoff: soon, lockedAtKickoff: false })) },
  "oddsapi.json": { ...oa, players: dropGone(oa.players, "matchup").map((p) => ({ ...p, kickoffTime: soon, lockedAtKickoff: false })) },
  "weekly.json": { ...wk, players: dropGone(wk.players, "matchup").map((p) => ({ ...p, lockedAtKickoff: false })) },
  "sleeper_players.json": { ...pm, players: { ...pm.players,
    [X.id]: [pm.players[X.id][0], "RB", pm.players[X.id][2], "IR", "Knee"],
    [V.id]: pm.players[V.id].slice(0, 3), [Z.id]: pm.players[Z.id].slice(0, 3),
    [U.id]: pm.players[U.id].slice(0, 3) } },
};

const ids = [X.id, V.id, Z.id, U.id];
const slots = ["RB", "WR"];
const league = { league_id: "L1", name: "Test League", total_rosters: 2, status: "in_season",
  roster_positions: slots.concat(["BN", "BN"]), settings: {}, scoring_settings: { rec: 0.5 } };
const rosters = [
  { owner_id: "u1", roster_id: 1, players: ids, starters: [X.id, V.id] },
  { owner_id: "u2", roster_id: 2, players: [], starters: [] },
];
const routes = [
  [/\/user\/tester$/, { user_id: "u1", username: "tester", display_name: "tester" }],
  [/\/user\/u1\/leagues\/nfl\/\d+$/, [league]],
  [/\/league\/L1\/rosters$/, rosters],
  [/\/league\/L1\/users$/, []],
  [/\/league\/L1\/matchups\/\d+$/, []],
  [/\/stats\/nfl\/regular\//, mateId ? { [mateId]: { gp: 1, pts_half_ppr: 9.5 } } : {}],
];

const dom = new JSDOM(html, { runScripts: "outside-only", url: "https://example.test/lineup/#sleeper",
                              pretendToBeVisual: true });
const { window } = dom;
window.localStorage.setItem("nflprops.sleeperUser", "tester");
window.fetch = async (u) => {
  const s = String(u);
  if (s.startsWith("https://api.sleeper.app")) {
    const hit = routes.find(([re]) => re.test(s.split("?")[0]));
    return hit ? { ok: true, status: 200, json: async () => hit[1] }
               : { ok: false, status: 404, json: async () => null };
  }
  if (s.startsWith("https://api.sleeper.com")) return { ok: false, status: 503, json: async () => null };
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
  const rows = $out ? [...$out.querySelectorAll("table tbody tr")] : [];
  check("signed in and rendered a lineup", rows.length > 0, $out ? $out.textContent.slice(0, 160) : "no output");
  check("no script errors", errors.length === 0, errors.join(" | "));
  check("a teammate of " + X.name + " was found for the stats", !!mateId, X.team);
  const rowOf = (p) => rows.find((tr) => key((tr.querySelector(".pname") || {}).textContent || "") === key(p.name));

  console.log("=== starter on IR, his team has played ===");
  const rx = rowOf(X);
  check(X.name + " holds his slot as a locked row", rx && rx.classList.contains("locked-row"),
    rx ? rx.className + " " + rx.textContent.slice(0, 80) : "no row");
  check("tagged as not having played", rx && /IR.*did not play/i.test(rx.textContent), rx && rx.textContent.slice(0, 100));
  const rz = rowOf(Z);
  check(Z.name + " is not swapped into the locked slot", rz && !/SWAP IN/.test(rz.textContent),
    rz ? rz.textContent.slice(0, 100) : "no row");

  console.log("=== starter whose team is on bye ===");
  const rv = rowOf(V);
  check(V.name + " does not lock a slot", !rv || !rv.classList.contains("locked-row"), rv && rv.className);
  const ru = rowOf(U);
  check(U.name + " is swapped into the open WR slot", ru && /SWAP IN/.test(ru.textContent),
    ru ? ru.textContent.slice(0, 100) : "no row");

  console.log("=== the league chip counts the same changes as the table ===");
  const swaps = rows.filter((tr) => /SWAP IN/.test(tr.textContent)).length;
  const chip = window.document.querySelector("#sleeper-league-chips button, #sleeper-league-chips .chip");
  check("one change in the table", swaps === 1, String(swaps));
  check("chip agrees", !chip || new RegExp("\\b" + swaps + "\\b").test(chip.textContent), chip && chip.textContent);

  console.log("\n" + pass + " passed, " + fail + " failed");
  process.exit(fail ? 1 : 0);
})();

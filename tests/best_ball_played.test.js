/* Best ball: everyone who has played competes for the slots (2026-12-27).
 *
 * Sleeper sets a best-ball lineup from results, so no slot is held for a
 * "starter" whose game has started. On Sunday 2026-12-27 one best-ball league
 * showed Lamar Jackson (IR, did not play) holding the QB slot at zero, ignored
 * a running back who had scored 21, and filled that slot with a 0.4-point
 * touchdown line; the free agents' gains were measured against that lineup.
 *
 * Drives the real page through a faked Sleeper sign-in, best_ball on:
 *   Q   QB, IR, a Sleeper "starter", his team has played, no stats -> no slot
 *   Q2  QB, priced, still to play                                   -> the QB slot
 *   A   RB on the bench, played and final, 25 points                -> the RB slot, "final"
 *   W   WR, game in progress, 1 point so far, the best WR line      -> the WR slot, "PLAYING"
 *   W2  WR, priced, the lowest line                                 -> bench
 * The total banks A and W's points and projects only Q2.
 *
 * Root For/Against, same league: Sleeper's matchup row still carries the
 * stale starters (Q, W2, W) and their points (1). The score is the best
 * lineup of points so far (A 25 + W 1), and the list is who is still to
 * finish in the best lineup (Q2, W), not the stale starters (W2, Q).
 *
 *   node tests/best_ball_played.test.js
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

const priced = (pos, stat) => oa.players.map((p) => {
  const id = idByKey.get(key(p.name));
  const e = id && pm.players[id];
  const s = p.stats[stat];
  if (!e || e[1] !== pos || !e[2] || !s || s.line == null) return null;
  return { name: p.name, id, team: tk(e[2]), line: s.line };
}).filter(Boolean);
const qbs = priced("QB", "pass_yds"), rbs = priced("RB", "rush_yds");
const wrs = priced("WR", "rec_yds").sort((a, b) => b.line - a.line);
const W = wrs[0], W2 = wrs[wrs.length - 1];
const Q2 = qbs.find((q) => q.team !== W.team);
const A = rbs.find((r) => ![W.team, Q2 && Q2.team].includes(r.team));
// Q: any QB on a team with no line here, whose teammate's stats say his game is over
const Qid = Object.keys(pm.players).find((id) => pm.players[id][1] === "QB" && pm.players[id][2] &&
  ![W.team, W2.team, Q2 && Q2.team, A && A.team].includes(tk(pm.players[id][2])));
if (!W || !W2 || W === W2 || !Q2 || !A || !Qid) { console.log("SKIP: could not build a roster from the board"); process.exit(0); }
const Qteam = tk(pm.players[Qid][2]);
const mateId = Object.keys(pm.players).find((id) => id !== Qid && tk(pm.players[id][2] || "") === Qteam);
const Qname = pm.players[Qid][0];
console.log("Q " + Qname + " (IR)  Q2 " + Q2.name + "  A " + A.name + " (final)  W " + W.name + " (playing)  W2 " + W2.name);

const ids = [Qid, Q2.id, A.id, W.id, W2.id];
const league = { league_id: "L1", name: "Best Ball", total_rosters: 2, status: "in_season",
  roster_positions: ["QB", "RB", "WR", "BN", "BN"], settings: { best_ball: 1 },
  scoring_settings: { rec: 0.5, rush_yd: 0.1, rec_yd: 0.1, pass_yd: 0.04, pass_td: 4 } };
const rosters = [
  { owner_id: "u1", roster_id: 1, players: ids, starters: [Qid, W2.id, W.id] },
  { owner_id: "u2", roster_id: 2, players: [], starters: [] },
];
const stats = {
  [A.id]: { gp: 1, pts_half_ppr: 25, rush_yd: 250 },
  [W.id]: { gp: 1, pts_half_ppr: 1, rec: 1, rec_yd: 5 },
  [mateId]: { gp: 1, pts_half_ppr: 3 },
};
const schedule = [
  { week: wk.week, home: A.team, away: "ZZA", status: "complete" },
  { week: wk.week, home: W.team, away: "ZZB", status: "in_game" },
  { week: wk.week, home: Qteam, away: "ZZC", status: "complete" },
];
const players = { ...pm.players, [Qid]: [Qname, "QB", pm.players[Qid][2], "IR", "Thumb"] };
// Every game on the board kicks off in three hours, so who has played is
// decided by the stats and the schedule above, not by today's clock.
const soon = new Date(Date.now() + 3 * 3600 * 1000).toISOString();
const gl = read("gamelines.json");
const files = {
  "gamelines.json": { ...gl, games: gl.games.map((g) => ({ ...g, kickoff: soon, lockedAtKickoff: false })) },
  "oddsapi.json": { ...oa, players: oa.players.map((p) => ({ ...p, kickoffTime: soon, lockedAtKickoff: false })) },
  "weekly.json": { ...wk, players: wk.players.map((p) => ({ ...p, lockedAtKickoff: false })) },
};
const routes = [
  [/\/user\/tester$/, { user_id: "u1", username: "tester", display_name: "tester" }],
  [/\/user\/u1\/leagues\/nfl\/\d+$/, [league]],
  [/\/league\/L1\/rosters$/, rosters],
  [/\/league\/L1\/users$/, []],
  [/\/league\/L1\/matchups\/\d+$/, [
    { roster_id: 1, matchup_id: 1, starters: [Qid, W2.id, W.id], players: ids, points: 1,
      starters_points: [0, 0, 1], players_points: { [A.id]: 25, [W.id]: 1 } },
    { roster_id: 2, matchup_id: 1, starters: [], players: [], points: 0, players_points: {} },
  ]],
  [/\/stats\/nfl\/regular\//, stats],
  [/\/schedule\/nfl\/regular\/\d+$/, schedule],
];

const dom = new JSDOM(html, { runScripts: "outside-only", url: "https://example.test/lineup/#sleeper",
                              pretendToBeVisual: true });
const { window } = dom;
window.localStorage.setItem("nflprops.sleeperUser", "tester");
window.fetch = async (u) => {
  const s = String(u);
  if (s.startsWith("https://api.sleeper.app")) {
    const hit = routes.find(([re]) => re.test(s.split("?")[0]));
    return hit ? { ok: true, status: 200, json: async () => hit[1] } : { ok: false, status: 404, json: async () => null };
  }
  if (s.startsWith("https://api.sleeper.com")) return { ok: false, status: 503, json: async () => null };
  const name = s.split("/").pop().split("?")[0];
  if (name === "sleeper_players.json") return { ok: true, status: 200, json: async () => ({ ...pm, players }) };
  if (files[name]) return { ok: true, status: 200, json: async () => files[name] };
  const f = path.join(dataDir, name);
  if (fs.existsSync(f)) return { ok: true, status: 200, json: async () => read(name) };
  return { ok: false, status: 404, json: async () => null };
};
const errors = [];
window.addEventListener("error", (e) => errors.push(String(e.error || e.message)));
window.console.warn = () => {};
window.eval(appSrc);

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  await wait(1500);
  const $out = window.document.getElementById("sleeper-output");
  const table = $out && $out.querySelector("table");
  const rows = table ? [...table.querySelectorAll("tbody tr")] : [];
  const txt = (r) => r ? r.textContent.replace(/\s+/g, " ") : "none";
  check("signed in and drew the lineup", rows.length === 3, rows.map(txt).join(" | "));
  check("no script errors", errors.length === 0, errors.join(" | "));
  check("says it is best ball", /Best ball/.test($out.textContent));
  const slot = (label) => rows.find((tr) => (tr.querySelector(".slot-badge") || {}).textContent === label);
  const qb = slot("QB"), rb = slot("RB"), wr = slot("WR");
  check("the IR quarterback holds no slot; " + Q2.name + " has it", txt(qb).includes(Q2.name) && !txt(qb).includes(Qname), txt(qb));
  check("nothing reads 'slot locked at kickoff'", !/slot locked at kickoff/.test($out.textContent));
  check(A.name + " (bench, played, 25 pts) takes the RB slot, final", txt(rb).includes(A.name) && /PLAYED/.test(txt(rb)) && /final/.test(txt(rb)) && !/slot spent/.test(txt(rb)), txt(rb));
  check(W.name + " (game on) keeps the WR slot, playing", txt(wr).includes(W.name) && /PLAYING/.test(txt(wr)) && /in progress/.test(txt(wr)), txt(wr));
  const total = ($out.querySelector(".sitstart-total") || {}).textContent || "";
  const m = total.match(/Banked ([\d.]+) so far \(1 still playing\) \+ projected ([\d.]+) = ([\d.]+)/);
  check("the total banks 25 + 1 and projects only the quarterback", m && +m[1] === 26 && Math.abs(+m[1] + +m[2] - +m[3]) < 0.11, total);
  const bench = [...$out.querySelectorAll(".bench-row")].map(txt).join(" | ");
  check(W2.name + " (lowest line) is on the bench", bench.includes(W2.name), bench);
  check("the copy does not call the lineup projections only, or say it covers only who is left",
    !/market's projected best lineup|only covers who is left to play/.test($out.textContent) &&
    /compete for the slots/.test($out.textContent));


  // Root For/Against
  const tab = [...window.document.querySelectorAll(".view-tab")].find((t) => /Root/i.test(t.textContent));
  if (tab) tab.click();
  await wait(1200);
  const $root = window.document.getElementById("rooting-output");
  const rt = $root ? $root.textContent.replace(/\s+/g, " ") : "";
  check("Root For/Against opened", !!tab && /Root FOR/i.test(rt), rt.slice(0, 120));
  check("scores the best lineup so far (26.0), not Sleeper's stale starters (1.0)",
    /you have scored 26\.0 against 0\.0/.test(rt) && /Best ball/.test(rt), rt.slice(0, 240));
  const forList = [...$root.querySelectorAll(".root-col")][0];
  const ft = forList ? forList.textContent.replace(/\s+/g, " ") : "";
  check("roots for " + Q2.name + " and " + W.name + " (playing): the best lineup still to finish",
    ft.includes(Q2.name) && ft.includes(W.name), ft);
  check("not for " + W2.name + " (a stale starter out of the best lineup), " + Qname + " (IR, game over) or " + A.name + " (final)",
    !ft.includes(W2.name) && !ft.includes(Qname) && !ft.includes(A.name), ft);

  console.log("\n" + pass + " passed, " + fail + " failed");
  process.exit(fail ? 1 : 0);
})();

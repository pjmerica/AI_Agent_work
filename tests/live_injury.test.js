/* Injury statuses read live from Sleeper at sign-in (2026-12-09).
 *
 * Wednesday 2026-12-09: the site's player map was 28 hours old (GitHub had
 * started that week's Tuesday scrape 11 hours late and not yet run
 * Wednesday's), and 96 of its 926 players read differently from Sleeper: Tee
 * Higgins still Out on last week's report, Josh Jacobs on Wednesday's and not
 * tagged at all. Sign-in now reads Sleeper's weekly projections feed, which
 * carries every player's current status, and lays it over the map.
 *
 * This drives the real page through a faked Sleeper sign-in twice:
 *
 *   feed up:   Out in the map, Questionable live   -> tagged Questionable
 *              healthy in the map, Out live        -> tagged Out
 *              Out in the map, cleared live        -> ranked, no tag
 *              a roster id the map lacks           -> named from the feed
 *              the status line and each tag's tooltip say live, and when
 *   tab left open: shown again inside ten minutes -> no new read; after ten
 *              -> read again, and a new Out appears without signing in
 *   feed down: the map's statuses, and the status line gives the map's time
 *
 *   node tests/live_injury.test.js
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

// ---- data: every game three hours out, so nobody has played yet -----------
const gl = read("gamelines.json"), oa = read("oddsapi.json"), wk = read("weekly.json");
const pm = read("sleeper_players.json");
const soon = new Date(Date.now() + 3 * 3600 * 1000).toISOString();
const key = (n) => n.toLowerCase().replace(/[.']/g, "").replace(/\s+(jr|sr|ii|iii|iv|v)$/, "").trim();
const idByKey = new Map(Object.entries(pm.players).map(([id, e]) => [key(e[0]), id]));
const realKick = (gl.games || []).map((g) => Date.parse(g.kickoff)).filter(isFinite);
const firstKick = Math.min(...realKick);
const games = new Set((gl.games || []).filter((g) => Date.parse(g.kickoff) < firstKick + 6 * 86400e3)
  .map((g) => g.matchup));
const seen = new Set();
const byPos = (pos) => oa.players.filter((p) => {
  const id = idByKey.get(key(p.name));
  if (!games.has(p.matchup) || !id || pm.players[id][1] !== pos) return false;
  if (seen.has(key(p.name) + pos)) return false;
  seen.add(key(p.name) + pos);
  return pos === "RB" ? !!p.stats.rush_yds : !!(p.stats.rec_yds || p.stats.pass_yds);
});
const rbs = byPos("RB"), wrs = byPos("WR"), qbs = byPos("QB"), tes = byPos("TE");
if (rbs.length < 3 || wrs.length < 3 || !qbs.length || !tes.length) {
  console.log("SKIP: the board is too thin today to build a roster (" +
    [rbs.length, wrs.length, qbs.length, tes.length].join("/") + ")");
  process.exit(0);
}
const [A, B, RB3] = rbs;      // A: Out -> Questionable live; B: healthy -> Out live
const [C, WR2, WR3] = wrs;    // C: Out -> cleared live
const QB = qbs[0], TE = tes[0];
const roster = [QB, A, B, RB3, C, WR2, WR3, TE];
const idOf = (p) => idByKey.get(key(p.name));
const NEW_ID = "99999901", NEW_NAME = "Testy McNewsigning";
console.log("roster: " + roster.map((p) => p.name).join(", ") + " + " + NEW_NAME);

// The mirrored map: A and C Out, everyone else on the roster healthy.
const pmFake = { ...pm, lastUpdated: "2026-12-08T21:38:08+00:00", players: { ...pm.players } };
for (const p of roster) {
  const e = pm.players[idOf(p)];
  pmFake.players[idOf(p)] = (p === A || p === C) ? [e[0], e[1], e[2], "Out", "Groin"] : [e[0], e[1], e[2]];
}
// Sleeper's feed: every map player as the map has him, then the changes.
const liveStatus = new Map([[idOf(A), ["Questionable", "Groin"]], [idOf(B), ["Out", "Knee"]],
                            [idOf(C), ["", ""]]]);
// Built on each request, so a test can change a status between reads.
const liveRows = () => Object.entries(pmFake.players).map(([pid, e]) => {
  const [st, part] = liveStatus.get(pid) || [e[3] || "", e[4] || ""];
  const [first, ...rest] = e[0].split(" ");
  return { player_id: pid, team: e[2], player: { first_name: first, last_name: rest.join(" "),
    position: e[1], team: e[2], injury_status: st || null, injury_body_part: part || null } };
}).concat([{ player_id: NEW_ID, team: "ATL", player: { first_name: "Testy",
  last_name: "McNewsigning", position: "WR", team: "ATL", injury_status: null } }]);

const slots = ["QB", "RB", "RB", "WR", "WR", "TE", "FLEX"];
const ids = roster.map(idOf);
const league = { league_id: "L1", name: "Test League", total_rosters: 2, status: "in_season",
  roster_positions: slots.concat(["BN", "BN", "BN"]), settings: {},
  scoring_settings: { rec: 0.5, pass_td: 4 } };
const rosters = [
  { owner_id: "u1", roster_id: 1, players: ids.concat([NEW_ID]), starters: ids.slice(0, slots.length) },
  { owner_id: "u2", roster_id: 2, players: [], starters: [] },
];
const sleeperRoutes = [
  [/\/state\/nfl$/, { season: wk.season, week: wk.week || 14, season_type: "regular" }],
  [/\/user\/tester$/, { user_id: "u1", username: "tester", display_name: "tester" }],
  [/\/user\/u1\/leagues\/nfl\/\d+$/, [league]],
  [/\/league\/L1\/rosters$/, rosters],
  [/\/league\/L1\/users$/, []],
  [/\/league\/L1\/matchups\/\d+$/, []],
  [/\/stats\/nfl\/regular\//, {}],
];
const fixKick = (d) => ({ ...d, players: (d.players || []).map((p) => {
  const q = { ...p };
  if (typeof q.kickoff === "string" && /^\d{4}-\d{2}-\d{2}T/.test(q.kickoff)) q.kickoff = soon;
  if (typeof q.kickoffTime === "string") q.kickoffTime = soon;
  return q;
}) });
const files = { "gamelines.json": { ...gl, games: gl.games.map((g) => ({ ...g, kickoff: soon })) },
                "oddsapi.json": fixKick(oa), "weekly.json": fixKick(wk),
                "sleeper_players.json": pmFake };

async function signIn(feedUp) {
  const dom = new JSDOM(html, { runScripts: "outside-only", url: "https://example.test/lineup/#sleeper",
                                pretendToBeVisual: true });
  const { window } = dom;
  window.localStorage.setItem("nflprops.sleeperUser", "tester");
  const asked = [];
  window.fetch = async (u) => {
    const s = String(u);
    if (s.startsWith("https://api.sleeper.com/")) {
      asked.push(s);
      return feedUp ? { ok: true, status: 200, json: async () => liveRows() }
                    : { ok: false, status: 503, json: async () => null };
    }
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
  window.console.warn = () => {};   // the feed-down run warns, as it should
  window.eval(appSrc);
  await new Promise((r) => setTimeout(r, 1500));
  // What the page shows now; called again after a refresh.
  const look = () => {
    const $out = window.document.getElementById("sleeper-output");
    const $status = window.document.getElementById("sleeper-status");
    const rows = [...$out.querySelectorAll("table tbody tr")];
    const rowOf = (p) => rows.find((tr) => key((tr.querySelector(".pname") || {}).textContent || "") === key(p.name));
    const tagEl = (p) => { const r = rowOf(p); return r && r.querySelector(".injury-tag[title]"); };
    const tagOf = (p) => { const t = tagEl(p); return t ? t.textContent : ""; };
    const injuredHead = [...$out.querySelectorAll(".sitstart-section")].find((h) => /^Injured/.test(h.textContent));
    const injured = injuredHead && injuredHead.nextElementSibling ? injuredHead.nextElementSibling.textContent : "";
    return { window, errors, asked, rows, rowOf, tagEl, tagOf, injured, look,
             text: $out.textContent.replace(/\s+/g, " "),
             status: $status ? $status.textContent : "" };
  };
  return look();
}

(async () => {
  console.log("=== Sleeper's feed answers ===");
  let r = await signIn(true);
  check("signed in and rendered a lineup", r.rows.length > 0, r.text.slice(0, 160));
  check("no script errors", r.errors.length === 0, r.errors.join(" | "));
  check("asked Sleeper's weekly feed for this season and week, all six positions",
    r.asked.length === 1 && r.asked[0].includes("/projections/nfl/" + wk.season + "/") &&
    ["QB", "RB", "WR", "TE", "K", "DEF"].every((p) => r.asked[0].includes("position%5B%5D=" + p)),
    r.asked.join(" "));
  check(A.name + ": Out in the map, Questionable live -> tagged Questionable",
    /^Questionable \(Groin\)/.test(r.tagOf(A)), r.tagOf(A) || "(no tag)");
  check(B.name + ": healthy in the map, Out live -> tagged Out",
    /Out \(Knee\)/.test(r.tagOf(B)) || (!r.rowOf(B) && key(r.injured).includes(key(B.name))),
    r.tagOf(B) || "(no tag, not listed injured)");
  check(C.name + ": Out in the map, cleared live -> ranked with no tag",
    !!r.rowOf(C) && r.tagOf(C) === "", r.rowOf(C) ? r.tagOf(C) : "not ranked");
  check("a roster id the map lacks is named from the feed",
    r.text.includes(NEW_NAME) && !r.text.includes("Unknown (" + NEW_ID + ")"),
    r.text.includes("Unknown (" + NEW_ID + ")") ? "still Unknown" : "name missing");
  check("the status line says the statuses are live, and when",
    /injuries live from Sleeper \(\d{1,2}:\d\d [AP]M\)/.test(r.status), r.status);
  check("a tag's tooltip says where its status came from",
    /Read from Sleeper at \d{1,2}:\d\d [AP]M/.test((r.tagEl(A) || {}).title || ""),
    (r.tagEl(A) || {}).title);

  console.log("=== the tab is left open, and a status changes ===");
  const { window } = r;
  const realNow = window.Date.now.bind(window.Date);
  liveStatus.set(idOf(A), ["Out", "Hamstring"]);
  // Shown again five minutes on: inside the CDN's ten, so no new read.
  window.Date.now = () => realNow() + 5 * 60e3;
  window.document.dispatchEvent(new window.Event("visibilitychange"));
  await new Promise((res) => setTimeout(res, 400));
  check("within ten minutes, coming back does not read again", r.asked.length === 1, r.asked.length);
  // Eleven minutes on: read again, and the page follows.
  window.Date.now = () => realNow() + 11 * 60e3;
  window.document.dispatchEvent(new window.Event("visibilitychange"));
  await new Promise((res) => setTimeout(res, 600));
  const r2 = r.look();
  check("after ten minutes, coming back reads Sleeper again", r.asked.length === 2, r.asked.length);
  check(A.name + "'s new Out is shown without signing in again",
    /Out \(Hamstring\)/.test(r2.tagOf(A)) || (!r2.rowOf(A) && key(r2.injured).includes(key(A.name))),
    r2.tagOf(A) || "(no tag)");
  check("no script errors through the refresh", r.errors.length === 0, r.errors.join(" | "));
  liveStatus.set(idOf(A), ["Questionable", "Groin"]);

  console.log("=== Sleeper's feed is down ===");
  r = await signIn(false);
  check("still signs in and renders", r.rows.length > 0 && r.errors.length === 0, r.errors.join(" | "));
  check(A.name + " keeps the map's Out", /Out \(Groin\)/.test(r.tagOf(A)) ||
    (!r.rowOf(A) && key(r.injured).includes(key(A.name))), r.tagOf(A) || "(no tag)");
  check(C.name + " keeps the map's Out", /Out \(Groin\)/.test(r.tagOf(C)) ||
    (!r.rowOf(C) && key(r.injured).includes(key(C.name))), r.tagOf(C) || "(no tag)");
  check("the status line gives the map's time instead",
    /injuries as of /.test(r.status) && !/live/.test(r.status), r.status);
  const tipA = (r.tagEl(A) || r.tagEl(C) || {}).title || "";
  check("and a tag's tooltip says it is the site's copy",
    /live feed did not answer, so this is the site's copy from /.test(tipA) ||
    (!r.tagEl(A) && !r.tagEl(C)), tipA);

  console.log("\n" + pass + " passed, " + fail + " failed");
  process.exit(fail ? 1 : 0);
})();

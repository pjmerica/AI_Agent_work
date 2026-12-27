/* Root For/Against names leagues with no matchup this week (2026-12-27).
 *
 * In the fantasy playoffs a team that is out, or on a bye, has no matchup id,
 * and after the last fantasy week Sleeper returns none at all. Such a league
 * dropped out of the totals without a word, and with every league idle the
 * page said only "No matchups found for this week". A playoff week's rows
 * carry no matchup ids at all until the round before is final, so a league
 * nobody is paired in yet must not be called "out of the playoffs".
 *
 *   node tests/root_idle_leagues.test.js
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

const oa = read("oddsapi.json"), pm = read("sleeper_players.json");
const key = (n) => n.toLowerCase().replace(/[.']/g, "").replace(/\s+(jr|sr|ii|iii|iv|v)$/, "").trim();
const idByKey = new Map(Object.entries(pm.players).map(([id, e]) => [key(e[0]), id]));
const qb = oa.players.map((p) => {
  const id = idByKey.get(key(p.name));
  return id && pm.players[id][1] === "QB" && p.stats.pass_yds && p.stats.pass_yds.line != null
    ? { name: p.name, id } : null;
}).filter(Boolean)[0];
if (!qb) { console.log("SKIP: no priced quarterback on the board"); process.exit(0); }

// Every game kicks off in three hours, so nobody has played yet.
const soon = new Date(Date.now() + 3 * 3600 * 1000).toISOString();
const gl = read("gamelines.json"), wk = read("weekly.json");
const files = {
  "gamelines.json": { ...gl, games: gl.games.map((g) => ({ ...g, kickoff: soon, lockedAtKickoff: false })) },
  "oddsapi.json": { ...oa, players: oa.players.map((p) => ({ ...p, kickoffTime: soon, lockedAtKickoff: false })) },
  "weekly.json": { ...wk, players: wk.players.map((p) => ({ ...p, lockedAtKickoff: false })) },
};
const lg = (id, name) => ({ league_id: id, name, total_rosters: 2, status: "in_season",
  roster_positions: ["QB", "BN"], settings: {}, scoring_settings: { pass_yd: 0.04, pass_td: 4 } });
const rosters = [
  { owner_id: "u1", roster_id: 1, players: [qb.id], starters: [qb.id] },
  { owner_id: "u2", roster_id: 2, players: [], starters: [] },
];
const playing = [{ roster_id: 1, matchup_id: 1, starters: [qb.id], players: [qb.id], points: 0 },
                 { roster_id: 2, matchup_id: 1, starters: [], players: [], points: 0 }];
// Out of the playoffs: others are paired, this team is not.
const out = [{ roster_id: 1, matchup_id: null, starters: [qb.id], players: [qb.id], points: 0 },
             { roster_id: 2, matchup_id: 1, starters: [], players: [], points: 0 },
             { roster_id: 3, matchup_id: 1, starters: [], players: [], points: 0 }];
// A playoff week before the round before it is final: every row, no ids
// (what Sleeper returned for week 17 on 2026-12-27).
const unpaired = [{ roster_id: 1, matchup_id: null, starters: [], players: [qb.id], points: 0 },
                  { roster_id: 2, matchup_id: null, starters: [], players: [], points: 0 }];

function run(leagues) {
  const routes = [
    [/\/user\/tester$/, { user_id: "u1", username: "tester", display_name: "tester" }],
    [/\/user\/u1\/leagues\/nfl\/\d+$/, leagues.map((x) => x.league)],
    [/\/stats\/nfl\/regular\//, {}],
    [/\/schedule\/nfl\/regular\/\d+$/, []],
  ];
  for (const x of leagues) {
    const id = x.league.league_id;
    routes.push([new RegExp("/league/" + id + "/rosters$"), rosters],
                [new RegExp("/league/" + id + "/users$"), []],
                [new RegExp("/league/" + id + "/matchups/\\d+$"), x.matchups]);
  }
  const dom = new JSDOM(html, { runScripts: "outside-only", url: "https://example.test/lineup/#rooting",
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
    if (files[name]) return { ok: true, status: 200, json: async () => files[name] };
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
async function rootText(leagues) {
  const { window, errors } = run(leagues);
  await wait(1200);
  const tab = [...window.document.querySelectorAll(".view-tab")].find((t) => /Root/i.test(t.textContent));
  if (tab) tab.click();
  await wait(1200);
  const $o = window.document.getElementById("rooting-output");
  const t = $o ? $o.textContent.replace(/\s+/g, " ") : "";
  window.close();
  return { t, errors };
}
(async () => {
  let { t, errors } = await rootText([{ league: lg("L1", "Still Playing"), matchups: playing },
                                      { league: lg("L2", "Knocked Out"), matchups: out }]);
  check("no script errors", errors.length === 0, errors.join(" | "));
  check("the live league is totalled", /Across all your matchups/.test(t), t.slice(0, 160));
  check("the idle league is named, with why", /No matchup this week in Knocked Out: out of the playoffs or on a bye/.test(t), t.slice(0, 300));
  check("the live league is not called idle", !/in [^.:]*Still Playing/.test(t));

  ({ t, errors } = await rootText([{ league: lg("L1", "Still Playing"), matchups: playing },
                                   { league: lg("L4", "Waiting"), matchups: unpaired }]));
  check("a league nobody is paired in yet is not called 'out of the playoffs'",
    /Sleeper has not paired this week's matchups in Waiting/.test(t) && !/Waiting: out of the playoffs/.test(t), t.slice(0, 300));

  ({ t, errors } = await rootText([{ league: lg("L2", "Knocked Out"), matchups: out }]));
  check("every league idle: says none has a matchup, names it, says why",
    /None of your teams has a matchup to root for yet\. No matchup this week in Knocked Out: out of the playoffs/.test(t), t.slice(0, 200));

  ({ t, errors } = await rootText([{ league: lg("L3", "Season Over"), matchups: [] }]));
  check("an empty matchup list (past the last week) says Sleeper has not paired it", /None of your teams has a matchup to root for yet\. Sleeper has not paired this week's matchups in Season Over/.test(t), t.slice(0, 200));

  // Start/Sit: a knocked-out team's league says its lineup does not count.
  {
    const { window, errors } = run([{ league: lg("L1", "Still Playing"), matchups: playing },
                                    { league: lg("L2", "Knocked Out"), matchups: out },
                                    { league: lg("L4", "Waiting"), matchups: unpaired }]);
    await wait(2000);
    const chips = [...window.document.querySelectorAll("#sleeper-league-chips button")];
    const chip = (n) => chips.find((c) => c.textContent.includes(n));
    check("Start/Sit: no script errors", errors.length === 0, errors.join(" | "));
    check("Start/Sit: the knocked-out league's chip says no game",
      chip("Knocked Out") && /no game/.test(chip("Knocked Out").textContent), chips.map((c) => c.textContent).join(" | "));
    check("Start/Sit: the others' chips do not",
      chip("Still Playing") && !/no game/.test(chip("Still Playing").textContent) &&
      chip("Waiting") && !/no game/.test(chip("Waiting").textContent));
    const show = async (n) => { chip(n).click(); await wait(300);
      return window.document.getElementById("sleeper-output").textContent.replace(/\s+/g, " "); };
    check("Start/Sit: the knocked-out league says this lineup does not count",
      /No matchup this week\. Your team is out of the playoffs or on a bye/.test(await show("Knocked Out")));
    check("Start/Sit: a league nobody is paired in yet says nothing of the kind",
      !/No matchup this week/.test(await show("Waiting")));
    check("Start/Sit: nor does a league with a game", !/No matchup this week/.test(await show("Still Playing")));
    window.close();
  }

  console.log("\n" + pass + " passed, " + fail + " failed");
  process.exit(fail ? 1 : 0);
})();

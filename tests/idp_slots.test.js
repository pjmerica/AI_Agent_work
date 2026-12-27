/* Defensive-player (IDP) slots say what is going on (2026-12-27).
 *
 * No market prices a linebacker, and the player map holds offense, kickers
 * and team defenses only. So in a league that starts defenders every IDP slot
 * read "nobody eligible" (as if the roster had no linebacker) and every
 * defender was listed "Not recognised ... usually a very recent signing".
 *
 * Drives the real page through a faked Sleeper sign-in:
 *   slots QB / LB / IDP_FLEX; roster: a priced QB and a defender the map
 *   does not know.
 *   -> the QB slot is filled; LB and IDP say no market prices defenders;
 *      nothing reads "nobody eligible"; the Not recognised note names
 *      defensive players. A league without IDP slots keeps the old note.
 *
 *   node tests/idp_slots.test.js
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
const DEFENDER = "99999901";   // not in the map, as no IDP player is

// Every game kicks off in three hours, so nobody has played yet.
const soon = new Date(Date.now() + 3 * 3600 * 1000).toISOString();
const gl = read("gamelines.json"), wk = read("weekly.json");
const files = {
  "gamelines.json": { ...gl, games: gl.games.map((g) => ({ ...g, kickoff: soon, lockedAtKickoff: false })) },
  "oddsapi.json": { ...oa, players: oa.players.map((p) => ({ ...p, kickoffTime: soon, lockedAtKickoff: false })) },
  "weekly.json": { ...wk, players: wk.players.map((p) => ({ ...p, lockedAtKickoff: false })) },
};

function run(slots) {
  const league = { league_id: "L1", name: "IDP League", total_rosters: 2, status: "in_season",
    roster_positions: slots.concat(["BN"]), settings: {},
    scoring_settings: { rec: 1, pass_yd: 0.04, pass_td: 4, rush_yd: 0.1, rec_yd: 0.1 } };
  const rosters = [
    { owner_id: "u1", roster_id: 1, players: [qb.id, DEFENDER], starters: [qb.id, DEFENDER] },
    { owner_id: "u2", roster_id: 2, players: [], starters: [] },
  ];
  const routes = [
    [/\/user\/tester$/, { user_id: "u1", username: "tester", display_name: "tester" }],
    [/\/user\/u1\/leagues\/nfl\/\d+$/, [league]],
    [/\/league\/L1\/rosters$/, rosters],
    [/\/league\/L1\/users$/, []],
    [/\/league\/L1\/matchups\/\d+$/, []],
    [/\/stats\/nfl\/regular\//, {}],
    [/\/schedule\/nfl\/regular\/\d+$/, []],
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
(async () => {
  console.log("QB " + qb.name + "  defender id " + DEFENDER);
  let { window, errors } = run(["QB", "LB", "IDP_FLEX"]);
  await wait(1500);
  let $out = window.document.getElementById("sleeper-output");
  let text = $out ? $out.textContent.replace(/\s+/g, " ") : "";
  const rows = $out ? [...$out.querySelectorAll("table.slot-table tbody tr")] : [];
  const rowFor = (label) => rows.find((tr) => (tr.querySelector(".slot-badge") || {}).textContent === label);
  const txt = (r) => r ? r.textContent.replace(/\s+/g, " ") : "none";
  check("signed in and drew the lineup", rows.length >= 3, text.slice(0, 160));
  check("no script errors", errors.length === 0, errors.join(" | "));
  check("the QB slot has " + qb.name, txt(rowFor("QB")).includes(qb.name), txt(rowFor("QB")));
  check("the LB slot says no market prices defenders", /no market prices these/.test(txt(rowFor("LB"))), txt(rowFor("LB")));
  check("IDP_FLEX is labelled IDP and says the same", /no market prices these/.test(txt(rowFor("IDP"))), txt(rowFor("IDP")));
  check("nothing reads 'nobody eligible'", !/nobody eligible/.test(text));
  check("the Not recognised note names defensive players", /starts defensive players/.test(text), text.slice(-400));
  window.close();

  ({ window, errors } = run(["QB", "RB"]));
  await wait(1500);
  $out = window.document.getElementById("sleeper-output");
  text = $out ? $out.textContent.replace(/\s+/g, " ") : "";
  check("without IDP slots: an empty RB slot still reads 'nobody eligible'", /nobody eligible/.test(text), text.slice(0, 200));
  check("without IDP slots: the note keeps 'usually a very recent signing'",
    /Usually a very recent signing/.test(text) && !/defensive players/.test(text), text.slice(-300));
  window.close();

  console.log("\n" + pass + " passed, " + fail + " failed");
  process.exit(fail ? 1 : 0);
})();

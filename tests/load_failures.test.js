/* What the page says when something it needs did not load (2026-12-27).
 *
 *   - Sleeper unreachable at sign-in -> "could not be reached", not "no such
 *     user", and the remembered username is kept
 *   - Sleeper answers "no such user" -> says so, and forgets the remembered
 *     name (the home page saves it before checking; it was retried forever)
 *   - one league's rosters fail -> that league is named, the others load
 *   - the sportsbook file fails -> a notice that the numbers are Kalshi's
 *     alone, with the views left up (only both files failing hides them)
 *
 *   node tests/load_failures.test.js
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
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const pm = read("sleeper_players.json");
const someIds = Object.keys(pm.players).filter((id) => ["QB", "RB", "WR"].includes(pm.players[id][1])).slice(0, 6);
const league = (id, name) => ({ league_id: id, name, total_rosters: 2, status: "in_season",
  roster_positions: ["QB", "RB", "WR", "BN"], settings: {}, scoring_settings: { rec: 0.5 } });
const rosters = [{ owner_id: "u1", roster_id: 1, players: someIds, starters: someIds.slice(0, 3) }];

// One page, with the Sleeper answers and missing files given per case.
async function run({ user, failRosters = [], missing = [], hash = "#sleeper" }) {
  const dom = new JSDOM(html, { runScripts: "outside-only", url: "https://example.test/lineup/" + hash,
                                pretendToBeVisual: true });
  const { window } = dom;
  window.localStorage.setItem("nflprops.sleeperUser", "tester");
  window.fetch = async (u) => {
    const s = String(u).split("?")[0];
    if (s.startsWith("https://api.sleeper.com")) return { ok: false, status: 503, json: async () => null };
    if (s.startsWith("https://api.sleeper.app")) {
      if (/\/user\/tester$/.test(s)) {
        if (user === "down") throw new TypeError("Failed to fetch");
        return { ok: true, status: 200, json: async () => user };
      }
      if (/\/user\/u1\/leagues\//.test(s)) return { ok: true, status: 200, json: async () => [league("L1", "Alpha League"), league("L2", "Beta League")] };
      const m = /\/league\/(L\d)\/rosters$/.exec(s);
      if (m) return failRosters.includes(m[1]) ? { ok: false, status: 500, json: async () => null }
                                              : { ok: true, status: 200, json: async () => rosters };
      if (/\/stats\//.test(s)) return { ok: true, status: 200, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => [] };
    }
    const name = s.split("/").pop();
    if (missing.includes(name)) return { ok: false, status: 404, json: async () => null };
    const f = path.join(dataDir, name);
    if (fs.existsSync(f)) return { ok: true, status: 200, json: async () => read(name) };
    return { ok: false, status: 404, json: async () => null };
  };
  const errors = [];
  window.addEventListener("error", (e) => errors.push(String(e.error || e.message)));
  window.eval(appSrc);
  await wait(1500);
  return { window, errors, doc: window.document };
}

(async () => {
  console.log("=== Sleeper unreachable ===");
  let { window, errors, doc } = await run({ user: "down" });
  let out = (doc.getElementById("sleeper-output") || {}).textContent || "";
  check("says Sleeper could not be reached", /could not be reached/.test(out), out.slice(0, 120));
  check("does not blame the username", !/No Sleeper account/.test(out), out.slice(0, 120));
  check("keeps the remembered username", window.localStorage.getItem("nflprops.sleeperUser") === "tester");
  check("no script errors", !errors.length, errors.join(" | "));

  console.log("=== no such user ===");
  ({ window, errors, doc } = await run({ user: null }));
  out = (doc.getElementById("sleeper-output") || {}).textContent || "";
  check("says there is no such account", /No Sleeper account found/.test(out), out.slice(0, 120));
  check("forgets the remembered username", window.localStorage.getItem("nflprops.sleeperUser") === null,
    String(window.localStorage.getItem("nflprops.sleeperUser")));

  console.log("=== one league's rosters fail ===");
  ({ window, errors, doc } = await run({ user: { user_id: "u1", username: "tester", display_name: "tester" }, failRosters: ["L2"] }));
  const status = (doc.getElementById("sleeper-status") || {}).textContent || "";
  check("signed in with the league that loaded", /1 league/.test(status), status);
  check("names the league that did not", /Beta League/.test(status), status);

  console.log("=== the sportsbook file fails ===");
  ({ window, errors, doc } = await run({ user: null, missing: ["oddsapi.json"], hash: "#proj" }));
  const note = doc.getElementById("data-load-error");
  check("a notice is shown", !!note, "none");
  check("it says the numbers are Kalshi's alone", note && /Kalshi's alone/.test(note.textContent), note && note.textContent);
  check("the views stay up", !doc.body.classList.contains("lines-unloaded"));
  check("no script errors", !errors.length, errors.join(" | "));

  console.log("=== both line files fail ===");
  ({ window, errors, doc } = await run({ user: null, missing: ["oddsapi.json", "weekly.json"], hash: "#proj" }));
  const note2 = doc.getElementById("data-load-error");
  check("the full notice is shown", note2 && /could not be loaded/.test(note2.textContent) && /Nothing on this page/.test(note2.textContent),
    note2 && note2.textContent);
  check("the views are hidden", doc.body.classList.contains("lines-unloaded"));

  console.log("\n" + pass + " passed, " + fail + " failed");
  process.exit(fail ? 1 : 0);
})();

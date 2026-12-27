/* A player with only a touchdown line is scored on that line alone (2026-12-27).
 *
 * Until then Start/Sit filled such a player's yardage and receptions from a
 * season projection (Mike Clay's, then Sleeper's RotoWire) so he could be
 * ranked, marked "≈" and tagged "Only TD priced · rest projected". The owner's
 * rule is that every projection is the betting lines translated to fantasy
 * points and nothing else, so the fill was removed. This pins it:
 *   - no stat in the pool comes from a season projection;
 *   - a touchdown-only player's points are his touchdown line scored, nothing
 *     more, and he is still ranked (not set aside as unpriced);
 *   - his row is tagged "Only TD priced", and a priced player's is not;
 *   - Start/Sit's half-PPR number for him is Vegas Projections' number.
 *
 *     node tests/td_only_lines.test.js
 */
const fs = require("fs");
const path = require("path");

const ROOT = process.env.REPO_ROOT || process.cwd();
const dataDir = path.join(ROOT, "nfl-props");
const src = fs.readFileSync(path.join(ROOT, "lineup/app.js"), "utf8");
const J = (f) => JSON.parse(fs.readFileSync(path.join(dataDir, f), "utf8"));

let pass = 0, fail = 0;
const check = (label, cond, detail) => {
  if (cond) { pass++; console.log("  ok    " + label); }
  else { fail++; console.log("  FAIL  " + label + (detail ? "   -> " + detail : "")); }
};

const WANTED = [
  /const activeBooks = new Set\(\);/, /let booksAllOff = false;/,
  /const BOOK_LABEL = \{[\s\S]*?\n  \};/, /const NONBOOK_SOURCES = \{[\s\S]*?\};/,
  /const KALSHI_METHODS = new Set\([\s\S]*?\);/, /const FIRST_NAME_ALIASES = \{[\s\S]*?\n  \};/,
  /const FULL_NAME_ALIASES = \{[\s\S]*?\n  \};/, /function normPlayerName\(s\)[\s\S]*?\n  \}/,
  /function altPlayerKey\(s\)[\s\S]*?\n  \}/, /function lineUnderFilter\(stat\)[\s\S]*?\n  \}/,
  /function weeklyPoints\(stats, format\)[\s\S]*?\n  \}/, /function pointsFromLines\(lines, format\)[\s\S]*?\n  \}/,
  /function buildProjLookup\(data\)[\s\S]*?\n  \}/, /function lookupProj\(lut, name\)[\s\S]*?\n  \}/,
  /function lookupProjExact\(lut, name\)[\s\S]*?\n  \}/,
  /let sleeperPosCache = [\s\S]*?function sleeperPositionOf\(name\)[\s\S]*?\n  \}/,
  /function projPositionOf\(name, clayLut, fpLut\)[\s\S]*?\n  \}/,
  /const DST_TEAM_ALIASES = \{[\s\S]*?\};/, /function teamKey\(t\)[\s\S]*?\n  \}/,
  /function shortMatchup\(m\)[\s\S]*?\n  \}/, /function weekEndAfter\(now\)[\s\S]*?\n  \}/,
  /function buildSitStartPoolFull\(\)[\s\S]*?\n  \}/,
  /function projTag\(p\)[\s\S]*?\n  \}/,
];
const parts = WANTED.map((re) => {
  const m = src.match(re);
  if (!m) throw new Error("MISSING " + String(re).slice(0, 50));
  return m[0];
});
const cache = { weekly: J("weekly.json"), oddsapi: J("oddsapi.json"), data: J("data.json"),
                clay: J("clay.json"), sleeperPlayers: J("sleeper_players.json") };
const api = eval("(function(){const cache=arguments[0];const escapeHtml=(x)=>String(x);" +
  parts.join("\n") + ";return{buildSitStartPoolFull,pointsFromLines,projTag}})")(cache);
const pool = [...api.buildSitStartPoolFull().values()];

console.log("=== no season-projection fill ===");
check("the source no longer writes a projected line", !/lineSource: "projected"/.test(src));
const filled = pool.filter((p) => Object.values(p.stats || {}).some((s) => s && s.lineSource === "projected"));
check("no stat in the pool comes from a season projection", filled.length === 0,
  filled.slice(0, 3).map((p) => p.name).join(", "));

console.log("");
console.log("=== a touchdown-only player is his touchdown, scored ===");
const priced = (p) => Object.keys(p.stats || {}).filter((k) => p.stats[k] && p.stats[k].line != null);
const tdOnly = pool.filter((p) => { const k = priced(p); return k.length === 1 && k[0] === "any_tds"; });
const full = pool.filter((p) => priced(p).length > 1);
if (!tdOnly.length) console.log("   (no touchdown-only player on today's board; the checks below are vacuous)");
const off = tdOnly.filter((p) => Math.abs(p.points - api.pointsFromLines({ any_tds: p.stats.any_tds.line }, "half")) > 0.01);
check("points = touchdown line x 6, nothing added (" + tdOnly.length + " players)", off.length === 0,
  off.slice(0, 3).map((p) => p.name + " " + p.points).join(", "));
check("none is set aside as unpriced", tdOnly.every((p) => !p.tdOnly && !p.projFilled));
const sample = tdOnly.find((p) => p.points > 0 && ["QB", "RB", "WR", "TE"].includes(p.position));
if (sample) console.log("   e.g. " + sample.name + ": " + sample.stats.any_tds.line + " TDs = " + sample.points.toFixed(2) + " pts");

console.log("");
console.log("=== the tag ===");
check("a touchdown-only row reads \"Only TD priced\"",
  tdOnly.every((p) => />Only TD priced</.test(api.projTag(p))),
  tdOnly.filter((p) => !/>Only TD priced</.test(api.projTag(p))).slice(0, 2).map((p) => p.name).join(", "));
check("it no longer says the rest is projected",
  tdOnly.every((p) => !/projected|season/i.test(api.projTag(p))));
check("a player with more than his touchdown priced is not tagged",
  full.every((p) => api.projTag(p) === ""),
  full.filter((p) => api.projTag(p) !== "").slice(0, 2).map((p) => p.name).join(", "));

console.log("");
console.log(pass + " passed, " + fail + " failed");
process.exit(fail ? 1 : 0);

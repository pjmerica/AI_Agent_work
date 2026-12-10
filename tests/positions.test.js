// A player's position: an exact projection row, then Sleeper, then the loose
// initial-plus-surname match. Both apps, the same answers.
//
// 2026-12-09: the Start/Sit pool skipped Sleeper and fell straight to the
// loose key for players no projection file lists, mostly backups priced only
// to score. "C Williams" found Caleb Williams, so CJ Williams (a Jaguars
// receiver) was a QB; "D Robinson" made David Martin-Robinson (a Titans tight
// end) a WR. A free agent's position is the slot he is offered for.
//
//     node tests/positions.test.js
const fs = require("fs");

let failed = 0;
const check = (label, cond, detail) => {
  failed += !cond;
  console.log(`  ${cond ? "ok  " : "FAIL"}  ${label}` + (cond ? "" : `  [${detail}]`));
};

function harness(file, fnName) {
  const src = fs.readFileSync(file, "utf8");
  const g = (re) => {
    const m = src.match(re);
    if (!m) throw new Error(file + ": MISSING " + String(re).slice(0, 50));
    return m[0];
  };
  const parts = [
    g(/function altPlayerKey\(s\)[\s\S]*?\n  \}/),
    g(/function buildProjLookup\(data\)[\s\S]*?\n  \}/),
    g(/function lookupProj\(lut, name\)[\s\S]*?\n  \}/),
    g(/function lookupProjExact\(lut, name\)[\s\S]*?\n  \}/),
    g(/let sleeperPosCache = [\s\S]*?function sleeperPositionOf\(name\)[\s\S]*?\n  \}/),
    g(new RegExp("function " + fnName + "\\(name, clayLut, fpLut\\)[\\s\\S]*?\\n  \\}")),
  ].join("\n");
  // The real normalizer needs its alias tables; this one does what these
  // names need: case, suffixes, punctuation.
  const stubs = `
    const cache = CACHE;
    const normPlayerName = (s) => String(s || "").toLowerCase()
      .replace(/\\s+(jr|sr|ii|iii|iv|v)\\.?$/i, "").replace(/[^a-z0-9 ]/g, " ")
      .replace(/\\s+/g, " ").trim();
  `;
  return (cacheObj) => new Function("CACHE", stubs + parts +
    ";return { position: " + fnName + ", buildProjLookup };")(cacheObj);
}

const clay = { players: [
  { name: "Caleb Williams", position: "QB" },
  { name: "Demarcus Robinson", position: "WR" },
  { name: "Taysom Hill", position: "TE" },
] };
const data = { players: [{ name: "Brock Bowers", position: "TE" }] };
const sleeper = { players: {
  "1": ["CJ Williams", "WR", "JAX"],
  "2": ["David Martin-Robinson", "TE", "TEN"],
  "3": ["Taysom Hill", "QB", "NO"],
  // Two players, one name, two positions: Sleeper cannot say which.
  "4": ["Josh Johnson", "QB", "WAS"],
  "5": ["Josh Johnson", "WR", "FA"],
  "6": ["Caleb Williams", "QB", "CHI"],
} };

for (const [file, fn] of [["lineup/app.js", "projPositionOf"], ["nfl-props/app.js", "projPositionOf"]]) {
  console.log(`=== ${file} (${fn}) ===`);
  const withMap = harness(file, fn)({ sleeperPlayers: sleeper });
  const L = { clay: withMap.buildProjLookup(clay), fp: withMap.buildProjLookup(data) };
  const pos = (n) => withMap.position(n, L.clay, L.fp);
  check("CJ Williams is a WR (Sleeper), not Caleb Williams's QB", pos("CJ Williams") === "WR", pos("CJ Williams"));
  check("David Martin-Robinson is a TE (Sleeper), not a loose WR",
    pos("David Martin-Robinson") === "TE", pos("David Martin-Robinson"));
  check("an exact projection row still comes first (Taysom Hill: TE in Clay)",
    pos("Taysom Hill") === "TE", pos("Taysom Hill"));
  check("data.json's exact row counts too", pos("Brock Bowers") === "TE", pos("Brock Bowers"));
  check("a name Sleeper shares at two positions falls through to the loose key",
    pos("Josh Johnson") === null, pos("Josh Johnson"));
  check("a name Sleeper lacks still gets the loose match",
    pos("Dante Robinson") === "WR", pos("Dante Robinson"));

  const noMap = harness(file, fn)({});
  const L2 = { clay: noMap.buildProjLookup(clay), fp: noMap.buildProjLookup(data) };
  check("without the map loaded, the loose match as before",
    noMap.position("CJ Williams", L2.clay, L2.fp) === "QB",
    noMap.position("CJ Williams", L2.clay, L2.fp));
}

// The pool must use it, in both apps, or the helper fixes nothing.
for (const [file, fn] of [["lineup/app.js", "projPositionOf"], ["nfl-props/app.js", "projPositionOf"]]) {
  const src = fs.readFileSync(file, "utf8");
  const pool = (src.match(/function buildSitStartPoolFull\(\)[\s\S]*?\n  \}/) || [""])[0];
  check(`${file}: the Start/Sit pool takes its position from ${fn}`,
    new RegExp("position: " + fn + "\\(p\\.name, clayLut, fpLut\\)").test(pool));
}

console.log(failed ? `\n${failed} failed` : "\nall passed");
process.exit(failed ? 1 : 0);

(function () {
  // ── Shared market-filter state ─────────────────────────────────────────────
  // Declared first because view functions call the renderers synchronously on
  // tab entry; a later `const` leaves these in the temporal dead zone and the
  // first call throws, taking the whole tab down.

  // Which sportsbooks may set a line. Empty = no filter, use the stored
  // consensus. With a subset selected, the line is RE-DERIVED from only those
  // books' quotes rather than reusing a median that included the excluded ones.
  /* Which books the projections are priced from.
   *
   * An empty set means "no filter -- use everything", which made unticking the
   * LAST book indistinguishable from unticking none: every box redrew ticked
   * and the numbers jumped back to the full consensus, the opposite of what
   * the click asked for. booksAllOff records a genuinely empty selection.
   */
  // How much of the DraftKings file the current slate actually uses.
  let dkDropped = 0;
  let dkTotal = 0;

  const activeBooks = new Set();
  let booksAllOff = false;

  const BOOK_LABEL = {
    draftkings: "DraftKings",
    fanduel: "FanDuel",
    bovada: "Bovada",
    betrivers: "BetRivers",
    betonlineag: "BetOnline",
    betmgm: "BetMGM",
    fanatics: "Fanatics",
    espnbet: "ESPN BET",
    hardrockbet: "Hard Rock",
    williamhill_us: "Caesars",
    pointsbetus: "PointsBet",
  };

  const NONBOOK_SOURCES = { kalshi: "Kalshi", "dk-td": "DraftKings TD" };

  // Kalshi reports HOW a line was read off its ladder, not that it came from
  // Kalshi, so all of these map to the one venue for filtering purposes.
  const KALSHI_METHODS = new Set(
    ["interpolated", "fitted", "assumed-sigma", "expected", "sigma", "fit", "kalshi"]);

  // ── State ──────────────────────────────────────────────────────────────────
  // Cache each source's data after first load
  const cache = {};
  let currentSource = "aggregated";  // default: combined view
  let raw = { players: [], lastUpdated: null, playerCount: 0, source: "" };
  let fmt = "ppr";
  // Position filter is a Set. Empty = show all.
  const activePos = new Set();
  let search = "";

  // ── DOM refs ───────────────────────────────────────────────────────────────
  const $rows = document.getElementById("rows");
  const $empty = document.getElementById("empty");
  const $search = document.getElementById("search");
  const $playerCount = document.getElementById("player-count");
  const $eventCount = document.getElementById("event-count");
  const $lastUpdated = document.getElementById("last-updated");
  const $fmtGroup = document.getElementById("format-group");
  const $posChips = document.getElementById("pos-chips");

  // ── Player name normalization for cross-source matching ────────────────────
  // Strips: case, punctuation, generational suffixes (Jr/Sr/II/III/IV/V),
  // and resolves common nickname ↔ formal name aliases (Ken→Kenneth, DJ→D J).
  // Two-stage match:
  //  1) "key" = full canonical name (best precision)
  //  2) "altKey" = (firstInitial + lastName) — used to merge nickname forms
  //     when keys differ.

  // Common first-name aliases. Both directions map to the canonical form.
  const FIRST_NAME_ALIASES = {
    "ken": "kenneth",
    "kenny": "kenneth",
    "mike": "michael",
    "matt": "matthew",
    "nick": "nicholas",
    "chris": "christopher",
    "tony": "anthony",
    "rob": "robert",
    "bob": "robert",
    "dan": "daniel",
    "danny": "daniel",
    "joe": "joseph",
    "tom": "thomas",
    "will": "william",
    "billy": "william",
    "bill": "william",
    "ben": "benjamin",
    "alex": "alexander",
    "jon": "jonathan",
    "tj": "t j",
    "dj": "d j",
    "aj": "a j",
    "cj": "c j",
    "jk": "j k",
    "dk": "d k",
  };

  // Whole-name fixes for cases the first-name alias map cannot reach: a
  // nickname that is not a standard shortening, and a misspelling one source
  // ships. Keyed on the already-normalized name.
  /* Whole-name fixes, for splits a first-name rule cannot safely make.
   *
   * A blanket cam -> cameron would merge every Cam with every Cameron, which is
   * wrong more often than it is right, so these are listed one by one. Each was
   * found by grouping the data files on surname and looking for first names
   * where one is a prefix of the other AND the two share a team -- see
   * tests/name_matching.test.js, which re-runs that search.
   *
   * Cost of missing one: Cam Ward is "Cam Ward" to Kalshi, the books and
   * Sleeper but "Cameron Ward" to DraftKings and Clay, so his touchdown line
   * and his projection both failed to join his market lines. Joshua Palmer is
   * priced only for a touchdown, so losing Clay's "Josh Palmer" row meant
   * losing the usage fill that would have made him rankable at all.
   */
  const FULL_NAME_ALIASES = {
    "cam skattebo": "cameron skattebo",
    "quishon judkins": "quinshon judkins",
    "cam ward": "cameron ward",
    "josh palmer": "joshua palmer",
    "chig okonkwo": "chigoziem okonkwo",
  };

  function normPlayerName(s) {
    if (!s) return "";
    let out = s.toLowerCase();
    out = out.replace(/\s+(jr|sr|ii|iii|iv|v)\.?$/i, "");
    out = out.replace(/[^a-z0-9 ]/g, " ");
    out = out.replace(/\s+/g, " ").trim();
    // Canonicalize the first token if it's a known nickname
    const parts = out.split(" ");
    if (parts.length >= 2 && FIRST_NAME_ALIASES[parts[0]]) {
      parts[0] = FIRST_NAME_ALIASES[parts[0]];
      out = parts.join(" ");
    }
    return FULL_NAME_ALIASES[out] || out;
  }

  // Secondary key: first letter of first name + last token.
  // "kenneth walker" → "k walker"; "ken walker" → "k walker".
  // Use this only as a fallback merge when the primary keys disagree.
  function altPlayerKey(s) {
    const n = normPlayerName(s);
    if (!n) return "";
    const parts = n.split(" ");
    if (parts.length < 2) return n;
    return parts[0][0] + " " + parts[parts.length - 1];
  }

  // ── Fantasy-point math (mirrors Python scraper) ────────────────────────────
  function fantasyPoints(stats, format) {
    let pts = 0;
    pts += (stats.pass_yds      || 0) * 0.04;
    pts += (stats.pass_tds      || 0) * 4;
    pts += (stats.pass_ints     || 0) * -2;
    pts += (stats.rush_yds      || 0) * 0.1;
    pts += (stats.rush_tds      || 0) * 6;
    pts += (stats.rec_yds       || 0) * 0.1;
    pts += (stats.rec_tds       || 0) * 6;
    pts += (stats.fumbles_lost  || 0) * -2;
    if (format === "ppr")        pts += (stats.receptions || 0) * 1.0;
    else if (format === "half")  pts += (stats.receptions || 0) * 0.5;
    return Math.round(pts * 100) / 100;
  }

  // ── Loaders ────────────────────────────────────────────────────────────────
  async function fetchJson(file) {
    const res = await fetch(file + "?t=" + Date.now(), { cache: "no-store" });
    if (!res.ok) throw new Error("HTTP " + res.status);
    return res.json();
  }

  function buildAggregated(sources) {
    // sources: array of { label, data } where data is the parsed json (or null).
    // Stage 1: bucket by primary normalized key.
    // Stage 2: merge buckets that share the same altKey AND position (catches
    //          nickname forms like "Ken Walker" vs "Kenneth Walker").
    const byKey = new Map();

    // Each "bucket" stores raw per-source player stat dicts so we can re-average
    // after the merge stage. (Averaging during accumulation would prevent us
    // from cleanly combining two buckets later.)
    const newBucket = (player) => ({
      name: player.name,
      team: player.team,
      position: player.position,
      contributions: [],   // each entry: { source: label, stats: {...} }
    });

    const consume = (player, sourceLabel) => {
      const key = normPlayerName(player.name);
      if (!key) return;
      let bucket = byKey.get(key);
      if (!bucket) {
        bucket = newBucket(player);
        byKey.set(key, bucket);
      }
      bucket.contributions.push({ source: sourceLabel, stats: player.stats || {} });
      if (!bucket.team && player.team) bucket.team = player.team;
      if (!bucket.position && player.position) bucket.position = player.position;
    };

    let firstLastUpdated = null;
    let firstSeason = "";
    const contributedLabels = [];
    for (const { label, data } of sources) {
      if (!data || !data.players || data.players.length === 0) continue;
      contributedLabels.push(label);
      if (!firstLastUpdated) firstLastUpdated = data.lastUpdated || null;
      if (!firstSeason) firstSeason = data.season || "";
      data.players.forEach((p) => consume(p, label));
    }

    // Stage 2: merge nickname-form buckets via altKey + position + team.
    // SAFETY: two RBs both named "B. Robinson" (Bijan vs Brian Robinson Jr.)
    // would otherwise collapse into one entry. We only merge when:
    //   (a) altKey + position + team all match, AND
    //   (b) one canonical first name is a known nickname of the other (or one
    //       is a prefix of the other, like "ken" → "kenneth").
    const altIndex = new Map();   // altKey|position|team → bucket
    const isNicknameMatch = (nameA, nameB) => {
      const firstA = (nameA.split(" ")[0] || "").toLowerCase();
      const firstB = (nameB.split(" ")[0] || "").toLowerCase();
      if (!firstA || !firstB) return false;
      if (firstA === firstB) return true;
      // alias map covers ken↔kenneth, mike↔michael, etc.
      if (FIRST_NAME_ALIASES[firstA] === firstB) return true;
      if (FIRST_NAME_ALIASES[firstB] === firstA) return true;
      if (FIRST_NAME_ALIASES[firstA] && FIRST_NAME_ALIASES[firstA] === FIRST_NAME_ALIASES[firstB]) return true;
      // Prefix match like "ken" → "kenneth"
      if (firstA.length >= 3 && firstB.startsWith(firstA)) return true;
      if (firstB.length >= 3 && firstA.startsWith(firstB)) return true;
      return false;
    };

    for (const [key, bucket] of byKey.entries()) {
      const altKey = altPlayerKey(bucket.name) + "|" + (bucket.position || "") + "|" + (bucket.team || "");
      const existing = altIndex.get(altKey);
      if (!existing) {
        altIndex.set(altKey, bucket);
        continue;
      }
      // Same alt key, position, AND team. Only merge if the first names are
      // nickname-compatible (catches Ken↔Kenneth Walker, NOT Bijan↔Brian Robinson).
      if (!isNicknameMatch(bucket.name, existing.name)) {
        continue;
      }
      // Pick the bucket with the longer canonical name as keeper.
      const keeper = bucket.name.length >= existing.name.length ? bucket : existing;
      const dropped = keeper === bucket ? existing : bucket;
      if (keeper !== existing) altIndex.set(altKey, keeper);
      const existingSources = new Set(keeper.contributions.map((c) => c.source));
      for (const c of dropped.contributions) {
        if (!existingSources.has(c.source)) keeper.contributions.push(c);
      }
      const droppedKey = normPlayerName(dropped.name);
      if (byKey.get(droppedKey) === dropped) byKey.delete(droppedKey);
    }

    // Average each bucket's contributions to produce the output stats.
    const out = [];
    for (const bucket of byKey.values()) {
      const n = bucket.contributions.length;
      if (n === 0) continue;
      const totals = { pass_yds: 0, pass_tds: 0, pass_ints: 0, rush_yds: 0, rush_tds: 0, rec_yds: 0, rec_tds: 0, receptions: 0, fumbles_lost: 0 };
      for (const c of bucket.contributions) {
        for (const k of Object.keys(totals)) totals[k] += (c.stats[k] || 0);
      }
      const avg = {};
      for (const k of Object.keys(totals)) avg[k] = Math.round((totals[k] / n) * 10) / 10;
      out.push({
        name: bucket.name,
        team: bucket.team,
        position: bucket.position,
        stats: avg,
        sources: bucket.contributions.map((c) => c.source),
      });
    }

    return {
      lastUpdated: firstLastUpdated,
      season: firstSeason,
      source: contributedLabels.length
        ? `Aggregated (${contributedLabels.join(" + ")})`
        : "Aggregated (no sources loaded)",
      playerCount: out.length,
      players: out,
    };
  }

  async function loadSource(srcKey) {
    if (cache[srcKey]) {
      raw = cache[srcKey];
      render();
      return;
    }

    try {
      if (srcKey === "aggregated") {
        const [fp, clay] = await Promise.all([
          cache["data"] ? Promise.resolve(cache["data"]) : fetchJson("data.json").catch(() => null),
          cache["clay"] ? Promise.resolve(cache["clay"]) : fetchJson("clay.json").catch(() => null),
        ]);
        if (fp)   cache["data"] = fp;
        if (clay) cache["clay"] = clay;
        cache["aggregated"] = buildAggregated([
          { label: "Sleeper", data: fp },
          { label: "Clay",        data: clay },
        ]);
        raw = cache["aggregated"];
      } else {
        const fileMap = { clay: "clay.json", data: "data.json" };
        const file = fileMap[srcKey] || "data.json";
        const json = await fetchJson(file);
        cache[srcKey] = json;
        raw = json;
      }
    } catch (e) {
      console.warn(`Failed to load source ${srcKey}`, e);
      raw = { players: [], lastUpdated: null, playerCount: 0, source: srcKey };
    }
    render();
  }

  async function load() {
    await loadSource("aggregated");
  }

  // ── Render ─────────────────────────────────────────────────────────────────
  function render() {
    const players = (raw.players || [])
      .map((p) => ({ ...p, _proj: fantasyPoints(p.stats || {}, fmt) }))
      .filter((p) => {
        if (activePos.size === 0) return true;
        return activePos.has(p.position);
      })
      .filter((p) => {
        if (!search) return true;
        const s = search.toLowerCase();
        return (p.name || "").toLowerCase().includes(s) ||
               (p.team || "").toLowerCase().includes(s);
      })
      .sort((a, b) => b._proj - a._proj);

    $rows.innerHTML = "";
    if (players.length === 0) {
      $empty.textContent = (raw.players || []).length === 0
        ? "No projections loaded for this source. Try running the scraper workflow."
        : "No players match the current filters.";
      $empty.classList.remove("hidden");
    } else {
      $empty.classList.add("hidden");
      const frag = document.createDocumentFragment();
      players.forEach((p, i) => frag.appendChild(buildRow(p, i + 1)));
      $rows.appendChild(frag);
    }

    $playerCount.textContent = raw.playerCount || (raw.players || []).length;
    if ($eventCount) $eventCount.textContent = raw.source || "Sleeper";
    $lastUpdated.textContent = raw.lastUpdated
      ? new Date(raw.lastUpdated).toLocaleString()
      : "never";
  }

  function buildRow(p, rank) {
    const tr = document.createElement("tr");
    const posClass = "pos-" + (p.position || "?");

    tr.innerHTML = `
      <td class="rank-num">${rank}</td>
      <td class="player-name">${escapeHtml(p.name)}</td>
      <td><span class="pos-badge ${posClass}">${escapeHtml(p.position || "?")}</span></td>
      <td class="matchup">${escapeHtml(p.team || "—")}</td>
      <td class="proj">${p._proj.toFixed(1)}</td>
      <td>${renderStats(p)}</td>
    `;
    return tr;
  }

  function renderStats(p) {
    const s = p.stats || {};
    const parts = [];
    const push = (label, val, decimals = 0) => {
      if (val && val > 0) {
        parts.push(`<span class="market-tag">
          <span class="mk-label">${label}</span><span class="mk-val">${val.toFixed(decimals)}</span>
        </span>`);
      }
    };

    if (p.position === "QB") {
      push("Pass Yds", s.pass_yds);
      push("Pass TDs", s.pass_tds, 1);
      push("INTs", s.pass_ints, 1);
      push("Rush Yds", s.rush_yds);
      push("Rush TDs", s.rush_tds, 1);
    } else if (p.position === "RB") {
      push("Rush Yds", s.rush_yds);
      push("Rush TDs", s.rush_tds, 1);
      push("Rec", s.receptions, 1);
      push("Rec Yds", s.rec_yds);
      push("Rec TDs", s.rec_tds, 1);
    } else if (p.position === "WR" || p.position === "TE") {
      push("Rec", s.receptions, 1);
      push("Rec Yds", s.rec_yds);
      push("Rec TDs", s.rec_tds, 1);
      if (s.rush_yds > 0) push("Rush Yds", s.rush_yds);
    }
    return `<div class="markets">${parts.join("")}</div>`;
  }

  function escapeHtml(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]
    );
  }

  // ── Wire up ────────────────────────────────────────────────────────────────
  $fmtGroup.addEventListener("click", (e) => {
    const btn = e.target.closest(".fmt-btn");
    if (!btn) return;
    document.querySelectorAll(".fmt-btn").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    fmt = btn.dataset.fmt;
    render();
    if (currentView === "market") renderMarket();   // points are format-dependent
    if (currentView === "weekly") renderWeekly();
    if (currentView === "multi") renderMulti();
    if (currentView === "viz" && typeof Chart !== "undefined") {
      cache["aggregated"] = null;
      renderViz();
    }
  });

  $posChips.addEventListener("click", (e) => {
    const chip = e.target.closest(".chip");
    if (!chip) return;
    const p = chip.dataset.pos;

    if (p === "ALL") {
      // "All" clears every selection
      activePos.clear();
      document.querySelectorAll("#pos-chips .chip").forEach((c) => c.classList.remove("active"));
      chip.classList.add("active");
    } else {
      // Toggle this position; deactivate the "All" chip
      const allChip = document.querySelector('#pos-chips .chip[data-pos="ALL"]');
      if (allChip) allChip.classList.remove("active");

      if (activePos.has(p)) {
        activePos.delete(p);
        chip.classList.remove("active");
      } else {
        activePos.add(p);
        chip.classList.add("active");
      }

      // If nothing is selected, fall back to "All"
      if (activePos.size === 0 && allChip) allChip.classList.add("active");
    }

    render();
  });

  $search.addEventListener("input", (e) => {
    search = e.target.value.trim();
    if (currentView === "vegas") renderVegas();
    else if (currentView === "market") renderMarket();
    else if (currentView === "weekly") renderWeekly();
    else if (currentView === "multi") renderMulti();
    else if (currentView === "playoffs") renderPlayoffs();
    else render();
  });

  // ── View switcher (table view vs viz view) ─────────────────────────────────
  const $tableView = document.getElementById("table-view");
  const $vizView = document.getElementById("viz-view");

  const $vegasView = document.getElementById("vegas-view");
  const $marketView = document.getElementById("market-view");
  const $weeklyView = document.getElementById("weekly-view");
  const $multiView = document.getElementById("multi-view");
  const $playoffsView = document.getElementById("playoffs-view");
  const $sitstartView = document.getElementById("sitstart-view");
  const $h2hView = document.getElementById("h2h-view");
  const $sleeperView = document.getElementById("sleeper-view");

  function hideAllViews() {
    if ($tableView) $tableView.classList.add("hidden");
    if ($vizView) $vizView.classList.add("hidden");
    if ($vegasView) $vegasView.classList.add("hidden");
    if ($marketView) $marketView.classList.add("hidden");
    if ($weeklyView) $weeklyView.classList.add("hidden");
    if ($multiView) $multiView.classList.add("hidden");
    if ($playoffsView) $playoffsView.classList.add("hidden");
    if ($sitstartView) $sitstartView.classList.add("hidden");
    if ($h2hView) $h2hView.classList.add("hidden");
    if ($sleeperView) $sleeperView.classList.add("hidden");
  }

  /* Stamp the real week number over the markup's placeholders.
   *
   * The markup ships "Week 1" in three places -- the tab button and two
   * callouts -- so the page reads sensibly before any fetch. This used to be
   * corrected inside renderWeekly, which meant the board opened on the
   * Rankings tab still advertising "Week 1" on a week 3 slate, and the two
   * callouts were never corrected at all.
   */
  /* Age of a data file, in plain words.
   *
   * A raw timestamp does not communicate staleness -- "9/12/2026" reads as a
   * date, not as "this is eleven days old". That matters here because both
   * season-long player-prop sources went dry: FanDuel and Bovada carry these
   * markets in the preseason and drop them once the season is under way, so
   * vegas.json and bovada.json are frozen at their last good pull rather than
   * being refreshed. The scrapers keep the old file on purpose; the page has
   * to say the lines are old.
   */
  /* Copied verbatim from lineup/app.js. Do not edit one without the
     other -- tests/apps_agree.test.js exists because these two files
     have silently diverged before. */
  /* Is the prop data describing a slate that has already been played?
   *
   * These come apart between Monday night's game and the next props run (the
   * Odds API bills per request), so between runs weekly.json keeps describing a
   * finished week. On 2026-10-06 the board read "Week 4" while week 5 was being
   * played, with all 349 props for completed games and nothing saying so.
   *
   * Compared by date rather than week number: gamelines.json carries no per-game
   * week field, so this reads weekly.json's own kickoff day codes (26OCT05) and
   * asks whether the schedule still has kickoffs ahead of the last of them.
   */
  const KICK_MONTHS = { JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5,
                        JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11 };

  function parseKickCode(code) {
    // "26OCT05" -> Date(2026-10-05). Returns null on anything unexpected, so a
    // format change degrades to "no warning" rather than a wrong warning.
    const m = /^(\d{2})([A-Z]{3})(\d{2})$/.exec(String(code || "").trim());
    if (!m) return null;
    const mon = KICK_MONTHS[m[2]];
    if (mon === undefined) return null;
    return Date.UTC(2000 + Number(m[1]), mon, Number(m[3]));
  }

  function staleWeekState() {
    const wkd = cache["weekly"];
    const gl = cache["gamelines"];
    if (!wkd || !gl || !Array.isArray(gl.games)) return null;
    const now = Date.now();
    const ahead = gl.games
      .filter((g) => g.kickoff && Date.parse(g.kickoff) > now)
      .map((g) => Date.parse(g.kickoff));
    if (!ahead.length) return null;              // nothing scheduled: offseason

    // Group the props by game. A game is over 4h after its kickoff when
    // gamelines has the time, else 36h after the start of its kickoff day (a
    // game can run ~6h past midnight UTC).
    //
    // Judged per game, not by the last kickoff day, because Kalshi can open a
    // game's markets early with only its two defense lines: on 2026-10-27
    // weekly.json held week 7's 297 played rows plus CAR and GB D/ST for the
    // Thursday after, and the old last-day test read that as a live week. A
    // game still to come only counts as live if it prices a player.
    const kickAt = new Map(gl.games.filter((g) => g.matchup && g.kickoff)
      .map((g) => [g.matchup, Date.parse(g.kickoff)]));
    const games = new Map();
    for (const p of wkd.players || []) {
      const day = parseKickCode(p.kickoff);
      if (!day) continue;
      const key = p.game || (p.kickoff + ":" + (p.matchup || ""));
      let g = games.get(key);
      if (!g) {
        const at = kickAt.get(p.matchup);
        const end = isFinite(at) ? at + 4 * 3600 * 1000 : day + 36 * 3600 * 1000;
        g = { day, end, over: end <= now, rows: 0, players: false };
        games.set(key, g);
      }
      g.rows += 1;
      if (!/D\/ST$/i.test(String(p.name || "").trim())) g.players = true;
    }
    if (!games.size) return null;
    const all = [...games.values()];
    if (all.some((g) => !g.over && g.players)) return null;   // a live slate
    const played = all.filter((g) => g.over);
    if (!played.length) return null;
    return {
      dataWeek: Number(wkd.week) || null,
      lastPropDay: Math.max.apply(null, played.map((g) => g.day)),
      // When the last played game ended, for "finished yesterday". The day code
      // alone is midnight UTC, which made a Monday night game read as two days
      // ago by Tuesday evening.
      finishedAt: Math.max.apply(null, played.map((g) => g.end)),
      nextKickoff: Math.min.apply(null, ahead),
      lastUpdated: wkd.lastUpdated || null,
      // Defense lines for a game still to come, which the banner must not
      // call played.
      leftover: all.filter((g) => !g.over).reduce((n, g) => n + g.rows, 0),
    };
  }

  /* The DraftKings touchdown file, when it has outlived its week.
   *
   * dk_td.json only refreshes from a LOCAL run -- DraftKings answers GitHub
   * Actions runners with a 403 -- so it can sit days behind the rest of the
   * board. The drop logic handles it correctly: entries whose game is not on the
   * current slate are discarded, so no stale price reaches a projection. What was
   * missing is telling the reader, because the visible result is anytime-TD
   * prices absent for every player on a page that otherwise looks complete.
   *
   * lineup/app.js says this inside its coverage banner; nfl-props has no coverage
   * banner, which is why dkDropped and dkTotal were being written here and never
   * read.
   */
  function dkStaleNotice() {
    if (!(dkTotal > 0 && dkDropped === dkTotal)) return "";
    const stamp = (cache["dktd"] || {}).lastUpdated;
    return '<div class="coverage-note stale-week">' +
      "<strong>No anytime-touchdown prices this week.</strong> The DraftKings " +
      "file is from a previous week &mdash; all " + dkTotal + " entries are for " +
      "games already played, so it is contributing nothing. Everything else on " +
      "this board is current." +
      (stamp
        ? ' <span class="coverage-sub">That file last refreshed ' +
          escapeHtml(String(stamp).slice(0, 10)) +
          "; it only updates on a local run, because DraftKings blocks CI." +
          "</span>"
        : "") +
      "</div>";
  }

  function staleWeekBanner() {
    const s = staleWeekState();
    if (!s) return "";
    const days = Math.round((Date.now() - (s.finishedAt || s.lastPropDay)) / 86400000);
    return '<div class="coverage-note stale-week">' +
      "<strong>" +
      (s.dataWeek ? "These prices are from week " + s.dataWeek + ", whose games "
                  : "These prices are for games that ") +
      "finished " + (days <= 1 ? "yesterday" : days + " days ago") +
      ".</strong> " + (s.leftover
        ? "Apart from " + s.leftover + " defense line" + (s.leftover === 1 ? "" : "s") +
          " for a later game, every line below is for a game already played, " +
          "so none of it can set a lineup. "
        : "Every line below is for a game already played, so none of it " +
          "can set a lineup. ") +
      "The next scheduled refresh replaces these lines with the coming week's. " +
      "Until then this is a record of a past week, not a projection." +
      (s.lastUpdated
        ? ' <span class="coverage-sub">Last refreshed ' +
          escapeHtml(String(s.lastUpdated).slice(0, 16).replace("T", " ")) +
          " UTC.</span>"
        : "") +
      "</div>";
  }

  function ageNote(stamp) {
    if (!stamp) return "";
    const days = (Date.now() - new Date(stamp).getTime()) / 86400000;
    if (!isFinite(days) || days < 2) return "";
    const n = Math.round(days);
    return ' <span class="stale-note" title="This file is not being ' +
      'refreshed: either the market is no longer posted, or the pull is ' +
      'gated behind a workflow flag.">&middot; ' + n + " days old</span>";
  }

  function applyWeekLabels() {
    const wk = cache["weekly"];
    if (!wk || wk.week == null) return;
    const label = "Week " + wk.week;
    const $tab = document.querySelector("[data-week-label]");
    if ($tab) $tab.textContent = label;
    for (const el of document.querySelectorAll("[data-week-name]")) {
      el.textContent = label;
    }
  }

  function showTableView() {
    hideAllViews();
    if ($tableView) $tableView.classList.remove("hidden");
    render();   // also puts back the footer another tab may have rewritten
  }

  function showVizView() {
    hideAllViews();
    if ($vizView) $vizView.classList.remove("hidden");
    renderViz();
  }

  function showVegasView() {
    hideAllViews();
    if ($vegasView) $vegasView.classList.remove("hidden");
    renderVegas();
  }

  async function showMarketView() {
    hideAllViews();
    if ($marketView) $marketView.classList.remove("hidden");
    // Reuses the same four files the Vegas view loads.
    await ensureMarketData();
    renderMarket();
  }

  async function showWeeklyView() {
    hideAllViews();
    if ($weeklyView) $weeklyView.classList.remove("hidden");
    if (!cache["weekly"]) {
      try { cache["weekly"] = await fetchJson("weekly.json"); }
      catch (e) { cache["weekly"] = null; }
    }
    if (!cache["oddsapi"]) {
      try { cache["oddsapi"] = await fetchJson("oddsapi.json"); }
      catch (e) { cache["oddsapi"] = null; }
    }
    if (!cache["dktd"]) {
      try { cache["dktd"] = await fetchJson("dk_td.json"); }
      catch (e) { cache["dktd"] = null; }
    }
    // Positions come from the projection sources; the weekly feed has none.
    await ensureMarketData();
    renderWeekly();
  }

  async function showMultiView() {
    hideAllViews();
    if ($multiView) $multiView.classList.remove("hidden");
    if (!cache["multiweek"]) {
      try { cache["multiweek"] = await fetchJson("multiweek.json"); }
      catch (e) { cache["multiweek"] = null; }
    }
    await ensureMarketData();   // positions come from the projection sources
    renderMulti();
  }

  async function showPlayoffsView() {
    hideAllViews();
    if ($playoffsView) $playoffsView.classList.remove("hidden");
    if (!cache["playoffs"]) {
      try { cache["playoffs"] = await fetchJson("playoffs.json"); }
      catch (e) { cache["playoffs"] = null; }
    }
    renderPlayoffs();
  }

  async function showSleeperView() {
    hideAllViews();
    if ($sleeperView) $sleeperView.classList.remove("hidden");
    renderSleeperBookToggles();
    for (const [key, file] of [["weekly", "weekly.json"],
                               ["oddsapi", "oddsapi.json"],
                               ["gamelines", "gamelines.json"],
                               ["dktd", "dk_td.json"]]) {
      if (!cache[key]) {
        try { cache[key] = await fetchJson(file); }
        catch (e) { cache[key] = null; }
      }
    }
    await ensureMarketData();

    // Reload whoever was signed in last, so the tab opens where it was left.
    if (!sleeperLive) {
      let saved = null;
      try { saved = localStorage.getItem(SLEEPER_LS_KEY); } catch (e) { saved = null; }
      const $u = document.getElementById("sleeper-user");
      if (saved && $u) {
        $u.value = saved;
        await loadSleeperUser(saved);
        return;
      }
    }
    renderSleeperChips();
    renderSleeperBookToggles();
    renderSleeper();
  }

  async function showH2HView() {
    hideAllViews();
    if ($h2hView) $h2hView.classList.remove("hidden");
    for (const [key, file] of [["weekly", "weekly.json"],
                               ["oddsapi", "oddsapi.json"],
                               ["gamelines", "gamelines.json"],
                               ["dktd", "dk_td.json"]]) {
      if (!cache[key]) {
        try { cache[key] = await fetchJson(file); }
        catch (e) { cache[key] = null; }
      }
    }
    await ensureMarketData();
    const $meta = document.getElementById("h2h-meta");
    const wkd = cache["weekly"];
    if ($meta && wkd) $meta.textContent = `Week ${wkd.week} · half-PPR`;
    fillH2HNames();
    renderH2H();
  }

  async function showSitStartView() {
    hideAllViews();
    if ($sitstartView) $sitstartView.classList.remove("hidden");
    // Draw whatever is already cached immediately so the box is never blank
    // while the fetches are in flight; it is redrawn below once they land.
    renderBookToggles();
    if (!cache["weekly"]) {
      try { cache["weekly"] = await fetchJson("weekly.json"); }
      catch (e) { cache["weekly"] = null; }
    }
    if (!cache["oddsapi"]) {
      try { cache["oddsapi"] = await fetchJson("oddsapi.json"); }
      catch (e) { cache["oddsapi"] = null; }
    }
    if (!cache["dktd"]) {
      try { cache["dktd"] = await fetchJson("dk_td.json"); }
      catch (e) { cache["dktd"] = null; }
    }
    await ensureMarketData();
    const $meta = document.getElementById("sitstart-meta");
    const wkd = cache["weekly"];
    if ($meta && wkd) $meta.textContent = `Week ${wkd.week} · half-PPR`;

    renderRosterTags();
    renderBookToggles();
    renderSitStart();
  }

  async function ensureMarketData() {
    const files = { vegas: "vegas.json", kalshi: "kalshi.json", data: "data.json",
                    clay: "clay.json", adp: "adp.json", bovada: "bovada.json" };
    for (const [key, file] of Object.entries(files)) {
      if (!cache[key]) {
        try { cache[key] = await fetchJson(file); }
        catch (e) { cache[key] = null; }
      }
    }
  }

  // ── Top-level view tabs (Rankings / Visualizations) ───────────────────────
  let currentView = "rankings";
  const $viewTabs = document.getElementById("view-tabs");
  const $sourceTabsContainer = document.getElementById("source-tabs");

  if ($viewTabs) {
    $viewTabs.addEventListener("click", (e) => {
      const tab = e.target.closest(".view-tab");
      if (!tab) return;
      document.querySelectorAll(".view-tab").forEach((t) => t.classList.remove("active"));
      tab.classList.add("active");
      currentView = tab.dataset.view;

      // Source tabs only apply to the rankings table; the viz and Vegas views
      // draw from their own fixed sources.
      const showSources = currentView === "rankings";
      if ($sourceTabsContainer) {
        $sourceTabsContainer.classList.toggle("hidden", !showSources);
      }
      // Weeks 15-17 carries its own scorings (half-PPR, PPR, DraftKings), so
      // the page-wide PPR / Half-PPR / Standard switch would do nothing there.
      if ($fmtGroup) $fmtGroup.classList.toggle("hidden", currentView === "playoffs");
      // The All/QB/RB/WR/TE chips here filter only the Rankings table (the
      // other tabs that list players carry their own position chips), so they
      // show only there instead of sitting dead on every other tab.
      if ($posChips) $posChips.classList.toggle("hidden", currentView !== "rankings");
      // The footer ("N players · Source · Updated") is written by Rankings,
      // Vegas Lines and Weeks 15-17 only; on any other tab it would describe
      // whichever of those ran last (after Vegas: "89 days old" everywhere).
      const $footer = document.querySelector("footer");
      if ($footer) $footer.classList.toggle("hidden", !["rankings", "vegas", "playoffs"].includes(currentView));

      if (currentView === "rankings") showTableView();
      else if (currentView === "vegas") showVegasView();
      else if (currentView === "market") showMarketView();
      else if (currentView === "weekly") showWeeklyView();
      else if (currentView === "multi") showMultiView();
      else if (currentView === "playoffs") showPlayoffsView();
      else if (currentView === "sitstart") showSitStartView();
      else if (currentView === "h2h") showH2HView();
      else if (currentView === "sleeper") showSleeperView();
      else showVizView();
    });
  }

  // Source tabs (only meaningful in Rankings view)
  const $sourceTabs = document.getElementById("source-tabs");
  if ($sourceTabs) {
    $sourceTabs.addEventListener("click", (e) => {
      const tab = e.target.closest(".source-tab");
      if (!tab) return;
      if (tab.dataset.disabled === "true") return;
      document.querySelectorAll(".source-tab").forEach((t) => t.classList.remove("active"));
      tab.classList.add("active");
      currentSource = tab.dataset.source;

      // If user was on Visualizations, snap back to Rankings since they're
      // explicitly choosing a source (which only affects the table view).
      if (currentView !== "rankings") {
        currentView = "rankings";
        document.querySelectorAll(".view-tab").forEach((t) => t.classList.remove("active"));
        document.querySelector('.view-tab[data-view="rankings"]')?.classList.add("active");
        if ($sourceTabsContainer) $sourceTabsContainer.classList.remove("hidden");
        showTableView();
      }

      loadSource(currentSource);
    });
  }

  // ── Visualizations ─────────────────────────────────────────────────────────
  let vizPos = "ALL";
  const charts = {};

  // Ensure all source files are loaded for the disagreement chart
  async function ensureAllSourcesLoaded() {
    const needs = ["data", "clay"].filter((k) => !cache[k]);
    if (needs.length === 0) return;
    const fileMap = { data: "data.json", clay: "clay.json" };
    await Promise.all(needs.map(async (k) => {
      try { cache[k] = await fetchJson(fileMap[k]); }
      catch (e) { cache[k] = null; }
    }));
  }

  // Build a per-player map of PPR projections by source, for the current format.
  // Reuses the aggregated bucket logic so nickname merging stays consistent.
  function buildDisagreementData() {
    // Get the aggregated (merged) players to inherit the merge result, then
    // re-derive per-source PPR by re-normalizing each raw source against the
    // same canonical names.
    if (!cache["aggregated"]) {
      cache["aggregated"] = buildAggregated([
        { label: "Sleeper", data: cache["data"] },
        { label: "Clay",        data: cache["clay"] },
      ]);
    }
    const merged = cache["aggregated"].players;

    // Build canonical→player index so we can look up per-source pts by altKey
    const canonByAlt = new Map();
    for (const p of merged) {
      canonByAlt.set(altPlayerKey(p.name) + "|" + (p.position || ""), p);
    }

    // Walk each raw source and attribute its PPR to the canonical entry
    const perCanon = new Map();   // canon name → { name, position, perSource: { src: pts } }
    const attribute = (data, label) => {
      if (!data || !data.players) return;
      for (const p of data.players) {
        const altK = altPlayerKey(p.name) + "|" + (p.position || "");
        const canon = canonByAlt.get(altK);
        if (!canon) continue;
        let row = perCanon.get(canon.name);
        if (!row) {
          row = { name: canon.name, position: canon.position, perSource: {} };
          perCanon.set(canon.name, row);
        }
        row.perSource[label] = fantasyPoints(p.stats || {}, fmt);
      }
    };

    attribute(cache["data"], "Sleeper");
    attribute(cache["clay"], "Clay");

    const rows = [];
    for (const entry of perCanon.values()) {
      const vals = Object.values(entry.perSource).filter((v) => v > 0);
      if (vals.length < 2) continue;
      const max = Math.max(...vals);
      const min = Math.min(...vals);
      const avg = vals.reduce((a, b) => a + b, 0) / vals.length;
      rows.push({
        name: entry.name,
        position: entry.position || "?",
        spread: Math.round((max - min) * 10) / 10,
        max, min, avg,
        perSource: entry.perSource,
      });
    }
    return rows;
  }

  function destroyChart(name) {
    if (charts[name]) {
      charts[name].destroy();
      charts[name] = null;
    }
  }

  function chartTextColor() { return "#a0a0c0"; }
  function chartGridColor() { return "rgba(110, 110, 140, 0.15)"; }

  const POS_COLORS = {
    QB: "#ff6b6b", RB: "#5dade2", WR: "#58d68d", TE: "#f5b041",
  };

  function renderDisagreementChart() {
    destroyChart("disagree");
    const ctx = document.getElementById("chart-disagree");
    if (!ctx) return;

    let rows = buildDisagreementData();
    if (vizPos !== "ALL") rows = rows.filter((r) => r.position === vizPos);
    rows.sort((a, b) => b.spread - a.spread);
    rows = rows.slice(0, 25);

    if (rows.length === 0) {
      const $empty = document.getElementById("viz-empty");
      if ($empty) $empty.classList.remove("hidden");
      return;
    }
    document.getElementById("viz-empty")?.classList.add("hidden");

    const labels = rows.map((r) => `${r.name} (${r.position})`);
    const data = rows.map((r) => r.spread);
    const colors = rows.map((r) => POS_COLORS[r.position] || "#5b4cf5");

    // Give each row enough vertical space so Chart.js doesn't drop labels.
    // Override the canvas parent height: 22px per row + chrome.
    const rowHeight = 22;
    const chartHeight = rows.length * rowHeight + 60;
    const parent = ctx.parentElement;
    if (parent) parent.style.height = chartHeight + "px";

    charts["disagree"] = new Chart(ctx, {
      type: "bar",
      data: {
        labels,
        datasets: [{
          label: "Spread (max − min PPR)",
          data,
          backgroundColor: colors,
          borderWidth: 0,
        }],
      },
      options: {
        indexAxis: "y",
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: { display: false },
          tooltip: {
            callbacks: {
              afterLabel: (ctx) => {
                const r = rows[ctx.dataIndex];
                return Object.entries(r.perSource)
                  .map(([src, v]) => `  ${src}: ${v.toFixed(1)}`)
                  .join("\n");
              },
            },
          },
        },
        scales: {
          x: { ticks: { color: chartTextColor() }, grid: { color: chartGridColor() } },
          y: {
            ticks: {
              color: chartTextColor(),
              font: { size: 11 },
              autoSkip: false,   // force every label to render
            },
            grid: { display: false },
          },
        },
      },
    });
  }

  function renderTiersChart() {
    destroyChart("tiers");
    const ctx = document.getElementById("chart-tiers");
    if (!ctx) return;

    // Use whatever source is currently active (or fall back to aggregated)
    const baseData = cache["aggregated"] || raw;
    const players = (baseData?.players || [])
      .map((p) => ({ ...p, _proj: fantasyPoints(p.stats || {}, fmt) }))
      .filter((p) => p._proj > 0);

    const positions = ["QB", "RB", "WR", "TE"];
    const TOP_N = 36;

    const datasets = positions.map((pos) => {
      const rows = players
        .filter((p) => p.position === pos)
        .sort((a, b) => b._proj - a._proj)
        .slice(0, TOP_N);
      return {
        label: pos,
        data: rows.map((p, i) => ({ x: i + 1, y: p._proj, name: p.name })),
        borderColor: POS_COLORS[pos],
        backgroundColor: POS_COLORS[pos],
        showLine: true,
        tension: 0.18,
        pointRadius: 3,
        pointHoverRadius: 5,
      };
    });

    charts["tiers"] = new Chart(ctx, {
      type: "scatter",
      data: { datasets },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: { labels: { color: chartTextColor() } },
          tooltip: {
            callbacks: {
              label: (ctx) => `${ctx.dataset.label}${ctx.raw.x}: ${ctx.raw.name} — ${ctx.raw.y.toFixed(1)}`,
            },
          },
        },
        scales: {
          x: {
            title: { display: true, text: "Position rank", color: chartTextColor() },
            ticks: { color: chartTextColor() },
            grid: { color: chartGridColor() },
          },
          y: {
            title: { display: true, text: "Projected PPR", color: chartTextColor() },
            ticks: { color: chartTextColor() },
            grid: { color: chartGridColor() },
          },
        },
      },
    });
  }

  function quantile(sorted, q) {
    const pos = (sorted.length - 1) * q;
    const base = Math.floor(pos);
    const rest = pos - base;
    if (sorted[base + 1] !== undefined) return sorted[base] + rest * (sorted[base + 1] - sorted[base]);
    return sorted[base];
  }

  // Per-position sample cap — keeps distributions focused on draftable depth
  const POS_TOP_N = { QB: 32, RB: 60, WR: 60, TE: 32 };

  function renderDistributionChart() {
    destroyChart("distribution");
    const ctx = document.getElementById("chart-distribution");
    if (!ctx) return;

    const baseData = cache["aggregated"] || raw;
    const positions = ["QB", "RB", "WR", "TE"];

    const stats = positions.map((pos) => {
      const vals = (baseData?.players || [])
        .filter((p) => p.position === pos)
        .map((p) => fantasyPoints(p.stats || {}, fmt))
        .filter((v) => v > 0)
        .sort((a, b) => a - b);
      if (vals.length === 0) {
        return { pos, min: 0, q1: 0, median: 0, q3: 0, max: 0 };
      }
      return {
        pos,
        min:    vals[0],
        q1:     quantile(vals, 0.25),
        median: quantile(vals, 0.5),
        q3:     quantile(vals, 0.75),
        max:    vals[vals.length - 1],
      };
    });

    // Chart.js doesn't ship a box plot, so we fake one with two stacked bar
    // datasets per position: a transparent "base" bar to min, then two real
    // segments forming the IQR (q1→median, median→q3), with min/max whiskers
    // drawn via an extra dataset.
    const labels = stats.map((s) => s.pos);

    const data_minToQ1   = stats.map((s) => s.q1 - s.min);          // lower whisker
    const data_q1ToMed   = stats.map((s) => s.median - s.q1);
    const data_medToQ3   = stats.map((s) => s.q3 - s.median);
    const data_q3ToMax   = stats.map((s) => s.max - s.q3);          // upper whisker
    const baseOffset     = stats.map((s) => s.min);                 // invisible spacer

    const posColors = stats.map((s) => POS_COLORS[s.pos]);

    charts["distribution"] = new Chart(ctx, {
      type: "bar",
      data: {
        labels,
        datasets: [
          { label: "_offset", data: baseOffset, backgroundColor: "transparent", stack: "box", borderWidth: 0 },
          { label: "Min → Q1", data: data_minToQ1, backgroundColor: posColors.map((c) => c + "55"), stack: "box", borderWidth: 0 },
          { label: "Q1 → Median (IQR)", data: data_q1ToMed, backgroundColor: posColors, stack: "box", borderWidth: 0 },
          { label: "Median → Q3 (IQR)", data: data_medToQ3, backgroundColor: posColors, stack: "box", borderWidth: 0 },
          { label: "Q3 → Max", data: data_q3ToMax, backgroundColor: posColors.map((c) => c + "55"), stack: "box", borderWidth: 0 },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: {
            labels: {
              color: chartTextColor(),
              filter: (item) => !item.text.startsWith("_"),
            },
          },
          tooltip: {
            callbacks: {
              label: (ctx) => {
                const s = stats[ctx.dataIndex];
                if (ctx.datasetIndex === 0) return null;
                if (ctx.dataset.label.startsWith("_")) return null;
                return `${s.pos}: min ${s.min.toFixed(0)} | Q1 ${s.q1.toFixed(0)} | med ${s.median.toFixed(0)} | Q3 ${s.q3.toFixed(0)} | max ${s.max.toFixed(0)}`;
              },
            },
          },
        },
        scales: {
          x: { ticks: { color: chartTextColor() }, grid: { color: chartGridColor() } },
          y: {
            title: { display: true, text: "Projected PPR (all projected players)", color: chartTextColor() },
            ticks: { color: chartTextColor() },
            grid: { color: chartGridColor() },
            beginAtZero: false,
          },
        },
      },
    });
  }

  // ── Auto-tier detection (gap-based clustering) ─────────────────────────────
  // Given a sorted-desc list of PPR values, find indices where the drop
  // between consecutive values is unusually large. Returns array of tier IDs
  // (1, 2, 3...) parallel to the input.
  function detectTiers(sortedDesc, sigmaThreshold = 0.6) {
    if (sortedDesc.length <= 1) return sortedDesc.map(() => 1);
    const gaps = [];
    for (let i = 0; i < sortedDesc.length - 1; i++) {
      gaps.push(sortedDesc[i] - sortedDesc[i + 1]);
    }
    const meanGap = gaps.reduce((a, b) => a + b, 0) / gaps.length;
    const variance = gaps.reduce((a, b) => a + (b - meanGap) ** 2, 0) / gaps.length;
    const sd = Math.sqrt(variance) || 1;
    const cutoff = meanGap + sigmaThreshold * sd;

    const tiers = [1];
    let tier = 1;
    for (let i = 1; i < sortedDesc.length; i++) {
      const gap = sortedDesc[i - 1] - sortedDesc[i];
      if (gap > cutoff) tier++;
      tiers.push(tier);
    }
    return tiers;
  }

  // ── Kernel density estimator (kept for any future use) ─────────────────────
  function kde(samples, bandwidth, gridPoints) {
    // Gaussian KDE — returns array of {x, y} where y is the density estimate.
    if (samples.length === 0 || gridPoints.length === 0) return [];
    const norm = 1 / (samples.length * bandwidth * Math.sqrt(2 * Math.PI));
    return gridPoints.map((x) => {
      let s = 0;
      for (const xi of samples) {
        const z = (x - xi) / bandwidth;
        s += Math.exp(-0.5 * z * z);
      }
      return { x, y: s * norm };
    });
  }

  function silvermanBandwidth(samples) {
    const n = samples.length;
    if (n < 2) return 1;
    const mean = samples.reduce((a, b) => a + b, 0) / n;
    const variance = samples.reduce((a, b) => a + (b - mean) ** 2, 0) / n;
    const sd = Math.sqrt(variance);
    return 1.06 * sd * Math.pow(n, -1 / 5) || 1;
  }

  function renderTierMapChart() {
    destroyChart("tiermap");
    const ctx = document.getElementById("chart-tiermap");
    if (!ctx) return;

    const baseData = cache["aggregated"] || raw;
    const positions = ["QB", "RB", "WR", "TE"];

    // Extended colorblind-aware palette. Anchored on Wong/Okabe-Ito for the
    // top tiers (which matter most for readability) and supplemented with
    // distinct hues + lightness steps for the long tail of deep tiers.
    const TIER_COLORS = [
      "#F0E442",   // T1  — yellow
      "#E69F00",   // T2  — orange
      "#D55E00",   // T3  — vermillion
      "#56B4E9",   // T4  — sky blue
      "#0072B2",   // T5  — blue
      "#009E73",   // T6  — bluish green
      "#CC79A7",   // T7  — reddish purple
      "#A6CEE3",   // T8  — light blue
      "#B2DF8A",   // T9  — light green
      "#FB9A99",   // T10 — salmon
      "#FDBF6F",   // T11 — light orange
      "#CAB2D6",   // T12 — lavender
      "#FFFF99",   // T13 — pale yellow
      "#999999",   // T14 — grey
      "#666666",   // T15+ — darker grey
    ];

    // Build a player list per position (no cap — every projected player shown)
    const datasetsByPos = positions.map((pos, posIdx) => {
      const playersInPos = (baseData?.players || [])
        .filter((p) => p.position === pos)
        .map((p) => ({
          name: p.name,
          pts: fantasyPoints(p.stats || {}, fmt),
        }))
        .filter((p) => p.pts > 0)
        .sort((a, b) => b.pts - a.pts);

      if (playersInPos.length === 0) {
        return { pos, points: [], tiers: [] };
      }

      const sortedPts = playersInPos.map((p) => p.pts);
      const tierIds = detectTiers(sortedPts, 1.0);

      // Flipped axes: x = projected PPR, y = position slot
      const points = playersInPos.map((p, i) => ({
        x: p.pts,
        y: posIdx,
        name: p.name,
        rank: i + 1,
        tier: tierIds[i],
        pos,
      }));

      return { pos, points, tiers: tierIds };
    });

    // Flatten into one scatter dataset per (position, tier) so we can color by tier
    const datasets = [];
    datasetsByPos.forEach(({ pos, points }) => {
      const byTier = new Map();
      points.forEach((pt) => {
        if (!byTier.has(pt.tier)) byTier.set(pt.tier, []);
        byTier.get(pt.tier).push(pt);
      });
      // Jitter Y slightly per point so dots at similar PPR don't fully overlap
      const jitter = (i) => ((i % 7) - 3) * 0.045;
      [...byTier.entries()].sort((a, b) => a[0] - b[0]).forEach(([tier, pts]) => {
        const color = TIER_COLORS[Math.min(tier - 1, TIER_COLORS.length - 1)];
        datasets.push({
          label: `${pos} T${tier}`,
          data: pts.map((p, i) => ({
            x: p.x,
            y: p.y + jitter(i),
            name: p.name,
            rank: p.rank,
            tier: p.tier,
            pos: p.pos,
          })),
          backgroundColor: color,
          borderColor: color,
          pointRadius: 5,
          pointHoverRadius: 8,
          showLine: false,
        });
      });
    });

    charts["tiermap"] = new Chart(ctx, {
      type: "scatter",
      data: { datasets },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: { display: false },
          tooltip: {
            callbacks: {
              title: () => "",
              label: (ctx) => {
                const r = ctx.raw;
                return `${r.name} — ${r.pos}${r.rank} (Tier ${r.tier}) · ${r.x.toFixed(1)} PPR`;
              },
            },
          },
        },
        scales: {
          x: {
            type: "linear",
            title: { display: true, text: "Projected PPR", color: chartTextColor() },
            ticks: { color: chartTextColor() },
            grid: { color: chartGridColor() },
            min: 0,
          },
          y: {
            type: "linear",
            min: -0.6,
            max: positions.length - 0.4,
            reverse: true,   // QB at the top
            ticks: {
              color: chartTextColor(),
              stepSize: 1,
              callback: (val) => positions[Math.round(val)] ?? "",
            },
            grid: { color: chartGridColor() },
          },
        },
      },
    });
  }

  // (Old violin renderer — removed)
  /*
  function renderViolinChart_removed() {
    destroyChart("violin");
    const ctx = document.getElementById("chart-violin");
    if (!ctx) return;

    const baseData = cache["aggregated"] || raw;
    const positions = ["QB", "RB", "WR", "TE"];

    // Cap samples per position to the realistically-draftable depth
    // (QB/TE start ~32, RB/WR you draft 50-60 deep in deeper leagues).
    const samplesByPos = {};
    for (const pos of positions) {
      const topN = POS_TOP_N[pos] || 36;
      samplesByPos[pos] = (baseData?.players || [])
        .filter((p) => p.position === pos)
        .map((p) => fantasyPoints(p.stats || {}, fmt))
        .filter((v) => v > 0)
        .sort((a, b) => b - a)
        .slice(0, topN);
    }

    const allVals = positions.flatMap((p) => samplesByPos[p]);
    if (allVals.length === 0) return;

    const yMin = 0;
    const yMax = Math.max(...allVals) * 1.05;
    const GRID = 60;
    const grid = [];
    for (let i = 0; i <= GRID; i++) grid.push(yMin + (yMax - yMin) * (i / GRID));

    // Compute KDE for each position; normalize all to share a common width.
    const kdeByPos = {};
    let globalMaxDensity = 0;
    for (const pos of positions) {
      const s = samplesByPos[pos];
      if (s.length < 2) {
        kdeByPos[pos] = [];
        continue;
      }
      const bw = silvermanBandwidth(s);
      const points = kde(s, bw, grid);
      kdeByPos[pos] = points;
      const localMax = Math.max(...points.map((p) => p.y));
      if (localMax > globalMaxDensity) globalMaxDensity = localMax;
    }

    // Each violin is plotted as a closed polygon centered at its category X.
    // Chart.js category axis uses integer indices, so X centers are 0..3.
    // We draw each violin as a scatter dataset with showLine=true and fill,
    // mirroring left and right of the center.
    const VIOLIN_HALF_WIDTH = 0.42;   // in category-axis units

    const datasets = [];
    positions.forEach((pos, idx) => {
      const points = kdeByPos[pos];
      if (points.length === 0) return;
      const color = POS_COLORS[pos];

      // Build polygon: go up the right side, then back down the left.
      const right = points.map((p) => ({
        x: idx + (p.y / globalMaxDensity) * VIOLIN_HALF_WIDTH,
        y: p.x,
      }));
      const left = [...points]
        .reverse()
        .map((p) => ({
          x: idx - (p.y / globalMaxDensity) * VIOLIN_HALF_WIDTH,
          y: p.x,
        }));
      const polygon = [...right, ...left, right[0]];

      datasets.push({
        label: pos,
        data: polygon,
        showLine: true,
        fill: true,
        backgroundColor: color + "55",
        borderColor: color,
        borderWidth: 1.5,
        pointRadius: 0,
        pointHoverRadius: 0,
        tension: 0.25,
      });

      // Median marker
      const sorted = [...samplesByPos[pos]].sort((a, b) => a - b);
      const median = quantile(sorted, 0.5);
      datasets.push({
        label: pos + " median",
        data: [
          { x: idx - VIOLIN_HALF_WIDTH * 0.5, y: median },
          { x: idx + VIOLIN_HALF_WIDTH * 0.5, y: median },
        ],
        showLine: true,
        borderColor: "#ffffff",
        borderWidth: 2,
        pointRadius: 0,
        fill: false,
      });
    });

    charts["violin"] = new Chart(ctx, {
      type: "scatter",
      data: { datasets },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: {
            labels: {
              color: chartTextColor(),
              filter: (item) => !item.text.endsWith(" median"),
            },
          },
          tooltip: {
            callbacks: {
              title: () => "",
              label: (ctx) => {
                const pos = ctx.dataset.label.replace(" median", "");
                return `${pos}: ~${ctx.raw.y.toFixed(0)} PPR`;
              },
            },
          },
        },
        scales: {
          x: {
            type: "linear",
            min: -0.6,
            max: positions.length - 0.4,
            ticks: {
              color: chartTextColor(),
              stepSize: 1,
              callback: (val) => positions[val] ?? "",
            },
            grid: { color: chartGridColor() },
          },
          y: {
            title: { display: true, text: "Projected PPR", color: chartTextColor() },
            ticks: { color: chartTextColor() },
            grid: { color: chartGridColor() },
            min: 0,
          },
        },
      },
    });
  }
  */

  async function renderViz() {
    if (typeof Chart === "undefined") {
      console.warn("Chart.js not loaded");
      return;
    }
    await ensureAllSourcesLoaded();
    // Make sure aggregated is built for the tier + distribution + violin charts
    if (!cache["aggregated"]) {
      cache["aggregated"] = buildAggregated([
        { label: "Sleeper", data: cache["data"] },
        { label: "Clay",        data: cache["clay"] },
      ]);
    }
    renderDisagreementChart();
    renderTiersChart();
    renderDistributionChart();
    renderTierMapChart();
  }

  // ── Vegas Lines view ───────────────────────────────────────────────────────
  // Raw season-long sportsbook lines compared per-stat against the projection
  // sources. Deliberately NOT converted to fantasy points: books post no
  // season-long receptions or receiving-TD markets, so a PPR total built from
  // these would understate every pass-catcher. See scripts/fetch_vegas_season_props.py.

  let vegasPos = "ALL";
  let vegasOnlyDelta = false;
  let vegasSortDesc = true;

  const STAT_LABELS = {
    pass_yds: "Pass Yds",
    pass_tds: "Pass TDs",
    rush_yds: "Rush Yds",
    rush_tds: "Rush TDs",
    rec_yds:  "Rec Yds",
    receptions: "Rec",
    rec_tds:  "Rec TDs",
    any_tds:  "xTD",
  };

  // Build lookup of projection stats by normalized name, with altKey fallback —
  // same two-stage strategy buildAggregated() uses.
  function buildProjLookup(data) {
    const byKey = new Map();
    const byAlt = new Map();
    if (!data || !Array.isArray(data.players)) return { byKey, byAlt };
    for (const p of data.players) {
      const k = normPlayerName(p.name);
      const a = altPlayerKey(p.name);
      if (k && !byKey.has(k)) byKey.set(k, p);
      if (a && !byAlt.has(a)) byAlt.set(a, p);
    }
    return { byKey, byAlt };
  }

  function lookupProj(lut, name) {
    return lut.byKey.get(normPlayerName(name)) || lut.byAlt.get(altPlayerKey(name)) || null;
  }

  /* Exact-name lookup, for when a wrong match is worse than no match.
   *
   * lookupProj falls back to an initial-plus-surname key, which is right for
   * reading a position -- matching the wrong Williams still yields "QB" -- and
   * wrong for copying numbers. It handed CJ Williams, a deep bench receiver
   * with 0.045 expected TDs, Caleb Williams's quarterback projection.
   */
  function lookupProjExact(lut, name) {
    return lut.byKey.get(normPlayerName(name)) || null;
  }

  /* A position from the projection files: exact name matches before loose
   * ones, Clay before data.json. data.json went from 40 rows to ~520 on
   * 2026-12-05 (Sleeper's RotoWire projections replaced FantasyPros), and a
   * loose hit there must not outrank an exact Clay row -- the loose key
   * called Kyle Williams an RB, from Kyren Williams's row.
   */
  function projPositionOf(name, clayLut, fpLut) {
    // Then Sleeper's own position, then the loose key (2026-12-09): the loose
    // key alone called CJ Williams a QB and David Martin-Robinson a WR.
    // Identical to lineup's positionFor (apps_agree).
    const exact = lookupProjExact(clayLut, name) || lookupProjExact(fpLut, name);
    if (exact && exact.position) return exact.position;
    const s = sleeperPositionOf(name);
    if (s) return s;
    const loose = lookupProj(clayLut, name) || lookupProj(fpLut, name);
    return (loose && loose.position) || null;
  }

  // Sleeper's position for a name, exact match only; null when two players
  // at different positions share it. Same as lineup's.
  let sleeperPosCache = { pm: null, map: new Map() };
  function sleeperPositionOf(name) {
    const pm = (cache["sleeperPlayers"] || {}).players || null;
    if (!pm) return null;
    if (sleeperPosCache.pm !== pm) {
      const map = new Map();
      for (const e of Object.values(pm)) {
        if (!Array.isArray(e) || !["QB", "RB", "WR", "TE"].includes(e[1])) continue;
        const k = normPlayerName(e[0]);
        map.set(k, map.has(k) && map.get(k) !== e[1] ? "" : e[1]);
      }
      sleeperPosCache = { pm, map };
    }
    return sleeperPosCache.map.get(normPlayerName(name)) || null;
  }

  /* Per-game baseline from a season projection.
   *
   * Most of the weekly board is a touchdown line and nothing else -- 198 of 297
   * players in week 3 -- which the tdOnly rule rightly refuses to rank on. But
   * dropping them left lineup slots empty while genuine starters sat in a "no
   * market projection" list. Mike Clay's season numbers over 17 are a
   * defensible neutral-matchup floor. Never presented as a price: the chip
   * carries its own source and marker.
   */
  const GAMES_IN_SEASON = 17;

  const PROJ_FILL_STATS = ["pass_yds", "pass_tds", "rush_yds", "rec_yds",
                           "receptions"];

  function projPerGame(proj) {
    if (!proj || !proj.stats) return null;
    const out = {};
    for (const k of PROJ_FILL_STATS) {
      const v = proj.stats[k];
      if (typeof v === "number" && isFinite(v) && v > 0) {
        out[k] = Math.round((v / GAMES_IN_SEASON) * 10) / 10;
      }
    }
    return Object.keys(out).length ? out : null;
  }

  function fmtNum(v, dec) {
    if (v == null || !isFinite(v)) return "—";
    return v.toFixed(dec == null ? 1 : dec);
  }

  function fmtOdds(o) {
    if (o == null) return "—";
    return o > 0 ? "+" + o : String(o);
  }

  async function renderVegas() {
    const $vrows = document.getElementById("vegas-rows");
    const $vempty = document.getElementById("vegas-empty");
    if (!$vrows) return;

    // Load both market sources + both projection sources (shared cache).
    if (!cache["vegas"]) {
      try { cache["vegas"] = await fetchJson("vegas.json"); }
      catch (e) { cache["vegas"] = null; }
    }
    if (!cache["kalshi"]) {
      try { cache["kalshi"] = await fetchJson("kalshi.json"); }
      catch (e) { cache["kalshi"] = null; }
    }
    for (const k of ["data", "clay"]) {
      if (!cache[k]) {
        try { cache[k] = await fetchJson(k === "data" ? "data.json" : "clay.json"); }
        catch (e) { cache[k] = null; }
      }
    }

    const vegas = cache["vegas"];
    if (!vegas || !Array.isArray(vegas.players) || !vegas.players.length) {
      $vrows.innerHTML = "";
      if ($vempty) {
        $vempty.textContent =
          "No Vegas data. Run scripts/fetch_vegas_season_props.py to generate vegas.json.";
        $vempty.classList.remove("hidden");
      }
      return;
    }

    const fpLut   = buildProjLookup(cache["data"]);
    const clayLut = buildProjLookup(cache["clay"]);
    const kalshiLut = buildProjLookup(cache["kalshi"]);

    // A player-stat can exist on one market but not the other (Kalshi has
    // receptions and rec TDs; FanDuel has neither), so union both sources
    // rather than iterating FanDuel alone.
    const combined = new Map(); // "normName|statKey" -> row
    const rowFor = (name, position, statKey) => {
      const id = normPlayerName(name) + "|" + statKey;
      let r = combined.get(id);
      if (!r) {
        r = {
          name, position, statKey,
          line: null, over: null, under: null,
          kalshi: null, kalshiConfident: false,
          fpVal: null, clayVal: null, delta: null,
        };
        combined.set(id, r);
      }
      return r;
    };

    for (const p of vegas.players) {
      for (const [statKey, m] of Object.entries(p.markets || {})) {
        const r = rowFor(p.name, p.position, statKey);
        r.line = m.line; r.over = m.over; r.under = m.under;
      }
    }

    const kalshi = cache["kalshi"];
    if (kalshi && Array.isArray(kalshi.players)) {
      for (const p of kalshi.players) {
        for (const [statKey, s] of Object.entries(p.stats || {})) {
          if (s.median == null) continue;   // no usable P=0.50 crossing
          const r = rowFor(p.name, p.position || null, statKey);
          r.kalshi = s.median;
          r.kalshiConfident = (s.confidentRungs || 0) >= 2;
        }
      }
    }

    let rows = [];
    for (const r of combined.values()) {
      // Kalshi carries no position; backfill it from the projection files, which
      // are loaded for that purpose only — they are not shown as columns.
      if (!r.position) {
        r.position = projPositionOf(r.name, clayLut, fpLut);
      }

      if (vegasPos !== "ALL" && r.position !== vegasPos) continue;
      if (search && !r.name.toLowerCase().includes(search.toLowerCase())) continue;

      // Delta is market-vs-market: how far Kalshi sits from the FanDuel line.
      // Positive = Kalshi is higher. Only meaningful when both books quote it.
      if (r.kalshi != null && r.line) {
        r.delta = ((r.kalshi - r.line) / r.line) * 100;
      }
      rows.push(r);
    }

    // Both sources price the same event, so unlike a projection-vs-market
    // comparison there is no systematic bias to correct for — a raw delta is
    // already the signal. Big gaps mean the two markets genuinely disagree.
    if (vegasOnlyDelta) {
      rows = rows.filter((r) => r.delta != null && Math.abs(r.delta) > 10);
    }

    // Sort by |delta|, rows missing one source last.
    rows.sort((a, b) => {
      const av = a.delta == null ? -Infinity : Math.abs(a.delta);
      const bv = b.delta == null ? -Infinity : Math.abs(b.delta);
      return vegasSortDesc ? bv - av : av - bv;
    });

    if (!rows.length) {
      $vrows.innerHTML = "";
      if ($vempty) {
        $vempty.textContent = "No players match.";
        $vempty.classList.remove("hidden");
      }
      return;
    }
    if ($vempty) $vempty.classList.add("hidden");

    const isTd = (k) => k.endsWith("_tds");
    $vrows.innerHTML = rows.map((r) => {
      const dec = isTd(r.statKey) ? 1 : 0;
      let dCls = "delta-flat", dTxt = "—", dTitle = "";
      if (r.delta != null) {
        dTxt = (r.delta > 0 ? "+" : "") + r.delta.toFixed(1) + "%";
        dCls = r.delta > 5 ? "delta-up" : r.delta < -5 ? "delta-down" : "delta-flat";
        dTitle = r.delta > 0
          ? `Kalshi prices this ${Math.abs(r.delta).toFixed(1)}% above FanDuel's line`
          : `Kalshi prices this ${Math.abs(r.delta).toFixed(1)}% below FanDuel's line`;
      } else {
        dTitle = r.line == null ? "FanDuel does not post this market"
                                : "No usable Kalshi ladder for this stat";
      }
      const posClass = "pos-" + (r.position || "?");
      return `<tr>
        <td class="player-name">${escapeHtml(r.name)}</td>
        <td><span class="pos-badge ${posClass}">${escapeHtml(r.position || "?")}</span></td>
        <td class="stat-label">${escapeHtml(STAT_LABELS[r.statKey] || r.statKey)}</td>
        <td class="num vegas-line">${fmtNum(r.line, dec)}</td>
        <td class="num odds">${r.line == null ? "—" : escapeHtml(fmtOdds(r.over)) + " / " + escapeHtml(fmtOdds(r.under))}</td>
        <td class="num kalshi-line${r.kalshi != null && !r.kalshiConfident ? " thin" : ""}"
            ${r.kalshi != null && !r.kalshiConfident ? 'title="Thin market — fewer than 2 tight-spread strikes"' : ""}
        >${fmtNum(r.kalshi, dec)}${r.kalshi != null && !r.kalshiConfident ? "*" : ""}</td>
        <td class="num ${dCls}" title="${escapeHtml(dTitle)}">${dTxt}</td>
      </tr>`;
    }).join("");

    const $ec = document.getElementById("event-count");
    const $lu = document.getElementById("last-updated");
    const $pc = document.getElementById("player-count");
    if ($pc) $pc.textContent = String(new Set(rows.map((r) => r.name)).size);
    if ($ec) $ec.textContent = cache["kalshi"] ? "FanDuel + Kalshi" : "FanDuel";
    // Show the staler of the two so it's obvious when one source lags.
    const stamps = [vegas.lastUpdated, cache["kalshi"] && cache["kalshi"].lastUpdated]
      .filter(Boolean).map((s) => new Date(s));
    if ($lu && stamps.length) {
      const oldest = new Date(Math.min(...stamps));
      $lu.innerHTML = escapeHtml(oldest.toLocaleString()) +
        ageNote(oldest.toISOString());
    }
  }








  // -- Free agents -------------------------------------------------------------
  // Sleeper exposes every roster in a league, so anyone on the market board who
  // is not on one of them is a free agent. No extra endpoint needed.
  //
  // Ranking those by raw projection is useless: only one QB starts, so an
  // unrostered QB tops every list while being worthless to a team that already
  // has one. What matters is the UPGRADE — how much a pickup would add to the
  // optimal lineup — so each candidate is measured against the weakest player
  // the optimizer currently starts at a slot he could fill.

  function freeAgentsFor(lg, rosteredKeys, currentStarters) {
    const pool = buildSitStartPoolFull();
    const slots = lg.slots || [];

    // The honest question for a pickup is not "does he beat my worst flex
    // player" -- that compares a tight end against a running back and reads as
    // nonsense. It is "would adding him raise my optimal lineup total", so each
    // candidate is re-optimized into the actual roster and the gain measured.
    // This needs no per-position special cases and handles superflex, extra
    // flex slots and TE premiums for free.
    const baseLineup = bestLineupForSlots(currentStarters, slots);
    const base = baseLineup.total;

    // Re-optimizing for every unrostered player is wasteful: most of a 200-name
    // wire cannot possibly crack the lineup. A candidate can only help if he
    // beats the weakest starter in SOME slot he is eligible for, so that cheap
    // test prunes the list first -- it is a necessary condition for any gain,
    // so nothing that could help is discarded.
    let weakestStarter = Infinity;
    for (const p of baseLineup.picks) {
      if (p && p.points < weakestStarter) weakestStarter = p.points;
    }
    const emptySlot = baseLineup.picks.some((p) => !p);

    const candidates = [];
    for (const [key, p] of pool) {
      if (rosteredKeys.has(key)) continue;
      if (!p.position || p.tdOnly) continue;
      const pts = leaguePoints(p.stats, lg.scoring, p.position);
      if (pts <= 0) continue;
      // An unfilled slot means anyone eligible is a gain, so skip the prune.
      // Note this is why already-played players must NOT be dropped silently:
      // their absence would open a slot and make every pickup look free.
      if (!emptySlot && pts <= weakestStarter) continue;
      candidates.push({ p, pts });
    }

    const out = [];
    for (const { p, pts } of candidates) {
      const withHim = bestLineupForSlots(
        currentStarters.concat([{
          name: p.name, position: p.position,
          matchup: p.matchup, points: pts, wasStarter: false,
        }]), slots);
      const gain = Math.round((withHim.total - base) * 10) / 10;
      if (gain <= 0) continue;

      // Name who he displaces, which is the part that makes the gain legible.
      const nowStarting = new Set(withHim.picks.filter(Boolean).map((x) => x.name));
      const dropped = baseLineup.picks.filter(
        (x) => x && !nowStarting.has(x.name));
      out.push({
        name: p.name,
        position: p.position,
        matchup: p.matchup,
        points: pts,
        stats: p.stats,
        upgrade: gain,
        replaces: dropped.length ? dropped[0] : null,
      });
    }
    out.sort((a, b) => b.upgrade - a.upgrade || b.points - a.points);
    return out;
  }

  function freeAgentTable(fas, lg) {
    const gains = fas.slice(0, 12);
    if (!gains.length) {
      return '<div class="sitstart-section">Free agents</div>' +
        '<div class="verdict" style="font-size:13px;color:#6a6a8a">' +
        "Nothing on the wire projects above your current starters this week." +
        (fas.length ? " (" + fas.length + " unrostered players do have lines.)" : "") +
        "</div>";
    }
    let html = '<div class="sitstart-section">Best available &mdash; ranked by ' +
      "how much they would add to your optimal lineup</div>" +
      '<div class="table-wrap"><table class="slot-table"><thead><tr>' +
      "<th>Player</th><th>Pos</th><th>Game</th>" +
      '<th style="text-align:right">Proj</th>' +
      '<th style="text-align:right">Lineup gain</th>' +
      "<th>Would bench</th>" +
      // The lines behind Proj, as the lineup table shows them (2026-12-05).
      "<th>Market lines</th></tr></thead><tbody>";
    for (const f of gains) {
      html += '<tr><td class="player-name">' + escapeHtml(f.name) + "</td>" +
        '<td><span class="pos-badge pos-' + escapeHtml(f.position) + '">' +
        escapeHtml(f.position) + "</span></td>" +
        '<td class="weekly-game">' + escapeHtml(shortMatchup(f.matchup) || "-") + "</td>" +
        '<td style="text-align:right">' + f.points.toFixed(1) + "</td>" +
        '<td style="text-align:right"><span style="color:#58d68d;font-weight:700">+' +
        f.upgrade.toFixed(1) + "</span></td>" +
        '<td class="weekly-game">' +
        (f.replaces ? escapeHtml(f.replaces.name) + " (" +
          f.replaces.points.toFixed(1) + ")"
          : '<span style="color:#6a6a8a">fills an open slot</span>') +
        "</td>" +
        "<td>" + (f.stats ? weeklyChips(f) : "") + "</td></tr>";
    }
    html += "</tbody></table></div>";
    return html;
  }

  // -- Sleeper live login ------------------------------------------------------
  // Reads a user's leagues and rosters straight from Sleeper in the browser.
  // Sleeper's read API is public, CORS-open and needs no password, so there is
  // no credential to handle and nothing to store server-side. The username is
  // kept in localStorage purely so the tab reloads to the same place.
  //
  // Roster IDs are resolved through nfl-props/sleeper_players.json, a ~31 KB
  // trimmed map. Sleeper's own dictionary is 14.6 MB, which would dominate page
  // load just to turn 30 ids into names.

  const SLEEPER_API = "https://api.sleeper.app/v1";

  // player_id -> actual fantasy points, for players whose game has kicked off.
  // Sleeper reports gp=1 as soon as a player takes a snap, so this is live
  // during the slate rather than only after settlement.
  let sleeperPlayed = null;

  async function loadSleeperPlayed(season, week) {
    if (sleeperPlayed) return sleeperPlayed;
    sleeperPlayed = new Map();
    try {
      const stats = await sleeperJson(
        "/stats/nfl/regular/" + season + "/" + week);
      for (const [pid, v] of Object.entries(stats || {})) {
        if (!v || !v.gp) continue;
        sleeperPlayed.set(String(pid), {
          points: v.pts_half_ppr != null ? v.pts_half_ppr : null,
          snaps: v.off_snp != null ? v.off_snp : null,
        });
      }
    } catch (e) {
      // Not fatal: without it the lineup just cannot mark played slots.
      console.warn("Sleeper stats unavailable", e);
    }
    return sleeperPlayed;
  }
  const SLEEPER_LS_KEY = "nflprops.sleeperUser";

  let sleeperLive = null;     // { username, userId, leagues: [...] }
  let sleeperBusy = false;

  async function sleeperJson(path) {
    const res = await fetch(SLEEPER_API + path);
    if (!res.ok) throw new Error("HTTP " + res.status);
    return res.json();
  }

  function sleeperStatus(msg, isError) {
    const $s = document.getElementById("sleeper-status");
    if (!$s) return;
    $s.textContent = msg || "";
    $s.classList.toggle("sleeper-error", !!isError);
  }

  // Which NFL season to ask Sleeper for. The weekly board knows the season it
  // was built from, so use that rather than the calendar — in January the two
  // disagree and the calendar is the wrong answer.
  function sleeperSeason() {
    const wk = cache["weekly"];
    if (wk && wk.season) return wk.season;
    // The NFL season, not the calendar year: January and February games belong
    // to the season that began the previous September (2026-12-26).
    const d = new Date();
    return String(d.getMonth() >= 2 ? d.getFullYear() : d.getFullYear() - 1);
  }

  async function loadSleeperUser(username) {
    const name = (username || "").trim().replace(/^@/, "");
    if (!name) { sleeperStatus("Enter a username first.", true); return; }
    if (sleeperBusy) return;
    sleeperBusy = true;
    sleeperStatus("Looking up " + name + "…");

    const $out = document.getElementById("sleeper-output");
    try {
      if (!cache["sleeperPlayers"]) {
        cache["sleeperPlayers"] = await fetchJson("sleeper_players.json");
      }
      // Sleeper returns 404 for an unknown username and, unhelpfully, 200 with
      // a null body in some cases — both mean "no such user".
      let user;
      try {
        user = await sleeperJson("/user/" + encodeURIComponent(name));
      } catch (e) {
        user = null;
      }
      if (!user || !user.user_id) {
        sleeperStatus("No Sleeper user named " + name + ".", true);
        if ($out) {
          $out.innerHTML = '<div class="verdict">No Sleeper account found for ' +
            '<span class="unmatched">' + escapeHtml(name) + "</span>. " +
            "Usernames are case-insensitive but must match exactly otherwise — " +
            "check it on your Sleeper profile.</div>";
        }
        sleeperBusy = false;
        return;
      }

      const season = sleeperSeason();
      const leagues = await sleeperJson(
        "/user/" + user.user_id + "/leagues/nfl/" + season) || [];
      if (!leagues.length) {
        sleeperStatus("No " + season + " NFL leagues for this user.", true);
        if ($out) {
          $out.innerHTML = '<div class="verdict">' + escapeHtml(user.display_name || name) +
            " has no " + escapeHtml(season) + " NFL leagues on Sleeper.</div>";
        }
        sleeperBusy = false;
        return;
      }

      sleeperStatus("Reading " + leagues.length + " league" +
                    (leagues.length === 1 ? "" : "s") + "…");

      const pmap = (cache["sleeperPlayers"] || {}).players || {};
      const built = [];
      // Rosters are one request per league; a dozen leagues is still fast, and
      // a single league failing should not lose the others.
      const rosterSets = await Promise.all(leagues.map((lg) =>
        sleeperJson("/league/" + lg.league_id + "/rosters").catch(() => null)));

      leagues.forEach((lg, i) => {
        const rosters = rosterSets[i];
        if (!Array.isArray(rosters)) return;
        const mine = rosters.find((r) => r.owner_id === user.user_id);
        if (!mine) return;
        const starters = new Set(mine.starters || []);
        // Every player on ANY roster in this league, keyed the same way the
        // market board is, so the leftovers are the free agents.
        const rosteredKeys = new Set();
        for (const r of rosters) {
          for (const pid of (r.players || [])) {
            const e = pmap[String(pid)];
            if (e) rosteredKeys.add(normPlayerName(e[0]));
          }
        }
        const roster = (mine.players || []).map((pid) => {
          const e = pmap[String(pid)];
          const pos = e ? e[1] : null;
          return {
            playerId: String(pid),
            name: e ? e[0] : "Unknown (" + pid + ")",
            position: pos,
            team: e ? e[2] : null,
            starter: starters.has(pid),
            // No book prices kickers or defenses; they are part of the lineup
            // but outside what this tool can evaluate.
            unpriced: pos === "K" || pos === "DEF" || pos === "DST",
            injury: null,
          };
        });
        roster.sort((a, b) => (a.starter === b.starter ? 0 : a.starter ? -1 : 1) ||
                              String(a.position).localeCompare(String(b.position)) ||
                              a.name.localeCompare(b.name));
        const sc = lg.scoring_settings || {};
        built.push({
          leagueId: lg.league_id,
          name: lg.name,
          teams: lg.total_rosters,
          status: lg.status,
          slots: (lg.roster_positions || []).filter((s) => s !== "BN"),
          scoring: {
            rec: sc.rec || 0,
            passTd: sc.pass_td != null ? sc.pass_td : 4,
            bonusRecTe: sc.bonus_rec_te || 0,
          },
          roster,
          rosteredKeys,
        });
      });

      if (!built.length) {
        sleeperStatus("Found leagues but no roster owned by this user.", true);
        sleeperBusy = false;
        return;
      }

      // Which of these players have already played this week.
      const wkNow = cache["weekly"] && cache["weekly"].week;
      if (wkNow) await loadSleeperPlayed(season, wkNow);

      sleeperLive = { username: user.display_name || name,
                      userId: user.user_id, leagues: built };
      sleeperLeagueIdx = 0;
      try { localStorage.setItem(SLEEPER_LS_KEY, name); } catch (e) { /* private mode */ }
      const $forget = document.getElementById("sleeper-forget");
      if ($forget) $forget.hidden = false;
      sleeperStatus("Signed in as " + (user.display_name || name) +
                    " · " + built.length + " league" + (built.length === 1 ? "" : "s"));
      renderSleeperChips();
      renderSleeper();
    } catch (e) {
      sleeperStatus("Sleeper request failed: " + (e && e.message ? e.message : e), true);
    } finally {
      sleeperBusy = false;
    }
  }

  document.getElementById("sleeper-go")?.addEventListener("click", () => {
    const $u = document.getElementById("sleeper-user");
    loadSleeperUser($u ? $u.value : "");
  });
  document.getElementById("sleeper-user")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") loadSleeperUser(e.target.value);
  });
  document.getElementById("sleeper-forget")?.addEventListener("click", () => {
    sleeperLive = null;
    try { localStorage.removeItem(SLEEPER_LS_KEY); } catch (e) { /* ignore */ }
    const $u = document.getElementById("sleeper-user");
    if ($u) $u.value = "";
    const $forget = document.getElementById("sleeper-forget");
    if ($forget) $forget.hidden = true;
    const $chips = document.getElementById("sleeper-league-chips");
    if ($chips) $chips.innerHTML = "";
    const $meta = document.getElementById("sleeper-meta");
    if ($meta) $meta.textContent = "";
    sleeperStatus("");
    const $out = document.getElementById("sleeper-output");
    if ($out) $out.innerHTML = '<div class="empty">Enter a Sleeper username to load your leagues.</div>';
  });

  // -- Sleeper leagues ---------------------------------------------------------
  // Scores the owner's real rosters against this week's market board. Slot
  // shape and scoring come from each league rather than being assumed: of the
  // four leagues here one is 0.5 PPR, two are full PPR, and one is a superflex
  // best-ball with a TE premium and four flex slots. A hardcoded
  // QB/RB/RB/WR/WR/TE/FLEX/FLEX would be wrong for most of them.

  let sleeperLeagueIdx = 0;

  // Sleeper slot name -> positions that may fill it.
  const SLOT_ACCEPTS = {
    QB: ["QB"], RB: ["RB"], WR: ["WR"], TE: ["TE"],
    FLEX: ["RB", "WR", "TE"],
    WRRB_FLEX: ["RB", "WR"],
    REC_FLEX: ["WR", "TE"],
    SUPER_FLEX: ["QB", "RB", "WR", "TE"],
    K: ["K"], DEF: ["DEF"], DST: ["DEF"],
  };

  /* Short labels for Sleeper's slot names.
   *
   * Sleeper calls a superflex slot "SUPER_FLEX" and a receiver-flex
   * "REC_FLEX". Rendered raw, a ten-character badge forced the Slot column
   * nearly twice as wide as the four slots that actually need it, and read as
   * "SUPER_FLEXKyler Murray" once the name ran into it.
   */
  const SLOT_LABELS = {
    SUPER_FLEX: "SFLEX",
    WRRB_FLEX: "W/R",
    REC_FLEX: "W/T",
    DST: "DEF",
  };

  function slotLabel(slot) {
    return SLOT_LABELS[slot] || slot;
  }

  // League scoring differs from the fixed half-PPR the other tabs use, so
  // points are recomputed per league rather than reused.
  function leaguePoints(stats, scoring, position) {
    // Same book filter Start/Sit uses, so a book unticked on either tab means
    // the same thing: re-derive the line from only the books still selected.
    const g = (k) => {
      const v = lineUnderFilter(stats[k]);
      return v == null ? 0 : v;
    };
    let pts = 0;
    pts += g("pass_yds") * 0.04;
    pts += g("pass_tds") * (scoring.passTd != null ? scoring.passTd : 4);
    pts += g("rush_yds") * 0.1;
    pts += g("rec_yds") * 0.1;
    pts += g("any_tds") * 6;
    const rec = g("receptions");
    pts += rec * (scoring.rec || 0);
    // A TE premium is per reception on top of the base rate.
    if (position === "TE" && scoring.bonusRecTe) pts += rec * scoring.bonusRecTe;
    return Math.round(pts * 100) / 100;
  }

  // Same exhaustive assignment used by Start/Sit, generalised to a slot list.
  // Rosters here reach 36 players, so the search is capped: for each slot only
  // the top few eligible players can ever matter, which keeps it instant
  // without changing the answer.
  /* Exhaustive slot assignment, with a bound so it stays fast.
   *
   * Greedy is wrong here -- a flex slot means the best player for slot N
   * depends on what slots N+1.. still need -- so the search really does have
   * to consider combinations. But plain recursion is exponential, and a
   * dynasty roster is not small: 36 players over 11 slots with five flex spots
   * took over a minute of solid blocking, which on a page reads as a freeze.
   * Measured before the bound: 12 players 19ms, 16 players 1.0s, 20 players
   * 11s, 24 players 68s.
   *
   * The bound is the standard one. Precompute, for each slot index, the sum of
   * the best remaining points any slot from there on could contribute; if the
   * running total plus that ceiling cannot beat the best complete lineup found
   * so far, the branch is abandoned. Ordering candidates best-first makes a
   * strong incumbent appear immediately, which is what makes the bound bite.
   * This prunes only branches that provably cannot win, so the answer is still
   * the exact optimum -- verified against brute force on 5,500 random rosters.
   */
  function bestLineupForSlots(players, slots) {
    // Only slots.length players can ever be placed, so keeping more than that
    // many candidates per slot cannot change the answer.
    const eligible = slots.map((slot) => {
      const accepts = SLOT_ACCEPTS[slot] || [];
      return players
        .map((p, i) => ({ p, i }))
        .filter((x) => x.p.position && accepts.includes(x.p.position))
        .sort((a, b) => b.p.points - a.p.points)
        .slice(0, slots.length)
        .map((x) => x.i);
    });

    // Ceiling for slots si..end: the best single score each could add, summed.
    // Generous on purpose -- it ignores that one player cannot fill two slots,
    // which is what keeps it a valid upper bound.
    const bestPer = eligible.map((idxs) =>
      idxs.length ? Math.max(...idxs.map((i) => players[i].points), 0) : 0);
    const suffixMax = new Array(slots.length + 1).fill(0);
    for (let i = slots.length - 1; i >= 0; i--) {
      suffixMax[i] = suffixMax[i + 1] + Math.max(bestPer[i], 0);
    }

    let best = null;
    const used = new Array(players.length).fill(false);
    const current = new Array(slots.length).fill(null);

    function recurse(si, total) {
      if (si === slots.length) {
        if (!best || total > best.total) best = { total, picks: current.slice() };
        return;
      }
      // Cannot possibly catch the incumbent: stop.
      if (best && total + suffixMax[si] <= best.total) return;

      let filled = false;
      for (const idx of eligible[si]) {
        if (used[idx]) continue;
        used[idx] = true;
        current[si] = players[idx];
        filled = true;
        recurse(si + 1, total + players[idx].points);
        used[idx] = false;
        current[si] = null;
      }
      // An empty slot is legitimate: a roster with no kicker should still get
      // the rest of its lineup rather than failing outright.
      if (!filled) {
        current[si] = null;
        recurse(si + 1, total);
      }
    }
    recurse(0, 0);
    return best || { total: 0, picks: current.slice() };
  }

  // The list is per-tab markup but the selection is shared, so unticking a
  // book here and switching to Start/Sit shows the same filtered numbers.
  function renderSleeperBookToggles() {
    const list = document.getElementById("sleeper-book-list");
    if (!list) return;
    list.innerHTML = bookToggleHTML();
    for (const cb of list.querySelectorAll("input[data-book]")) {
      cb.addEventListener("change", () => {
        applyBookToggle([...list.querySelectorAll("input[data-book]")]);
        renderSleeper();
        renderSleeperBookToggles();
      });
    }
  }

  document.getElementById("sleeper-books-all")?.addEventListener("click", (e) => {
    e.preventDefault();
    activeBooks.clear();
    booksAllOff = false;
    renderSleeperBookToggles();
    renderSleeper();
  });

  function renderSleeperChips() {
    const $chips = document.getElementById("sleeper-league-chips");
    const sl = sleeperLive;
    if (!$chips || !sl || !Array.isArray(sl.leagues)) {
      if ($chips) $chips.innerHTML = "";
      return;
    }
    $chips.innerHTML = sl.leagues.map((lg, i) =>
      '<button class="chip' + (i === sleeperLeagueIdx ? " active" : "") +
      '" data-idx="' + i + '" title="' + escapeHtml(lg.name || "") + '">' +
      escapeHtml(lg.name || "League " + (i + 1)) + "</button>"
    ).join("");
    $chips.querySelectorAll(".chip").forEach((c) => {
      c.addEventListener("click", () => {
        sleeperLeagueIdx = Number(c.dataset.idx) || 0;
        renderSleeperChips();
        renderSleeper();
      });
    });
  }

  function renderSleeper() {
    const $out = document.getElementById("sleeper-output");
    const $meta = document.getElementById("sleeper-meta");
    if (!$out) return;
    if (booksAllOff) { $out.innerHTML = noBooksNotice(); return; }

    const sl = sleeperLive;
    if (!sl || !Array.isArray(sl.leagues) || !sl.leagues.length) {
      $out.innerHTML = '<div class="empty">Enter a Sleeper username to load your leagues.</div>';
      return;
    }
    const lg = sl.leagues[Math.min(sleeperLeagueIdx, sl.leagues.length - 1)];
    const pool = buildSitStartPoolFull();
    const wkd = cache["weekly"];
    if ($meta) {
      $meta.textContent = (wkd ? "Week " + wkd.week + " · " : "") +
        lg.teams + " teams · " +
        (lg.scoring.rec === 1 ? "full PPR" : lg.scoring.rec === 0.5 ? "half PPR"
          : lg.scoring.rec ? lg.scoring.rec + " PPR" : "standard") +
        (lg.scoring.bonusRecTe ? " · +" + lg.scoring.bonusRecTe + " TE" : "");
    }

    // Teams still on this week's board. Kalshi purges a game once it kicks off,
    // so a rostered player whose team is absent has ALREADY PLAYED -- his points
    // are banked, not zero. Treating that as an empty slot made every free agent
    // look like a full-value pickup instead of a marginal one.
    const liveTeams = new Set();
    for (const p of pool.values()) {
      const mu = (p.matchup || "").trim();
      if (mu.length >= 4) liveTeams.add(mu);
    }
    // The prop pool alone is not proof of anything: a team with no priced
    // player at all -- SEA/WAS had two on the whole game midweek -- looked to
    // this check exactly like a team whose game had finished, and every player
    // on it was filed as already played and silently dropped. The game lines
    // cover all 32 teams, so they answer "has this kicked off" properly.
    const teamIsLive = (team) => {
      if (!team) return false;
      const gl = gameLineFor(team);
      if (gl) {
        if (!gl.kickoff) return true;
        return Date.parse(gl.kickoff) > Date.now();
      }
      for (const mu of liveTeams) if (mu.includes(team)) return true;
      return false;
    };

    const scored = [], unpriced = [], noMarket = [], played = [],
          unresolved = [];
    for (const r of lg.roster) {
      if (r.unpriced) { noMarket.push(r); continue; }

      // Already played is decided by Sleeper's own stats, not by whether a
      // betting line still exists: books keep markets up during a game, so the
      // line-based check only caught players whose game had fully settled.
      // A player who has taken a snap is locked -- his points are banked and
      // the decision is gone, so he must not compete for a slot.
      const done = sleeperPlayed && sleeperPlayed.get(r.playerId);
      if (done) {
        played.push({ ...r, actual: done.points, locked: r.starter });
        continue;
      }

      // A roster id the Sleeper player map does not know: no name, no position,
      // no team. It used to fall through to the teamIsLive check below, which
      // answers false for a null team, so an unresolvable player was reported
      // as "already played this week" -- a claim about a game that has not
      // started, about a player we could not even name.
      if (!r.position && !r.team) { unresolved.push(r); continue; }

      const p = pool.get(normPlayerName(r.name));
      if (!p || p.tdOnly || p.points <= 0 || !p.position) {
        // No line and no remaining game: treat as done even without stats,
        // which covers a player who never took a snap.
        if (!teamIsLive(r.team)) played.push({ ...r, actual: null });
        else unpriced.push(r);
        continue;
      }
      scored.push({
        name: r.name,
        position: r.position || p.position,
        matchup: p.matchup,
        points: leaguePoints(p.stats, lg.scoring, r.position || p.position),
        stats: p.stats,
        injury: r.injury,
        wasStarter: r.starter,
      });
    }

    const slots = lg.slots || [];
    // Slots held by a player who has already played are spent -- the optimizer
    // fills only what is still changeable, so a locked starter is not counted
    // as an opening.
    const lockedBySlot = new Map();
    const lockedStarters = played.filter((r) => r.locked && r.position);
    const freeSlots = [];
    const slotUsed = new Array(slots.length).fill(false);
    for (const r of lockedStarters) {
      const idx = slots.findIndex((sl, i) =>
        !slotUsed[i] && (SLOT_ACCEPTS[sl] || []).includes(r.position));
      if (idx >= 0) { slotUsed[idx] = true; lockedBySlot.set(idx, r); }
    }
    slots.forEach((sl, i) => { if (!slotUsed[i]) freeSlots.push({ slot: sl, i }); });

    const best = bestLineupForSlots(scored, freeSlots.map((f) => f.slot));
    const startingNames = new Set(best.picks.filter(Boolean).map((p) => p.name));
    const bench = scored.filter((p) => !startingNames.has(p.name))
      .sort((a, b) => b.points - a.points);

    let html = '<div class="league-scoring">' +
      escapeHtml(slots.join(" / ")) + "</div>";

    html += '<div class="table-wrap"><table class="slot-table"><thead><tr>' +
      "<th>Slot</th><th>Player</th><th>Pos</th><th>Game</th>" +
      '<th style="text-align:right">Proj</th>' +
      "<th>Market lines</th></tr></thead><tbody>";
    // Re-expand the optimizer's answer back over the full slot list, so locked
    // slots render in place rather than the lineup appearing to shift up.
    const fullPicks = new Array(slots.length).fill(null);
    freeSlots.forEach((f, k) => { fullPicks[f.i] = best.picks[k] || null; });
    for (const [idx, r] of lockedBySlot) {
      fullPicks[idx] = { ...r, points: r.actual != null ? r.actual : 0, isLocked: true };
    }

    fullPicks.forEach((p, i) => {
      const slot = slots[i];
      const isFlex = (SLOT_ACCEPTS[slot] || []).length > 1;
      const badge = '<span class="slot-badge' + (isFlex ? " flex" : "") + '">' +
                    escapeHtml(slotLabel(slot)) + "</span>";
      if (!p) {
        html += '<tr class="bench-row"><td>' + badge +
                '</td><td colspan="5">nobody eligible</td></tr>';
        return;
      }
      if (p.isLocked) {
        html += '<tr class="locked-row"><td>' + badge + "</td>" +
          '<td class="player-name">' + escapeHtml(p.name) +
          ' <span class="injury-tag" style="color:#6a6a8a">PLAYED</span></td>' +
          '<td><span class="pos-badge pos-' + escapeHtml(p.position || "?") + '">' +
          escapeHtml(p.position || "?") + "</span></td>" +
          '<td class="weekly-game">' + escapeHtml(p.team || "-") + "</td>" +
          '<td style="text-align:right"><span class="market-pts" style="color:#6a6a8a">' +
          (p.actual != null ? p.actual.toFixed(1) : "—") + "</span></td>" +
          '<td style="color:#6a6a8a;font-size:12px">final &mdash; slot spent</td></tr>';
        return;
      }

      // Flag a change from what is currently set in Sleeper — that is the
      // actionable part, not the lineup itself.
      const swap = p.wasStarter ? "" :
        ' <span class="injury-tag" style="color:#58d68d">SWAP IN</span>';
      html += "<tr><td>" + badge + "</td>" +
        '<td class="player-name">' + escapeHtml(p.name) +
        (p.injury ? ' <span class="injury-tag">' + escapeHtml(p.injury) + "</span>" : "") +
        swap + "</td>" +
        '<td><span class="pos-badge pos-' + escapeHtml(p.position || "?") + '">' +
        escapeHtml(p.position || "?") + "</span></td>" +
        '<td class="weekly-game">' + escapeHtml(shortMatchup(p.matchup) || "-") + "</td>" +
        '<td style="text-align:right"><span class="market-pts">' +
        p.points.toFixed(1) + "</span></td>" +
        "<td>" + (p.stats ? weeklyChips(p) : "") + "</td></tr>";
    });
    html += "</tbody></table></div>";
    const banked = [...lockedBySlot.values()]
      .reduce((t, r) => t + (r.actual != null ? r.actual : 0), 0);
    html += '<div class="sitstart-total">' +
      (banked > 0
        ? "Banked " + banked.toFixed(1) + " + projected " + best.total.toFixed(1) +
          " = " + (banked + best.total).toFixed(1)
        : "Projected starters: " + best.total.toFixed(1)) +
      ' pts <span style="color:#6a6a8a;font-weight:400">&middot; K and DEF are not projected here; the <a href="../lineup/" style="color:#5b4cf5">lineup page</a> prices them off the game line</span></div>';

    if (bench.length) {
      html += '<div class="sitstart-section">Bench</div>' +
        '<div class="table-wrap"><table class="slot-table"><tbody>';
      for (const p of bench) {
        const swap = p.wasStarter
          ? ' <span class="injury-tag">SITTING</span>' : "";
        html += '<tr class="bench-row"><td class="player-name">' +
          escapeHtml(p.name) +
          (p.injury ? ' <span class="injury-tag">' + escapeHtml(p.injury) + "</span>" : "") +
          swap + "</td>" +
          '<td><span class="pos-badge pos-' + escapeHtml(p.position || "?") + '">' +
          escapeHtml(p.position || "?") + "</span></td>" +
          '<td class="weekly-game">' + escapeHtml(shortMatchup(p.matchup) || "-") + "</td>" +
          '<td style="text-align:right">' + p.points.toFixed(1) + "</td>" +
          "<td>" + (p.stats ? weeklyChips(p) : "") + "</td></tr>";
      }
      html += "</tbody></table></div>";
    }

    if (played.length) {
      html += '<div class="sitstart-section">Already played this week</div>' +
        '<div class="verdict" style="font-size:13px">' +
        escapeHtml(played.map((r) => r.name + " (" + (r.position || "?") + ")").join(", ")) +
        '<br /><span style="color:#6a6a8a">Their games have kicked off, so the ' +
        "books no longer quote them. Points already banked &mdash; the lineup " +
        "above only covers who is left to play.</span></div>";
    }
    if (unpriced.length) {
      // These are rostered players the optimizer could not rank, and saying so
      // matters: a starter who silently vanishes reads as the tool being broken
      // rather than the market being thin.
      html += '<div class="sitstart-section">No market projection (' +
        unpriced.length + ")</div>" +
        '<div class="verdict" style="font-size:13px">' +
        escapeHtml(unpriced.map((r) =>
          r.name + " (" + (r.position || "?") + (r.team ? ", " + r.team : "") + ")"
        ).join(", ")) +
        '<br /><span style="color:#6a6a8a">No book has priced their usage this ' +
        "week, so they cannot be ranked and are left out of the lineup above. " +
        "That is an unpriced role, <strong>not</strong> a projection of zero " +
        "&mdash; if one of these is a player you would normally start, start " +
        "him. Coverage is thinnest early in the week and fills in by " +
        "Sunday.</span></div>";
    }
    if (unresolved.length) {
      html += '<div class="sitstart-section">Not recognised (' +
        unresolved.length + ")</div>" +
        '<div class="verdict" style="font-size:13px;color:#6a6a8a">' +
        escapeHtml(unresolved.map((r) => r.name).join(", ")) +
        "<br />These roster spots did not match a player in Sleeper's own " +
        "player list, so nothing can be said about them. Usually a very " +
        "recent signing; the list refreshes with the rest of the data.</div>";
    }
    if (noMarket.length) {
      html += '<div class="sitstart-section">Not covered by props</div>' +
        '<div class="verdict" style="font-size:13px;color:#6a6a8a">' +
        escapeHtml(noMarket.map((r) => r.name + " (" + (r.position || "?") + ")").join(", ")) +
        "</div>";
    }

    if (lg.rosteredKeys) {
      html += freeAgentTable(
        freeAgentsFor(lg, lg.rosteredKeys, scored), lg);
    }
    $out.innerHTML = html;
  }

  // -- Head-to-head ------------------------------------------------------------
  // A dedicated two-player call. The projected total answers "who", but the
  // per-stat split answers "why", which is what makes the call trustworthy:
  // a 2-point edge built entirely on touchdown equity is a different bet from
  // the same edge built on receptions.

  // Half-PPR point value of one unit of each stat, so a stat-level edge can be
  // expressed in the same currency as the total.
  const H2H_WEIGHTS = {
    pass_yds: 0.04, pass_tds: 4, rush_yds: 0.1,
    rec_yds: 0.1, receptions: 0.5, any_tds: 6,
  };
  const H2H_ORDER = ["pass_yds", "pass_tds", "rush_yds", "receptions",
                     "rec_yds", "any_tds"];

  function h2hPool() {
    return buildSitStartPoolFull();
  }

  // Same merge as Start/Sit but keeping the raw stats, which H2H needs for the
  // breakdown. Start/Sit only needs the total, so it discards them.
  const DST_TEAM_ALIASES = { JAX: "JAC", WSH: "WAS", LAR: "LAR", LA: "LAR" };

  function teamKey(t) {
    const k = String(t || "").toUpperCase();
    return DST_TEAM_ALIASES[k] || k;
  }

  // The Odds API returns every game it has posted, which runs several weeks
  // ahead -- each team appears more than once. Take the team's SOONEST game
  // that has not already kicked off, so a defense is never scored off next
  // week's line.
  /* When this NFL week ends: the coming Tuesday, 08:00 UTC.
   *
   * The week rolls over on Tuesday (Monday night ends by ~04:00 UTC). Before
   * that cut it is this Tuesday; from Tuesday morning on, the next one, which
   * takes in the whole coming week. Shared by the coverage banner and the
   * game-line lookup, which both used to reach into the following week.
   */
  function weekEndAfter(now) {
    const d = new Date(now);
    let end = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 8) +
      ((2 - d.getUTCDay() + 7) % 7) * 86400000;
    if (end <= now) end += 7 * 86400000;
    return end;
  }

  function gameLineFor(team) {
    const gl = cache["gamelines"];
    if (!gl || !Array.isArray(gl.games)) return null;
    const t = teamKey(team);
    const now = Date.now();
    // A team on bye has no game this week; see weekEndAfter.
    const weekEnd = weekEndAfter(now);
    let best = null, bestAt = Infinity;
    for (const g of gl.games) {
      if (!g.teams || !g.teams[t]) continue;
      const at = g.kickoff ? Date.parse(g.kickoff) : NaN;
      if (!isNaN(at) && at >= weekEnd) continue;
      // A game already under way is still this week's game: keep it rather
      // than skipping ahead, and let the played/locked check retire the slot.
      const score = isNaN(at) ? 0 : (at < now ? now - at : at - now);
      const future = isNaN(at) || at >= now - 4 * 3600 * 1000;
      if (!future) continue;
      if (score < bestAt) { bestAt = score; best = g; }
    }
    if (!best) return null;
    return { ...best.teams[t], matchup: best.matchup, total: best.total,
             kickoff: best.kickoff,
             opp: t === best.home ? best.away : best.home };
  }

  /* Matchups arrive in two shapes and the long one is unreadable in a table.
   *
   * Kalshi and The Odds API write "CARCLE"; the DraftKings scrape writes
   * "CAR Panthers @ CLE Browns", four times the width, which forced the Game
   * column wide enough to squeeze everything else. Normalising on display
   * rather than in the data keeps the name joins untouched.
   */
  function shortMatchup(m) {
    const s = String(m || "").trim();
    if (!s) return "";
    const at = s.split(" @ ");
    if (at.length !== 2) return s;
    // "CAR Panthers @ CLE Browns" -> "CARCLE", away team first, as Kalshi does.
    // The two LA and two NY clubs share a city prefix, so the nickname is what
    // separates them -- taking the prefix alone turned LAC@BUF into "LABUF"
    // and NYJ@DET into "NYDET", neither of which is a real matchup code.
    const SPLIT = {
      "LA Chargers": "LAC", "LA Rams": "LAR",
      "NY Jets": "NYJ", "NY Giants": "NYG",
    };
    const code = (side) => {
      const t = side.trim();
      for (const k of Object.keys(SPLIT)) {
        if (t.startsWith(k)) return SPLIT[k];
      }
      const hit = t.match(/^([A-Z]{2,3})(?![A-Za-z])/);
      return hit ? hit[1] : "";
    };
    // DraftKings says JAX where Kalshi says JAC, so codes go through the same
    // alias table the defense lookup uses.
    const a = teamKey(code(at[0])), h = teamKey(code(at[1]));
    return a && h ? a + h : s;
  }

  function buildSitStartPoolFull() {
    const wk = cache["weekly"], oa = cache["oddsapi"], dk = cache["dktd"];
    const merged = new Map();
    if (wk && Array.isArray(wk.players)) {
      for (const p of wk.players) {
        merged.set(normPlayerName(p.name), { ...p, stats: { ...p.stats } });
      }
    }
    if (oa && Array.isArray(oa.players)) {
      for (const p of oa.players) {
        const k = normPlayerName(p.name);
        let rec = merged.get(k);
        if (!rec) { rec = { name: p.name, matchup: p.matchup, stats: {} }; merged.set(k, rec); }
        for (const [statKey, v] of Object.entries(p.stats || {})) {
          if (v.line != null) {
            rec.stats[statKey] = {
              line: v.line, lineSource: "books", books: v.books,
              min: v.min, max: v.max, quotes: v.quotes || [],
            };
          }
        }
      }
    }
    if (dk && Array.isArray(dk.players)) {
      /* Only entries whose game is on the current board.
       *
       * The scraper refuses to overwrite a good file with nothing, which stops a
       * rate-limited run from wiping the data -- but nothing stopped that kept
       * file being served after its games had played. DraftKings blocks CI
       * runners, so this file only refreshes on a local run, and it sat two days
       * stale across the week 3/4 rollover: every entry was a week 3 game while
       * the rest of the board had moved to week 4. Without this check last
       * week's touchdown numbers merged straight into this week's lines.
       */
      const liveGames = new Set();
      for (const p of ((wk && wk.players) || [])) {
        if (p.matchup) liveGames.add(p.matchup);
      }
      for (const p of ((oa && oa.players) || [])) {
        if (p.matchup) liveGames.add(p.matchup);
      }
      let dropped = 0;
      for (const p of dk.players) {
        // shortMatchup turns "TEN Titans @ NY Giants" into "TENNYG", which is
        // how the other feeds spell it.
        if (liveGames.size && !liveGames.has(shortMatchup(p.matchup))) {
          dropped++;
          continue;
        }
        const k = normPlayerName(p.name);
        let rec = merged.get(k);
        if (!rec) { rec = { name: p.name, matchup: p.matchup, stats: {} }; merged.set(k, rec); }
        // DraftKings wins over the Odds API fallback. The merge order is
        // weekly -> oddsapi -> dk, and oddsapi now also carries anytime_td (added
        // because DraftKings 403s GitHub runners, so it cannot refresh
        // unattended). A plain "only if empty" guard would therefore let the
        // fallback beat the real book price purely because it is merged first.
        // DK's number is a book quote for exactly this market, so it overrides --
        // but only when it is for a game on the current slate, which the caller
        // has already filtered.
        const cur = rec.stats.any_tds;
        if (!cur || cur.line == null || cur.lineSource !== "dk-td") {
          rec.stats.any_tds = { line: p.xTD, lineSource: "dk-td", odds: p.americanOdds };
        }
      }
      // Read by the coverage banner, so a wholly stale source is stated rather
      // than silently contributing nothing.
      dkDropped = dropped;
      dkTotal = dk.players.length;
    }

    const fpLut = buildProjLookup(cache["data"]);
    const clayLut = buildProjLookup(cache["clay"]);
    const pool = new Map();
    // Next week's games are not this week's board. Kalshi opens the following
    // Thursday game early (CARGB on Sunday night, 2026-10-25), and a player
    // whose week-7 game was over would otherwise be ranked, and offered as a
    // pickup, on next week's line. The kickoff comes from gamelines, the one
    // feed with real times; a game it does not list is kept.
    const weekEnd = weekEndAfter(Date.now());
    const kickoffOf = new Map();
    for (const g of ((cache["gamelines"] || {}).games || [])) {
      if (g.matchup && g.kickoff) kickoffOf.set(g.matchup, Date.parse(g.kickoff));
    }
    for (const [key, p] of merged) {
      const ko = kickoffOf.get((p.matchup || "").trim());
      if (ko && ko >= weekEnd) continue;
      const priced = Object.values(p.stats).filter((s) => s.line != null);
      const tdOnly = priced.length === 1 && p.stats.any_tds &&
                     p.stats.any_tds.line != null;

      // Fill usage from the season projection when only a touchdown is priced.
      // Clay first; data.json (Sleeper's RotoWire season projections since
      // 2026-12-05, ~520 players) fills the players Clay never listed. Exact
      // name match only: a filled stat is a number, and the loose surname key
      // is not safe for numbers.
      let filled = false;
      if (tdOnly) {
        const clayGame = projPerGame(lookupProjExact(clayLut, p.name));
        const perGame = clayGame || projPerGame(lookupProjExact(fpLut, p.name));
        const projFrom = clayGame ? "Mike Clay"
          : ((cache["data"] || {}).source || "Season");
        if (perGame) {
          for (const [statKey, v] of Object.entries(perGame)) {
            if (p.stats[statKey] && p.stats[statKey].line != null) continue;
            p.stats[statKey] = { line: v, lineSource: "projected", projFrom };
            filled = true;
          }
        }
      }

      // Exact name matches, then Sleeper, then the loose key (projPositionOf).
      // Kept identical to lineup's (apps_agree).
      pool.set(key, {
        name: p.name,
        matchup: p.matchup || "",
        position: projPositionOf(p.name, clayLut, fpLut),
        points: weeklyPoints(p.stats, "half"),
        stats: p.stats,
        tdOnly: tdOnly && !filled,
        projFilled: filled,
        statCount: priced.length,
      });
    }
    return pool;
  }

  function h2hFind(raw, pool) {
    const cleaned = (raw || "").replace(/\s*[-–—(].*$/, "").trim();
    if (!cleaned) return null;
    const k = normPlayerName(cleaned);
    if (pool.has(k)) return pool.get(k);
    const a = altPlayerKey(cleaned);
    const hits = [];
    for (const p of pool.values()) if (altPlayerKey(p.name) === a) hits.push(p);
    if (hits.length === 1) return hits[0];
    // Last resort: a unique substring match, so a surname alone can work.
    const low = cleaned.toLowerCase();
    const subs = [];
    for (const p of pool.values()) {
      if (p.name.toLowerCase().includes(low)) subs.push(p);
    }
    return subs.length === 1 ? subs[0] : null;
  }

  function renderH2H() {
    const $out = document.getElementById("h2h-output");
    if (!$out) return;
    const rawA = (document.getElementById("h2h-a") || {}).value || "";
    const rawB = (document.getElementById("h2h-b") || {}).value || "";
    if (!rawA.trim() || !rawB.trim()) {
      $out.innerHTML = '<div class="empty">Pick two players to compare.</div>';
      return;
    }

    const pool = h2hPool();
    if (!pool.size) {
      $out.innerHTML = '<div class="empty">Market data has not loaded.</div>';
      return;
    }
    const a = h2hFind(rawA, pool), b = h2hFind(rawB, pool);
    const missing = [];
    if (!a) missing.push(rawA.trim());
    if (!b) missing.push(rawB.trim());
    if (missing.length) {
      $out.innerHTML = '<div class="verdict">Could not find <span class="unmatched">' +
        escapeHtml(missing.join(", ")) + "</span> in this week's market board. " +
        "Either the name is off, or no book has priced them.</div>";
      return;
    }
    if (a.name === b.name) {
      $out.innerHTML = '<div class="verdict">Those are the same player.</div>';
      return;
    }

    const hi = a.points >= b.points ? a : b;
    const lo = hi === a ? b : a;
    const gap = hi.points - lo.points;

    let verdict;
    if (hi.tdOnly || lo.tdOnly) {
      const who = hi.tdOnly ? hi : lo;
      verdict = "No usage priced for <strong>" + escapeHtml(who.name) +
        "</strong> &mdash; the books posted a touchdown price but no receptions " +
        "or yardage, so his number is a floor rather than a projection. " +
        "That is a signal about an unsettled role, not a reason to trust the gap.";
    } else if (gap < 0.5) {
      verdict = "Too close to call. <strong>" + escapeHtml(hi.name) + "</strong> " +
        "projects " + hi.points.toFixed(1) + " to " + escapeHtml(lo.name) + "'s " +
        lo.points.toFixed(1) + " &mdash; a " + gap.toFixed(1) +
        "-point gap is inside the noise in these markets. Play the matchup you believe in.";
    } else {
      verdict = "Start <strong>" + escapeHtml(hi.name) + "</strong>, by " +
        gap.toFixed(1) + " points. " + escapeHtml(hi.name) + " projects " +
        hi.points.toFixed(1) + " half-PPR against " + escapeHtml(lo.name) + " at " +
        lo.points.toFixed(1) + ".";
    }

    let html = '<div class="verdict">' + verdict + "</div>";

    html += '<div class="h2h-cards">';
    for (const p of [a, b]) {
      const win = p.name === hi.name && gap >= 0.5;
      html += '<div class="h2h-card' + (win ? " winner" : "") + '">' +
        '<div class="h2h-card-name">' + escapeHtml(p.name) + "</div>" +
        '<div class="h2h-card-meta">' +
        '<span class="pos-badge pos-' + escapeHtml(p.position || "?") + '">' +
        escapeHtml(p.position || "?") + "</span> &middot; " +
        escapeHtml(p.matchup || "no game") + "</div>" +
        '<div class="h2h-card-pts">' + p.points.toFixed(1) + "</div>" +
        '<div class="h2h-card-sub">projected half-PPR</div>' +
        "</div>";
    }
    html += "</div>";

    // Per-stat contribution: where the edge is actually coming from.
    const rows = [];
    for (const k of H2H_ORDER) {
      const sa = a.stats[k], sb = b.stats[k];
      const va = sa && sa.line != null ? sa.line : null;
      const vb = sb && sb.line != null ? sb.line : null;
      if (va == null && vb == null) continue;
      const w = H2H_WEIGHTS[k] || 0;
      rows.push({
        key: k,
        label: STAT_LABELS[k] || k,
        va, vb,
        pa: (va || 0) * w,
        pb: (vb || 0) * w,
      });
    }

    if (rows.length) {
      html += '<div class="table-wrap"><table class="slot-table"><thead><tr>' +
        "<th>Stat</th><th style=\"text-align:right\">" + escapeHtml(a.name) + "</th>" +
        "<th style=\"text-align:right\">" + escapeHtml(b.name) + "</th>" +
        "<th>Where the points come from</th></tr></thead><tbody>";
      for (const r of rows) {
        const tot = r.pa + r.pb;
        const wa = tot > 0 ? (r.pa / tot) * 100 : 50;
        const dec = r.key === "any_tds" ? 2
                  : (r.key.endsWith("_tds") || r.key === "receptions") ? 1 : 0;
        html += "<tr><td class=\"h2h-stat-name\">" + escapeHtml(r.label) + "</td>" +
          '<td style="text-align:right">' +
          (r.va == null ? "&mdash;" : r.va.toFixed(dec) +
            ' <span style="color:#6a6a8a">(' + r.pa.toFixed(1) + ")</span>") + "</td>" +
          '<td style="text-align:right">' +
          (r.vb == null ? "&mdash;" : r.vb.toFixed(dec) +
            ' <span style="color:#6a6a8a">(' + r.pb.toFixed(1) + ")</span>") + "</td>" +
          '<td><div class="h2h-bar">' +
          '<div class="h2h-bar-a" style="width:' + wa.toFixed(1) + '%"></div>' +
          '<div class="h2h-bar-b" style="width:' + (100 - wa).toFixed(1) + '%"></div>' +
          "</div></td></tr>";
      }
      html += "</tbody></table></div>";

      // Per-book detail. The consensus answers "who", but a stat where the
      // books disagree is a weaker signal than one where they all agree, and
      // that only shows at book level.
      const bookRows = [];
      for (const r of rows) {
        for (const [who, p] of [["a", a], ["b", b]]) {
          const st = p.stats[r.key];
          if (!st || !st.quotes || st.quotes.length < 2) continue;
          if (st.min === st.max) continue;   // unanimous: nothing to show
          bookRows.push({ who, name: p.name, label: r.label, st });
        }
      }
      if (bookRows.length) {
        html += '<div class="sitstart-section">Where the books disagree</div>' +
          '<div class="table-wrap"><table class="slot-table"><thead><tr>' +
          "<th>Player</th><th>Stat</th><th>Consensus</th>" +
          "<th>Book lines (low to high)</th></tr></thead><tbody>";
        for (const br of bookRows) {
          const qs = br.st.quotes.slice().sort((x, y) => x.line - y.line);
          const cells = qs.map((q) => {
            const off = q.line - br.st.line;
            const col = off > 0 ? "#58d68d" : off < 0 ? "#ff6b6b" : "#6a6a8a";
            return '<span style="color:' + col + '">' +
              escapeHtml(BOOK_LABEL[q.book] || q.book) + " " + q.line + "</span>";
          }).join(" &middot; ");
          html += "<tr><td class=\"player-name\">" + escapeHtml(br.name) + "</td>" +
            "<td class=\"h2h-stat-name\">" + escapeHtml(br.label) + "</td>" +
            '<td style="text-align:right">' + br.st.line +
            ' <span style="color:#6a6a8a">(' + br.st.min + "&ndash;" + br.st.max +
            ")</span></td>" +
            '<td style="font-size:12px">' + cells + "</td></tr>";
        }
        html += "</tbody></table></div>";
      }

      // Name the stat driving the gap, and say when the edge is contested.
      // A single "biggest gain" line is misleading when the loser wins other
      // categories: Derrick Henry can lead rushing by 2.1 while trailing on
      // receiving, netting out to a 0.6 edge. Reporting "2.1 of 0.6" reads as
      // a bug, so name what the other player wins back too.
      if (gap >= 0.5) {
        const signed = rows.map((r) => ({
          label: r.label,
          d: (hi.name === a.name ? r.pa - r.pb : r.pb - r.pa),
        }));
        const gains = signed.filter((x) => x.d > 0).sort((x, y) => y.d - x.d);
        const losses = signed.filter((x) => x.d < 0).sort((x, y) => x.d - y.d);
        if (gains.length) {
          let txt = "The edge is mostly <strong style=\"color:#e2e2f0\">" +
            escapeHtml(gains[0].label) + "</strong> (+" + gains[0].d.toFixed(1) +
            " for " + escapeHtml(hi.name) + ")";
          if (losses.length && Math.abs(losses[0].d) >= 0.5) {
            txt += ", partly given back on <strong style=\"color:#e2e2f0\">" +
              escapeHtml(losses[0].label) + "</strong> (" + losses[0].d.toFixed(1) +
              "), netting to " + gap.toFixed(1) + ".";
          } else {
            txt += " of a " + gap.toFixed(1) + "-point difference.";
          }
          html += '<div class="verdict" style="font-size:13px;color:#a0a0c0">' +
                  txt + "</div>";
        }
      }
    }
    $out.innerHTML = html;
  }

  function fillH2HNames() {
    const dl = document.getElementById("h2h-names");
    if (!dl) return;
    const pool = h2hPool();
    const names = [...pool.values()]
      .filter((p) => p.points > 0 && p.position)
      .sort((x, y) => y.points - x.points)
      .map((p) => p.name);
    dl.innerHTML = names.map((n) => "<option value=\"" + escapeHtml(n) + "\"></option>").join("");
  }

  document.getElementById("h2h-go")?.addEventListener("click", renderH2H);
  document.getElementById("h2h-swap")?.addEventListener("click", () => {
    const $a = document.getElementById("h2h-a"), $b = document.getElementById("h2h-b");
    if (!$a || !$b) return;
    const t = $a.value; $a.value = $b.value; $b.value = t;
    renderH2H();
  });
  for (const id of ["h2h-a", "h2h-b"]) {
    document.getElementById(id)?.addEventListener("change", renderH2H);
    document.getElementById(id)?.addEventListener("keydown", (e) => {
      if (e.key === "Enter") renderH2H();
    });
  }


  // Every scoring market counts. This was briefly user-toggleable, but the
  // useful axis turned out to be WHICH BOOK sets the line, not which stat is
  // counted -- so the set is fixed and the book filter below does the work.
  const activeMarkets = new Set(
    ["receptions", "rec_yds", "rush_yds", "pass_yds", "pass_tds", "any_tds"]);

  // Non-book sources are toggled as pseudo-books, since from a filtering point
  // of view "use only Kalshi" is the same kind of request as "use only DK".
  // The line a stat should use given the current book filter. Returns null when
  // the filter excludes every book that priced it -- that is a real answer
  // ("these books do not price him"), not a zero.
  function lineUnderFilter(stat) {
    if (!stat || stat.line == null) return null;
    // A projected fill is not a book, so the book filter has no opinion on it.
    if (stat.lineSource === "projected") return stat.line;
    if (booksAllOff) return null;
    if (!activeBooks.size) return stat.line;
    // Detect a multi-book stat by the presence of quotes rather than by
    // lineSource, which is added during the merge and absent on raw feed data.
    const quotes = stat.quotes || [];
    if (!quotes.length) {
      // Single-source stats are in or out wholesale. Kalshi records its
      // lineSource as the METHOD used to read its ladder -- interpolated,
      // fitted, assumed-sigma, expected -- not as the venue, so those all map
      // back to the one pseudo-book the checkbox offers.
      const venue = KALSHI_METHODS.has(stat.lineSource) ? "kalshi" : stat.lineSource;
      return activeBooks.has(venue) ? stat.line : null;
    }
    const kept = quotes.filter((q) => activeBooks.has(q.book));
    if (!kept.length) return null;
    const lines = kept.map((q) => q.line).sort((x, y) => x - y);
    const mid = lines.length % 2
      ? lines[(lines.length - 1) / 2]
      : (lines[lines.length / 2 - 1] + lines[lines.length / 2]) / 2;
    return Math.round(mid * 100) / 100;
  }

  // Same scoring as weeklyPoints, but skipping the markets that are switched
  // off. Kept separate so the weekly board keeps counting everything.
  function sitStartPoints(stats, format) {
    const g = (k) => {
      if (!activeMarkets.has(k)) return 0;
      const v = lineUnderFilter(stats[k]);
      return v == null ? 0 : v;
    };
    let pts = 0;
    pts += g("pass_yds") * 0.04;
    pts += g("pass_tds") * 4;
    pts += g("rush_yds") * 0.1;
    pts += g("rec_yds") * 0.1;
    pts += g("any_tds") * 6;
    if (format === "ppr") pts += g("receptions") * 1.0;
    else if (format === "half") pts += g("receptions") * 0.5;
    return Math.round(pts * 100) / 100;
  }


  // -- Roster picker -----------------------------------------------------------
  // Type-to-search, click to add a chip, click the chip to remove. Selection is
  // a Set of normalized keys so the same player cannot be added twice under two
  // spellings ("CeeDee Lamb" / "ceedee lamb" collapse to one key).
  const rosterSelected = new Set();
  let suggIndex = -1;

  function rosterPool() {
    return buildSitStartPoolFull();
  }

  function renderRosterTags() {
    const $tags = document.getElementById("roster-tags");
    if (!$tags) return;
    const pool = rosterPool();
    if (!rosterSelected.size) {
      $tags.innerHTML = '<span style="font-size:12px;color:#6a6a8a">No players added yet.</span>';
      return;
    }
    const parts = [];
    for (const key of rosterSelected) {
      const p = pool.get(key);
      const label = p ? p.name : key;
      // An unpriced player is chipped in amber rather than dropped, so it is
      // visible that he was added but cannot be ranked.
      const unpriced = p && (p.tdOnly || p.points <= 0 || !p.position);
      parts.push('<span class="player-tag' + (unpriced ? " unpriced" : "") +
        '" data-key="' + escapeHtml(key) + '">' + escapeHtml(label) +
        (p && p.position
          ? ' <span class="pos-badge pos-' + escapeHtml(p.position) + '">' +
            escapeHtml(p.position) + "</span>"
          : "") +
        ' <span class="remove">&times;</span></span>');
    }
    $tags.innerHTML = parts.join("");
    $tags.querySelectorAll(".player-tag").forEach((el) => {
      el.addEventListener("click", () => {
        rosterSelected.delete(el.dataset.key);
        renderRosterTags();
        renderSitStart();
      });
    });
  }

  function renderRosterSuggestions() {
    const $in = document.getElementById("roster-search");
    const $sugg = document.getElementById("roster-suggestions");
    if (!$in || !$sugg) return;
    const val = $in.value.toLowerCase().trim();
    if (!val) { $sugg.style.display = "none"; suggIndex = -1; return; }

    const pool = rosterPool();
    const matches = [...pool.entries()]
      .filter(([k, p]) => !rosterSelected.has(k) && p.position &&
                          p.name.toLowerCase().includes(val))
      // Best projection first: when someone types a surname, the starter should
      // be the top hit rather than a third-stringer who sorts earlier.
      .sort((a, b) => b[1].points - a[1].points)
      .slice(0, 10);

    if (!matches.length) {
      $sugg.innerHTML = '<div style="color:#6a6a8a;cursor:default">No match on this week’s board</div>';
      $sugg.style.display = "block";
      suggIndex = -1;
      return;
    }
    $sugg.innerHTML = matches.map(([k, p], i) =>
      '<div data-key="' + escapeHtml(k) + '"' + (i === suggIndex ? ' class="active"' : "") + ">" +
      escapeHtml(p.name) +
      ' <span class="pos-badge pos-' + escapeHtml(p.position) + '">' +
      escapeHtml(p.position) + "</span>" +
      '<span class="sugg-pts">' + p.points.toFixed(1) + "</span></div>"
    ).join("");
    $sugg.style.display = "block";
  }

  function addRosterKey(key) {
    if (!key) return;
    rosterSelected.add(key);
    const $in = document.getElementById("roster-search");
    const $sugg = document.getElementById("roster-suggestions");
    if ($in) $in.value = "";
    if ($sugg) $sugg.style.display = "none";
    suggIndex = -1;
    renderRosterTags();
    renderSitStart();
  }

  (function initRosterPicker() {
    const $in = document.getElementById("roster-search");
    const $sugg = document.getElementById("roster-suggestions");
    if (!$in || !$sugg) return;

    $in.addEventListener("input", () => { suggIndex = -1; renderRosterSuggestions(); });
    $in.addEventListener("keydown", (e) => {
      const items = [...$sugg.querySelectorAll("[data-key]")];
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        if (!items.length) return;
        e.preventDefault();
        suggIndex += (e.key === "ArrowDown" ? 1 : -1);
        if (suggIndex < 0) suggIndex = items.length - 1;
        if (suggIndex >= items.length) suggIndex = 0;
        renderRosterSuggestions();
      } else if (e.key === "Enter") {
        e.preventDefault();
        // Enter with nothing highlighted takes the top hit, which is what
        // typing a full name and hitting return should obviously do.
        const pick = items[suggIndex >= 0 ? suggIndex : 0];
        if (pick) addRosterKey(pick.dataset.key);
      } else if (e.key === "Escape") {
        $sugg.style.display = "none";
        suggIndex = -1;
      }
    });
    $sugg.addEventListener("click", (e) => {
      const div = e.target.closest("[data-key]");
      if (div) addRosterKey(div.dataset.key);
    });
    document.addEventListener("click", (e) => {
      if (!$in.contains(e.target) && !$sugg.contains(e.target)) {
        $sugg.style.display = "none";
        suggIndex = -1;
      }
    });
  })();

  // -- Start/Sit optimizer ----------------------------------------------------
  // Builds the best legal lineup from a pasted roster. FLEX makes greedy
  // filling wrong -- taking the best RB for a base slot can strand a better
  // FLEX combination -- so this enumerates every legal assignment. With 8 slots
  // over a normal roster that search is trivially small.

  const LINEUP_SLOTS = [
    { key: "QB", label: "QB", accepts: ["QB"] },
    { key: "RB1", label: "RB", accepts: ["RB"] },
    { key: "RB2", label: "RB", accepts: ["RB"] },
    { key: "WR1", label: "WR", accepts: ["WR"] },
    { key: "WR2", label: "WR", accepts: ["WR"] },
    { key: "TE", label: "TE", accepts: ["TE"] },
    { key: "FLEX1", label: "FLEX", accepts: ["RB", "WR", "TE"] },
    { key: "FLEX2", label: "FLEX", accepts: ["RB", "WR", "TE"] },
  ];

  // The merged Week-1 board, keyed for name lookup. Same merge the Week 1 tab
  // uses: books beat Kalshi on shared stats, Kalshi keeps its TD ladder, and
  // DraftKings fills touchdowns Kalshi never priced.

  function bestLineup(players) {
    let best = null;
    const n = players.length;
    const used = new Array(n).fill(false);
    const current = new Array(LINEUP_SLOTS.length).fill(null);

    function recurse(slotIdx, total) {
      if (slotIdx === LINEUP_SLOTS.length) {
        if (!best || total > best.total) best = { total, picks: current.slice() };
        return;
      }
      const slot = LINEUP_SLOTS[slotIdx];
      let filled = false;
      for (let i = 0; i < n; i++) {
        if (used[i]) continue;
        const p = players[i];
        if (!p.position || !slot.accepts.includes(p.position)) continue;
        used[i] = true;
        current[slotIdx] = p;
        filled = true;
        recurse(slotIdx + 1, total + p.points);
        used[i] = false;
        current[slotIdx] = null;
      }
      // A slot with nobody eligible stays empty rather than aborting the search
      // -- a roster with no TE should still get its other seven slots filled.
      if (!filled) {
        current[slotIdx] = null;
        recurse(slotIdx + 1, total);
      }
    }
    recurse(0, 0);
    return best;
  }

  // Shown wherever a lineup would be, when the book filter excludes everything.
  // "nobody eligible" in every slot is technically true and tells you nothing.
  function noBooksNotice() {
    return '<div class="verdict" style="border-left:3px solid #6b5326">' +
      "<strong>No books selected.</strong> Every line is filtered out, so " +
      "nothing can be ranked. Tick a book above, or use " +
      "<strong>all</strong> to go back to the full consensus.</div>";
  }

  function renderSitStart() {
    const $out = document.getElementById("sitstart-output");
    if (!$out) return;
    // If the props describe a slate that has already been played, that outranks
    // everything else on this view -- the numbers look exactly like live ones.
    // Prefixed to every branch, including the empty ones: a stale board with no
    // roster picked is still a stale board.
    const stale = staleWeekBanner() + dkStaleNotice();
    if (booksAllOff) { $out.innerHTML = stale + noBooksNotice(); return; }

    const pool = buildSitStartPoolFull();
    if (!pool.size) {
      $out.innerHTML = stale + '<div class="empty">Market data has not loaded.</div>';
      return;
    }
    if (!rosterSelected.size) {
      $out.innerHTML = stale + '<div class="empty">Add players to build a lineup.</div>';
      return;
    }

    const matched = [], unmatched = [], unpriced = [];
    for (const key of rosterSelected) {
      const p = pool.get(key);
      if (!p) { unmatched.push(key); continue; }
      // A player whose only market is a touchdown price has no usage priced,
      // so ranking him against a fully-priced player would mislead.
      if (p.tdOnly || p.points <= 0 || !p.position) unpriced.push(p);
      else matched.push(p);
    }

    if (!matched.length) {
      $out.innerHTML = stale + '<div class="verdict">No pasted player has a priced Week 1 projection.' +
        (unmatched.length ? " Unrecognised: " + escapeHtml(unmatched.join(", ")) + "." : "") +
        "</div>" + slotTable([], null, unpriced, unmatched);
      return;
    }

    // A two-player question reads better as a verdict than as a lineup table.
    if (matched.length === 2 && !unpriced.length) {
      const pair = matched.slice().sort((x, y) => y.points - x.points);
      const a = pair[0], b = pair[1];
      const gap = a.points - b.points;
      const verdict = gap < 0.5
        ? "<strong>" + escapeHtml(a.name) + "</strong> by a hair &mdash; " +
          a.points.toFixed(1) + " to " + b.points.toFixed(1) +
          " in half-PPR. That gap is inside the noise; play the matchup you believe in."
        : "Start <strong>" + escapeHtml(a.name) + "</strong>. The market has him at " +
          a.points.toFixed(1) + " half-PPR against " + escapeHtml(b.name) + " at " +
          b.points.toFixed(1) + " &mdash; a " + gap.toFixed(1) + "-point edge.";
      $out.innerHTML = stale + '<div class="verdict">' + verdict + "</div>" +
        slotTable([{ slot: "START", p: a }, { slot: "SIT", p: b }], null, unpriced, unmatched);
      return;
    }

    const best = bestLineup(matched);
    const startingNames = new Set(best.picks.filter(Boolean).map((p) => p.name));
    const bench = matched.filter((p) => !startingNames.has(p.name))
      .sort((a, b) => b.points - a.points);
    const rows = best.picks.map((p, i) => ({ slot: LINEUP_SLOTS[i].label, p }));
    $out.innerHTML = stale + slotTable(rows, best.total, unpriced, unmatched, bench);
  }

  // Wraps weeklyChips so an excluded market is visibly not counted rather than
  // silently vanishing -- a line that exists but is switched off is different
  // information from a line that was never posted.
  function slotTable(rows, total, unpriced, unmatched, bench) {
    let html = "";
    if (rows.length) {
      html += '<table class="slot-table"><thead><tr>' +
        '<th>Slot</th><th>Player</th><th>Pos</th><th>Game</th>' +
        '<th style="text-align:right">Proj</th>' +
        "<th>Market lines</th></tr></thead><tbody>";
      for (const r of rows) {
        const isFlex = r.slot === "FLEX";
        const badge = '<span class="slot-badge' + (isFlex ? " flex" : "") + '">' +
                      escapeHtml(slotLabel(r.slot)) + "</span>";
        if (!r.p) {
          html += '<tr class="bench-row"><td>' + badge +
                  '</td><td colspan="5">nobody eligible</td></tr>';
          continue;
        }
        html += "<tr><td>" + badge + "</td>" +
          '<td class="player-name">' + escapeHtml(r.p.name) + "</td>" +
          '<td><span class="pos-badge pos-' + escapeHtml(r.p.position || "?") + '">' +
          escapeHtml(r.p.position || "?") + "</span></td>" +
          '<td class="weekly-game">' + escapeHtml(shortMatchup(r.p.matchup) || "-") + "</td>" +
          '<td style="text-align:right"><span class="market-pts">' +
          r.p.points.toFixed(1) + "</span></td>" +
          "<td>" + (r.p.stats ? weeklyChips(r.p) : "") + "</td></tr>";
      }
      html += "</tbody></table>";
    }
    if (total != null) {
      html += '<div class="sitstart-total">Projected lineup total: ' +
              total.toFixed(1) + " half-PPR</div>";
    }
    if (bench && bench.length) {
      html += '<div class="sitstart-section">Bench</div><table class="slot-table"><tbody>';
      for (const p of bench) {
        html += '<tr class="bench-row"><td class="player-name">' + escapeHtml(p.name) + "</td>" +
          '<td><span class="pos-badge pos-' + escapeHtml(p.position || "?") + '">' +
          escapeHtml(p.position || "?") + "</span></td>" +
          '<td class="weekly-game">' + escapeHtml(shortMatchup(p.matchup) || "-") + "</td>" +
          '<td style="text-align:right">' + p.points.toFixed(1) + "</td>" +
          "<td>" + (p.stats ? weeklyChips(p) : "") + "</td></tr>";
      }
      html += "</tbody></table>";
    }
    if (unpriced && unpriced.length) {
      html += '<div class="sitstart-section">No usage priced</div>' +
        '<div class="verdict" style="font-size:13px">' +
        escapeHtml(unpriced.map((p) => p.name).join(", ")) +
        '<br /><span style="color:#6a6a8a">A book pricing a touchdown but no ' +
        "yardage usually means an unsettled role. Treat as start-at-your-own-risk, " +
        "not as a zero.</span></div>";
    }
    if (unmatched && unmatched.length) {
      html += '<div class="sitstart-section">Not recognised</div>' +
        '<div class="verdict" style="font-size:13px"><span class="unmatched">' +
        escapeHtml(unmatched.join(", ")) + "</span></div>";
    }
    return html;
  }

  // The paste path stays available for a whole roster at once; each line goes
  // through the same loose matcher and becomes a chip. Lines that do not
  // resolve are left in the box so it is obvious which ones failed.
  document.getElementById("roster-go")?.addEventListener("click", () => {
    const $ta = document.getElementById("roster-input");
    if (!$ta) return;
    const pool = buildSitStartPoolFull();
    const altIndex = new Map();
    for (const [k, p] of pool) {
      const alt = altPlayerKey(p.name);
      if (!altIndex.has(alt)) altIndex.set(alt, []);
      altIndex.get(alt).push(k);
    }
    const misses = [];
    for (const line of $ta.value.split("\n").map((l) => l.trim()).filter(Boolean)) {
      const cleaned = line.replace(/\s*[-–—(].*$/, "").trim();
      const k = normPlayerName(cleaned);
      if (pool.has(k)) { rosterSelected.add(k); continue; }
      const hits = altIndex.get(altPlayerKey(cleaned));
      if (hits && hits.length === 1) { rosterSelected.add(hits[0]); continue; }
      misses.push(line);
    }
    $ta.value = misses.join("\n");
    renderRosterTags();
    renderSitStart();
  });

  // Built from the data rather than hardcoded, so a book joining the feed
  // (Fanatics and BetMGM both appeared mid-season) shows up without a change.
  // Book checkbox list, built from whatever is actually in the loaded feeds so
  // a newly-added book appears without a code change. Shared by Start/Sit and
  // My Leagues; the selection itself lives in activeBooks, so the two tabs stay
  // in sync.
  function bookToggleHTML() {
    const counts = new Map();
    const oa = cache["oddsapi"];
    if (oa && Array.isArray(oa.players)) {
      for (const p of oa.players) {
        for (const v of Object.values(p.stats || {})) {
          for (const q of (v.quotes || [])) {
            counts.set(q.book, (counts.get(q.book) || 0) + 1);
          }
        }
      }
    }
    if (cache["weekly"]) counts.set("kalshi", (cache["weekly"].players || []).length);
    if (cache["dktd"]) counts.set("dk-td", (cache["dktd"].players || []).length);

    // On a cold open nothing is cached yet, and returning "" left the box
    // blank until something forced a redraw -- which looked like the toggles
    // needing a click to appear. Fall back to the known sources with no counts
    // so the control is always present; real counts fill in on the redraw.
    if (!counts.size) {
      for (const b of ["fanduel", "draftkings", "bovada", "betonlineag",
                       "betrivers", "betmgm", "fanatics", "kalshi", "dk-td"]) {
        counts.set(b, 0);
      }
    }

    return [...counts.entries()].sort((x, y) => y[1] - x[1]).map(([book, n]) => {
      const label = BOOK_LABEL[book] || NONBOOK_SOURCES[book] || book;
      const on = booksAllOff ? false
               : (!activeBooks.size || activeBooks.has(book));
      return "<label><input type=\"checkbox\" data-book=\"" + escapeHtml(book) + "\"" +
        (on ? " checked" : "") + " /> " + escapeHtml(label) +
        (n ? ' <span class="book-count">' + n + "</span>" : "") + "</label>";
    }).join("");
  }

  // All boxes checked means "no filter", which keeps the stored consensus
  // rather than re-deriving a median that would come out identical.
  function applyBookToggle(boxes) {
    const checked = boxes.filter((b) => b.checked);
    activeBooks.clear();
    booksAllOff = boxes.length > 0 && checked.length === 0;
    if (checked.length !== boxes.length) {
      for (const b of checked) activeBooks.add(b.dataset.book);
    }
  }

  function renderBookToggles() {
    const list = document.getElementById("book-toggle-list");
    if (!list) return;
    list.innerHTML = bookToggleHTML();
    for (const cb of list.querySelectorAll("input[data-book]")) {
      cb.addEventListener("change", () => {
        applyBookToggle([...list.querySelectorAll("input[data-book]")]);
        renderSitStart();
        renderBookToggles();
      });
    }
  }

  document.getElementById("books-all")?.addEventListener("click", (e) => {
    e.preventDefault();
    activeBooks.clear();
    booksAllOff = false;
    renderBookToggles();
    renderSitStart();
  });

  document.getElementById("roster-clear")?.addEventListener("click", () => {
    rosterSelected.clear();
    renderRosterTags();
    renderSitStart();
  });

  document.getElementById("roster-demo")?.addEventListener("click", () => {
    const pool = buildSitStartPoolFull();
    rosterSelected.clear();
    for (const n of ["Josh Allen", "Jahmyr Gibbs", "Bijan Robinson", "Puka Nacua",
                     "CeeDee Lamb", "Brock Bowers", "Chase Brown",
                     "Jaxon Smith-Njigba", "Trey McBride", "Derrick Henry"]) {
      const k = normPlayerName(n);
      if (pool.has(k)) rosterSelected.add(k);
    }
    renderRosterTags();
    renderSitStart();
  });


  // -- Multi-week average view ------------------------------------------------
  // Averaged market lines across the first N weeks. No touchdowns: only The
  // Odds API publishes future weeks and no book there posts a per-game TD
  // count, so totals here sit below the Week 1 tab by roughly 6 * xTD. That is
  // a source limitation, stated in the UI, not a scoring difference.

  let multiPos = "ALL";
  let multiSortDesc = true;

  function multiPoints(stats, format) {
    const g = (k) => {
      const s = stats[k];
      return s && s.avg != null ? s.avg : 0;
    };
    let pts = 0;
    pts += g("pass_yds") * 0.04;
    pts += g("pass_tds") * 4;
    pts += g("rush_yds") * 0.1;
    pts += g("rec_yds") * 0.1;
    if (format === "ppr") pts += g("receptions") * 1.0;
    else if (format === "half") pts += g("receptions") * 0.5;
    return Math.round(pts * 100) / 100;
  }

  function multiChips(p) {
    const order = ["pass_yds", "pass_tds", "rush_yds", "receptions", "rec_yds"];
    const parts = [];
    for (const k of order) {
      const s = p.stats[k];
      if (!s || s.avg == null) continue;
      const dec = (k.endsWith("_tds") || k === "receptions") ? 1 : 0;
      // Show the weeks behind the average so a single hot matchup is visible
      // rather than hidden inside one number.
      const wk = (s.byWeek || [])
        .map((w) => `wk${w.week} ${w.line}`)
        .join("\n");
      const spread = s.min !== s.max ? `\nrange ${s.min}-${s.max}` : "";
      parts.push(
        `<span class="market-chip src-fanduel" title="Average of ${s.weeks} week(s)\n${escapeHtml(wk)}${escapeHtml(spread)}">` +
        `<span class="mk-label">${escapeHtml(STAT_LABELS[k] || k)}</span> ` +
        `${s.avg.toFixed(dec)}</span>`
      );
    }
    return `<div class="markets">${parts.join("")}</div>`;
  }

  function renderMulti() {
    const $rows = document.getElementById("multi-rows");
    const $empty = document.getElementById("multi-empty");
    const $meta = document.getElementById("multi-meta");
    if (!$rows) return;

    const mw = cache["multiweek"];
    if (!mw || !Array.isArray(mw.players)) {
      $rows.innerHTML = "";
      if ($empty) {
        $empty.textContent = "No multi-week data yet — run the scraper workflow to build it.";
        $empty.classList.remove("hidden");
      }
      if ($meta) $meta.textContent = "";
      return;
    }

    const fpLut = buildProjLookup(cache["data"]);
    const clayLut = buildProjLookup(cache["clay"]);

    let players = mw.players.map((p) => {
      // Weeks covered varies per player: a bye or an unpriced game means fewer.
      const weeks = Math.max(...Object.values(p.stats).map((s) => s.weeks || 0), 0);
      return {
        ...p,
        position: projPositionOf(p.name, clayLut, fpLut),
        weeks,
        points: multiPoints(p.stats, fmt),
      };
    });

    const FLEX_POS = new Set(["RB", "WR", "TE"]);
    players = players.filter((p) => {
      if (multiPos === "FLEX") {
        if (!FLEX_POS.has(p.position)) return false;
      } else if (multiPos !== "ALL" && p.position !== multiPos) {
        return false;
      }
      if (search && !p.name.toLowerCase().includes(search.toLowerCase())) return false;
      return p.points > 0;
    });

    players.sort((a, b) => (multiSortDesc ? b.points - a.points : a.points - b.points));

    if ($meta) {
      // This pull is gated behind a workflow flag because it costs ~64 API
      // credits, so it is deliberately not refreshed every run -- which means
      // it can silently be weeks behind the rest of the board.
      $meta.innerHTML = escapeHtml(
        `weeks 1-${mw.weeksCovered} · ${mw.eventCount} games · ` +
        `${mw.playerCount} players`) + ageNote(mw.lastUpdated);
    }

    if (!players.length) {
      $rows.innerHTML = "";
      if ($empty) { $empty.textContent = "No players match."; $empty.classList.remove("hidden"); }
      return;
    }
    if ($empty) $empty.classList.add("hidden");

    $rows.innerHTML = players.map((p, i) => {
      const posClass = "pos-" + (p.position || "?");
      return `<tr>
        <td class="rank-num">${i + 1}</td>
        <td class="player-name">${escapeHtml(p.name)}</td>
        <td><span class="pos-badge ${posClass}">${escapeHtml(p.position || "?")}</span></td>
        <td class="num weekly-game">${p.weeks}</td>
        <td class="num"><span class="market-pts">${p.points.toFixed(1)}</span></td>
        <td>${multiChips(p)}</td>
      </tr>`;
    }).join("");

    const $pc = document.getElementById("player-count");
    const $ec = document.getElementById("event-count");
    if ($pc) $pc.textContent = `${players.length} players`;
    if ($ec) $ec.textContent = `weeks 1-${mw.weeksCovered}`;
  }

  const $multiPosChips = document.getElementById("multi-pos-chips");
  if ($multiPosChips) {
    $multiPosChips.addEventListener("click", (e) => {
      const chip = e.target.closest(".chip");
      if (!chip) return;
      document.querySelectorAll("#multi-pos-chips .chip").forEach((c) => c.classList.remove("active"));
      chip.classList.add("active");
      multiPos = chip.dataset.pos;
      renderMulti();
    });
  }

  document.querySelector('[data-xsort="pts"]')?.addEventListener("click", () => {
    multiSortDesc = !multiSortDesc;
    renderMulti();
  });

  // ── Weeks 15-17 view ───────────────────────────────────────────────────────
  // Fantasy-playoff projections, built outside this repo by FF Starters'
  // "week 15-17 lines" project: each player's closing props from this board's
  // own Odds API history (oddsapi.json's git log), scaled by his team's implied
  // points in each of weeks 15-17 (posted look-ahead line, else team ratings
  // fit to every line this season). playoffs.json is copied in by that
  // project's export_page.py; nothing here recomputes it.
  let playoffsPos = "ALL";
  let playoffsScoring = "ud";
  let playoffsShowOut = false;
  let playoffsSort = { key: "total", desc: true };
  let playoffsTeamSort = { key: "avg", desc: true };
  const PLAYOFF_SCORING_NAME = { ud: "half-PPR", ppr: "PPR", dk: "DraftKings" };
  const PLAYOFF_FLEX = new Set(["RB", "WR", "TE"]);

  function playoffsNum(v) {
    return v === null || v === undefined || !Number.isFinite(+v) ? "" : (+v).toFixed(1);
  }

  // Search ignores case, accents, spaces and punctuation, so "st brown" finds
  // "Amon-Ra St. Brown" and "jamarr" finds "Ja'Marr Chase".
  function playoffsKey(v) {
    return String(v || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "")
      .toLowerCase().replace(/[^a-z0-9]/g, "");
  }

  // The value a column sorts on. Missing values sort last either way.
  function playoffsSortValue(p, key, s) {
    if (key === "total") return (p.total || {})[s];
    if (key === "ppg") return (p.ppg || {})[s];
    return ((p.pts || {})[s] || [])[+key.slice(1)];
  }

  function playoffsCompare(va, vb, desc) {
    const a = Number.isFinite(+va) && va !== null ? +va : null;
    const b = Number.isFinite(+vb) && vb !== null ? +vb : null;
    if (a === null && b === null) return 0;
    if (a === null) return 1;
    if (b === null) return -1;
    return desc ? b - a : a - b;
  }

  function playoffsMarkSort(attr, state) {
    document.querySelectorAll(`#playoffs-view th[${attr}]`).forEach((th) => {
      const on = th.getAttribute(attr) === state.key;
      th.classList.toggle("sort-active", on);
      th.setAttribute("aria-sort", on ? (state.desc ? "descending" : "ascending") : "none");
      const c = th.querySelector(".caret");
      if (c) c.textContent = on ? (state.desc ? "\u25BE" : "\u25B4") : "";
    });
  }

  function playoffsWeekCell(pts, opp, src) {
    const est = src === "rating" ? " playoffs-est" : "";
    return `<td class="num"><span class="market-pts">${playoffsNum(pts)}</span>` +
      `<span class="playoffs-opp${est}">${escapeHtml(opp || "")}</span></td>`;
  }

  // The page-wide footer ("N players · Source · Updated") describes whichever
  // tab wrote it last, so this tab writes its own.
  function playoffsFooter(d, n) {
    const $pc = document.getElementById("player-count");
    const $ec = document.getElementById("event-count");
    const $lu = document.getElementById("last-updated");
    if ($pc) $pc.textContent = String(n);
    if ($ec) $ec.textContent = "The Odds API props + nflverse";
    if ($lu) $lu.textContent = d && d.linesAsOf ? new Date(d.linesAsOf).toLocaleString() : "—";
  }

  function renderPlayoffs() {
    const $rows = document.getElementById("playoffs-rows");
    const $teams = document.getElementById("playoffs-team-rows");
    const $empty = document.getElementById("playoffs-empty");
    const $meta = document.getElementById("playoffs-meta");
    const $posted = document.getElementById("playoffs-posted");
    const $check = document.getElementById("playoffs-check");
    if (!$rows) return;

    const d = cache["playoffs"];
    if (!d || !Array.isArray(d.players)) {
      $rows.innerHTML = "";
      if ($teams) $teams.innerHTML = "";
      if ($empty) {
        $empty.textContent = "No weeks 15-17 projections published yet.";
        $empty.classList.remove("hidden");
      }
      if ($meta) $meta.textContent = "";
      playoffsFooter(null, 0);
      return;
    }
    const s = playoffsScoring;
    const weeks = Array.isArray(d.weeks) ? d.weeks : [15, 16, 17];

    if ($posted) {
      const posted = weeks.filter((w) => (d.postedWeeks || []).includes(w));
      const rated = weeks.filter((w) => !posted.includes(w));
      const say = (ws) => (ws.length > 1 ? "Weeks " : "Week ") + ws.join(" and ");
      $posted.textContent =
        (posted.length ? say(posted) + (posted.length > 1 ? " have" : " has") + " posted lines; " : "") +
        (rated.length ? say(rated) + (rated.length > 1 ? " come" : " comes") + " from the team ratings until books post them." : "");
    }
    if ($check) {
      // The backtest was scored in half-PPR and DraftKings; PPR shows the half-PPR result.
      const bs = s === "dk" ? "dk" : "ud";
      const bt = (d.backtest || []).find((r) => r.position === "All" && r.scoring === bs);
      $check.textContent = bt
        ? `How well it did (${PLAYOFF_SCORING_NAME[bs]}): projecting three weeks ahead from weeks 6-9 of this ` +
          `season the same way, it ranked each position's players better than points per game to date ` +
          `(Spearman ${(+bt.lookahead_rho).toFixed(2)} against ${(+bt.ppg_rho).toFixed(2)}; ` +
          `${bt.lookahead_hits} against ${bt.ppg_hits} of ${bt.possible_hits} top finishers picked).`
        : "";
    }

    const q = playoffsKey(search);
    const players = d.players
      .filter((p) => {
        if (playoffsPos === "FLEX") { if (!PLAYOFF_FLEX.has(p.pos)) return false; }
        else if (playoffsPos !== "ALL" && p.pos !== playoffsPos) return false;
        if (!playoffsShowOut && !p.available) return false;
        if (q && !playoffsKey(p.name).includes(q) && !playoffsKey(p.team).includes(q)) return false;
        return true;
      })
      .sort((a, b) => (b.available - a.available) ||
        playoffsCompare(playoffsSortValue(a, playoffsSort.key, s), playoffsSortValue(b, playoffsSort.key, s), playoffsSort.desc));
    playoffsMarkSort("data-psort", playoffsSort);
    playoffsMarkSort("data-tsort", playoffsTeamSort);

    if ($meta) {
      $meta.innerHTML = escapeHtml(`${players.length} players · ${PLAYOFF_SCORING_NAME[s]} · lines as of ` +
        String(d.linesAsOf || "").slice(0, 10)) + ageNote(d.linesAsOf);
    }
    playoffsFooter(d, players.length);

    if (!players.length) {
      $rows.innerHTML = "";
      if ($empty) { $empty.textContent = "No players match."; $empty.classList.remove("hidden"); }
    } else {
      if ($empty) $empty.classList.add("hidden");
      $rows.innerHTML = players.map((p, i) => {
        const pts = (p.pts || {})[s] || [];
        const pos = escapeHtml(p.pos || "?");
        return `<tr class="${p.available ? "" : "playoffs-out"}">
          <td class="rank-num">${i + 1}</td>
          <td class="player-name">${escapeHtml(p.name)} <span class="playoffs-team">${escapeHtml(p.team || "")}</span></td>
          <td><span class="pos-badge pos-${pos}">${pos}</span></td>
          <td class="num"><span class="market-pts playoffs-total">${playoffsNum((p.total || {})[s])}</span></td>
          ${weeks.map((w, j) => playoffsWeekCell(pts[j], (p.opp || [])[j], (p.src || [])[j])).join("")}
          <td class="num weekly-game">${playoffsNum((p.ppg || {})[s])}</td>
          <td class="playoffs-note">${escapeHtml(p.note || "")}</td>
        </tr>`;
      }).join("");
    }

    if ($teams) {
      const tkey = playoffsTeamSort.key;
      const tval = (t) => (tkey === "avg" ? t.avg : (t.tt || [])[+tkey.slice(1)]);
      const teams = (d.teams || []).slice()
        .sort((a, b) => playoffsCompare(tval(a), tval(b), playoffsTeamSort.desc));
      $teams.innerHTML = teams.map((t, i) => `<tr>
          <td class="rank-num">${i + 1}</td>
          <td class="player-name">${escapeHtml(t.team)}</td>
          <td class="num"><span class="market-pts playoffs-total">${playoffsNum(t.avg)}</span></td>
          ${weeks.map((w, j) => playoffsWeekCell((t.tt || [])[j], (t.opp || [])[j], (t.src || [])[j])).join("")}
        </tr>`).join("");
    }
  }

  const $playoffsPosChips = document.getElementById("playoffs-pos-chips");
  if ($playoffsPosChips) {
    $playoffsPosChips.addEventListener("click", (e) => {
      const chip = e.target.closest(".chip");
      if (!chip) return;
      document.querySelectorAll("#playoffs-pos-chips .chip").forEach((c) => c.classList.remove("active"));
      chip.classList.add("active");
      playoffsPos = chip.dataset.pos;
      renderPlayoffs();
    });
  }
  const $playoffsScoring = document.getElementById("playoffs-scoring");
  if ($playoffsScoring) {
    $playoffsScoring.addEventListener("click", (e) => {
      const chip = e.target.closest(".chip");
      if (!chip) return;
      document.querySelectorAll("#playoffs-scoring .chip").forEach((c) => c.classList.remove("active"));
      chip.classList.add("active");
      playoffsScoring = chip.dataset.scoring;
      renderPlayoffs();
    });
  }
  document.getElementById("playoffs-show-out")?.addEventListener("change", (e) => {
    playoffsShowOut = e.target.checked;
    renderPlayoffs();
  });
  // Column sorting: a new column sorts high to low; clicking it again flips it.
  document.querySelectorAll("#playoffs-view th[data-psort], #playoffs-view th[data-tsort]").forEach((th) => {
    th.addEventListener("click", () => {
      const team = th.hasAttribute("data-tsort");
      const state = team ? playoffsTeamSort : playoffsSort;
      const key = th.getAttribute(team ? "data-tsort" : "data-psort");
      if (state.key === key) state.desc = !state.desc;
      else { state.key = key; state.desc = true; }
      renderPlayoffs();
    });
  });

  // ── Week N view ────────────────────────────────────────────────────────────
  // Per-game Kalshi markets. Deliberately NOT gated on stat completeness the
  // way Market Points is: a per-game line set is inherently partial (nobody
  // prices rushing TDs for a slot receiver), so gating would empty the table.
  // The tradeoff is that cross-position totals are not strictly comparable —
  // QBs rank high partly because passing yards are always priced.

  let weeklyPos = "ALL";
  let weeklySortDesc = true;
  // On by default: 126 of 240 rows have only a TD market priced, and mixing
  // those partial totals into the ranking buries fully-priced players.
  let weeklyHideTdOnly = true;


  const WEEKLY_SOURCE_LABEL = {
    interpolated: "Kalshi ladder — interpolated 50% strike",
    fitted: "Fitted estimate — ladder never crosses 50%",
    expected: "Expected count — sum of P(X ≥ k) across the ladder",
    books: "Sportsbook consensus — median across books",
    "dk-td": "DraftKings anytime-TD price, de-vigged (P of 1+, so slightly low)",
    projected: "PROJECTION, not a market price — season estimate / 17",
  };

  function weeklyChips(p) {
    const order = ["pass_yds", "pass_tds", "rush_yds", "receptions", "rec_yds", "any_tds"];
    const parts = [];
    for (const k of order) {
      const s = p.stats[k];
      if (!s || s.line == null) continue;
      const dec = k === "any_tds" ? 2
                : (k.endsWith("_tds") || k === "receptions") ? 1 : 0;
      const cls = s.lineSource === "projected" ? "src-proj"
                : s.lineSource === "fitted" ? "src-fit"
                : s.lineSource === "books" ? "src-fanduel"
                : s.lineSource === "dk-td" ? "src-bovada" : "src-kalshi";
      // A projected fill carries a distinct mark so it never reads as a posted
      // line at a glance.
      const mark = s.lineSource === "projected" ? "≈"
                 : s.lineSource === "fitted" ? "~" : "";
      // Name each book and the number it posted, so a consensus is auditable
      // rather than a black box. Books that agree collapse to one line; the
      // interesting case is the one that disagrees.
      let detail;
      if (s.lineSource === "books") {
        const q = (s.quotes || []).slice()
          .sort((x, y) => x.line - y.line || x.book.localeCompare(y.book));
        detail = q.length
          ? q.map((x) => `${BOOK_LABEL[x.book] || x.book} ${x.line}` +
                         (x.odds != null ? ` (${x.odds > 0 ? "+" : ""}${x.odds})` : ""))
             .join("\n")
          : `${s.books} book${s.books === 1 ? "" : "s"}`;
        if (s.min !== s.max) detail += `\nspread ${s.min}–${s.max}`;
      } else if (s.lineSource === "dk-td") {
        detail = `DraftKings ${s.odds}`;
      } else if (s.lineSource === "projected") {
        detail = (s.projFrom || "Mike Clay") + " season projection / 17. " +
          "No book posted this market, so this is a neutral-matchup " +
          "baseline, not a price.";
      } else {
        detail = `${s.rungs} strikes`;
      }
      // A line the book filter excluded still shows, struck through, so it is
      // obvious the number exists and why it is not counted.
      const off = lineUnderFilter(s) == null;
      parts.push(
        `<span class="market-chip ${cls}${off ? " stat-off" : ""}${s.lineSource === "books" && s.min !== s.max ? " book-split" : ""}" ` +
        `title="${escapeHtml(WEEKLY_SOURCE_LABEL[s.lineSource] || "")}\n${escapeHtml(detail)}">` +
        `<span class="mk-label">${escapeHtml(STAT_LABELS[k] || k)}</span> ` +
        `${mark}${s.line.toFixed(dec)}</span>`
      );
    }
    return `<div class="markets">${parts.join("")}</div>`;
  }

  /* Yardage lines are the books' 50/50 point, and a game's yards are skewed
   * (a quiet game cannot go below zero, a big one can run long), so the
   * average sits above the line. Weeks 1-15 of the lines archive: receiving
   * yards averaged 4.9 over the line (+/-0.5, 2,730 player-games), rushing 3.2
   * (+/-0.7, 1,329), the same in both halves of the season; a 9-yard receiving
   * line averaged 14.6. Passing yards (+3.3 +/-3.4) showed no clear gap, and
   * receptions and touchdowns are already expected counts. Fantasy points are
   * an average, so a market yardage line is scored at line + this; a
   * season-projection fill is an average already and is not. (2026-12-26)
   */
  const YDS_LINE_TO_MEAN = { rec_yds: 4.9, rush_yds: 3.2 };
  function marketMean(k, v) {
    return v == null ? v : v + (YDS_LINE_TO_MEAN[k] || 0);
  }
  function marketMeans(lines) {
    const out = {};
    for (const k of Object.keys(lines)) out[k] = marketMean(k, lines[k]);
    return out;
  }

  // Reads through the book filter. It did not, which meant the Start/Sit tab's
  // book control changed nothing: the pool caches each player's points from
  // here, so unticking a venue left the number untouched. Same bug was fixed in
  // lineup/app.js; ported so the two do not disagree.
  function weeklyPoints(stats, format) {
    const v = {};
    for (const k of ["pass_yds", "pass_tds", "rush_yds", "rec_yds", "any_tds", "receptions"]) {
      const line = lineUnderFilter(stats[k]);
      v[k] = stats[k] && stats[k].lineSource === "projected" ? line : marketMean(k, line);
    }
    return pointsFromLines(v, format);
  }

  // The scoring from plain numbers; the same split as lineup/app.js, which
  // also scores single books with it (Book Spread).
  function pointsFromLines(lines, format) {
    const g = (k) => {
      const v = lines[k];
      return v == null ? 0 : v;
    };
    let pts = 0;
    pts += g("pass_yds") * 0.04;
    pts += g("pass_tds") * 4;
    pts += g("rush_yds") * 0.1;
    pts += g("rec_yds") * 0.1;
    // any_tds is an EXPECTED count of rushing+receiving TDs, both worth 6.
    // Kalshi posts no split per-game rush/rec TD market, so this single number
    // carries all non-passing scoring. Passing TDs are separate and already
    // counted above, so there is no double count for a QB.
    pts += g("any_tds") * 6;
    if (format === "ppr") pts += g("receptions") * 1.0;
    else if (format === "half") pts += g("receptions") * 0.5;
    return Math.round(pts * 100) / 100;
  }

  function renderWeekly() {
    const $rows = document.getElementById("weekly-rows");
    const $empty = document.getElementById("weekly-empty");
    const $meta = document.getElementById("weekly-meta");
    if (!$rows) return;

    const wk = cache["weekly"];
    if (!wk || !Array.isArray(wk.players)) {
      $rows.innerHTML = "";
      if ($empty) {
        $empty.textContent = "No weekly market data loaded.";
        $empty.classList.remove("hidden");
      }
      return;
    }

    const fpLut = buildProjLookup(cache["data"]);
    const clayLut = buildProjLookup(cache["clay"]);

    // Merge the multi-book feed into the Kalshi board. A sportsbook consensus
    // across five books beats a single venue's ladder, so books win on any stat
    // they both price; Kalshi keeps any_tds, which no book here quotes.
    // Books also cover far more players — Kalshi prices only 11-20 per game,
    // omitting names as prominent as Ja'Marr Chase.
    const merged = new Map();
    for (const p of wk.players) {
      merged.set(normPlayerName(p.name), {
        ...p, stats: { ...p.stats },
      });
    }
    const oa = cache["oddsapi"];
    if (oa && Array.isArray(oa.players)) {
      for (const p of oa.players) {
        const k = normPlayerName(p.name);
        let rec = merged.get(k);
        if (!rec) {
          rec = { name: p.name, matchup: p.matchup, kickoff: p.kickoff, stats: {} };
          merged.set(k, rec);
        }
        for (const [statKey, v] of Object.entries(p.stats || {})) {
          if (v.line == null) continue;
          rec.stats[statKey] = {
            line: v.line,
            lineSource: "books",
            books: v.books,
            min: v.min,
            max: v.max,
            quotes: v.quotes || [],
          };
        }
      }
    }

    // DraftKings anytime-TD fills the touchdown gap. It prices 429 players to
    // Kalshi's 236, but as P(scores 1+) rather than a full count, so it reads
    // ~0.3 low for goal-line backs who can score twice. Kalshi's ladder is the
    // better model where it exists — so this only fills, never overwrites.
    const dk = cache["dktd"];
    if (dk && Array.isArray(dk.players)) {
      for (const p of dk.players) {
        const k = normPlayerName(p.name);
        let rec = merged.get(k);
        if (!rec) {
          rec = { name: p.name, matchup: p.matchup, kickoff: p.kickoff, stats: {} };
          merged.set(k, rec);
        }
        const cur = rec.stats.any_tds;
        if (!cur || cur.line == null) {
          rec.stats.any_tds = {
            line: p.xTD,
            lineSource: "dk-td",
            odds: p.americanOdds,
          };
        }
      }
    }

    let players = [...merged.values()].map((p) => {
      const priced = Object.values(p.stats).filter((s) => s.line != null);
      const tdOnly = priced.length === 1 &&
                     p.stats.any_tds && p.stats.any_tds.line != null;
      return {
        ...p,
        position: projPositionOf(p.name, clayLut, fpLut),
        points: weeklyPoints(p.stats, fmt),
        // A player with ONLY a touchdown market priced has no yardage or
        // reception credit at all, so their total is a floor, not a projection.
        // Ranking them against fully-priced players would read as a real gap
        // when it is just missing data.
        tdOnly,
      };
    });

    // FLEX = every skill position that shares a flex slot. Excluding QB also
    // makes the ranking honest: QB totals are inflated because passing yards
    // are always priced, while a receiver's rushing line usually is not.
    const FLEX_POS = new Set(["RB", "WR", "TE"]);
    players = players.filter((p) => {
      if (weeklyHideTdOnly && p.tdOnly) return false;
      if (weeklyPos === "FLEX") {
        if (!FLEX_POS.has(p.position)) return false;
      } else if (weeklyPos !== "ALL" && p.position !== weeklyPos) {
        return false;
      }
      if (search && !p.name.toLowerCase().includes(search.toLowerCase())) return false;
      return p.points > 0;
    });

    players.sort((a, b) => (weeklySortDesc ? b.points - a.points : a.points - b.points));

    applyWeekLabels();

    if ($meta) {
      const games = wk.gameCount || 0;
      // Week comes from ESPN, not a calendar guess: the season opens midweek,
      // so the days before kickoff still belong to week 1's slate.
      const wkNum = wk.week != null ? `Week ${wk.week} · ` : "";
      $meta.textContent = `${wkNum}${games} games`;
    }

    if (!players.length) {
      $rows.innerHTML = "";
      if ($empty) { $empty.textContent = "No players match."; $empty.classList.remove("hidden"); }
      return;
    }
    if ($empty) $empty.classList.add("hidden");

    $rows.innerHTML = players.map((p, i) => {
      const posClass = "pos-" + (p.position || "?");
      return `<tr>
        <td class="rank-num">${i + 1}</td>
        <td class="player-name">${escapeHtml(p.name)}</td>
        <td><span class="pos-badge ${posClass}">${escapeHtml(p.position || "?")}</span></td>
        <td class="weekly-game">${escapeHtml(p.matchup || "—")}</td>
        <td class="num"><span class="market-pts">${p.points.toFixed(1)}${
          p.tdOnly ? '<span class="td-only-mark" title="Only a touchdown market is priced for this player — no yardage or receptions. This total is a floor, not a full projection.">TD</span>' : ""
        }</span></td>
        <td>${weeklyChips(p)}</td>
      </tr>`;
    }).join("");

    const $pc = document.getElementById("player-count");
    const $ec = document.getElementById("event-count");
    if ($pc) $pc.textContent = `${players.length} players`;
    if ($ec) $ec.textContent = "Kalshi per-game";
  }

  const $weeklyHideTdOnly = document.getElementById("weekly-hide-tdonly");
  if ($weeklyHideTdOnly) {
    weeklyHideTdOnly = $weeklyHideTdOnly.checked;
    $weeklyHideTdOnly.addEventListener("change", (e) => {
      weeklyHideTdOnly = e.target.checked;
      renderWeekly();
    });
  }

  const $weeklyPosChips = document.getElementById("weekly-pos-chips");
  if ($weeklyPosChips) {
    $weeklyPosChips.addEventListener("click", (e) => {
      const chip = e.target.closest(".chip");
      if (!chip) return;
      document.querySelectorAll("#weekly-pos-chips .chip").forEach((c) => c.classList.remove("active"));
      chip.classList.add("active");
      weeklyPos = chip.dataset.pos;
      renderWeekly();
    });
  }

  document.querySelector('[data-wsort="pts"]')?.addEventListener("click", () => {
    weeklySortDesc = !weeklySortDesc;
    renderWeekly();
  });

  // ── Market Points view ─────────────────────────────────────────────────────
  // Market lines converted to fantasy points, laid out like the Rankings tab.
  // Scored only when every stat the position needs is priced; otherwise NaN,
  // because summing a partial stat set understates a player badly rather than
  // slightly (a WR with no receptions loses ~40% of their PPR total).

  let marketPos = "ALL";
  let marketHideNaN = false;
  let marketSortDesc = true;
  // Which column drives the sort: "pts" or "adp". ADP sorts ascending by
  // default (pick 1.1 is the top of the board), points descending.
  let marketSortKey = "pts";
  let marketAdpAsc = true;
  // Off by default: the tab's premise is market-implied points, so projections
  // are opt-in rather than silently blended into a "market" number.
  let marketUseProj = false;
  // ON by default: fitted values are wrong often enough (34% median error) that
  // showing them is worse than showing a projection.
  let marketReplaceFitted = true;
  // Off by default: assumed-sigma is materially better than fitted, and it is
  // the only thing giving most receivers a receptions line.
  let marketReplaceSigma = false;

  // Underdog ADP, keyed the same two-stage way as the projection lookups so
  // "Ken Walker" / "Kenneth Walker III" style mismatches still join.
  function buildAdpLookup(data) {
    const byKey = new Map();
    const byAlt = new Map();
    if (!data || !Array.isArray(data.players)) return { byKey, byAlt };
    for (const p of data.players) {
      const k = normPlayerName(p.name);
      const a = altPlayerKey(p.name);
      if (k && !byKey.has(k)) byKey.set(k, p);
      if (a && !byAlt.has(a)) byAlt.set(a, p);
    }
    return { byKey, byAlt };
  }

  // Stats a position must have before we'll produce a number.
  // QBs: passing volume + both rushing components (mobile QBs live there).
  // RB/WR/TE: their yardage, TDs, and receptions — receptions matter in PPR
  // and are the most commonly missing market, which is exactly why we gate.
  const REQUIRED_STATS = {
    QB: ["pass_yds", "pass_tds", "rush_yds", "rush_tds"],
    RB: ["rush_yds", "rush_tds", "receptions", "rec_yds", "rec_tds"],
    WR: ["rec_yds", "rec_tds", "receptions"],
    TE: ["rec_yds", "rec_tds", "receptions"],
  };

  function buildMarketPlayers() {
    const vegas  = cache["vegas"];
    const kalshi = cache["kalshi"];
    const bovada = cache["bovada"];
    const fpLut   = buildProjLookup(cache["data"]);
    const clayLut = buildProjLookup(cache["clay"]);
    const adpLut  = buildAdpLookup(cache["adp"]);

    const players = new Map(); // normName -> { name, position, stats:{k:{value,source}} }
    const ensure = (name) => {
      const k = normPlayerName(name);
      let p = players.get(k);
      if (!p) { p = { name, position: null, stats: {} }; players.set(k, p); }
      return p;
    };

    // Kalshi first, so a FanDuel line overwrites it below (a posted book line
    // beats both an interpolated ladder and a fitted one).
    if (kalshi && Array.isArray(kalshi.players)) {
      for (const p of kalshi.players) {
        for (const [statKey, s] of Object.entries(p.stats || {})) {
          if (s.line == null) continue;
          // Keep the two modelled kinds distinct: "fitted" (lognormal OLS on a
          // ladder that never crosses 50%) is measurably unreliable — 34%
          // median error against the projection consensus, and it collapses
          // toward zero on thin ladders. "assumed-sigma" is far better at
          // 14.9%. Both still render as estimates, but only the former is
          // replaced by default.
          const src = s.lineSource === "fitted" ? "fit"
                    : s.lineSource === "assumed-sigma" ? "sigma"
                    : "kalshi";
          ensure(p.name).stats[statKey] = { value: s.line, source: src };
        }
      }
    }
    // Bovada next: a posted book line beats a modelled Kalshi ladder, but
    // FanDuel stays the primary book and overwrites below. Bovada's value here
    // is receiving TDs, which FanDuel does not offer at all.
    if (bovada && Array.isArray(bovada.players)) {
      for (const p of bovada.players) {
        const rec = ensure(p.name);
        for (const [statKey, m] of Object.entries(p.markets || {})) {
          if (m.line == null) continue;
          rec.stats[statKey] = { value: m.line, source: "bovada" };
        }
      }
    }
    if (vegas && Array.isArray(vegas.players)) {
      for (const p of vegas.players) {
        const rec = ensure(p.name);
        if (p.position) rec.position = p.position;
        for (const [statKey, m] of Object.entries(p.markets || {})) {
          if (m.line == null) continue;
          rec.stats[statKey] = { value: m.line, source: "fanduel" };
        }
      }
    }

    const out = [];
    for (const [key, p] of players) {
      const adpRec = lookupProj(adpLut, p.name);
      // Undrafted players have no ADP; null sorts to the bottom rather than
      // pretending they're the first pick.
      p.adp = adpRec && isFinite(adpRec.adp) ? adpRec.adp : null;

      const fp = lookupProj(fpLut, p.name), clay = lookupProj(clayLut, p.name);
      if (!p.position) {
        p.position = projPositionOf(p.name, clayLut, fpLut) ||
                     (adpRec && adpRec.pos) || null;
      }
      const req = REQUIRED_STATS[p.position];

      // Optional fallback: fill stats no book prices with the projection
      // consensus. Books deliberately skip receiving props for committee RBs
      // and season receptions entirely, so market data alone can never score
      // those players. These cells are NOT market-derived and are tracked
      // separately so the UI can mark them and the points as projection-backed.
      p.projFilled = [];

      // Replace unreliable fitted ladders with the projection consensus. A
      // fitted value is a modelled guess at a line the market never actually
      // crossed, and it fails badly (Penix at 3.8 passing yards, Puka at 1.8
      // receiving TDs) — a projection is simply better information there.
      // This runs regardless of the fill-gaps toggle, since it repairs a value
      // that is already wrong rather than inventing a missing one.
      if (req && marketReplaceFitted) {
        for (const statKey of Object.keys(p.stats)) {
          const cur = p.stats[statKey];
          if (!cur || cur.source !== "fit") continue;
          const v = projStat(fp, clay, statKey);
          if (v == null) continue;
          p.stats[statKey] = { value: v, source: "proj" };
          p.projFilled.push(statKey);
        }
      }
      // The weaker assumed-sigma values too, when asked. Off by default: at
      // 14.9% median they beat fitted by a wide margin and they are what give
      // most WRs a receptions line at all.
      if (req && marketReplaceSigma) {
        for (const statKey of Object.keys(p.stats)) {
          const cur = p.stats[statKey];
          if (!cur || cur.source !== "sigma") continue;
          const v = projStat(fp, clay, statKey);
          if (v == null) continue;
          p.stats[statKey] = { value: v, source: "proj" };
          p.projFilled.push(statKey);
        }
      }

      if (req && marketUseProj) {
        for (const statKey of req) {
          if (statKey in p.stats) continue;
          const v = projStat(fp, clay, statKey);
          if (v == null) continue;
          p.stats[statKey] = { value: v, source: "proj" };
          p.projFilled.push(statKey);
        }
      }

      const missing = req ? req.filter((s) => !(s in p.stats)) : null;
      p.missing = missing;
      p.complete = !!req && missing.length === 0;

      if (p.complete) {
        const stats = {};
        for (const [k, v] of Object.entries(p.stats)) stats[k] = v.value;
        p.points = {
          ppr:      fantasyPoints(stats, "ppr"),
          half:     fantasyPoints(stats, "half"),
          standard: fantasyPoints(stats, "standard"),
        };
        p.fitted = Object.values(p.stats).some(
          (s) => s.source === "fit" || s.source === "sigma");
        p.hasProj = p.projFilled.length > 0;
      } else {
        p.points = null;
      }
      out.push(p);
    }
    return out;
  }

  // Consensus value for one stat from the projection sources. Averages the two
  // when both have the player, so a single outlier source carries less weight.
  function projStat(fp, clay, statKey) {
    const vals = [];
    for (const rec of [fp, clay]) {
      const v = rec && rec.stats ? rec.stats[statKey] : null;
      if (typeof v === "number" && isFinite(v)) vals.push(v);
    }
    if (!vals.length) return null;
    return Math.round((vals.reduce((a, b) => a + b, 0) / vals.length) * 10) / 10;
  }

  const SOURCE_LABEL = {
    fanduel: "FanDuel posted line",
    bovada: "Bovada posted line",
    kalshi: "Kalshi ladder (interpolated 50% strike)",
    fit: "Fitted estimate — Kalshi ladder never crosses 50% (unreliable: ~34% median error)",
    sigma: "Kalshi ladder, assumed-sigma fit — rungs tied at one probability",
    proj: "Projection consensus — no market value, or the market value was an unreliable fit",
  };

  function marketStatChips(p) {
    const order = ["pass_yds", "pass_tds", "rush_yds", "rush_tds",
                   "receptions", "rec_yds", "rec_tds"];
    const parts = [];
    for (const k of order) {
      const s = p.stats[k];
      if (!s) continue;
      const dec = k.endsWith("_tds") || k === "receptions" ? 1 : 0;
      // "~" = modelled from a ladder; "P" = projection, not a market number.
      const mark = (s.source === "fit" || s.source === "sigma") ? "~"
                 : s.source === "proj" ? "P " : "";
      parts.push(
        `<span class="market-chip src-${s.source}" title="${escapeHtml(SOURCE_LABEL[s.source] || "")}">` +
        `<span class="mk-label">${escapeHtml(STAT_LABELS[k] || k)}</span> ` +
        `${mark}${s.value.toFixed(dec)}</span>`
      );
    }
    if (p.missing && p.missing.length) {
      const names = p.missing.map((m) => STAT_LABELS[m] || m).join(", ");
      parts.push(`<span class="market-chip missing" title="Not priced by any market">missing: ${escapeHtml(names)}</span>`);
    }
    return `<div class="markets">${parts.join("")}</div>`;
  }

  function renderMarket() {
    const $mrows = document.getElementById("market-rows");
    const $mempty = document.getElementById("market-empty");
    if (!$mrows) return;

    let players = buildMarketPlayers();

    players = players.filter((p) => {
      if (marketPos !== "ALL" && p.position !== marketPos) return false;
      if (search && !p.name.toLowerCase().includes(search.toLowerCase())) return false;
      if (marketHideNaN && !p.complete) return false;
      return true;
    });

    if (marketSortKey === "adp") {
      // Sorting by ADP ignores the scored/unscored split -- the whole point is
      // to walk the draft board in order, and an unpriced player at pick 40
      // still belongs between picks 39 and 41. Players with no ADP sink last.
      players.sort((a, b) => {
        if ((a.adp == null) !== (b.adp == null)) return a.adp == null ? 1 : -1;
        if (a.adp == null) return a.name.localeCompare(b.name);
        return marketAdpAsc ? a.adp - b.adp : b.adp - a.adp;
      });
    } else {
      // Scored players first (by points), then the NaN rows alphabetically.
      players.sort((a, b) => {
        if (a.complete !== b.complete) return a.complete ? -1 : 1;
        if (!a.complete) return a.name.localeCompare(b.name);
        const av = a.points[fmt], bv = b.points[fmt];
        return marketSortDesc ? bv - av : av - bv;
      });
    }

    if (!players.length) {
      $mrows.innerHTML = "";
      if ($mempty) { $mempty.textContent = "No players match."; $mempty.classList.remove("hidden"); }
      return;
    }
    if ($mempty) $mempty.classList.add("hidden");

    let rank = 0;
    $mrows.innerHTML = players.map((p) => {
      const posClass = "pos-" + (p.position || "?");
      const scored = p.complete;
      if (scored) rank++;
      const projMark = p.hasProj
        ? `<span class="proj-mark" title="Includes ${p.projFilled.length} projection-filled stat(s) — no book prices ${p.projFilled.length > 1 ? "them" : "it"}: ${escapeHtml(p.projFilled.map((m) => STAT_LABELS[m] || m).join(", "))}">P</span>`
        : "";
      const pts = scored
        ? `<span class="market-pts">${p.points[fmt].toFixed(1)}${p.fitted ? '<span class="fit-mark" title="Includes at least one fitted estimate">~</span>' : ""}${projMark}</span>`
        : `<span class="market-nan" title="Missing: ${escapeHtml((p.missing || []).map((m) => STAT_LABELS[m] || m).join(", "))}">NaN</span>`;
      const adpCell = p.adp == null
        ? `<span class="market-nan" title="No Underdog ADP — undrafted">—</span>`
        : p.adp.toFixed(1);
      return `<tr class="${scored ? "" : "row-nan"}">
        <td class="rank-num">${scored ? rank : "—"}</td>
        <td class="player-name">${escapeHtml(p.name)}</td>
        <td><span class="pos-badge ${posClass}">${escapeHtml(p.position || "?")}</span></td>
        <td class="num">${adpCell}</td>
        <td class="num">${pts}</td>
        <td>${marketStatChips(p)}</td>
      </tr>`;
    }).join("");

    const $pc = document.getElementById("player-count");
    const $ec = document.getElementById("event-count");
    if ($pc) $pc.textContent = `${players.filter((p) => p.complete).length} scored / ${players.length}`;
    if ($ec) $ec.textContent = "FanDuel + Kalshi";
  }

  const $marketPosChips = document.getElementById("market-pos-chips");
  if ($marketPosChips) {
    $marketPosChips.addEventListener("click", (e) => {
      const chip = e.target.closest(".chip");
      if (!chip) return;
      document.querySelectorAll("#market-pos-chips .chip").forEach((c) => c.classList.remove("active"));
      chip.classList.add("active");
      marketPos = chip.dataset.pos;
      renderMarket();
    });
  }

  const $marketHideNaN = document.getElementById("market-hide-nan");
  if ($marketHideNaN) {
    $marketHideNaN.addEventListener("change", (e) => {
      marketHideNaN = e.target.checked;
      renderMarket();
    });
  }

  const $marketUseProj = document.getElementById("market-use-proj");
  if ($marketUseProj) {
    $marketUseProj.addEventListener("change", (e) => {
      marketUseProj = e.target.checked;
      renderMarket();
    });
  }

  const $marketReplaceFitted = document.getElementById("market-replace-fitted");
  if ($marketReplaceFitted) {
    marketReplaceFitted = $marketReplaceFitted.checked;
    $marketReplaceFitted.addEventListener("change", (e) => {
      marketReplaceFitted = e.target.checked;
      renderMarket();
    });
  }

  const $marketReplaceSigma = document.getElementById("market-replace-sigma");
  if ($marketReplaceSigma) {
    marketReplaceSigma = $marketReplaceSigma.checked;
    $marketReplaceSigma.addEventListener("change", (e) => {
      marketReplaceSigma = e.target.checked;
      renderMarket();
    });
  }

  // Clicking the active column flips its direction; clicking the other column
  // switches to it, keeping whatever direction that column was last using.
  document.querySelector('[data-msort="pts"]')?.addEventListener("click", () => {
    if (marketSortKey === "pts") marketSortDesc = !marketSortDesc;
    else marketSortKey = "pts";
    updateMarketCarets();
    renderMarket();
  });

  document.querySelector('[data-msort="adp"]')?.addEventListener("click", () => {
    if (marketSortKey === "adp") marketAdpAsc = !marketAdpAsc;
    else marketSortKey = "adp";
    updateMarketCarets();
    renderMarket();
  });

  // Only the active column shows a caret, so the header says which sort is live.
  function updateMarketCarets() {
    const set = (key, active, asc) => {
      const th = document.querySelector(`[data-msort="${key}"]`);
      if (!th) return;
      th.classList.toggle("sort-active", active);
      const caret = th.querySelector(".caret");
      if (caret) caret.textContent = active ? (asc ? "▴" : "▾") : "";
    };
    set("adp", marketSortKey === "adp", marketAdpAsc);
    set("pts", marketSortKey === "pts", !marketSortDesc);
  }

  const $vegasPosChips = document.getElementById("vegas-pos-chips");
  if ($vegasPosChips) {
    $vegasPosChips.addEventListener("click", (e) => {
      const chip = e.target.closest(".chip");
      if (!chip) return;
      document.querySelectorAll("#vegas-pos-chips .chip").forEach((c) => c.classList.remove("active"));
      chip.classList.add("active");
      vegasPos = chip.dataset.pos;
      renderVegas();
    });
  }

  const $vegasOnlyDelta = document.getElementById("vegas-only-delta");
  if ($vegasOnlyDelta) {
    $vegasOnlyDelta.addEventListener("change", (e) => {
      vegasOnlyDelta = e.target.checked;
      renderVegas();
    });
  }

  document.querySelector('[data-vsort="delta"]')?.addEventListener("click", () => {
    vegasSortDesc = !vegasSortDesc;
    renderVegas();
  });

  // Position filter inside the viz tab
  const $vizPosChips = document.getElementById("viz-pos-chips");
  if ($vizPosChips) {
    $vizPosChips.addEventListener("click", (e) => {
      const chip = e.target.closest(".chip");
      if (!chip) return;
      document.querySelectorAll("#viz-pos-chips .chip").forEach((c) => c.classList.remove("active"));
      chip.classList.add("active");
      vizPos = chip.dataset.pos;
      renderDisagreementChart();
    });
  }

  load();

  // The week number lives in weekly.json, which no view fetches until it is
  // opened -- so the board used to sit on the Rankings tab advertising "Week 1"
  // on a week 3 slate. Fetch it once at boot purely to stamp the labels; the
  // views that need the data still load it themselves and hit the browser
  // cache.
  (async () => {
    if (!cache["weekly"]) {
      try { cache["weekly"] = await fetchJson("weekly.json"); }
      catch (e) { return; }
    }
    applyWeekLabels();
  })();
})();

"""Scrape Kalshi's PER-GAME NFL player props into nfl-props/weekly.json.

Why this exists alongside the season scraper: season-long markets are a
preseason product that books stop maintaining once games start, and Kalshi is
the only venue posting season receptions at all. Per-game markets are the
opposite -- they refresh every week and are far more liquid. Typical per-game
ladder depth here is 9-10 rungs versus 1-4 for the season series, so lines come
from real interpolation rather than the modelling the season data needs.

The ladder math (probability, monotonic enforcement, interpolation, lognormal
fit) is imported from the season scraper rather than duplicated -- there is one
definition of "what is this ladder's implied line".

The week number is resolved from ESPN's public scoreboard API rather than
guessed from the calendar -- the 2026 season opens Wednesday 2026-09-09, so a
date-based guess misreads the opening slate as a later week. Kalshi purges
settled markets, so whatever is open is the next slate; ESPN says which week
that actually is. Event tickers look like KXNFLREC-26SEP13GBMIN, which also
gives us the matchup for free.
"""
from __future__ import annotations

import json
import re
import sys
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import urlencode
from urllib.request import Request, urlopen

sys.path.insert(0, str(Path(__file__).resolve().parent))

from fetch_kalshi_season_props import (  # noqa: E402
    API, build_ladder, enforce_monotonic, expected_from_ladder,
    http_get_json, lognormal_fit, median_from_ladder,
)
from kickoff_lock import kickoffs_by_matchup, lock_started, previous_rows  # noqa: E402
from nfl_season import postseason_week, season_for  # noqa: E402

OUT_FILE = Path(__file__).resolve().parent.parent / "nfl-props" / "weekly.json"

# Per-game series -> our stat key. These are distinct tickers from the
# KXNFLSEASON* set; same stat, one game instead of a season.
SERIES = {
    "KXNFLREC":      "receptions",
    "KXNFLRECYDS":   "rec_yds",
    "KXNFLRSHYDS":   "rush_yds",
    "KXNFLPASSYDS":  "pass_yds",
    "KXNFLPASSTDS":  "pass_tds",
    # Anytime touchdowns: a 1+/2+/3+ ladder covering 236 players, far wider
    # than any yardage series. Kalshi posts no separate rushing-TD or
    # receiving-TD per-game market, so this is the only TD source and it is
    # position-agnostic (a rushing and a receiving TD score the same 6).
    "KXNFLTD":       "any_tds",
}

# Stats whose ladder is a COUNT starting at 0.5, where the expectation is the
# meaningful number rather than a median. A 2-rung TD ladder has no median to
# interpolate (P never reaches 0.50 for most players) but its expectation is
# exact: E[X] = sum of P(X >= k) over the integer thresholds.
COUNT_STATS = {"any_tds"}


def expected_count(ladder: list[dict]) -> float | None:
    """E[X] for a non-negative integer count from a 0.5/1.5/2.5-style ladder.

    For integer X, E[X] = SUM_{k>=1} P(X >= k), and each rung at strike k-0.5 is
    exactly P(X >= k). Unlike expected_from_ladder there is no unobserved head to
    worry about -- the first strike IS the first integer -- so this is valid even
    on a two-rung ladder. Rungs beyond the last observed one are dropped, which
    understates by well under 0.05 TD at these probabilities.
    """
    if not ladder:
        return None
    total = 0.0
    for r in ladder:
        # 0.5 -> P(X>=1), 1.5 -> P(X>=2), ...
        if r["strike"] <= 0 or abs(r["strike"] % 1 - 0.5) > 1e-6:
            continue
        total += r["prob"]
    return round(total, 3) if total > 0 else None

# "KXNFLREC-26SEP13GBMIN" -> ("26SEP13", "GBMIN")
EVENT_RE = re.compile(r"^KXNFL[A-Z]+-(?P<date>\d{2}[A-Z]{3}\d{2})(?P<teams>[A-Z]{4,8})$")

MONTHS = {"JAN": 1, "FEB": 2, "MAR": 3, "APR": 4, "MAY": 5, "JUN": 6,
          "JUL": 7, "AUG": 8, "SEP": 9, "OCT": 10, "NOV": 11, "DEC": 12}


def ticker_date(code: str) -> str | None:
    """'26SEP13' -> '20260913'."""
    m = re.match(r"^(\d{2})([A-Z]{3})(\d{2})$", code or "")
    if not m:
        return None
    yy, mon, dd = m.groups()
    if mon not in MONTHS:
        return None
    return f"20{yy}{MONTHS[mon]:02d}{dd}"


def sleeper_state() -> dict | None:
    try:
        req = Request("https://api.sleeper.app/v1/state/nfl",
                      headers={"User-Agent": "nfl-props/1.0", "Accept": "application/json"})
        with urlopen(req, timeout=20) as r:
            return json.loads(r.read().decode("utf-8", "replace"))
    except Exception as e:
        print(f"  ! Sleeper state lookup failed ({e}); trying ESPN")
        return None


def week_from_state(state: dict | None) -> int | None:
    if not state:
        return None
    wk, kind = state.get("week"), state.get("season_type")
    if not isinstance(wk, int) or wk <= 0:
        return None
    if kind == "regular":
        return wk
    if kind == "post":
        return postseason_week(wk)
    return None          # "pre" or "off": no slate to label


def week_from_espn(data: dict) -> int | None:
    n = (data.get("week") or {}).get("number")
    kind = (data.get("season") or {}).get("type")
    if kind == 3:        # postseason
        return postseason_week(n)
    if kind == 1:        # preseason
        return None
    return n


def resolve_week(kickoffs: list[str], state: dict | None = None) -> int | None:
    """Which NFL week is this slate?

    Sleeper's state endpoint is the primary source: it is public, needs no auth,
    and publishes the current week directly. ESPN's scoreboard was used first but
    rate-limits aggressively -- it returned 403 and 400 on consecutive calls
    during week 2 -- which left the board unlabelled.

    ESPN remains a fallback because it answers for an arbitrary date range, while
    Sleeper only reports "now". That distinction matters if this is ever run
    against a slate that is not the current one. Playoff weeks come back as
    19-22 from either (POSTSEASON_WEEK).
    """
    wk = week_from_state(state if state is not None else sleeper_state())
    if wk:
        return wk

    dates = sorted(d for d in (ticker_date(k) for k in kickoffs) if d)
    if not dates:
        return None
    try:
        url = ("https://site.api.espn.com/apis/site/v2/sports/football/nfl/"
               f"scoreboard?dates={dates[0]}-{dates[-1]}")
        req = Request(url, headers={
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                          "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36",
            "Accept": "application/json, text/plain, */*",
            "Accept-Language": "en-US,en;q=0.9",
            "Referer": "https://www.espn.com/nfl/scoreboard",
            "Origin": "https://www.espn.com",
        })
        with urlopen(req, timeout=25) as r:
            data = json.loads(r.read().decode("utf-8", "replace"))
        return week_from_espn(data)
    except Exception as e:
        print(f"  ! could not resolve week from ESPN either ({e}); leaving unlabelled")
        return None


def resolve_season(kickoffs: list[str], state: dict | None) -> str:
    """Sleeper's own season label when it answers, else the slate's dates.
    It was the literal "2026", which would have been wrong from the 2027
    season on (and the site's Sleeper sign-in reads it to find leagues)."""
    s = (state or {}).get("season")
    if isinstance(s, str) and s.isdigit() and len(s) == 4:
        return s
    dates = sorted(d for d in (ticker_date(k) for k in kickoffs) if d)
    return season_for(dates[0] if dates else None)


def fetch_series(ticker: str) -> list[dict]:
    out, cursor = [], None
    while True:
        qs = {"series_ticker": ticker, "limit": 1000, "status": "open"}
        if cursor:
            qs["cursor"] = cursor
        data = http_get_json(f"{API}/markets?{urlencode(qs)}")
        batch = data.get("markets") or []
        out.extend(batch)
        cursor = data.get("cursor") or None
        if not cursor or not batch:
            break
    return out


def parse_event(ticker: str) -> tuple[str | None, str | None]:
    m = EVENT_RE.match(ticker or "")
    if not m:
        return None, None
    return m.group("date"), m.group("teams")



def guard_against_collapse(out_file: Path, new_week, new_count: int,
                           label: str) -> None:
    """Exit rather than replace a full board with a partial one.

    Coverage only accumulates within a week -- books add games as kickoff
    approaches, they do not take them away -- so a large drop against the file
    already on disk means this run failed part-way, not that the market shrank.
    A new week is exempt: a fresh slate legitimately starts with a fraction of
    the rows it will end with.
    """
    MIN_RATIO = 0.60
    try:
        prev = json.loads(out_file.read_text(encoding="utf-8"))
    except Exception:
        return                      # no usable previous file; nothing to protect
    if not isinstance(prev, dict):
        # Valid JSON that is not an object -- a truncated or hand-edited file.
        # Nothing to compare against, and .get() on it would abort the scrape.
        return
    prev_count = (prev.get("playerGameCount") or prev.get("playerCount")
                  or (len(prev.get("players", [])) if isinstance(
                      prev.get("players"), list) else 0))
    if not prev_count:
        return
    if str(prev.get("week")) != str(new_week):
        return                      # different slate, thin is expected
    if new_count >= prev_count * MIN_RATIO:
        return
    print(f"ERROR: {label} collapsed from {prev_count} to {new_count} rows "
          f"within week {new_week}. Coverage only grows through the week, so "
          f"this run probably failed part-way (rate limit, timeout, or an API "
          f"change). Keeping the existing file.", file=sys.stderr)
    print(f"  Re-run to retry. To override, delete {out_file.name} first.",
          file=sys.stderr)
    sys.exit(1)

def main() -> None:
    # player -> {"name", "games": {event: {...}}}, keyed per game because a
    # player appears once per matchup and we must not merge across weeks.
    rows: dict[tuple[str, str], dict] = {}
    counts: dict[str, int] = {}

    for ticker, stat_key in SERIES.items():
        print(f"Fetching {ticker} -> {stat_key}...")
        try:
            markets = fetch_series(ticker)
        except Exception as e:
            print(f"  skipped {ticker} ({e})")
            continue
        if not markets:
            print("  no open markets")
            continue
        counts[ticker] = len(markets)

        # Group by (player, event): one ladder per player per game.
        by_key: dict[tuple[str, str], list[dict]] = defaultdict(list)
        for m in markets:
            sub = (m.get("yes_sub_title") or "").strip()
            name = sub.split(":")[0].strip()
            event = m.get("event_ticker") or ""
            if name and event:
                by_key[(name, event)].append(m)

        for (name, event), ms in by_key.items():
            ladder = enforce_monotonic(build_ladder(ms))
            if not ladder:
                continue
            if stat_key in COUNT_STATS:
                # A count ladder's expectation is the fantasy-relevant number;
                # its median is usually 0 and tells you nothing.
                line, source = expected_count(ladder), "expected"
            else:
                observed = median_from_ladder(ladder)
                fit = lognormal_fit(ladder)
                if observed is not None:
                    line, source = observed, "interpolated"
                elif fit is not None:
                    line, source = fit["median"], "fitted"
                else:
                    line, source = None, None

            date, teams = parse_event(event)
            # Each series carries its own ticker prefix for the SAME game
            # (KXNFLREC-26SEP13GBMIN vs KXNFLRECYDS-26SEP13GBMIN), so key on
            # the game itself -- date+teams -- or one game counts five times.
            gkey = (date or "", teams or event)
            rec = rows.setdefault((name, gkey), {
                "name": name,
                "game": f"{date}:{teams}" if date and teams else event,
                "kickoff": date,
                "matchup": teams,
                "stats": {},
            })
            rec["stats"][stat_key] = {
                "line": line,
                "lineSource": source,
                "expected": expected_from_ladder(ladder),
                "rungs": len(ladder),
                "confidentRungs": sum(1 for r in ladder if r["confident"]),
            }
        print(f"  {len(markets)} markets across {len(by_key)} player-games")

    out = list(rows.values())
    # Kickoff lock (2026-10-19): see scripts/kickoff_lock.py. A game under way is
    # quoted LIVE, so its lines come from the previous file, never this run.
    # Kalshi rows carry only a ticker date, so the kickoff TIME comes from the
    # gamelines.json the previous run wrote (this run's is fetched later).
    kick_map = kickoffs_by_matchup()
    out, dropped, carried = lock_started(
        out, previous_rows(OUT_FILE, "players"),
        kickoff_of=lambda r: kick_map.get(r.get("matchup")),
        key=lambda r: (r["name"], r["matchup"]))
    if dropped or carried:
        print(f"  kickoff lock: {dropped} live row(s) dropped, {carried} pregame row(s) kept")
    out = sorted(out, key=lambda r: (r["kickoff"] or "", r["name"]))
    if not out:
        print("ERROR: no open per-game markets. The slate may have just closed.",
              file=sys.stderr)
        sys.exit(1)

    stat_counts: dict[str, int] = {}
    for r in out:
        for k, v in r["stats"].items():
            if v.get("line") is not None:
                stat_counts[k] = stat_counts.get(k, 0) + 1

    # Kalshi occasionally files a player under the wrong game's event ticker
    # (observed 2026-09-06: Kyler Murray, an ARI QB, listed under GBMIN). We
    # cannot fix their data, but a player appearing in two different matchups
    # is detectable, so surface it rather than passing it off as fact.
    #
    # Only two matchups in the SAME week are a conflict (2026-10-19). Kalshi
    # lists next Thursday's game before this Monday's is played, so a team in
    # both shows up twice legitimately: week 6 flagged CHI and NE D/ST on every
    # run because NE @ CHI (26OCT22) was already up beside their 26OCT18 games.
    # A warning that always fires gets ignored, which defeats it.
    #
    # Same week means same NFL week, not a day gap: Sunday to a short-week
    # Thursday is 4 days, but so is a Thursday-to-Monday misfile inside one
    # slate. NFL weeks run Thursday to Monday with nothing on Tuesday or
    # Wednesday, so each game is keyed to the Tuesday that opens its week.
    def _nfl_week(k):
        try:
            d = datetime.strptime(k or "", "%y%b%d").date()
        except ValueError:
            return None
        return d - timedelta(days=(d.weekday() - 1) % 7)   # Monday=0, so Tuesday=1
    seen: dict[str, dict] = {}
    for r in out:
        seen.setdefault(r["name"], {})[r["matchup"]] = _nfl_week(r["kickoff"])
    def _same_week(games: dict) -> bool:
        weeks = list(games.values())
        if len(weeks) < 2:
            return False
        if any(w is None for w in weeks):
            return True    # cannot tell; keep flagging, as before
        return len(set(weeks)) < len(weeks)
    conflicts = sorted(n for n, games in seen.items() if _same_week(games))
    if conflicts:
        print(f"  ! {len(conflicts)} player(s) appear in multiple matchups "
              f"(Kalshi ticker error): {', '.join(conflicts[:5])}")

    kickoffs = sorted({r["kickoff"] for r in out if r["kickoff"]})
    state = sleeper_state()
    week = resolve_week(list(kickoffs), state if state is not None else {})
    season = resolve_season(list(kickoffs), state)
    # Do not let a part-way failure replace a full board with a stub.
    guard_against_collapse(OUT_FILE, week, len(out), "Kalshi weekly props")
    OUT_FILE.write_text(json.dumps({
        "lastUpdated": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "season": season,
        "source": "Kalshi (per-game)",
        "note": (
            "Per-game player props for the upcoming slate. Kalshi purges settled "
            "markets, so whatever is open is the next set of games -- there is no "
            "way to fetch a week that has already been played."
        ),
        "week": week,
        "kickoffs": kickoffs,
        "gameCount": len({r["game"] for r in out}),
        "playerGameCount": len(out),
        "matchupConflicts": conflicts,
        "statCounts": stat_counts,
        "seriesMarketCounts": counts,
        "players": out,
    }, indent=2), encoding="utf-8")

    print(f"\nWrote {OUT_FILE}")
    print(f"  {len(out)} player-games across {len({r['game'] for r in out})} games")
    print(f"  week: {week}   kickoffs: {kickoffs}")
    print("  stat coverage - " + ", ".join(f"{k}:{v}" for k, v in sorted(stat_counts.items())))


if __name__ == "__main__":
    main()

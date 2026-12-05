"""
Season projections for QB/RB/WR/TE from Sleeper's public projections feed
(supplied to Sleeper by RotoWire), scored PPR / half-PPR / standard from the raw
stat lines, written to nfl-props/data.json.

This file was the FantasyPros consensus until 2026-12-05. FantasyPros now draws
its projections table in the browser, so the page this used to parse carries no
player rows at all: every run from 2026-10-18 scraped 0 players and the
collapse guard kept a 40-row file (FantasyPros had served only a dozen rows per
position without JavaScript for a while before that). The table is behind
their own scripts and a sign-in check, so there was nothing left to parse.

Sleeper's feed needs no key, returns every player in one request and is what
the Sleeper app itself shows. Same file, same schema, so every reader (the
draft board, Start/Sit's projection fill, Book Spread's positions) keeps
working; only the "source" field and the labels changed.

Usage:
    python scripts/fetch_nfl_projections.py
"""

from __future__ import annotations

import json
import sys
from datetime import datetime, timezone
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import Request, urlopen

import os as _os
sys.path.insert(0, _os.path.dirname(_os.path.abspath(__file__)))
from write_if_changed import refuse_collapse, write_json_if_changed  # noqa: E402

POSITIONS = ["QB", "RB", "WR", "TE"]
STATE_URL = "https://api.sleeper.app/v1/state/nfl"
PROJ_URL = "https://api.sleeper.com/projections/nfl/{season}"
SOURCE = "Sleeper (RotoWire)"

OUT_FILE = Path(__file__).resolve().parent.parent / "nfl-props" / "data.json"

USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
)

# Sleeper's stat key -> ours. The same keys Clay's file and the scorers use.
STAT_MAP = {
    "pass_yd": "pass_yds", "pass_td": "pass_tds", "pass_int": "pass_ints",
    "rush_yd": "rush_yds", "rush_td": "rush_tds",
    "rec_yd": "rec_yds", "rec_td": "rec_tds", "rec": "receptions",
    "fum_lost": "fumbles_lost",
}
STAT_KEYS = list(STAT_MAP.values())


def http_json(url: str):
    req = Request(url, headers={"User-Agent": USER_AGENT,
                                "Accept": "application/json"})
    try:
        with urlopen(req, timeout=60) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except HTTPError as e:
        print(f"  HTTP {e.code} for {url}", file=sys.stderr)
        raise
    except URLError as e:
        print(f"  URL error for {url}: {e}", file=sys.stderr)
        raise


def current_season() -> str:
    """The NFL season Sleeper is on ("2026"), or this calendar year's."""
    try:
        season = str(http_json(STATE_URL).get("season") or "")
        if season.isdigit():
            return season
    except Exception as e:  # the projections call will report a real outage
        print(f"  could not read Sleeper's season ({e}); using the year",
              file=sys.stderr)
    return str(datetime.now(timezone.utc).year)


# Sanity bounds for a FULL SEASON projection. A feed change is more likely to
# put a number in the wrong field (or a weekly figure in a season one) than to
# empty it, and only a range check catches that.
STAT_BOUNDS = {
    "pass_yds": 6000.0, "pass_tds": 70.0, "pass_ints": 40.0,
    "rush_yds": 2500.0, "rush_tds": 35.0,
    "rec_yds": 2500.0, "rec_tds": 35.0, "receptions": 200.0,
    "fumbles_lost": 20.0,
}


def implausible(stats: dict) -> str | None:
    """Return a description of the first out-of-range stat, or None."""
    for key, cap in STAT_BOUNDS.items():
        v = stats.get(key, 0.0)
        if v > cap:
            return f"{key}={v:.1f} exceeds {cap:.0f}"
    return None


def num(v) -> float:
    try:
        f = float(v)
    except (TypeError, ValueError):
        return 0.0
    return f if f == f else 0.0  # NaN -> 0


def parse_rows(rows: list) -> list[dict]:
    """Sleeper projection rows -> our player dicts.

    Kept: one of the four positions, on a team, with some projected yardage,
    catches or touchdowns. Sleeper lists ~3,100 players including retirees and
    free agents with empty stat lines; those are not projections of anything.
    """
    out, rejected, seen = [], 0, set()
    for r in rows if isinstance(rows, list) else []:
        if not isinstance(r, dict):
            continue
        p = r.get("player") or {}
        pos = (p.get("position") or "").upper()
        team = r.get("team") or p.get("team")
        if pos not in POSITIONS or not team:
            continue
        name = " ".join(x for x in (p.get("first_name"), p.get("last_name"))
                        if x).strip()
        if not name:
            continue
        raw = r.get("stats") or {}
        stats = {ours: round(num(raw.get(theirs)), 1)
                 for theirs, ours in STAT_MAP.items()}
        if not any(stats[k] for k in STAT_KEYS if k != "fumbles_lost"):
            continue
        bad = implausible(stats)
        if bad:
            if rejected == 0:
                print(f"  {name}: {bad} -- the feed's fields may have changed",
                      file=sys.stderr)
            rejected += 1
            continue
        key = (name.lower(), pos)
        if key in seen:  # a duplicate row would double-count a player
            continue
        seen.add(key)
        out.append({
            "name": name,
            "team": team,
            "position": pos,
            "stats": stats,
            "sleeper_id": str(r.get("player_id") or ""),
        })
    if rejected:
        print(f"  dropped {rejected} rows as implausible", file=sys.stderr)
    return out


# ── Fantasy scoring ───────────────────────────────────────────────────────────

def fantasy_points(stats: dict, fmt: str) -> float:
    """Compute season-long projected fantasy points from a stat dict.
    Standard scoring:
        0.04/passing yd, 4/passing TD, -2/INT, -2/fumble lost
        0.1/rushing yd,  6/rushing TD
        0.1/receiving yd, 6/receiving TD
        receptions: 1.0 PPR, 0.5 half, 0 standard
    """
    pts = 0.0
    pts += stats["pass_yds"]      * 0.04
    pts += stats["pass_tds"]      * 4
    pts += stats["pass_ints"]     * -2
    pts += stats["rush_yds"]      * 0.1
    pts += stats["rush_tds"]      * 6
    pts += stats["rec_yds"]       * 0.1
    pts += stats["rec_tds"]       * 6
    pts += stats["fumbles_lost"]  * -2
    if fmt == "ppr":
        pts += stats["receptions"] * 1.0
    elif fmt == "half":
        pts += stats["receptions"] * 0.5
    return round(pts, 2)


# ── Main ──────────────────────────────────────────────────────────────────────


def fetch_rows(season: str) -> list:
    query = urlencode([("season_type", "regular")] +
                      [("position[]", pos) for pos in POSITIONS])
    url = PROJ_URL.format(season=season) + "?" + query
    print(f"  Fetching {url}")
    return http_json(url)


def main():
    print(f"Fetching {SOURCE} season projections…")
    season = current_season()
    try:
        rows = fetch_rows(season)
    except Exception as e:
        print(f"  ERROR fetching projections: {e}", file=sys.stderr)
        rows = []
    players = parse_rows(rows)
    counts = {pos: sum(p["position"] == pos for p in players) for pos in POSITIONS}
    print("  " + ", ".join(f"{n} {pos}s" for pos, n in counts.items()))

    output_players = []
    for p in players:
        output_players.append({
            "name": p["name"],
            "team": p["team"],
            "position": p["position"],
            "stats": p["stats"],
            "projections": {
                "ppr":      fantasy_points(p["stats"], "ppr"),
                "half":     fantasy_points(p["stats"], "half"),
                "standard": fantasy_points(p["stats"], "standard"),
            },
            "sleeper_id": p["sleeper_id"],
        })

    # Sort by PPR descending, name to break ties so a rerun is byte-stable.
    output_players.sort(key=lambda x: (-x["projections"]["ppr"], x["name"]))

    payload = {
        "lastUpdated": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "season": season,
        "source": SOURCE,
        "playerCount": len(output_players),
        "players": output_players,
    }

    # Never replace a populated file with an empty or collapsed scrape.
    why = refuse_collapse(OUT_FILE, payload)
    if why:
        print(f"WARNING: {why}; keeping the existing {OUT_FILE.name}.")
        return
    # Unchanged apart from the timestamp: keep the old file (see write_if_changed).
    if not write_json_if_changed(OUT_FILE, payload):
        print(f"{OUT_FILE.name} unchanged ({len(output_players)} players); left as is")
        return
    print(f"\nWrote {OUT_FILE} ({len(output_players)} players)")


if __name__ == "__main__":
    main()

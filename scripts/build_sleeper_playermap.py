"""Build nfl-props/sleeper_players.json — a tiny Sleeper player-ID → name map.

This exists so the browser can resolve ANY user's Sleeper roster live. Sleeper's
own /v1/players/nfl is 14.6 MB, which is far too heavy to download in a page
just to turn ~30 roster IDs into names. Filtering to players who are on an NFL
team and play a fantasy-scoring position drops that to ~880 entries and ~30 KB,
which is cheap enough to ship as a static asset.

Each entry also carries the player's injury status, which answers a question the
board could not: when a rostered player has no betting line, is that because the
market has not got to him or because he is hurt? Those are opposite signals --
one says "wait", the other says "do not start him" -- and the page was reporting
both as "no market projection". Sleeper publishes the status in this same
dictionary, so it costs nothing extra to carry.

Arrays rather than objects, and two-letter keys, because the field names would
otherwise be most of the payload at this size.

Rebuild weekly: the map only needs to change when players sign, get cut, or
switch teams. A roster ID missing from the map renders as "unknown player"
rather than breaking the lineup, so a slightly stale map degrades gracefully.
"""
from __future__ import annotations

import json
import sys
from datetime import datetime, timezone
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

import os as _os
sys.path.insert(0, _os.path.dirname(_os.path.abspath(__file__)))
from write_if_changed import refuse_collapse  # noqa: E402

OUT_FILE = Path(__file__).resolve().parent.parent / "nfl-props" / "sleeper_players.json"
API = "https://api.sleeper.app/v1/players/nfl"

# Positions that can occupy a fantasy lineup slot. Everything else (OL, DL,
# individual defenders in non-IDP leagues) is dead weight in this map.
KEEP_POS = {"QB", "RB", "WR", "TE", "K", "DEF"}


def write_map(out_file: Path, payload: dict) -> None:
    """Write the map, unless it would replace a full one with a stub.

    Since 2026-12-09 this runs daily on its own (nfl-player-map.yml) as well
    as with every props and kickoff refresh, and the site's pages fall back to
    this file when Sleeper's live feed does not answer. A truncated or empty
    answer from Sleeper must not blank it: an empty map, or one under half the
    size of the file there now, exits 1 and leaves the file alone.
    """
    why = refuse_collapse(out_file, payload)
    if why:
        print(f"ERROR: {why}; keeping the existing {out_file.name}.", file=sys.stderr)
        sys.exit(1)
    # Separators matter here: at this size, pretty-printing roughly triples it.
    out_file.write_text(json.dumps(payload, separators=(",", ":")), encoding="utf-8")


def main() -> None:
    print("Fetching Sleeper player dictionary (~15 MB)...")
    req = Request(API, headers={"User-Agent": "nfl-props/1.0", "Accept": "application/json"})
    try:
        with urlopen(req, timeout=90) as r:
            players = json.loads(r.read().decode("utf-8", "replace"))
    except HTTPError as e:
        print(f"ERROR: HTTP {e.code}", file=sys.stderr)
        sys.exit(1)
    except URLError as e:
        print(f"ERROR: {e}", file=sys.stderr)
        sys.exit(1)

    print(f"  {len(players)} total entries")

    out: dict[str, list] = {}
    for pid, v in players.items():
        pos = v.get("position")
        if pos not in KEEP_POS:
            # A two-way player's `position` is his primary one, but leagues
            # roster him by fantasy_positions: Travis Hunter is "DB" with
            # fantasy_positions ["DB", "WR"]. Filtering on `position` alone
            # dropped him, and a roster carrying him showed "Unknown (12530)"
            # (2026-10-25).
            pos = next((fp for fp in (v.get("fantasy_positions") or [])
                        if fp in KEEP_POS), None)
            if pos is None:
                continue
        team = v.get("team")
        # No team means a free agent or a retired player; neither can be started.
        # DEF entries carry the team code as their id, so keep those regardless.
        if not team and pos != "DEF":
            continue
        name = v.get("full_name") or " ".join(
            x for x in (v.get("first_name"), v.get("last_name")) if x) or str(pid)
        entry = [name, pos, team or str(pid)]
        # Only append when there is something to say: an injury status is the
        # exception, so most entries stay three items and the file stays small.
        status = (v.get("injury_status") or "").strip()
        if status:
            part = (v.get("injury_body_part") or "").strip()
            entry.append(status)
            if part:
                entry.append(part)
        out[str(pid)] = entry

    payload = {
        "lastUpdated": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "note": ("Trimmed Sleeper player map so the browser can resolve rosters "
                 "without the 14.6 MB upstream dictionary. Each value is "
                 "[name, position, team] and, for a player carrying one, "
                 "[..., injuryStatus] or [..., injuryStatus, bodyPart]. The "
                 "status is what tells an unpriced player apart from an injured "
                 "one."),
        "playerCount": len(out),
        "players": out,
    }
    write_map(OUT_FILE, payload)

    kb = OUT_FILE.stat().st_size / 1024
    hurt = sum(1 for v in out.values() if len(v) > 3)
    print(f"\nWrote {OUT_FILE}")
    print(f"  {len(out)} players, {kb:.1f} KB, {hurt} carrying an injury status")


if __name__ == "__main__":
    main()

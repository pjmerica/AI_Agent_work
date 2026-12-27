"""Season and week labels for a slate, across the New Year and the playoffs.

Both weekly props scrapers wrote the literal season "2026", and the week lookup
accepted regular-season weeks only. In January ESPN and Sleeper restart their
week count at 1 for the playoffs, so Wild Card weekend would have been filed as
"week 1" beside September's week 1, and the 2027 season as "2026". Playoff
weeks are now 19-22 and the season comes from Sleeper or the slate's dates
(scripts/nfl_season.py, 2026-12-26).

Run: py tests/nfl_season.test.py
"""
from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))

import fetch_kalshi_weekly_props as k  # noqa: E402
from nfl_season import postseason_week, season_for  # noqa: E402

passed = failed = 0


def check(label, got, want):
    global passed, failed
    if got == want:
        passed += 1
        print(f"  ok    {label}")
    else:
        failed += 1
        print(f"  FAIL  {label}   -> got {got!r}, want {want!r}")


print("=== season")
check("September is that year's season", season_for("20260913"), "2026")
check("December too", season_for("20261227"), "2026")
check("a January playoff game is the previous season", season_for("20270110"), "2026")
check("the Super Bowl in February too", season_for("20270207"), "2026")
check("the next September is the next season", season_for("20270912"), "2027")
check("Sleeper's own label wins", k.resolve_season(["27JAN10"], {"season": "2026"}), "2026")
check("without Sleeper, the slate's ticker dates decide", k.resolve_season(["27JAN16", "27JAN17"], None), "2026")
check("a junk Sleeper label is ignored", k.resolve_season(["26SEP13"], {"season": "x"}), "2026")

print("=== week")
check("regular season week as given", k.week_from_state({"week": 16, "season_type": "regular"}), 16)
check("Sleeper's postseason week 1 is week 19", k.week_from_state({"week": 1, "season_type": "post"}), 19)
check("Sleeper already counting on (19) is kept", k.week_from_state({"week": 20, "season_type": "post"}), 20)
check("offseason has no week", k.week_from_state({"week": 1, "season_type": "off"}), None)
check("preseason has no week", k.week_from_state({"week": 2, "season_type": "pre"}), None)
check("ESPN regular season", k.week_from_espn({"week": {"number": 17}, "season": {"type": 2}}), 17)
check("ESPN Wild Card", k.week_from_espn({"week": {"number": 1}, "season": {"type": 3}}), 19)
check("ESPN conference round", k.week_from_espn({"week": {"number": 3}, "season": {"type": 3}}), 21)
check("ESPN Pro Bowl week files as the Super Bowl", k.week_from_espn({"week": {"number": 4}, "season": {"type": 3}}), 22)
check("ESPN Super Bowl", k.week_from_espn({"week": {"number": 5}, "season": {"type": 3}}), 22)
check("ESPN preseason has no week", k.week_from_espn({"week": {"number": 2}, "season": {"type": 1}}), None)
check("a missing week stays None", postseason_week(None), None)

print(f"\n{passed} passed, {failed} failed")
sys.exit(1 if failed else 0)

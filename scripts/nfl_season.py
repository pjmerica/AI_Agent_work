"""Which NFL season and week a slate belongs to (2026-12-26).

Shared by the two weekly props scrapers. Both wrote the literal season "2026",
and the week lookup took regular-season weeks only, so January would have
labelled Wild Card weekend "week 1" and every file from the 2027 season "2026".
"""
from __future__ import annotations

from datetime import datetime, timezone


# Playoff weeks are numbered on from the regular season (2026-12-26): ESPN and
# Sleeper restart at 1 in January, which would have filed Wild Card weekend as
# "week 1" beside September's week 1 (in the lines archive too). ESPN's
# postseason week 4 is the Pro Bowl; the slate open then is the Super Bowl.
POSTSEASON_WEEK = {1: 19, 2: 20, 3: 21, 4: 22, 5: 22}


def postseason_week(n: int) -> int | None:
    """A postseason week as Sleeper or ESPN numbers it -> 19-22."""
    if not isinstance(n, int) or n <= 0:
        return None
    return n if n >= 19 else POSTSEASON_WEEK.get(n)


def season_for(yyyymmdd: str | None, now: datetime | None = None) -> str:
    """The NFL season a date belongs to: January and February games are the
    previous year's season (the 2026 season ends in February 2027)."""
    if yyyymmdd and len(yyyymmdd) == 8 and yyyymmdd.isdigit():
        y, m = int(yyyymmdd[:4]), int(yyyymmdd[4:6])
    else:
        d = now or datetime.now(timezone.utc)
        y, m = d.year, d.month
    return str(y if m >= 3 else y - 1)

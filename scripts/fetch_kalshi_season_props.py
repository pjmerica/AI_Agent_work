"""
Fetch NFL *season-long* player markets from Kalshi and write nfl-props/kalshi.json.

Kalshi structures these differently from a sportsbook. Instead of one Over/Under
line per player, each player gets a LADDER of yes/no threshold markets:

    Bijan Robinson  750+ rush yds   ~0.82
    Bijan Robinson 1000+ rush yds   ~0.72
    Bijan Robinson 1250+ rush yds   ~0.51
    Bijan Robinson 1500+ rush yds   ~0.27

That ladder is a survival function: P(X >= strike). It carries strictly more
information than a single line, and we exploit it two ways:

  1. `median` — interpolate the strike where P = 0.50. This is the ladder's
     analogue of a sportsbook O/U line and is what we compare against projections.
  2. `expected` — integrate the survival curve to get E[X]. For a non-negative
     variable, E[X] = ∫P(X > t)dt, approximated with the trapezoid rule over the
     observed strikes.

Crucially Kalshi lists SEASON RECEPTIONS and SEASON RECEIVING TDs, which no
sportsbook offers. Those are the two markets that made FanDuel's data impossible
to convert to PPR — so this source, unlike vegas.json, can support a genuine
market-implied fantasy total. That conversion is left to the UI.

Liquidity caveat: many markets are thin, with very wide bid/ask spreads
(e.g. 0.02 bid / 0.82 ask). We record spread + open interest per strike and mark
low-confidence points so downstream code can filter them.

Usage:
    python scripts/fetch_kalshi_season_props.py
"""

from __future__ import annotations

import json
import time
import math
import sys
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlencode
from urllib.request import Request, urlopen
from urllib.error import HTTPError, URLError

API = "https://api.elections.kalshi.com/trade-api/v2"
OUT_FILE = Path(__file__).resolve().parent.parent / "nfl-props" / "kalshi.json"

UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36"

# Kalshi series ticker → our internal stat key.
# (KXNFLSEASONPASSTDS and KXNFLSEASONRUSHYDS exist as series but currently list
#  no open markets; harmless to keep — they simply yield nothing.)
SERIES = {
    "KXNFLSEASONPASSYDS": "pass_yds",
    "KXNFLSEASONPASSTDS": "pass_tds",
    "KXNFLSEASONRSHYDS":  "rush_yds",
    "KXNFLSEASONRUSHYDS": "rush_yds",
    "KXNFLSEASONRSHTD":   "rush_tds",
    "KXNFLSEASONRECYDS":  "rec_yds",
    "KXNFLSEASONREC":     "receptions",
    "KXNFLSEASONRECTD":   "rec_tds",
}

# A strike whose bid/ask spread exceeds this is treated as low-confidence.
WIDE_SPREAD = 0.25


# Kalshi rate-limits bursts with 429 and has the odd 5xx. One of those used to
# end the run on the spot (2026-12-26), losing every series not yet fetched;
# a short wait and a retry is what its API asks for.
RETRY_STATUS = {429, 500, 502, 503, 504}
RETRY_WAITS = (2, 5, 12)      # seconds; a Retry-After header wins, up to 60
# A burst can outlast those 19 seconds: on Dec 24 and 25 four weekly series in a
# row were lost to one, the board collapsed past guard_against_collapse and the
# run went red. A series that still fails is tried once more after the rest,
# this long after the first pass ends.
SECOND_PASS_WAIT = 30


def http_get_json(url: str, _sleep=time.sleep) -> dict:
    req = Request(url, headers={"User-Agent": UA, "Accept": "application/json"})
    for attempt in range(len(RETRY_WAITS) + 1):
        try:
            with urlopen(req, timeout=45) as r:
                return json.loads(r.read().decode("utf-8", errors="replace"))
        except HTTPError as e:
            body = e.read().decode("utf-8", "ignore")[:200]
            if e.code in RETRY_STATUS and attempt < len(RETRY_WAITS):
                try:
                    wait = min(60.0, float(e.headers.get("Retry-After") or RETRY_WAITS[attempt]))
                except (TypeError, ValueError):
                    wait = RETRY_WAITS[attempt]
                print(f"  HTTP {e.code}; retrying in {wait:g}s", file=sys.stderr)
                _sleep(wait)
                continue
            print(f"  HTTP {e.code}: {body}", file=sys.stderr)
            raise
        except URLError as e:
            if attempt < len(RETRY_WAITS):
                print(f"  URL error ({e}); retrying in {RETRY_WAITS[attempt]}s", file=sys.stderr)
                _sleep(RETRY_WAITS[attempt])
                continue
            print(f"  URL error: {e}", file=sys.stderr)
            raise


def fetch_each(series, fetch, errors=(Exception,), _sleep=time.sleep) -> dict:
    """{series: its markets, or None if it failed twice}, in series order.

    Every series is fetched once; any that failed are fetched again after
    SECOND_PASS_WAIT, by which time a rate-limit burst has usually passed.
    """
    got, failed = {}, []
    for t in series:
        print(f"Fetching {t}...")
        try:
            got[t] = fetch(t)
        except errors as e:
            print(f"  failed {t} ({e}); will try again after the others")
            failed.append(t)
    if failed:
        print(f"Second pass for {len(failed)} series in {SECOND_PASS_WAIT}s...")
        _sleep(SECOND_PASS_WAIT)
        for t in failed:
            try:
                got[t] = fetch(t)
                print(f"  {t}: ok on the second pass")
            except errors as e:
                print(f"  skipped {t} ({e})")
    return {t: got.get(t) for t in series}


def money(v) -> float | None:
    """Kalshi returns prices as decimal strings like '0.6900'.

    A bid of exactly 0.0000 is a REAL quote -- it means nobody is bidding, which
    is ordinary for a deep out-of-the-money strike and pairs with a live ask to
    give a usable midpoint. Treating it as missing silently deleted whole
    ladders: CeeDee Lamb's 10-rung weekly receptions ladder collapsed to 1 rung
    because its first three strikes were bid 0.00 / ask 0.89. Only a negative or
    unparseable price is genuinely absent.
    """
    if v is None:
        return None
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    return f if f >= 0 else None


def traded_price(v) -> float | None:
    """Last-trade price, where 0.0000 means 'never traded', not 'worth zero'.

    Distinct from money(): a zero BID is a real quote, but a zero LAST is the
    absence of a trade. Conflating them let a wide-spread rung report prob 0.0,
    and enforce_monotonic then clamped every rung below it to zero as well --
    destroying the whole ladder."""
    f = money(v)
    return f if f is not None and f > 0 else None


def fetch_series_markets(ticker: str) -> list[dict]:
    """Page through every open market for a series."""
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


def implied_prob(m: dict) -> tuple[float | None, float | None, bool]:
    """
    Return (probability, spread, confident).

    Prefer the bid/ask midpoint. Fall back to last trade when the book is
    one-sided. A very wide spread means the midpoint is close to meaningless,
    so flag it rather than silently trusting it.
    """
    bid, ask = money(m.get("yes_bid_dollars")), money(m.get("yes_ask_dollars"))
    last = traded_price(m.get("last_price_dollars"))

    if bid is not None and ask is not None:
        spread = ask - bid
        mid = (bid + ask) / 2.0
        if spread <= WIDE_SPREAD:
            return mid, spread, True
        # Wide book: last trade is usually a better estimate than a stale mid.
        return (last if last is not None else mid), spread, False
    if last is not None:
        return last, None, False
    return None, None, False


def build_ladder(markets: list[dict]) -> list[dict]:
    """One rung per strike, sorted ascending, de-duplicated by strike."""
    rungs: dict[float, dict] = {}
    for m in markets:
        strike = m.get("floor_strike")
        if strike is None:
            continue
        prob, spread, confident = implied_prob(m)
        if prob is None:
            continue
        oi = m.get("open_interest_fp")
        try:
            oi = float(oi) if oi is not None else 0.0
        except (TypeError, ValueError):
            oi = 0.0
        r = {
            "strike": float(strike),
            "prob": round(prob, 4),
            "spread": round(spread, 4) if spread is not None else None,
            "confident": confident,
            "openInterest": oi,
        }
        # If two markets share a strike, keep the more liquid one.
        prev = rungs.get(r["strike"])
        if prev is None or oi > prev["openInterest"]:
            rungs[r["strike"]] = r
    return [rungs[k] for k in sorted(rungs)]


def enforce_monotonic(ladder: list[dict]) -> list[dict]:
    """
    P(X >= k) must be non-increasing in k. Thin books violate this. Clamp each
    rung to the running minimum so the curve is a valid survival function.
    """
    out, cap = [], 1.0
    for r in ladder:
        p = min(r["prob"], cap)
        cap = p
        out.append({**r, "prob": round(p, 4)})
    return out


def _inv_norm_cdf(p: float) -> float:
    """Acklam's rational approximation of the standard normal quantile."""
    a = [-3.969683028665376e+01, 2.209460984245205e+02, -2.759285104469687e+02,
         1.383577518672690e+02, -3.066479806614716e+01, 2.506628277459239e+00]
    b = [-5.447609879822406e+01, 1.615858368580409e+02, -1.556989798598866e+02,
         6.680131188771972e+01, -1.328068155288572e+01]
    c = [-7.784894002430293e-03, -3.223964580411365e-01, -2.400758277161838e+00,
         -2.549732539343734e+00, 4.374664141464968e+00, 2.938163982698783e+00]
    d = [7.784695709041462e-03, 3.224671290700398e-01, 2.445134137142996e+00,
         3.754408661907416e+00]
    pl, ph = 0.02425, 1 - 0.02425
    if p < pl:
        q = math.sqrt(-2 * math.log(p))
        return (((((c[0]*q+c[1])*q+c[2])*q+c[3])*q+c[4])*q+c[5]) / ((((d[0]*q+d[1])*q+d[2])*q+d[3])*q+1)
    if p > ph:
        q = math.sqrt(-2 * math.log(1 - p))
        return -(((((c[0]*q+c[1])*q+c[2])*q+c[3])*q+c[4])*q+c[5]) / ((((d[0]*q+d[1])*q+d[2])*q+d[3])*q+1)
    q = p - 0.5
    r = q * q
    return (((((a[0]*r+a[1])*r+a[2])*r+a[3])*r+a[4])*r+a[5])*q / (((((b[0]*r+b[1])*r+b[2])*r+b[3])*r+b[4])*r+1)


def lognormal_fit(ladder: list[dict]) -> dict | None:
    """
    Fit a lognormal to the ladder and return its median (and sigma).

    Season stat totals are positive and right-skewed, so a lognormal is the
    natural shape. Under it, ln(strike) is linear in -z(P(X>=strike)), so the
    fit is an ordinary least-squares regression of ln(k) on -z(p); the median
    is exp(intercept).

    This exists to recover a line-equivalent for ladders that never cross P=0.50
    (~2/3 of them), where straight interpolation has nothing to interpolate
    between. Validated against the 114 ladders whose median IS observable:
    median absolute error 2.5%, 90th pct 6.8%, worst 19%. Since these are
    extrapolations, real error on the target set is likely worse — callers must
    surface fitted values as estimates, never as quoted lines.
    """
    pts = [r for r in ladder if 0.02 < r["prob"] < 0.98 and r["strike"] > 0]
    if len(pts) < 2:
        return None  # one point cannot pin down both centre and spread
    xs = [-_inv_norm_cdf(r["prob"]) for r in pts]
    ys = [math.log(r["strike"]) for r in pts]
    n = len(xs)
    mx, my = sum(xs) / n, sum(ys) / n
    den = sum((x - mx) ** 2 for x in xs)
    if den == 0:
        return None  # all rungs at the same probability
    sigma = sum((xs[i] - mx) * (ys[i] - my) for i in range(n)) / den
    mu = my - sigma * mx
    if not (sigma > 0) or not math.isfinite(mu):
        return None
    return {"median": round(math.exp(mu), 1), "sigma": round(sigma, 4), "points": n}


# Typical lognormal sigma per stat: the median sigma the two-parameter OLS fit
# produces on ladders that DO have usable slope, measured over the 2026-08-10
# snapshot (n=24..43 per stat). Used only to rescue tied-probability ladders,
# where the slope is undefined but the level still carries information.
#
# Back-tested by re-deriving the median for the 113 ladders whose median is
# directly observable: 4.5% median absolute error, 9.4% at p90, 24% worst.
# pass_tds has no calibration sample here, so it borrows pass_yds' shape.
TYPICAL_SIGMA = {
    "pass_yds":   0.23,
    "pass_tds":   0.23,
    "rush_yds":   0.38,
    "rush_tds":   0.53,
    "rec_yds":    0.37,
    "rec_tds":    0.52,
    "receptions": 0.47,
}


def fit_with_assumed_sigma(ladder: list[dict], stat_key: str) -> dict | None:
    """
    Recover a median from a ladder whose rungs share one probability.

    When every usable rung sits at the same P, the OLS regression of ln(k) on
    -z(p) has zero variance in x and cannot solve for sigma -- that is the
    `den == 0` bail in lognormal_fit(). But the rungs still say something: each
    one asserts P(X >= k) = p. Holding sigma at a position-typical value, every
    rung implies its own median via ln(median) = ln(k) + sigma*z(p), and we take
    the geometric mean across rungs.

    This is strictly weaker than a real two-parameter fit -- it imports sigma
    rather than measuring it -- so results are tagged "assumed-sigma" and must
    surface as estimates, never as quoted lines.
    """
    sigma = TYPICAL_SIGMA.get(stat_key)
    if sigma is None:
        return None
    pts = [r for r in ladder if 0.02 < r["prob"] < 0.98 and r["strike"] > 0]
    if not pts:
        return None
    logs = []
    for r in pts:
        # P(X >= k) = p  =>  ln(k) = mu - sigma*z(p) with z the standard normal
        # quantile of the *upper* tail, so mu = ln(k) + sigma*z(p).
        z = _inv_norm_cdf(r["prob"])
        logs.append(math.log(r["strike"]) + sigma * z)
    mu = sum(logs) / len(logs)
    if not math.isfinite(mu):
        return None
    return {"median": round(math.exp(mu), 1), "sigma": sigma,
            "points": len(pts), "assumedSigma": True}


def median_from_ladder(ladder: list[dict]) -> float | None:
    """Linearly interpolate the strike where P crosses 0.50."""
    if not ladder:
        return None
    if ladder[0]["prob"] < 0.5:
        return None  # even the lowest strike is under 50% — median below range
    for a, b in zip(ladder, ladder[1:]):
        if a["prob"] >= 0.5 >= b["prob"]:
            if a["prob"] == b["prob"]:
                return a["strike"]
            t = (a["prob"] - 0.5) / (a["prob"] - b["prob"])
            return round(a["strike"] + t * (b["strike"] - a["strike"]), 1)
    return None  # median above the highest listed strike


def expected_from_ladder(ladder: list[dict]) -> float | None:
    """
    E[X] = ∫₀^∞ P(X > t) dt, trapezoid over observed strikes.

    ONLY meaningful when the ladder starts near P≈1. Kalshi ladders are centred
    on the interesting range, not on zero: Josh Allen's passing ladder begins at
    3000 yds with P=0.66, so the whole 0–3000 region is unobserved. Assuming a
    flat P below the first strike then charges only 0.66 for mass that is very
    nearly certain, and E[X] comes out ~2600 — far below his true median of 3536.

    So we refuse to emit a number when the first rung is not high enough for the
    unobserved head to be a small correction. Above the last strike the tail
    decays linearly to zero across one average strike gap.
    """
    if len(ladder) < 2:
        return None
    # Below this, the unobserved region under the first strike dominates and the
    # integral is meaningless. Callers get None rather than a confidently wrong E[X].
    if ladder[0]["prob"] < 0.90:
        return None
    area = ladder[0]["strike"] * ladder[0]["prob"]
    for a, b in zip(ladder, ladder[1:]):
        area += (b["strike"] - a["strike"]) * (a["prob"] + b["prob"]) / 2.0
    gaps = [b["strike"] - a["strike"] for a, b in zip(ladder, ladder[1:])]
    avg_gap = sum(gaps) / len(gaps) if gaps else 0.0
    area += avg_gap * ladder[-1]["prob"] / 2.0
    return round(area, 1)


def main() -> None:
    players: dict[str, dict] = defaultdict(lambda: {"name": None, "stats": {}})
    series_counts: dict[str, int] = {}

    fetched = fetch_each(SERIES, fetch_series_markets, (HTTPError, URLError))
    for series, stat_key in SERIES.items():
        markets = fetched[series]
        if markets is None:
            continue
        print(f"{series} -> {stat_key}: {len(markets)} markets")
        series_counts[series] = len(markets)
        if not markets:
            print("  no open markets")
            continue

        by_player: dict[str, list[dict]] = defaultdict(list)
        for m in markets:
            name = (m.get("yes_sub_title") or "").strip()
            if name:
                by_player[name].append(m)

        for name, ms in by_player.items():
            ladder = enforce_monotonic(build_ladder(ms))
            if not ladder:
                continue
            p = players[name]
            p["name"] = name
            # A stat can appear under two series tickers; keep the richer ladder.
            existing = p["stats"].get(stat_key)
            if existing and len(existing["ladder"]) >= len(ladder):
                continue
            observed = median_from_ladder(ladder)
            fit = lognormal_fit(ladder)
            if fit is None:
                # Slope undefined (every usable rung at one probability). Import
                # a position-typical sigma rather than giving up the ladder.
                fit = fit_with_assumed_sigma(ladder, stat_key)
            # `line` is the single best line-equivalent, with its provenance in
            # `lineSource` so consumers can distinguish quoted-ish from modelled.
            if observed is not None:
                line, line_source = observed, "interpolated"
            elif fit is not None:
                line = fit["median"]
                line_source = "assumed-sigma" if fit.get("assumedSigma") else "fitted"
            else:
                line, line_source = None, None

            p["stats"][stat_key] = {
                "ladder": ladder,
                "median": observed,
                "fit": fit,
                "line": line,
                "lineSource": line_source,
                "expected": expected_from_ladder(ladder),
                "confidentRungs": sum(1 for r in ladder if r["confident"]),
                "maxOpenInterest": max(r["openInterest"] for r in ladder),
            }
        print(f"  {len(markets)} markets across {len(by_player)} players")

    out = [p for p in players.values() if p["name"] and p["stats"]]
    out.sort(key=lambda p: p["name"])
    if not out:
        print("ERROR: no Kalshi season markets parsed", file=sys.stderr)
        sys.exit(1)

    stat_counts: dict[str, int] = defaultdict(int)
    for p in out:
        for k in p["stats"]:
            stat_counts[k] += 1

    payload = {
        "lastUpdated": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "season": "2026",
        "source": "Kalshi",
        "book": "Kalshi",
        "note": (
            "Prediction-market threshold ladders, not sportsbook O/U lines. "
            "'median' is the interpolated P=0.50 strike (comparable to a book's "
            "line); 'expected' integrates the survival curve for E[X]. Many "
            "markets are thin — check spread/openInterest before trusting a rung."
        ),
        "availableStats": sorted(stat_counts.keys()),
        "playerCount": len(out),
        "statCoverage": dict(sorted(stat_counts.items())),
        "seriesMarketCounts": series_counts,
        "players": out,
    }

    OUT_FILE.parent.mkdir(parents=True, exist_ok=True)
    OUT_FILE.write_text(json.dumps(payload, indent=2), encoding="utf-8")
    print(f"\nWrote {OUT_FILE}")
    print(f"  {len(out)} players")
    print("  stat coverage — " + ", ".join(f"{k}:{v}" for k, v in sorted(stat_counts.items())))


if __name__ == "__main__":
    main()

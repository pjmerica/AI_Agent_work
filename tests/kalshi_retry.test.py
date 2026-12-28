"""Kalshi's 429s and 5xx are retried, not fatal (2026-12-26; second pass 2026-12-28).

http_get_json raised on the first rate-limit response, which ended the run
and lost every series not yet fetched. It now waits (Retry-After if Kalshi
sends one, capped at 60 s) and tries again, three times, then raises.

Run: py tests/kalshi_retry.test.py
"""
from __future__ import annotations

import io
import sys
from email.message import Message
from pathlib import Path
from urllib.error import HTTPError, URLError

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))
import fetch_kalshi_season_props as k  # noqa: E402

passed = failed = 0


def check(label, cond, detail=""):
    global passed, failed
    if cond:
        passed += 1
        print(f"  ok    {label}")
    else:
        failed += 1
        print(f"  FAIL  {label}   -> {detail}")


class Resp(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


def err(code, retry_after=None):
    h = Message()
    if retry_after is not None:
        h["Retry-After"] = str(retry_after)
    return HTTPError("https://x", code, "err", h, io.BytesIO(b"slow down"))


def run(script):
    """script: a list of exceptions or bodies, one per call."""
    calls, waits = [], []

    def fake_urlopen(req, timeout=None):
        item = script[len(calls)]
        calls.append(item)
        if isinstance(item, Exception):
            raise item
        return Resp(item)

    k.urlopen = fake_urlopen
    try:
        out = k.http_get_json("https://x", _sleep=waits.append)
        return out, len(calls), waits, None
    except Exception as e:  # noqa: BLE001
        return None, len(calls), waits, e


out, n, waits, e = run([err(429), b'{"ok": 1}'])
check("a 429 is retried and the next answer used", out == {"ok": 1} and n == 2, (out, n, e))
check("with the first default wait", waits == [2], waits)

out, n, waits, e = run([err(429, 7), b'{"ok": 2}'])
check("Retry-After sets the wait", waits == [7.0], waits)

out, n, waits, e = run([err(429, 900), b'{"ok": 3}'])
check("a huge Retry-After is capped at 60 s", waits == [60.0], waits)

out, n, waits, e = run([err(503), err(502), b'{"ok": 4}'])
check("5xx are retried too", out == {"ok": 4} and waits == [2, 5], (out, waits))

out, n, waits, e = run([URLError("reset"), b'{"ok": 5}'])
check("a dropped connection is retried", out == {"ok": 5}, (out, e))

out, n, waits, e = run([err(429)] * 4)
check("after three retries it gives up and raises", isinstance(e, HTTPError) and n == 4 and waits == [2, 5, 12], (n, waits, e))

out, n, waits, e = run([err(404)])
check("a 404 is not retried", isinstance(e, HTTPError) and n == 1 and waits == [], (n, waits))

# fetch_each (2026-12-28): a series that still fails after the retries is
# fetched again after the others, not dropped for the run.
def series_run(plan, errors=(Exception,)):
    """plan: {series: list of outcomes per call, an exception or a list}."""
    calls, waits = [], []

    def fetch(t):
        calls.append(t)
        item = plan[t].pop(0)
        if isinstance(item, Exception):
            raise item
        return item

    out = k.fetch_each(list(plan), fetch, errors, _sleep=waits.append)
    return out, calls, waits


out, calls, waits = series_run({"A": [[1]], "B": [err(429), [2, 3]], "C": [[]]})
check("a failed series is fetched again after the others", calls == ["A", "B", "C", "B"], calls)
check("and its second answer used", out == {"A": [1], "B": [2, 3], "C": []}, out)
check("after one pause of SECOND_PASS_WAIT", waits == [k.SECOND_PASS_WAIT], waits)

out, calls, waits = series_run({"A": [[1]], "B": [[2]]})
check("no pause when nothing failed", waits == [] and calls == ["A", "B"], (calls, waits))

out, calls, waits = series_run({"A": [err(429), err(429)], "B": [[2]]})
check("a series that fails twice is None, the rest kept", out == {"A": None, "B": [2]}, out)
check("and is tried only twice", calls == ["A", "B", "A"], calls)

try:
    series_run({"A": [ValueError("bug")]}, errors=(HTTPError, URLError))
    check("an error outside `errors` is not swallowed", False, "no raise")
except ValueError:
    check("an error outside `errors` is not swallowed", True)

print(f"\n{passed} passed, {failed} failed")
sys.exit(1 if failed else 0)

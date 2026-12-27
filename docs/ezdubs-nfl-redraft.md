# NFL Redraft/In-Season pages

**Added:** 2026-10-01 · **Source repo:** `pjmerica/AI_Agent_work`

Two in-season NFL dashboards, ported from the `lineup/` page in
[AI_Agent_work](https://github.com/pjmerica/AI_Agent_work). They project fantasy
points from betting markets rather than from a ranking model, and read a user's
real Sleeper leagues live in the browser.

| Page | URL | Opens on |
|---|---|---|
| Start/Sit | `dashboards/nfl-start-sit/` | the Sleeper Start/Sit tab |
| Root For/Against | `dashboards/nfl-rooting/` | the Root For/Against tab |

Both are in the top nav under **NFL → Redraft/In-Season**.

## The thing to understand first

**These are two URLs serving one application.** Both pages load the same
`dashboards/nfl-shared/app.js`; each only sets which tab opens first:

```html
<script>window.LINEUP_DEFAULT_VIEW = "rooting";
        window.LINEUP_DATA_DIR = "../nfl-start-sit/data/";</script>
```

Do **not** copy `app.js` into each page directory to make them independent. That
logic — Sleeper rosters, league scoring, the projection merge — is the same for
both views, and duplicating it is how the source repo got two silent drift bugs
(a fix landed in one copy and not the other; see `tests/apps_agree.test.js`
there). A reader arriving at `nfl-rooting/` and finding no `app.js` is the
intended design, not a missing file.

All three tabs are reachable from either page. The nav entries are deep links to
the two people actually want.

## Where the data lives

`dashboards/nfl-start-sit/data/` — seven JSON files, about 950 KB:

| File | What it is |
|---|---|
| `weekly.json` | Kalshi per-game player props |
| `oddsapi.json` | multi-book props (DraftKings, FanDuel, BetMGM, Bovada, …) |
| `dk_td.json` | DraftKings anytime-touchdown prices |
| `gamelines.json` | spreads and totals — this is what prices kickers and defenses |
| `sleeper_players.json` | trimmed Sleeper player map, plus injury status |
| `clay.json`, `data.json` | season projections, used to fill in unpriced players |

`nfl-rooting` points at this same directory, so the payload is stored and fetched
once.

## Keeping the data fresh — THE ONE ONGOING COST

**The data refreshes automatically on both sides.** In the destination repo,
`.github/workflows/nfl-data-pull.yml` runs `scripts/pull_nfl_data.py`, which
mirrors the seven JSON files from this repo's Pages site and commits only when
something actually changed.

It mirrors rather than re-running the scrapers, deliberately: the Odds API bills
per event per market, so a second pipeline would double the credit burn for
identical numbers, no `ODDS_API_KEY` has to exist in that repo at all, and the two
sites cannot drift apart.

Upstream, this repo's `nfl-props.yml` refreshes on a schedule built around how
books actually post, which is very uneven across the week:

| ET | Why |
|---|---|
| Tue 6:00am | retires the finished week (Kalshi purges settled markets, so until a run after Monday night the files still describe games already played) |
| Wed 10:00pm | books begin opening Sunday props |
| Thu 10:00am, 3:00pm, 7:00pm | Thursday is the biggest jump of the week — week 3 went 99 to 183 player-games overnight. The 7pm run lands before TNF. |
| Fri / Sat 10:00am | coverage fills in, lines move |
| Sun 10:00am, 12:00pm | pre-kickoff, then a last look before the 1pm games |

Until 2026-10-27 nothing ran Monday or Tuesday, on the theory that almost no
Sunday props are posted that early. That left the finished week on the board
until Wednesday night, and a Tuesday-evening run found plenty posted anyway
(Kalshi 123 week-8 player-games, the Odds API 432). That run cost 59 Odds API
credits; see the cost note in `nfl-props.yml` for the monthly total.

This is why a midweek board legitimately shows part of the slate unpriced — a
Tuesday pull of week 5 had 6 of 15 games with usable props. The page says so
rather than implying the numbers are complete, and it warns outright when the
props describe a week that has already been played.

One upstream caveat worth knowing: `dk_td.json` only refreshes from a **local**
run, because DraftKings blocks GitHub Actions runners (403 — confirmed by the
identical request returning 200 from a home connection and 403 from a runner, so
it is the source IP, not the headers). It can therefore be staler than its
siblings.

Since 2026-10-10 that no longer costs the board the stat. The Odds API also
carries `player_anytime_td` and runs fine on CI, so `oddsapi.json` supplies
touchdown prices unattended and DraftKings is preferred only when someone has
run it locally. Both arrive as an EXPECTED touchdown count rather than
P(scores at least one), via the same conversion — see `expected_tds()` in
`scripts/fetch_dk_td_scorers.py`, which `tests/td_conversion.test.py` checks
against all 432 DraftKings prices.

The page still handles a stale DraftKings file: it drops touchdown entries whose
game is not on the current board, and says so rather than leaving the prices
silently missing. A pull workflow will inherit whatever the source
repo last committed.

## What the port changed in this repo

### The nav gained a second level

```
before                      after
Best Ball (NFL) ▾           NFL ▾
  Price Differences           Best Ball ▸
  History Risers/Fallers        Price Differences
                                History Risers/Fallers
                              Redraft/In-Season ▸
                                Start/Sit
                                Root For/Against
```

The nav is **copy-pasted into every HTML page** in this repo rather than
templated, and it was single-level. The port added a `.nav-dd-sub` rule set and
the matching markup to all eight pages. The existing rules were not touched, so
the Prediction Markets dropdown behaves exactly as before.

On screens under 760px the submenu cannot fly out sideways, so it renders
indented in place instead.

**Since 2026-10-19 that CSS lives in `assets/site.css`**, not in each page: the
reset, the nav, the phone menu and the `.nav-dd-sub` submenu rules. Each page
links it immediately before its own `<style>`. The port copies that link along
with the donor page's styles, and no longer pastes the submenu CSS into pages
that link the shared file.

Changing the nav means editing every page. `scripts/` in the source repo has
`port_lineup_to_ezdubs.py`, which does it idempotently — re-running it refreshes
the nav on every page rather than duplicating it.

### Files added

```
dashboards/nfl-shared/app.js        the application (one copy)
dashboards/nfl-shared/style.css     its styles
dashboards/nfl-start-sit/index.html + data/
dashboards/nfl-rooting/index.html
```

`nfl-shared/` holds no page of its own; it exists so the two pages cannot drift.

### Each page's head, heading and subtitle come from the port script

The port rebuilds both pages from `lineup/index.html` every run, so the
per-page text lives in the `PAGES` dict in `port_lineup_to_ezdubs.py`: the
`<h1>`, the subtitle, and the description used for the `<meta name="description">`
and link-preview (`og:`) tags. The favicon and preview image come from
`HEAD_TMPL` in the same file. **Edit them there, not in the destination
`index.html`** -- only `<meta http-equiv>` tags (the CSP) survive a re-port.

The `?v=` on `app.js` and `style.css` is a hash of those two files, computed
by the port, so it changes exactly when they do. (Until 2026-10-14 it was a
hand-set date that stayed at `2026-10-01-tdonly` through four changes.)

## How to re-port after an upstream change

From the source repo:

```sh
cd /path/to/AI_Agent_work
py scripts/port_lineup_to_ezdubs.py              # dry run, prints the plan
py scripts/port_lineup_to_ezdubs.py --write
```

It is idempotent: it rewrites the shared assets, both pages, and the nav on every
page. It aborts rather than shipping a page with no nav if it cannot find the
donor markup, and aborts if `app.js` no longer has the `DATA_DIR` line it needs
to rewrite — meaning the upstream page changed shape and the script needs
updating before it can be trusted.

## What the pages actually do

Worth knowing to answer questions about them:

- **Projections come from betting markets**, not rankings. A receiver's yardage
  line of 67.5 becomes 6.75 points.
- **Each league's own scoring** is read from Sleeper, so the same player scores
  differently across leagues — including D/ST, where one of these leagues pays 10
  for a shutout and another 5.
- **Kickers and defenses have no prop market anywhere**, so they are priced off
  the game line: a team's implied total is `total/2 − spread/2`, which drives the
  points-allowed buckets. Backtested against three weeks of real results.
- **An "Only TD priced" tag** means a book priced that player's touchdown and
  nothing else, so his points are that touchdown alone. Since 2026-12-27 no
  season projection fills his yardage (the user's rule: projections are the
  lines and nothing else); until then the tag read "Only TD priced · rest
  projected". 136 of 465 players were in that state in week 4, so the tag is
  common by design, mostly early in the week before books post yardage. A
  player with no line at all is not projected: he is left out of the lineup and
  listed under "No market projection".
- **An injury tag** next to a player is Sleeper's own status. When a player has no
  line at all, the page says whether an injury explains it — "IR (Hamstring)" is a
  different instruction from "no book has priced him yet".
  Vegas Projections carries the same tags beside the lines (2026-12-27), so a
  player ruled out with his lines still posted (Michael Mayer, Out, 6.2) does not
  read as a 6-point play. Sleeper's short codes are spelled out ("Not active",
  "Suspended", "PUP list"; `STATUS_WORDS`).
- **A game in progress is not "final"** (2026-12-27). Sleeper's stats fill in
  live, so the game state comes from Sleeper's schedule: a starter whose game is
  on reads "PLAYING, in progress", and Root For/Against keeps him, with his
  points so far.
- **Best-ball leagues** (2026-12-27): Sleeper keeps the highest scorers, so no
  slot is locked. Everyone who has played competes for the slots on his points
  (a player still playing on the larger of his points so far and his
  pre-kickoff projection), beside the projections of those still to play, and
  free agents are measured against that lineup. Before, an IR "starter" held a
  slot at zero while a bench back's 21 points were ignored. Root For/Against
  scores such a matchup as each side's best lineup of the points so far, since
  Sleeper's live score counts only whoever was last set, and lists the players
  still to finish in the best lineup.
- **Playoff weeks** (2026-12-27): a team with no opponent while others in its
  league are paired (out of the playoffs, or a bye) is told on Start/Sit that
  its lineup does not count (chip "no game"), and Root For/Against names the
  league. Sleeper lists a playoff week's rows with no matchup ids until the
  round before is final, so a league nobody is paired in yet is said to be not
  paired yet, never "out" (`idleReason`).
- **IDP slots** (DL, LB, DB, IDP_FLEX) say no market prices defensive players;
  the player map holds offense, kickers and team defenses only, so a league's
  defenders are listed under "Not recognised" with that reason.
- **Nothing is stored server-side.** The Sleeper username lives in
  `localStorage`; the API is public and needs no key.

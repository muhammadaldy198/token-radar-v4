# Token Radar v4

[![make.fun · token-radar-01](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![rank](https://make.fun/badge/token-radar-01/muhammadaldy198/token-radar-v4/rank.svg)](https://make.fun/bounty/token-radar-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![reward](https://make.fun/badge/token-radar-01/muhammadaldy198/token-radar-v4/reward.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)

Entry for [token-radar-01](https://make.fun) — a pre-token launch radar:
the full watchlist plus non-watchlist eligible protocols with no token yet
(203 rows on the sealed snapshot), ranked by implied launch value, each
with a verdict-aware farm or monitor plan and a net-per-hour figure.

## The model

`implied value = fitted market cap × conditional launch odds`

- **Cleaning:** comparables and peers get the same exclusions as the board
  (CEX, Bridge/Canonical Bridge, Liquid Staking/Restaking, Restaked BTC,
  wrapped/staked/versioned products) and are restricted to categories the
  eligible board carries — 80 comparables, 375 peers on this snapshot.
- **Value:** Huber log-log regression on the cleaned comparables. Base
  term ln TVL; ln chains, 7-day growth and ln age are optional and all
  three were dropped. Held-out median error ×2.993 leave-one-out,
  ×2.477 walk-forward (flat leave-one-out baseline ×3.711; shuffled-target
  noise control ×4.14 median over 5 seeds, also leave-one-out).
- **Odds:** logistic regression on the cleaned peers (base term ln age;
  7-day growth and shrunk category token share kept, ln TVL dropped),
  turned into conditional odds for a protocol that reached its age still
  tokenless under a cure fraction of 0.84 read off peers listed at least
  three years ago, adjusted in log-odds space. No board row reaches 90%
  odds (max 82.6%). Log loss 0.615 on 10-fold vs 0.693 base rate, but
  0.878 walk-forward vs 0.754 base rate — the walk-forward test listings
  launched far less often than the older training listings, and the
  dashboard says so.
- **Two held-out tests, every optional term:** an optional term is kept
  only if adding it to the spec chosen so far improves both
  leave-one-out / 10-fold and a walk-forward split by listing date
  (sequential selection). Every spec tried is published on the
  dashboard's Method tab, kept or dropped.
- **Farm economics:** fixed $10,000 standard deposit, 10% drop pool, 50%
  of TVL assumed points-eligible. The farming step ledger sums exactly:
  $150 gas + 720 minutes (12 hours at $25/hour) = $450 all-in. Verdicts
  FARM / THIN / SKIP by net per hour (2 / 79 / 122 on this snapshot);
  SKIP means do not bridge, monitor only at $0. Break-even deposit is
  stated per protocol.

## The dashboard

Board first: KPI strip, integrity strip (universe accounting, watchlist
coverage, fitted inputs only, held-out noise control), then the
sortable/filterable board with search, category, verdict and
watchlist/non-watchlist filters. Each row opens a detail view with the
full decomposition (fitted mcap × odds = implied value) and its costed
plan. Protocols that already trade are set aside in their own tab,
comparables marked. The Method tab publishes both spec tables side by
side with kept/dropped terms, base rates, and the coverage accounting
(163 non-watchlist eligible, 20 of them above the $50M floor).

## Run

Node 22, standard library only:

```
mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input snapshot.json
```

Writes `board.json`, `data.js`, `dashboard/`, `screenshots/` and
`dossier.json` (via `vendor/makefun-board.ts`) into the output directory,
failing loudly if the board would break the gate.

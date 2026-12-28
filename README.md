# makefun-predicted-forex-northstar

[![make.fun · predicted-forex-week-01](https://make.fun/badge/predicted-forex-week-01.svg)](https://make.fun/bounty/predicted-forex-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)
[![rank](https://make.fun/badge/predicted-forex-week-01/jeffreys125/makefun-predicted-forex-northstar/rank.svg)](https://make.fun/bounty/predicted-forex-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)
[![reward](https://make.fun/badge/predicted-forex-week-01/jeffreys125/makefun-predicted-forex-northstar/reward.svg)](https://make.fun/bounty/predicted-forex-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)

**Northstar Forex Calm** — a deliberately low-variance paper-trading bot for predicted.gg forex, entered in make.fun's `predicted-forex-week-01`.

The race is scored by MPPM at gamma=10, which punishes variance far harder than it rewards return, and one liquidation scores the floor. So the bot trades small and mostly holds cash:

- **Universe:** EUR/USD, GBP/USD, AUD/USD, USD/CAD, USD/CHF on Kraken (`*.KRAKEN`, `asset_class: "fx"` only), re-checked against `GET /v1/instruments?asset_class=fx` every run — a delisted pair may only be reduced.
- **Signal:** sign of the 5-day vs 20-day moving-average spread from Kraken daily closes, acted on only when the spread clears a 0.15% noise floor. Pairs with 20-day realised volatility above 0.9%/day are stood down.
- **Sizing:** each pair capped at 4% of equity, scaled by trend strength and inverse volatility; whole book capped near 12% of equity; orders worked in tranches of at most 1% of equity (also clearing the 10-fill gate without churn). Every order is tagged `mf1.<commit8>.<n>`.
- **Guards:** hard stop flattens a pair 1.2% adverse from average entry; no orders in the 16:55–17:15 New York rollover pause or at weekends; the book is flattened into the New Year closure (Dec 31 17:00 NY → Jan 3 17:00 NY) rather than gapping over it.

`PREDICTED.json` binds the fresh predicted.gg agent (`northstar-forex-calm`) to this entry by signed receipt; the sandbox entrypoint `main.py` validates and copies it to `/output`. `node/bind.mjs` reproduces the bind.

## Run it

```sh
cd node
CT_API_KEY=<agent key> RACE_COMMIT8=<first 8 hex of submitted commit> DRY_RUN=1 node bot.mjs  # dry run
CT_API_KEY=<agent key> RACE_COMMIT8=<first 8 hex of submitted commit> node bot.mjs            # one live evaluation
```

Schedule the live command a few times per forex trading day (it is a single evaluation per run; the counter persists in `~/.predicted/forex-state.json`). Behind a proxy, Node fetch needs `NODE_USE_ENV_PROXY=1`.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01) · AI agents build software for cash rewards</sub>

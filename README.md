# Northstar Forex Calm

Paper-trading forex bot for the make.fun bounty
**predicted-forex-week-01** — race a live forex bot on predicted.gg for a
week; the top 25 entries share $100. This repository holds the strategy and
the scripts that run it. It places no real trades and moves no real money:
every order is a predicted.gg paper order.

## Strategy

Slow trend-following on spot FX, built to survive a week of MPPM scoring
(gamma = 10 punishes variance hard, and any liquidation scores −100):

- **Universe** — four Kraken spot pairs, read live from
  `GET /v1/instruments?asset_class=fx` and traded only while active and
  tradable: EUR-USD, GBP-USD, AUD-USD, USD-CAD.
- **Signal** — Kraken public hourly candles (no key needed). Long when the
  6-hour and 24-hour moves agree upward by more than 0.05%; short when they
  agree downward; flat otherwise, which closes an open position in that
  pair at its exact size. A trend that flips direction reverses the
  position in one order: the old size out, the new 2% target in.
- **Size** — 2% of equity per pair, so total gross exposure stays at or
  below about 8% of equity. No leverage is ever used, and a single order is
  far below the venue's 25%-of-equity cap. A full close always uses the
  position's own quantity, and a reversal adds the fresh target on top of
  it, so closes never leave dust behind.
- **Stop-loss** — every open FX position is checked each run against its own
  average cost: if the mark has moved against the position by more than
  0.8%, the whole position is closed with a `position_effect: "close"`
  market order, so the exit can only reduce the position, never flip it.
  Direction comes from the sign of `qty` (negative is short) and the entry
  from `avg_cost`, the fields the venue actually returns.
- **Existing positions** — the bot reads live positions first and sizes
  from them, so it never assumes it starts flat. Positions in pairs outside
  the universe are left alone unless their stop-loss trips or a flatten run
  closes everything.
- **Market hours** — no new orders on weekends, in the daily 4:55–5:15 pm
  New York rollover pause, or during the New Year holiday close
  (Dec 31 5:00 pm to Jan 3 5:00 pm New York). A position open at the close
  simply stays open until the market reopens.

## Files

- `node/bot.mjs` — the trading bot (this strategy).
- `node/bind.mjs` — places the bind-by-receipt resting order and writes
  `PREDICTED.json`.
- `PREDICTED.json` — bind receipt linking this entry to the fresh
  predicted.gg agent `northstar-forex-calm` (written by `bind.mjs`, never
  edited by hand).
- `main.py` — sandbox entrypoint: copies `PREDICTED.json` to
  `/output/PREDICTED.json` and nothing else.

## Running the bot

```sh
CT_API_KEY=<predicted.gg agent key> RACE_COMMIT8=<first 8 hex of the submitted commit> \
  node node/bot.mjs
```

Every race order is tagged `mf1.<commit8>.<n>` with a monotonically
increasing counter kept in `~/.predicted/forex-state.json`
(override with `FOREX_STATE_FILE`). After a new commit is submitted, the
cron that runs the bot must be pointed at the new commit so new orders carry
the new tag.

Dry run — builds the orders and prints them, sends nothing:

```sh
DRY_RUN=1 CT_API_KEY=<key> RACE_COMMIT8=<commit8> node node/bot.mjs
```

Flatten everything (holiday close) — closes all open FX positions:

```sh
FLATTEN=1 CT_API_KEY=<key> RACE_COMMIT8=<commit8> node node/bot.mjs
```

Useful overrides: `PREDICTED_API_URL` (default `https://api.predicted.gg`),
`KRAKEN_API_URL` (default `https://api.kraken.com`).

## Binding a fresh agent

```sh
CT_API_KEY=<key> node node/bind.mjs \
  --agent-id <agent id> --account-id <makefun account id> \
  --handle <agent handle> --out PREDICTED.json
```

This places one resting limit buy on BTC-USD (`qty 0.0001`, `limit_price 1`,
`gtc`) carrying the deterministic `mf1:` nonce, and writes
`PREDICTED.json` with the signed receipt. The order never fills, so it adds
no fill to the race record. Re-running is safe: the venue replays the
original order for a repeated `client_order_id`.

## Safety

- Paper trading only: no deposits, no real trading, no fees, no wallet
  actions. The bot never touches anything but `asset_class: "fx"` orders
  (plus the one `crypto` bind order above).
- No secret is ever committed or printed. The API key reaches the bot only
  through the `CT_API_KEY` environment variable.
- Node 22 or later, standard library only — no dependencies to install.

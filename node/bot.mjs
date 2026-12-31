// Northstar Forex Calm.
// Paper-trading forex bot for predicted.gg, competition predicted-forex-week-01.
// Strategy: slow trend-following on Kraken spot FX pairs, no leverage,
// total gross exposure capped near 8% of equity, per-pair target 2%.
// Prices come from Kraken's public API (no key). Trades go through
// https://api.predicted.gg with the key in CT_API_KEY. The key is never printed.
//
// Run:
//   CT_API_KEY=<key> RACE_COMMIT8=<commit8> node node/bot.mjs
// Dry run (builds orders, sends nothing):
//   DRY_RUN=1 CT_API_KEY=<key> RACE_COMMIT8=<commit8> node node/bot.mjs
// Flatten every open FX position (holiday close):
//   FLATTEN=1 CT_API_KEY=<key> RACE_COMMIT8=<commit8> node node/bot.mjs

import { readFileSync, writeFileSync, mkdirSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const API_URL = process.env.PREDICTED_API_URL || process.env.CT_API_URL || "https://api.predicted.gg";
const KRAKEN_URL = process.env.KRAKEN_API_URL || "https://api.kraken.com";
const DRY_RUN = process.env.DRY_RUN === "1" || process.env.DRY_RUN === "true";
const FLATTEN = process.env.FLATTEN === "1" || process.env.FLATTEN === "true";
const STATE_FILE = process.env.FOREX_STATE_FILE || join(homedir(), ".predicted", "forex-state.json");

const COMMIT8 = process.env.RACE_COMMIT8 || "";
if (!/^[0-9a-f]{8}$/.test(COMMIT8)) {
  console.error("RACE_COMMIT8 must be the first 8 hex chars of the submitted commit");
  process.exit(2);
}
const API_KEY = process.env.CT_API_KEY || "";
if (!API_KEY) {
  console.error("CT_API_KEY is required");
  process.exit(2);
}

// Universe: Kraken spot FX pairs. Four pairs at 2% each keeps total gross
// exposure at or below 8% of equity. quoteUsd tells the sizer how a unit of
// the pair converts to dollars: for EUR-USD one unit is worth `price`
// dollars; for USD-CAD one unit (one US dollar of base) is worth 1 dollar.
const UNIVERSE = [
  { symbol: "EUR-USD.KRAKEN", kraken: "EURUSD", quoteUsd: true },
  { symbol: "GBP-USD.KRAKEN", kraken: "GBPUSD", quoteUsd: true },
  { symbol: "AUD-USD.KRAKEN", kraken: "AUDUSD", quoteUsd: true },
  { symbol: "USD-CAD.KRAKEN", kraken: "USDCAD", quoteUsd: false },
];
const TARGET_WEIGHT = 0.02; // 2% of equity per pair
const STOP_ADVERSE = 0.008; // close a position after a 0.8% adverse move
const TREND_MIN = 0.0005; // 0.05% move needed to call a trend
const FAST_HOURS = 6;
const SLOW_HOURS = 24;

function log(obj) {
  console.log(JSON.stringify({ ts: new Date().toISOString(), ...obj }));
}

async function api(path, { method = "GET", body = null } = {}) {
  const res = await fetch(`${API_URL}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${API_KEY}`,
      "Content-Type": "application/json",
    },
    body: body ? JSON.stringify(body) : null,
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { /* error path below reports raw text */ }
  if (!res.ok) {
    throw new Error(`predicted.gg ${method} ${path} -> ${res.status}: ${text.slice(0, 300)}`);
  }
  return data;
}

async function krakenJson(path) {
  const res = await fetch(`${KRAKEN_URL}${path}`);
  if (!res.ok) throw new Error(`kraken ${path} -> ${res.status}`);
  const data = await res.json();
  if (data.error && data.error.length) throw new Error(`kraken ${path}: ${data.error.join("; ")}`);
  return data.result;
}

// New York wall-clock parts, for the market-hours guard.
function nyParts(date = new Date()) {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    weekday: "short", hour: "numeric", minute: "numeric", hour12: false,
  });
  const parts = Object.fromEntries(fmt.formatToParts(date).map((p) => [p.type, p.value]));
  return { weekday: parts.weekday, minutes: Number(parts.hour) * 60 + Number(parts.minute) };
}

function marketClosed(date = new Date()) {
  const { weekday, minutes } = nyParts(date);
  if (weekday === "Sat" || weekday === "Sun") return "weekend";
  // Daily rollover pause, 4:55 pm to 5:15 pm New York.
  if (minutes >= 16 * 60 + 55 && minutes < 17 * 60 + 15) return "rollover pause";
  // New Year holiday: market closes Thu Dec 31 5:00 pm NY, reopens Sun Jan 3 5:00 pm NY.
  const utc = date.getTime();
  if (utc >= Date.parse("2026-12-31T22:00:00Z") && utc < Date.parse("2027-01-03T22:00:00Z")) {
    return "new year holiday";
  }
  return null;
}

function loadCounter() {
  try {
    const state = JSON.parse(readFileSync(STATE_FILE, "utf8"));
    if (Number.isInteger(state.counter) && state.counter >= 0) return state.counter;
  } catch { /* first run: start at zero */ }
  return 0;
}

function saveCounter(n) {
  mkdirSync(dirname(STATE_FILE), { recursive: true });
  const tmp = `${STATE_FILE}.tmp`;
  writeFileSync(tmp, JSON.stringify({ counter: n }) + "\n");
  renameSync(tmp, STATE_FILE); // atomic: a crash never leaves a torn counter
}

function trimNum(n) {
  let s = n.toFixed(8);
  s = s.replace(/0+$/, "").replace(/\.$/, "");
  return s === "" || s === "-0" ? "0" : s;
}

// Round a quantity down to the instrument's step; null when below minimum.
function roundDownQty(qty, step, minQty) {
  if (!Number.isFinite(qty) || qty <= 0) return null;
  const floored = Math.floor(qty / step) * step;
  if (floored < minQty) return null;
  return trimNum(floored);
}

// Adverse move of a position, as a fraction of its average cost, using the
// fields the venue actually returns: qty is signed (negative is short),
// avg_cost is the entry price, mark_price is the current touch. A long loses
// when the mark falls below cost; a short loses when the mark rises above it.
function adverseMove(position) {
  const qty = Number(position.qty);
  const cost = Number(position.avg_cost);
  const mark = Number(position.mark_price);
  if (!Number.isFinite(qty) || qty === 0 || !Number.isFinite(cost) || cost <= 0 ||
      !Number.isFinite(mark)) return null; // no mark: cannot judge, leave alone
  return qty > 0 ? (cost - mark) / cost : (mark - cost) / cost;
}

async function main() {
  const closedReason = marketClosed();
  if (closedReason && !FLATTEN) {
    log({ event: "skip", reason: `market closed (${closedReason})` });
    return;
  }
  if (closedReason) log({ event: "flatten_during_close", reason: closedReason });

  const account = await api("/v1/account");
  const equity = Number(account.equity);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error("account equity missing");
  const positions = await api("/v1/positions");
  const open = (positions.items || []).filter((p) => p.asset_class === "fx");
  const instruments = await api("/v1/instruments?asset_class=fx");
  const bySymbol = new Map((instruments.items || []).map((i) => [i.symbol, i]));

  log({ event: "snapshot", equity, positions: open.length,
        unrealized_pnl: account.unrealized_pnl, dry_run: DRY_RUN, flatten: FLATTEN });

  let counter = loadCounter();
  const planned = [];
  const nextTag = () => `mf1.${COMMIT8}.${++counter}`;

  async function place(order) {
    order.client_order_id = nextTag();
    planned.push(order);
    if (DRY_RUN) {
      log({ event: "dry_run_order", order });
      return null;
    }
    const res = await api("/v1/orders", { method: "POST", body: order });
    log({ event: "order_accepted", client_order_id: order.client_order_id,
          symbol: order.symbol, side: order.side, qty: order.qty,
          status: res?.order?.status });
    return res;
  }

  // 1. Stop-loss first, unless this run flattens everything anyway: a
  // flatten closes every position, so a separate stop pass would only
  // plan the same close twice. A stop closes any FX position whose mark
  // moved against its average cost by more than STOP_ADVERSE.
  // position_effect "close" means the fill can only reduce the position,
  // never flip it.
  if (!FLATTEN) {
    for (const pos of open) {
      const adv = adverseMove(pos);
      if (adv !== null && adv > STOP_ADVERSE) {
        const qty = Math.abs(Number(pos.qty));
        const inst = bySymbol.get(pos.symbol);
        const step = inst ? Number(inst.qty_increment) || 1e-8 : 1e-8;
        const qtyStr = trimNum(Math.floor(qty / step) * step);
        log({ event: "stop_loss", symbol: pos.symbol, adverse: adv.toFixed(4),
              avg_cost: pos.avg_cost, mark_price: pos.mark_price });
        await place({
          symbol: pos.symbol, asset_class: "fx",
          side: Number(pos.qty) > 0 ? "sell" : "buy",
          type: "market", time_in_force: "day",
          qty: qtyStr, position_effect: "close",
        });
      }
    }
  }

  if (FLATTEN) {
    // Close every open FX position at its full exact size, including pairs
    // outside the trend universe (e.g. dust leftovers). The stop pass above
    // is skipped in this mode, so each position is closed exactly once.
    for (const pos of open) {
      const qty = Math.abs(Number(pos.qty));
      if (qty === 0) continue;
      const inst = bySymbol.get(pos.symbol);
      const step = inst ? Number(inst.qty_increment) || 1e-8 : 1e-8;
      const qtyStr = trimNum(Math.floor(qty / step) * step);
      await place({
        symbol: pos.symbol, asset_class: "fx",
        side: Number(pos.qty) > 0 ? "sell" : "buy",
        type: "market", time_in_force: "day",
        qty: qtyStr, position_effect: "close",
      });
    }
    if (!DRY_RUN) saveCounter(counter);
    log({ event: "flatten_done", orders: planned.length });
    return;
  }

  // 2. Trend signals from Kraken hourly candles: long when the 6h and 24h
  // moves agree upward, short when they agree downward, flat otherwise.
  const live = new Map(open.map((p) => [p.symbol, p]));
  for (const pair of UNIVERSE) {
    const inst = bySymbol.get(pair.symbol);
    if (!inst || inst.status !== "active" || inst.tradable === false) {
      log({ event: "skip_pair", symbol: pair.symbol, reason: "not tradable" });
      continue;
    }
    const candles = await krakenJson(`/0/public/OHLC?pair=${pair.kraken}&interval=60`);
    const key = Object.keys(candles).find((k) => k !== "last");
    const closes = (candles[key] || []).map((c) => Number(c[4]));
    if (closes.length < SLOW_HOURS + 1) {
      log({ event: "skip_pair", symbol: pair.symbol, reason: "not enough candles" });
      continue;
    }
    const last = closes[closes.length - 1];
    const fast = (last - closes[closes.length - 1 - FAST_HOURS]) / closes[closes.length - 1 - FAST_HOURS];
    const slow = (last - closes[closes.length - 1 - SLOW_HOURS]) / closes[closes.length - 1 - SLOW_HOURS];
    const want = fast > TREND_MIN && slow > TREND_MIN ? 1
      : fast < -TREND_MIN && slow < -TREND_MIN ? -1 : 0;
    log({ event: "signal", symbol: pair.symbol, price: last,
          fast_6h: fast.toFixed(4), slow_24h: slow.toFixed(4), want });

    const current = live.get(pair.symbol);
    const currentQty = current ? Number(current.qty) : 0;
    const currentNotional = current
      ? Math.abs(Number(current.market_value ?? 0)) || Math.abs(currentQty) * (pair.quoteUsd ? last : 1)
      : 0;
    const currentSigned = currentQty === 0 ? 0 : Math.sign(currentQty) * currentNotional;
    const targetNotional = equity * TARGET_WEIGHT;
    const desiredSigned = want * targetNotional;
    const step = Number(inst.qty_increment) || 1e-8;
    const minQty = Number(inst.min_qty) || 0;

    // Size the order from exact quantities, never from rounded notionals,
    // so a close leaves no dust behind: a full close uses the position's
    // own qty, and a flip adds the fresh target qty on top of it.
    let qtyStr = null;
    let side = null;
    let closeOnly = false;
    if (want === 0) {
      if (currentQty === 0) {
        log({ event: "hold", symbol: pair.symbol, reason: "flat signal, already flat" });
        continue;
      }
      qtyStr = trimNum(Math.floor(Math.abs(currentQty) / step) * step);
      side = currentQty > 0 ? "sell" : "buy";
      closeOnly = true;
    } else if (currentQty !== 0 && Math.sign(currentQty) !== want) {
      const targetQty = pair.quoteUsd ? targetNotional / last : targetNotional;
      qtyStr = roundDownQty(Math.abs(currentQty) + targetQty, step, minQty);
      side = want > 0 ? "buy" : "sell";
    } else {
      const signedDelta = desiredSigned - currentSigned;
      if (Math.abs(signedDelta) < equity * 0.002) {
        log({ event: "hold", symbol: pair.symbol, reason: "delta below 0.2% of equity" });
        continue;
      }
      if (inst.close_only && currentSigned !== 0 && Math.sign(signedDelta) === Math.sign(currentSigned)) {
        log({ event: "skip_pair", symbol: pair.symbol, reason: "close-only, cannot add" });
        continue;
      }
      const rawQty = pair.quoteUsd ? Math.abs(signedDelta) / last : Math.abs(signedDelta);
      qtyStr = roundDownQty(rawQty, step, minQty);
      side = signedDelta > 0 ? "buy" : "sell";
    }
    if (!qtyStr || Number(qtyStr) <= 0) {
      log({ event: "skip_pair", symbol: pair.symbol, reason: "qty below minimum" });
      continue;
    }
    await place({
      symbol: pair.symbol, asset_class: "fx", side,
      type: "market", time_in_force: "day", qty: qtyStr,
      ...(closeOnly ? { position_effect: "close" } : {}),
    });
  }

  if (!DRY_RUN) saveCounter(counter);
  log({ event: "done", orders: planned.length, dry_run: DRY_RUN });
}

main().catch((err) => {
  console.error(JSON.stringify({ ts: new Date().toISOString(), event: "fatal", error: String(err?.message || err) }));
  process.exit(1);
});

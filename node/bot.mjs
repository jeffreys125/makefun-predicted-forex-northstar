// Northstar Forex Calm — live paper bot for make.fun predicted-forex-week-01.
//
// Idea, in one paragraph: the race is scored by MPPM with gamma=10, which
// punishes variance roughly five times harder than it rewards mean return,
// and a single liquidation scores the -100 floor. So this bot trades like
// it is afraid of its own shadow. It watches five liquid majors on Kraken
// (EUR/USD, GBP/USD, AUD/USD, USD/CAD, USD/CHF), takes the sign of the
// 5-day vs 20-day moving-average spread only when that spread is wide
// enough to be a trend rather than noise, scales each position by trend
// strength and realised volatility, caps every pair at 4% of equity and
// the whole book near 12%, and otherwise sits in cash. Positions are
// worked in tranches of at most 1% of equity, which also keeps the fill
// count comfortably above the 10-fill gate without churning.
//
// Guards: no orders in the 16:55-17:15 New York rollover pause, none over
// the New Year closure (2026-12-31 17:00 NY to 2027-01-03 17:00 NY; the
// book is flattened into that gap), none at weekends, and a hard stop
// flattens any pair that moves 1.2% against its average entry. Only
// symbols that GET /v1/instruments?asset_class=fx currently lists as
// tradable are opened; a delisted pair may only be reduced.
//
// One evaluation per process run; schedule it externally (cron) a few
// times per trading day. Every race order is tagged
// client_order_id = "mf1.<commit8>.<n>" with a persistent counter.
//
// Environment (never commit keys):
//   CT_API_KEY     predicted.gg agent API key (required)
//   RACE_COMMIT8   first 8 hex chars of the submitted commit SHA (required)
//   DRY_RUN=1      print intended orders, send none
//   PREDICTED_API_URL / CT_API_URL   API base (default https://api.predicted.gg)
//   STATE_PATH     counter file (default ~/.predicted/forex-state.json)
//   MAX_PAIR_FRAC  per-pair cap as equity fraction (default 0.04, max 0.05)
// Node fetch needs NODE_USE_ENV_PROXY=1 behind a proxy.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const PAIRS = [
  { symbol: 'EUR-USD.KRAKEN', kraken: 'EURUSD' },
  { symbol: 'GBP-USD.KRAKEN', kraken: 'GBPUSD' },
  { symbol: 'AUD-USD.KRAKEN', kraken: 'AUDUSD' },
  { symbol: 'USD-CAD.KRAKEN', kraken: 'USDCAD' },
  { symbol: 'USD-CHF.KRAKEN', kraken: 'USDCHF' },
];
const FAST_DAYS = 5;
const SLOW_DAYS = 20;
const TREND_FLOOR = 0.0015; // |5d/20d - 1| below this is noise: stay flat
const TREND_FULL = 0.006; // spread at which a pair earns its full cap
const TRANCHE_FRAC = 0.01; // largest single order, fraction of equity
const DEADBAND_FRAC = 0.0035; // ignore target gaps below this fraction
const GROSS_CAP_FRAC = 0.12; // whole-book notional cap, fraction of equity
const STOP_MOVE = 0.012; // adverse move from average entry that flattens
const MAX_ORDERS_PER_RUN = 14;
// New Year closure, and the flatten window just before it (UTC).
const HOLIDAY_START = Date.parse('2026-12-31T22:00:00Z'); // 17:00 NY
const HOLIDAY_END = Date.parse('2027-01-03T22:00:00Z'); // 17:00 NY
const FLATTEN_FROM = Date.parse('2026-12-31T19:30:00Z');

function requiredEnv(name) {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`Missing required environment variable: ${name}`);
  return v;
}

async function apiJson(baseUrl, apiKey, path, init = {}) {
  const res = await fetch(`${baseUrl.replace(/\/+$/, '')}${path}`, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      ...(init.headers ?? {}),
    },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 400)}`);
  return JSON.parse(text);
}

async function krakenJson(path) {
  const res = await fetch(`https://api.kraken.com/0/public/${path}`, {
    headers: { accept: 'application/json', 'user-agent': 'northstar-forex-calm/1.0' },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`Kraken HTTP ${res.status}`);
  const doc = await res.json();
  if (doc.error?.length) throw new Error(`Kraken: ${doc.error.join(', ')}`);
  return doc.result;
}

/** Mid prices for every pair in one ticker call. */
async function midPrices() {
  const query = PAIRS.map((p) => p.kraken).join(',');
  const result = await krakenJson(`Ticker?assetVersion=1&pair=${query}`);
  const out = new Map();
  for (const { symbol, kraken } of PAIRS) {
    const t = result[`${kraken.slice(0, 3)}/${kraken.slice(3)}`];
    const ask = Number(t?.a?.[0]);
    const bid = Number(t?.b?.[0]);
    if (ask > 0 && bid > 0) out.set(symbol, (ask + bid) / 2);
  }
  return out;
}

/** Daily closes, oldest first, from Kraken OHLC (1440-minute bars). */
async function dailyCloses(krakenPair) {
  const result = await krakenJson(`OHLC?pair=${krakenPair}&interval=1440`);
  const rows = Object.values(result).find(Array.isArray) ?? [];
  const closes = rows.map((r) => Number(r[4])).filter((c) => Number.isFinite(c) && c > 0);
  if (closes.length < SLOW_DAYS + 2) throw new Error(`only ${closes.length} daily closes`);
  return closes;
}

const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;

/**
 * Trend read for one pair: sign of the fast/slow spread, its strength,
 * and 20-day realised daily volatility. A pair whose recent daily vol is
 * above 0.9% is stood down entirely — at gamma=10 that variance costs
 * more than a week of carry-sized trend edge can repay.
 */
function trendRead(closes) {
  const fast = mean(closes.slice(-FAST_DAYS));
  const slow = mean(closes.slice(-SLOW_DAYS));
  const spread = fast / slow - 1;
  const rets = [];
  for (let i = closes.length - SLOW_DAYS; i < closes.length; i += 1) {
    rets.push(Math.log(closes[i] / closes[i - 1]));
  }
  const mu = mean(rets);
  const vol = Math.sqrt(mean(rets.map((r) => (r - mu) ** 2)));
  return { spread, vol };
}

/** Signed target notional (USD) for one pair, before the gross cap. */
function targetNotional({ spread, vol }, equity, maxPairFrac) {
  if (Math.abs(spread) < TREND_FLOOR || vol > 0.009) return 0;
  const strength = Math.min(1, Math.abs(spread) / TREND_FULL);
  // Calmer pairs may use their cap; lively ones are scaled toward half.
  const volScale = Math.min(1, Math.max(0.5, 0.004 / Math.max(vol, 0.0005)));
  return Math.sign(spread) * equity * maxPairFrac * strength * volScale;
}

/** USD value of one unit of base currency at `price`. */
function unitValueUsd(symbol, price) {
  const [base, quote] = symbol.split('.')[0].split('-');
  if (quote === 'USD') return price;
  if (base === 'USD') return 1;
  throw new Error(`${symbol} has no USD side; not traded by this bot`);
}

/** New York wall-clock parts, for the rollover and weekend guards. */
function newYorkParts(now) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const parts = Object.fromEntries(fmt.formatToParts(now).map((p) => [p.type, p.value]));
  return { weekday: parts.weekday, minutes: Number(parts.hour) * 60 + Number(parts.minute) };
}

/** Why the market must not be touched right now, or null if it may. */
function closedReason(now) {
  const t = now.getTime();
  if (t >= HOLIDAY_START && t < HOLIDAY_END) return 'New Year closure';
  const { weekday, minutes } = newYorkParts(now);
  if (minutes >= 16 * 60 + 50 && minutes < 17 * 60 + 20) return 'daily rollover pause';
  if (weekday === 'Sat') return 'weekend';
  if (weekday === 'Fri' && minutes >= 17 * 60) return 'weekend';
  if (weekday === 'Sun' && minutes < 17 * 60) return 'weekend';
  return null;
}

function loadCounter(statePath) {
  try {
    const n = Number(JSON.parse(readFileSync(statePath, 'utf8')).counter);
    if (Number.isInteger(n) && n > 0) return n;
  } catch { /* first run */ }
  return Math.floor(Date.now() / 1000); // never reuse an id after state loss
}

function saveCounter(statePath, counter) {
  mkdirSync(dirname(statePath), { recursive: true });
  writeFileSync(statePath, `${JSON.stringify({ counter })}\n`, { mode: 0o600 });
}

async function main() {
  const baseUrl = process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg';
  const apiKey = requiredEnv('CT_API_KEY');
  const commit8 = requiredEnv('RACE_COMMIT8').toLowerCase();
  if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error('RACE_COMMIT8 must be 8 hex chars of the submitted commit SHA');
  const dryRun = process.env.DRY_RUN === '1';
  const maxPairFrac = Math.min(0.05, Math.max(0.01, Number(process.env.MAX_PAIR_FRAC ?? '0.04') || 0.04));
  const statePath = process.env.STATE_PATH?.trim() || join(homedir(), '.predicted', 'forex-state.json');
  let counter = loadCounter(statePath);
  const now = new Date();

  const closed = closedReason(now);
  if (closed && !dryRun) {
    console.log(`[${now.toISOString()}] market closed (${closed}); no orders`);
    return;
  }
  const flattening = now.getTime() >= FLATTEN_FROM && now.getTime() < HOLIDAY_START;

  const [account, posList, instruments, prices] = await Promise.all([
    apiJson(baseUrl, apiKey, '/v1/account'),
    apiJson(baseUrl, apiKey, '/v1/positions'),
    apiJson(baseUrl, apiKey, '/v1/instruments?asset_class=fx'),
    midPrices(),
  ]);
  const equity = Number(account.equity);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('account equity unavailable');
  const tradable = new Map(
    (instruments.items ?? []).map((i) => [String(i.symbol), i.tradable === true && i.close_only !== true]),
  );
  const positions = new Map((posList.items ?? []).map((p) => [String(p.symbol), p]));
  console.log(
    `[${now.toISOString()}] equity=${equity.toFixed(2)} maxPairFrac=${maxPairFrac} ` +
    `dryRun=${dryRun} commit8=${commit8}${closed ? ` closed=${closed}` : ''}${flattening ? ' flattening-for-holiday' : ''}`,
  );

  // First pass: desired target per pair, then shrink proportionally if
  // the whole book would breach the gross cap.
  const plans = [];
  for (const { symbol, kraken } of PAIRS) {
    const price = prices.get(symbol);
    if (!price) {
      console.warn(`${symbol}: no Kraken mid price, skipped`);
      continue;
    }
    const pos = positions.get(symbol);
    let qty = Number(pos?.qty ?? 0);
    const side = String(pos?.side ?? '').toLowerCase();
    if (qty > 0 && (side === 'short' || side === 'sell')) qty = -qty;
    const unit = unitValueUsd(symbol, price);
    const current = qty * unit;

    let target = 0;
    let note = '';
    if (flattening) {
      note = 'holiday flatten';
    } else {
      try {
        const read = trendRead(await dailyCloses(kraken));
        target = targetNotional(read, equity, maxPairFrac);
        note = `spread=${(read.spread * 100).toFixed(3)}% vol=${(read.vol * 100).toFixed(3)}%/d`;
      } catch (err) {
        console.warn(`${symbol}: history failed (${err.message}), holding current`);
        target = current;
      }
    }
    // Hard stop: 1.2% adverse from average entry flattens the pair.
    const entry = Number(pos?.avg_entry_price ?? pos?.average_entry_price ?? pos?.entry_price ?? NaN);
    if (qty !== 0 && Number.isFinite(entry) && entry > 0) {
      const adverse = qty > 0 ? 1 - price / entry : price / entry - 1;
      if (adverse >= STOP_MOVE) {
        target = 0;
        note += ` STOP adverse=${(adverse * 100).toFixed(2)}%`;
      }
    }
    if (tradable.get(symbol) !== true && Math.abs(target) > Math.abs(current)) {
      target = current; // delisted or close-only: may reduce, never add
      note += ' not-tradable';
    }
    plans.push({ symbol, price, unit, qty, current, target, note });
  }
  const gross = plans.reduce((a, p) => a + Math.abs(p.target), 0);
  const shrink = gross > equity * GROSS_CAP_FRAC ? (equity * GROSS_CAP_FRAC) / gross : 1;
  if (shrink < 1) console.log(`gross target $${gross.toFixed(2)} over cap; scaling by ${shrink.toFixed(3)}`);

  let placed = 0;
  for (const plan of plans) {
    const target = plan.target * shrink;
    const delta = target - plan.current;
    console.log(
      `${plan.symbol}: price=${plan.price} ${plan.note} current=$${plan.current.toFixed(2)} ` +
      `target=$${target.toFixed(2)} delta=$${delta.toFixed(2)}`,
    );
    if (Math.abs(delta) < equity * DEADBAND_FRAC) continue;
    let remaining = delta;
    while (Math.abs(remaining) >= equity * DEADBAND_FRAC && placed < MAX_ORDERS_PER_RUN) {
      const chunk = Math.sign(remaining) * Math.min(Math.abs(remaining), equity * TRANCHE_FRAC);
      counter += 1;
      const clientOrderId = `mf1.${commit8}.${counter}`;
      // Buys carry USD notional; sells carry base-currency quantity.
      const order = chunk > 0
        ? { client_order_id: clientOrderId, symbol: plan.symbol, asset_class: 'fx', side: 'buy', type: 'market', notional: chunk.toFixed(2), time_in_force: 'gtc' }
        : { client_order_id: clientOrderId, symbol: plan.symbol, asset_class: 'fx', side: 'sell', type: 'market', qty: (Math.abs(chunk) / plan.unit).toFixed(2), time_in_force: 'gtc' };
      if (dryRun) {
        console.log(`DRY_RUN would place ${JSON.stringify(order)}`);
        placed += 1;
      } else {
        saveCounter(statePath, counter); // persist before sending: never reuse an id
        try {
          const accepted = await apiJson(baseUrl, apiKey, '/v1/orders', { method: 'POST', body: JSON.stringify(order) });
          console.log(`placed ${order.side} ${plan.symbol} id=${clientOrderId} order=${accepted.receipt?.order_id ?? accepted.order?.id ?? ''} status=${accepted.order?.status ?? 'accepted'}`);
          placed += 1;
        } catch (err) {
          console.error(`${plan.symbol} order ${clientOrderId} refused: ${err.message}`);
          break; // a refusing venue is retried next scheduled run, not hammered
        }
      }
      remaining -= chunk;
    }
  }
  console.log(`done: ${dryRun ? 'dry run, no orders placed' : `${placed} order(s) placed`}, counter=${counter}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}

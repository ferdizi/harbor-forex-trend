// Harbor Forex Trend: a deliberately small live forex bot for predicted.gg.
//
// Scoring is annualized MPPM at gamma = 10, which punishes variance hard, so
// this bot trades like it is scared: each major pair gets a target of roughly
// 1.2-3.0% of equity, reached in tranches of at most ~1.1% of equity per
// cycle. Direction comes from an hourly EMA(12) vs EMA(48) spread seeded from
// Kraken's public candles (predicted.gg serves no quotes), with hysteresis so
// a near-zero spread does not flip the book back and forth. Guards: wide
// spreads block new risk, a -0.5% day flattens and halts entries, the daily
// 16:55-17:15 New York rollover pause is skipped, and the book is flattened
// ahead of the New Year weekend close and ahead of the final cut.
//
// Every race order is tagged mf1.<commit8>.<n> with n persisted in the state
// file, so a restart never reuses a client_order_id.
//
// Environment (never commit the key):
//   CT_API_KEY     predicted.gg API key for the bound agent
//   RACE_COMMIT8   first 8 hex chars of the submitted commit
//   STATE_FILE     path of the JSON state file (default ./bot-state.json)
//   POLL_SEC       seconds between cycles (default 60)
//   ONCE           "1" runs one cycle and exits

import { readFileSync, writeFileSync, renameSync } from 'node:fs';

const API = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const KEY = process.env.CT_API_KEY || '';
const COMMIT8 = (process.env.RACE_COMMIT8 || '').toLowerCase();
const STATE_FILE = process.env.STATE_FILE || './bot-state.json';
const POLL_SEC = Math.max(20, Number(process.env.POLL_SEC) || 60);
const PAIRS = ['EUR-USD.KRAKEN', 'GBP-USD.KRAKEN', 'AUD-USD.KRAKEN', 'USD-CAD.KRAKEN'];
const MAX_FRAC = 0.03;        // largest target per pair, as equity fraction
const MIN_FRAC = 0.012;       // smallest target when volatility is high
const TRANCHE_FRAC = 0.011;   // most one order moves a pair, equity fraction
const BAND_FRAC = 0.004;      // ignore drift smaller than this
const SPREAD_CAP = 0.0008;    // skip opening when spread/mid exceeds this
const DAY_LOSS = 0.005;       // flatten + halt entries after a -0.5% day
const EMA_FAST = 12;
const EMA_SLOW = 48;
const DEADBAND = 0.00008;     // EMA spread treated as "no fresh signal"

if (!KEY) throw new Error('CT_API_KEY is required');
if (!/^[0-9a-f]{8}$/.test(COMMIT8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');

function log(msg) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

function loadState() {
  try {
    return JSON.parse(readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return { seq: 0, dayKey: '', dayStartEquity: 0, haltedDay: '', direction: {} };
  }
}

function saveState(state) {
  const tmp = `${STATE_FILE}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n');
  renameSync(tmp, STATE_FILE);
}

async function api(path, init = {}) {
  const res = await fetch(API + path, {
    ...init,
    signal: AbortSignal.timeout(30000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${KEY}`,
      ...(init.headers || {}),
    },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

async function publicJson(url) {
  const res = await fetch(url, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
  return res.json();
}

// Kraken names a pair EURUSD in the query and EUR/USD in the ticker reply.
function krakenCode(symbol) {
  return symbol.split('.')[0].replace('-', '');
}

async function fetchQuotes() {
  const query = PAIRS.map(krakenCode).join(',');
  const doc = await publicJson(`https://api.kraken.com/0/public/Ticker?assetVersion=1&pair=${query}`);
  if (!doc.result) throw new Error(`Kraken ticker: ${(doc.error || []).join(', ')}`);
  const quotes = new Map();
  for (const symbol of PAIRS) {
    const [base, quote] = symbol.split('.')[0].split('-');
    const tick = doc.result[`${base}/${quote}`];
    const ask = Number(tick?.a?.[0]);
    const bid = Number(tick?.b?.[0]);
    if (ask > 0 && bid > 0 && ask >= bid) {
      quotes.set(symbol, { ask, bid, mid: (ask + bid) / 2 });
    }
  }
  return quotes;
}

async function fetchHourlyCloses(symbol) {
  const doc = await publicJson(
    `https://api.kraken.com/0/public/OHLC?pair=${krakenCode(symbol)}&interval=60`,
  );
  if (!doc.result) throw new Error(`Kraken OHLC: ${(doc.error || []).join(', ')}`);
  const key = Object.keys(doc.result).find((k) => k !== 'last');
  const rows = doc.result[key] || [];
  return rows.map((r) => Number(r[4])).filter((v) => v > 0);
}

function ema(values, period) {
  const alpha = 2 / (period + 1);
  let acc = values[0];
  for (let i = 1; i < values.length; i += 1) acc += alpha * (values[i] - acc);
  return acc;
}

function hourlyVol(closes) {
  const tail = closes.slice(-49);
  if (tail.length < 10) return 0.001;
  const rets = [];
  for (let i = 1; i < tail.length; i += 1) rets.push(Math.log(tail[i] / tail[i - 1]));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
  return Math.sqrt(variance) || 0.001;
}

// Signed direction and target fraction for one pair. Inside the deadband the
// previous direction is kept (hysteresis); a flat book still takes the sign
// of the spread at half size so the race book is never idle for long.
function signalFor(closes, mid, previousDirection) {
  const series = [...closes.slice(-160), mid];
  const fast = ema(series, EMA_FAST);
  const slow = ema(series, EMA_SLOW);
  const spread = (fast - slow) / slow;
  const vol = hourlyVol(series);
  let frac = Math.min(MAX_FRAC, Math.max(MIN_FRAC, MAX_FRAC * (0.0012 / Math.max(vol, 0.0004))));
  let direction;
  if (spread > DEADBAND) direction = 1;
  else if (spread < -DEADBAND) direction = -1;
  else if (previousDirection) direction = previousDirection;
  else {
    direction = spread >= 0 ? 1 : -1;
    frac *= 0.5;
  }
  return { direction, frac, spread, vol };
}

// US-dollar value of one unit of base currency.
function unitValueUsd(symbol, mid) {
  const [base, quote] = symbol.split('.')[0].split('-');
  if (quote === 'USD') return mid;
  if (base === 'USD') return 1;
  throw new Error(`${symbol} has no USD side`);
}

function nyParts(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(now);
  const get = (t) => parts.find((p) => p.type === t)?.value || '';
  return {
    weekday: get('weekday'),
    dayKey: `${get('year')}-${get('month')}-${get('day')}`,
    minutes: Number(get('hour')) * 60 + Number(get('minute')),
  };
}

// Market phase in New York time: 'trade', 'flatten' (close the book, no new
// risk), or 'closed' (send nothing).
function marketPhase(ny) {
  const { weekday, dayKey, minutes } = ny;
  const at = (h, m) => h * 60 + m;
  if (dayKey === '2026-12-31' && minutes >= at(16, 20) && minutes < at(16, 55)) return 'flatten';
  if (dayKey === '2027-01-04' && minutes >= at(16, 20) && minutes < at(16, 55)) return 'flatten';
  if (dayKey > '2026-12-31' && dayKey < '2027-01-03') return 'closed';
  if (dayKey === '2027-01-03' && minutes < at(17, 0)) return 'closed';
  if (weekday === 'Sat') return 'closed';
  if (weekday === 'Sun' && minutes < at(17, 0)) return 'closed';
  if (weekday === 'Fri' && minutes >= at(17, 0)) return 'closed';
  if (minutes >= at(16, 55) && minutes < at(17, 15)) return 'closed';
  return 'trade';
}

function roundQty(qty, increment) {
  const step = Number(increment) > 0 ? Number(increment) : 0.01;
  const rounded = Math.floor(qty / step + 1e-9) * step;
  const decimals = Math.min(8, Math.max(0, Math.ceil(-Math.log10(step))));
  return rounded.toFixed(decimals);
}

async function placeOrder(state, symbol, side, qtyText, why) {
  state.seq += 1;
  saveState(state);
  const clientOrderId = `mf1.${COMMIT8}.${state.seq}`;
  const body = {
    client_order_id: clientOrderId,
    symbol,
    asset_class: 'fx',
    side,
    type: 'market',
    qty: qtyText,
    time_in_force: 'gtc',
  };
  const accepted = await api('/v1/orders', { method: 'POST', body: JSON.stringify(body) });
  const status = accepted.order?.status || 'accepted';
  log(`${side} ${qtyText} ${symbol} (${why}) id=${clientOrderId} status=${status}`);
  return accepted;
}

async function cycle(state) {
  const ny = nyParts();
  const phase = marketPhase(ny);
  if (phase === 'closed') {
    log(`market closed (NY ${ny.dayKey} ${ny.weekday}), idle`);
    return;
  }

  const [account, posDoc, instDoc] = await Promise.all([
    api('/v1/account'),
    api('/v1/positions'),
    api('/v1/instruments?asset_class=fx').catch(() => ({ items: [] })),
  ]);
  const equity = Number(account.equity ?? account.balance ?? 0);
  if (!(equity > 0)) throw new Error('equity unavailable');
  const positions = new Map(
    (posDoc.items || []).map((p) => [String(p.symbol), Number(p.qty ?? 0)]),
  );
  const instruments = new Map(
    (instDoc.items || instDoc.instruments || []).map((i) => [String(i.symbol), i]),
  );

  if (state.dayKey !== ny.dayKey) {
    state.dayKey = ny.dayKey;
    state.dayStartEquity = equity;
    saveState(state);
    log(`new NY day ${ny.dayKey}, start equity ${equity.toFixed(2)}`);
  }
  const dayLossHit =
    state.dayStartEquity > 0 && equity <= state.dayStartEquity * (1 - DAY_LOSS);
  if (dayLossHit && state.haltedDay !== ny.dayKey) {
    state.haltedDay = ny.dayKey;
    saveState(state);
    log(`daily loss guard hit at equity ${equity.toFixed(2)}, flattening`);
  }
  const flattenOnly = phase === 'flatten' || state.haltedDay === ny.dayKey;

  const quotes = await fetchQuotes();
  for (const symbol of PAIRS) {
    const quote = quotes.get(symbol);
    if (!quote) {
      log(`${symbol} no quote, skipped`);
      continue;
    }
    const unit = unitValueUsd(symbol, quote.mid);
    const currentQty = positions.get(symbol) || 0;
    const currentNotional = currentQty * unit;

    let targetNotional = 0;
    let why = 'flatten';
    if (!flattenOnly) {
      const closes = await fetchHourlyCloses(symbol);
      const sig = signalFor(closes, quote.mid, state.direction[symbol] || 0);
      state.direction[symbol] = sig.direction;
      targetNotional = sig.direction * sig.frac * equity;
      why = `ema spread ${(sig.spread * 10000).toFixed(1)}bp vol ${(sig.vol * 10000).toFixed(1)}bp`;
      const spreadFrac = (quote.ask - quote.bid) / quote.mid;
      const opening = Math.abs(targetNotional) > Math.abs(currentNotional)
        || Math.sign(targetNotional) !== Math.sign(currentNotional);
      if (spreadFrac > SPREAD_CAP && opening && currentNotional !== 0) {
        log(`${symbol} spread ${(spreadFrac * 10000).toFixed(1)}bp too wide, hold`);
        continue;
      }
      if (instruments.size > 0 && !instruments.has(symbol)
          && Math.abs(targetNotional) > Math.abs(currentNotional)) {
        log(`${symbol} not listed now, no new risk`);
        continue;
      }
    }

    const delta = targetNotional - currentNotional;
    if (Math.abs(delta) < BAND_FRAC * equity && !flattenOnly) continue;
    if (flattenOnly && Math.abs(currentNotional) < 1) continue;
    const capped = Math.sign(delta) * Math.min(Math.abs(delta), TRANCHE_FRAC * equity);
    const inst = instruments.get(symbol) || {};
    const qtyText = roundQty(Math.abs(capped) / unit, inst.qty_increment);
    const minQty = Number(inst.min_qty ?? 0);
    if (!(Number(qtyText) > 0) || (minQty > 0 && Number(qtyText) < minQty)) {
      log(`${symbol} qty ${qtyText} below minimum, skipped`);
      continue;
    }
    try {
      await placeOrder(state, symbol, capped > 0 ? 'buy' : 'sell', qtyText, why);
    } catch (err) {
      log(`${symbol} order refused: ${err.message}`);
    }
  }
  saveState(state);
  const held = [...positions.entries()].filter(([, q]) => q !== 0)
    .map(([s, q]) => `${s}=${q}`).join(' ') || 'flat';
  log(`cycle done equity=${equity.toFixed(2)} phase=${phase} positions ${held}`);
}

async function main() {
  const state = loadState();
  log(`Harbor Forex Trend starting pairs=${PAIRS.join(',')} commit8=${COMMIT8} seq=${state.seq}`);
  for (;;) {
    try {
      await cycle(state);
    } catch (err) {
      log(`cycle error: ${err.message}`);
    }
    if (process.env.ONCE === '1') break;
    await new Promise((r) => setTimeout(r, POLL_SEC * 1000));
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});

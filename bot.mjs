// Citra Perp Momentum — live paper-trading bot for predicted-perps-week-01.
//
// Strategy (designed for MPPM gamma=10 over UTC daily splits, where variance
// is penalised roughly five times as hard as mean return is rewarded):
//   * Multi-horizon trend score per coin (6h / 24h / 72h log returns,
//     each normalised by realised volatility, squashed with tanh).
//   * Small funding tilt: crowded longs paying funding get trimmed,
//     shorts receiving funding get a small boost (and vice versa).
//   * Inverse-volatility sizing with hard caps: <=15% of equity per coin,
//     <=60% gross, <=40% net. One order never exceeds the venue's 25% cap.
//   * Daily-split risk lock: if the UTC day is down >0.35% gross is halved,
//     down >0.60% the book is flattened for the rest of the day; up >0.50%
//     half the book is taken off to protect the day's split.
//   * Deadline glide: exposure scales down in the last 2 hours and the book
//     is flat for the final 30 minutes, so the last split cannot blow up.
//   * Rebalance band: only trade when a target differs from the current
//     position by at least 0.8% of equity, which keeps turnover (and the
//     spread/fees paid) low while still producing regular fills.
//
// Trend/price data comes from Kraken's public hourly candles and funding
// (best-effort, never blocking) from Hyperliquid; predicted.gg serves no quotes. Orders go to predicted.gg paper markets only; no real money.
// Every race order is tagged mf1.<commit8>.<n>.
//
// Env: CT_API_KEY (required), RACE_COMMIT8 (required),
//      PREDICTED_API_URL/CT_API_URL, STATE_FILE, ONCE=1 for a single tick,
//      POLL_INTERVAL_SEC (default 600), DRY_RUN=1 to print without ordering.

import { readFileSync, writeFileSync, existsSync } from 'node:fs';

const SYMBOLS = [
  'BTC-PERP.HYPERLIQUID',
  'ETH-PERP.HYPERLIQUID',
  'SOL-PERP.HYPERLIQUID',
  'HYPE-PERP.HYPERLIQUID',
  'NEAR-PERP.HYPERLIQUID',
  'XRP-PERP.HYPERLIQUID',
  'ZEC-PERP.HYPERLIQUID',
];
const RACE_END = Date.parse('2027-01-02T23:48:00Z');
const MAX_PER_COIN = 0.15;
const MAX_GROSS = 0.60;
const MAX_NET = 0.40;
const BAND = 0.008; // rebalance band, fraction of equity
const QTY_DECIMALS = { BTC: 5, ETH: 4, SOL: 2, HYPE: 2, NEAR: 1, XRP: 0, ZEC: 2 };

const baseUrl = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const apiKey = process.env.CT_API_KEY;
const commit8 = (process.env.RACE_COMMIT8 || '').toLowerCase();
const stateFile = process.env.STATE_FILE || new URL('./bot-state.json', import.meta.url).pathname;
const dryRun = process.env.DRY_RUN === '1';
if (!apiKey && !dryRun) throw new Error('CT_API_KEY required');
if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');

async function api(path, init = {}) {
  const res = await fetch(baseUrl + path, {
    ...init,
    signal: AbortSignal.timeout(90_000),
    headers: { accept: 'application/json', 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

async function hyperliquid(body) {
  const res = await fetch('https://api.hyperliquid.xyz/info', {
    method: 'POST',
    signal: AbortSignal.timeout(90_000),
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`hyperliquid HTTP ${res.status}`);
  return res.json();
}

function loadState() {
  try {
    return JSON.parse(readFileSync(stateFile, 'utf8'));
  } catch {
    return { seq: Math.floor(Date.now() / 1000), day: null, dayStartEquity: null, lockedDay: null };
  }
}
function saveState(s) {
  writeFileSync(stateFile, JSON.stringify(s, null, 2));
}

const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
const stdev = (xs) => {
  const m = mean(xs);
  return Math.sqrt(mean(xs.map((x) => (x - m) ** 2)));
};

const KRAKEN_PAIR = { BTC: 'XBTUSD', ETH: 'ETHUSD', SOL: 'SOLUSD', HYPE: 'HYPEUSD', NEAR: 'NEARUSD', XRP: 'XRPUSD', ZEC: 'ZECUSD' };

async function coinSignal(coin, funding) {
  // Hourly spot candles from Kraken's public API as the trend/price source;
  // the perpetuals track spot closely at these horizons.
  const res = await fetch(`https://api.kraken.com/0/public/OHLC?pair=${KRAKEN_PAIR[coin]}&interval=60`, {
    signal: AbortSignal.timeout(30_000),
    headers: { accept: 'application/json' },
  });
  if (!res.ok) throw new Error(`kraken HTTP ${res.status}`);
  const doc = await res.json();
  const series = Object.values(doc.result ?? {}).find((v) => Array.isArray(v));
  const closes = (series ?? []).map((c) => Number(c[4])).filter((x) => x > 0);
  if (closes.length < 80) return null;
  const px = closes[closes.length - 1];
  const logRet = (h) => Math.log(px / closes[closes.length - 1 - h]);
  const hourly = [];
  for (let i = closes.length - 72; i < closes.length; i++) hourly.push(Math.log(closes[i] / closes[i - 1]));
  const volH = Math.max(stdev(hourly), 0.0008);
  // Trend score: each horizon return in units of its own expected move.
  const z =
    0.45 * (logRet(6) / (volH * Math.sqrt(6))) +
    0.35 * (logRet(24) / (volH * Math.sqrt(24))) +
    0.2 * (logRet(72) / (volH * Math.sqrt(72)));
  let score = Math.tanh(z * 0.9);
  // Funding tilt: funding is per hour; ~0.01%/h is already crowded.
  score -= Math.max(-0.25, Math.min(0.25, funding * 1200));
  const dailyVol = volH * Math.sqrt(24);
  return { px, score, dailyVol };
}

async function tick() {
  const state = loadState();
  const [account, posList, meta] = await Promise.all([
    api('/v1/account'),
    api('/v1/positions'),
    // Funding is a small tilt only: never let a slow venue block the tick.
    Promise.race([
      hyperliquid({ type: 'metaAndAssetCtxs' }).catch(() => null),
      new Promise((r) => setTimeout(() => r(null), 12_000)),
    ]),
  ]);
  const equity = Number(account.equity);
  if (!(equity > 0)) throw new Error('equity unavailable');
  const fundingByCoin = {};
  if (meta) {
    meta[0].universe.forEach((u, i) => {
      fundingByCoin[u.name] = Number(meta[1][i]?.funding ?? 0);
    });
  }
  const positions = new Map(
    (posList.items ?? []).map((p) => [String(p.symbol), { qty: Number(p.qty), qtyText: String(p.qty) }]),
  );

  // Daily-split risk lock bookkeeping (UTC calendar day).
  const today = new Date().toISOString().slice(0, 10);
  if (state.day !== today) {
    state.day = today;
    state.dayStartEquity = equity;
    state.lockedDay = null;
  }
  const dayRet = equity / state.dayStartEquity - 1;
  let riskScale = 1;
  if (state.lockedDay === today || dayRet < -0.006) {
    state.lockedDay = today;
    riskScale = 0;
  } else if (dayRet < -0.0035) riskScale = 0.5;
  else if (dayRet > 0.005) riskScale = 0.5;

  // Deadline glide.
  const msLeft = RACE_END - Date.now();
  if (msLeft < 30 * 60_000) riskScale = 0;
  else if (msLeft < 2 * 3600_000) riskScale *= msLeft / (2 * 3600_000);

  // Raw targets from signal x inverse vol.
  const targets = new Map();
  const signals = await Promise.all(
    SYMBOLS.map(async (symbol) => {
      const coin = symbol.split('-')[0];
      try {
        return [symbol, await coinSignal(coin, fundingByCoin[coin] ?? 0)];
      } catch (err) {
        console.error(`  ${coin} signal failed: ${err.message}`);
        return [symbol, null];
      }
    }),
  );
  for (const [symbol, sig] of signals) {
    if (!sig) continue;
    const volWeight = Math.min(1.6, Math.max(0.5, 0.02 / sig.dailyVol));
    let w = sig.score * 0.16 * volWeight;
    w = Math.max(-MAX_PER_COIN, Math.min(MAX_PER_COIN, w));
    targets.set(symbol, { weight: w, px: sig.px, score: sig.score });
  }
  // Gross and net caps.
  let gross = [...targets.values()].reduce((a, t) => a + Math.abs(t.weight), 0);
  let net = [...targets.values()].reduce((a, t) => a + t.weight, 0);
  let scale = riskScale;
  if (gross > MAX_GROSS) scale *= MAX_GROSS / gross;
  if (Math.abs(net * scale) > MAX_NET) scale *= MAX_NET / Math.abs(net * scale);
  gross *= scale;
  net *= scale;
  console.log(
    `[${new Date().toISOString()}] equity=${equity.toFixed(2)} dayRet=${(dayRet * 100).toFixed(3)}% ` +
      `riskScale=${riskScale.toFixed(2)} targetGross=${(gross * 100).toFixed(1)}% targetNet=${(net * 100).toFixed(1)}%`,
  );

  for (const [symbol, t] of targets) {
    const coin = symbol.split('-')[0];
    const pos = positions.get(symbol) ?? { qty: 0, qtyText: '0' };
    const currentNotional = pos.qty * t.px;
    const targetNotional = t.weight * scale * equity;
    const delta = targetNotional - currentNotional;
    console.log(
      `  ${coin} score=${t.score.toFixed(2)} cur=$${currentNotional.toFixed(0)} tgt=$${targetNotional.toFixed(0)}`,
    );
    if (Math.abs(delta) < BAND * equity) continue;

    state.seq += 1;
    const clientOrderId = `mf1.${commit8}.${state.seq}`;
    let order;
    const opening = Math.sign(delta) === Math.sign(targetNotional) && Math.abs(targetNotional) > Math.abs(currentNotional);
    if (opening || pos.qty === 0) {
      order = {
        client_order_id: clientOrderId,
        symbol,
        asset_class: 'crypto',
        side: delta > 0 ? 'buy' : 'sell',
        type: 'market',
        notional: Math.min(Math.abs(delta), 0.24 * equity).toFixed(2),
        time_in_force: 'gtc',
      };
    } else {
      // Reducing or closing: send quantity (exact held qty on a full close).
      const fullClose = Math.abs(targetNotional) < 0.001 * equity || Math.sign(targetNotional) !== Math.sign(currentNotional);
      const dec = QTY_DECIMALS[coin] ?? 4;
      const qty = fullClose
        ? String(Math.abs(pos.qty))
        : (Math.floor((Math.abs(delta) / t.px) * 10 ** dec) / 10 ** dec).toFixed(dec);
      if (!(Number(qty) > 0)) continue;
      order = {
        client_order_id: clientOrderId,
        symbol,
        asset_class: 'crypto',
        side: delta > 0 ? 'buy' : 'sell',
        type: 'market',
        qty,
        time_in_force: 'gtc',
      };
    }
    if (dryRun) {
      console.log(`  DRY ${JSON.stringify(order)}`);
      continue;
    }
    try {
      const accepted = await api('/v1/orders', { method: 'POST', body: JSON.stringify(order) });
      console.log(
        `  ${order.side} ${symbol} ${order.notional ? '$' + order.notional : order.qty} ` +
          `id=${clientOrderId} status=${accepted.order?.status} filled=${accepted.order?.filled_qty ?? '?'}`,
      );
    } catch (err) {
      console.error(`  ${symbol} order refused: ${err.message}`);
    }
    saveState(state);
  }
  saveState(state);
}

const pollSec = Math.max(60, Number(process.env.POLL_INTERVAL_SEC) || 600);
for (;;) {
  try {
    await tick();
  } catch (err) {
    console.error(`[${new Date().toISOString()}] tick error: ${err.message}`);
  }
  if (process.env.ONCE === '1') break;
  await new Promise((r) => setTimeout(r, pollSec * 1000));
}

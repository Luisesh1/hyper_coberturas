#!/usr/bin/env node
/**
 * Prueba historica de `range_exit_v1`: que regla de reentrada pierde menos.
 *
 *   node src/scripts/range-exit-backtest.js <velas.csv> [--every-days 5] [--days 20]
 *     [--lp 1000] [--half-width 10.16] [--equity 125] [--only variante,variante]
 *
 * `velas.csv` son lineas `openTimeMs,close` de 1 minuto (las de
 * data.binance.vision, columnas 1 y 5). No toca la base ni Hyperliquid.
 *
 * Llama a la MISMA `decideRangeExitV1` que opera, no a una copia. Lo que simula
 * aparte es lo que la rodea: margen aislado 10x, liquidacion, compuerta de
 * riesgo, recarga y coste de cada orden.
 *
 * Lo que NO modela, y hay que tener presente al leerlo:
 *   - Comisiones del LP y funding: las comisiones son identicas en todas las
 *     variantes (dependen del precio, no del short), asi que no cambian el orden,
 *     pero el neto que se imprime es SIN ellas.
 *   - Mechas dentro del minuto, llenados parciales y rechazos del exchange.
 *   - Que el usuario recentre: el LP se queda en su rango toda la ventana.
 */
const fs = require('node:fs');
const { decideRangeExitV1, markRiskReduction } = require('../services/range-exit-policy.service');
const { marginMethods } = require('../services/protected-pool-delta-neutral/margin');

const LEVERAGE = 10;
const MAINTENANCE = 0.02;         // ETH: apalancamiento maximo 25x -> 1/(2*25)
const COST_RATE = 0.00045;        // comision + slippage medidos en pp40 (3.39 / ~7.600)
const RISK_PAUSE_PCT = 5;         // los umbrales vigentes en produccion
const TOP_UP_PCT = 7;
const TOP_UP_COOLDOWN_MS = 15 * 60_000;
const MIN_ORDER_USD = 11;

const VARIANTS = {
  hoy: { reentryRule: 'balanced', oldAnchor: true, oldTopUp: true },
  'fix+balanced': { reentryRule: 'balanced' },
  'fix+delta': { reentryRule: 'delta' },
  'fix+staged10': { reentryRule: 'staged', stagedStepPct: 0.10 },
  'fix+staged25': { reentryRule: 'staged', stagedStepPct: 0.25 },
  'fix+staged50': { reentryRule: 'staged', stagedStepPct: 0.50 },
};

function buildLp(price, valueUsd, halfWidthPct) {
  const lower = price * (1 - halfWidthPct / 100);
  const upper = price * (1 + halfWidthPct / 100);
  const [sl, su] = [Math.sqrt(lower), Math.sqrt(upper)];
  const clampSqrt = (p) => Math.sqrt(Math.min(Math.max(p, lower), upper));
  const unit = (p) => { const s = clampSqrt(p); return (1 / s - 1 / su) * p + (s - sl); };
  const L = valueUsd / unit(price);
  return {
    lower,
    upper,
    value: (p) => L * unit(p),
    delta: (p) => L * (1 / clampSqrt(p) - 1 / su),
    balanced: (L * (unit(upper) - unit(lower))) / (upper - lower),
  };
}

/** Un LP y su short desde `from` hasta `to` (indices). */
function runEpisode(times, prices, from, to, variant, opts) {
  const open = prices[from];
  const lp = buildLp(open, opts.lpUsd, opts.halfWidthPct);
  const v0 = lp.value(open);
  let state = {};
  let qty = 0; let entry = open; let slot = 0; let free = opts.equityUsd;
  let cost = 0; let orders = 0; let riskCuts = 0; let liquidations = 0;
  let lastTopUpAt = -Infinity; let peak = 0; let maxDrop = 0; let nakedMinutes = 0;
  let dwellUntil = 0;

  const equity = (p) => free + slot + qty * (entry - p);
  // Cada orden liquida contra el precio y rearma el slot con el 120% del margen
  // si la cuenta alcanza, que es lo que hace `_ensureIsolatedMarginBuffer`.
  const resize = (target, p, now) => {
    const total = equity(p);
    const affordable = Math.max(0, total / ((p / LEVERAGE) * 1.1));
    const next = target > qty ? Math.max(qty, Math.min(target, affordable)) : target;
    if (Math.abs(next - qty) < 1e-9) return false;
    if (Math.abs(next - qty) * p < MIN_ORDER_USD && next > 1e-9) return false;
    const fee = Math.abs(next - qty) * p * COST_RATE;
    cost += fee; orders += 1;
    qty = next; entry = p;
    slot = Math.min(total - fee, (qty * p / LEVERAGE) * 1.2);
    free = total - fee - slot;
    dwellUntil = now + 60_000;
    return true;
  };

  for (let i = from; i < to; i += 1) {
    const p = prices[i]; const now = times[i];
    const delta = lp.delta(p);
    let distance = null;
    if (qty > 0) {
      distance = (((slot + entry * qty) / (qty * (1 + MAINTENANCE))) / p - 1) * 100;
      if (distance <= 0) { // liquidado: se pierde el slot
        liquidations += 1; slot = 0; qty = 0; entry = p; distance = null;
      }
    }

    // La politica decide primero y la compuerta manda despues, como en el motor.
    const d = decideRangeExitV1({
      deltaQty: delta,
      actualQty: qty,
      currentPrice: p,
      rangeLowerPrice: lp.lower,
      rangeUpperPrice: lp.upper,
      state,
      now,
      balancedQty: lp.balanced,
      minOrderNotionalUsd: MIN_ORDER_USD,
      reentryRule: variant.reentryRule,
      stagedStepPct: variant.stagedStepPct,
    });
    state = d.nextState;

    let gated = false;
    if (distance != null && distance <= TOP_UP_PCT) {
      gated = true;
      if (distance > RISK_PAUSE_PCT && now - lastTopUpAt >= TOP_UP_COOLDOWN_MS) {
        const desiredUsd = Math.max(1, 0.1 * qty * p);
        const amount = variant.oldTopUp
          ? (free >= desiredUsd ? desiredUsd : 0)
          : marginMethods._resolveTopUpAmount({
            desiredUsd, minFloorUsd: 1, notionalUsd: qty * p,
            withdrawableUsd: free, distanceToLiqPct: distance, thresholdPct: TOP_UP_PCT,
          }).amountUsd;
        if (amount > 0) { free -= amount; slot += amount; lastTopUpAt = now; gated = false; }
      }
    }

    if (gated) {
      if (qty - delta > 1e-8 && resize(delta, p, now)) {
        riskCuts += 1;
        state = variant.oldAnchor
          ? { ...state, committedTargetQty: delta }
          : markRiskReduction(state, { targetQty: delta, priceUsd: p, now });
      }
    } else if (d.decision === 'rebalance' && now >= dwellUntil) {
      resize(d.targetQty, p, now);
    }

    if ((delta - qty) * p > 0.15 * opts.lpUsd) nakedMinutes += 1;
    const net = equity(p) - opts.equityUsd + lp.value(p) - v0;
    if (net > peak) peak = net;
    if (peak - net > maxDrop) maxDrop = peak - net;
  }
  const last = prices[to - 1];
  return {
    start: times[from],
    net: equity(last) - opts.equityUsd + lp.value(last) - v0,
    lpOnly: lp.value(last) - v0,
    move: last / open - 1,
    cost, orders, riskCuts, liquidations, maxDrop,
    nakedHours: nakedMinutes / 60,
  };
}

function loadCandles(file) {
  const rows = fs.readFileSync(file, 'utf8').trim().split('\n');
  const times = new Float64Array(rows.length); const prices = new Float64Array(rows.length);
  rows.forEach((row, i) => {
    const [t, c] = row.split(',');
    // Binance paso a microsegundos en 2025.
    times[i] = Number(t) > 1e14 ? Number(t) / 1000 : Number(t);
    prices[i] = Number(c);
  });
  return { times, prices };
}

const mean = (xs) => xs.reduce((a, b) => a + b, 0) / (xs.length || 1);
const quantile = (xs, q) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(q * xs.length))];

function summarize(rows) {
  const net = rows.map((r) => r.net);
  return {
    n: rows.length,
    media: mean(net), mediana: quantile(net, 0.5), p05: quantile(net, 0.05), peor: Math.min(...net),
    caidaMedia: mean(rows.map((r) => r.maxDrop)),
    ordenes: mean(rows.map((r) => r.orders)), coste: mean(rows.map((r) => r.cost)),
    recortes: rows.reduce((a, r) => a + r.riskCuts, 0),
    liquidaciones: rows.reduce((a, r) => a + r.liquidations, 0),
    horasDescubierto: mean(rows.map((r) => r.nakedHours)),
  };
}

function main(argv) {
  const file = argv[0];
  if (!file || file.startsWith('--')) {
    console.error('uso: node src/scripts/range-exit-backtest.js <velas.csv> [--every-days 5] [--days 20] [--lp 1000] [--half-width 10.16] [--equity 125] [--only a,b] [--json]');
    process.exit(1);
  }
  const arg = (name, fallback) => { const i = argv.indexOf(`--${name}`); return i < 0 ? fallback : argv[i + 1]; };
  const opts = {
    lpUsd: Number(arg('lp', 1000)),
    halfWidthPct: Number(arg('half-width', 10.16)),
    equityUsd: Number(arg('equity', 125)),
  };
  const step = Math.round(Number(arg('every-days', 5)) * 1440);
  const length = Math.round(Number(arg('days', 20)) * 1440);
  const names = String(arg('only', Object.keys(VARIANTS).join(','))).split(',');
  const { times, prices } = loadCandles(file);

  const out = {};
  for (const name of names) {
    if (!VARIANTS[name]) throw new Error(`variante desconocida: ${name}`);
    out[name] = [];
    for (let from = 0; from + length <= prices.length; from += step) {
      out[name].push(runEpisode(times, prices, from, from + length, VARIANTS[name], opts));
    }
  }
  if (argv.includes('--json')) { console.log(JSON.stringify(out)); return; }
  for (const name of names) {
    const s = summarize(out[name]);
    console.log(name.padEnd(14), Object.entries(s).map(([k, v]) => `${k} ${Number.isInteger(v) ? v : v.toFixed(2)}`).join(' · '));
  }
}

if (require.main === module) main(process.argv.slice(2));

module.exports = { VARIANTS, buildLp, runEpisode, summarize };

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { runBacktest } = require('./helpers/strategy-engine');
const { buildBacktestMetrics } = require('../src/services/strategy-engine.core');
const { ENGINE_VERSION } = require('../src/strategy-runner/engine-version');
const { createRunnerClient } = require('../src/strategy-runner/client');
const {
  STRATEGY_SOURCE: SQZMOM_EMA55_SOURCE,
  getDefaultParams: getSqzmomEma55Params,
} = require('../src/scripts/seed-sqzmom-ema55-strategy');

// Regenerar el fixture (solo con un motor cuyo resultado se da por bueno):
//   UPDATE_GOLDEN=1 node --test test/strategy-engine.golden.test.js
const FIXTURE_PATH = path.join(__dirname, 'fixtures', `strategy-engine-golden.${ENGINE_VERSION}.json`);
// El del motor `legacy-1`. No se regenera: prueba que lo demás no ha cambiado.
const LEGACY_FIXTURE_PATH = path.join(__dirname, 'fixtures', 'strategy-engine-golden.json');
const UPDATE_GOLDEN = process.env.UPDATE_GOLDEN === '1';

function buildCandles(count) {
  const start = Date.UTC(2024, 0, 1, 0, 0, 0);
  let seed = 12345;
  const noise = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return (seed / 4294967296) - 0.5;
  };
  return Array.from({ length: count }, (_, i) => {
    const close = 100 + (10 * Math.sin(i / 17)) + (4 * Math.sin(i / 5)) + (i * 0.01) + noise();
    const open = close - (noise() * 1.5);
    return {
      time: start + (i * 60_000),
      closeTime: start + ((i + 1) * 60_000),
      open,
      high: Math.max(open, close) + Math.abs(noise()) + 0.2,
      low: Math.min(open, close) - Math.abs(noise()) - 0.2,
      close,
      volume: 100 + i,
    };
  });
}

const EMA_SOURCE = `module.exports.evaluate = async function evaluate(ctx) {
  const candles = ctx.market.candles({ limit: 60 });
  const fast = ctx.indicators.ema(candles, { period: 9 });
  const slow = ctx.indicators.ema(candles, { period: 21 });
  const n = candles.length - 1;
  if (n < 22 || fast[n] == null || slow[n] == null || fast[n - 1] == null || slow[n - 1] == null) return signal.hold();
  if (fast[n - 1] <= slow[n - 1] && fast[n] > slow[n]) return signal.long();
  if (fast[n - 1] >= slow[n - 1] && fast[n] < slow[n]) return signal.short();
  return signal.hold();
};`;

const PARTIAL_SOURCE = `module.exports.evaluate = async function evaluate(ctx) {
  const position = ctx.account.position();
  const candles = ctx.market.candles({ limit: 5 });
  const last = ctx.market.currentCandle();
  const count = ctx.market.candles().length;
  if (position || count % 37 !== 0) return signal.hold();
  const long = Math.floor(count / 37) % 2 === 1;
  const meta = {
    partialTarget: last.close * (long ? 1.006 : 0.994),
    partialPercent: 40,
    breakEvenAfterPartial: true,
  };
  return long ? signal.long({ meta }) : signal.short({ meta });
};`;

const CUSTOM_SOURCE = `module.exports.evaluate = async function evaluate(ctx) {
  const candles = ctx.market.candles({ limit: 30 });
  const mean = ctx.indicators.custom('mean5', candles, { period: 5 });
  const n = candles.length - 1;
  if (n < 6 || mean[n] == null) return signal.hold();
  if (candles[n].close > mean[n] * 1.004) return signal.long();
  if (candles[n].close < mean[n] * 0.996) return signal.short();
  return signal.hold();
};`;

const MEAN5_INDICATOR = {
  slug: 'mean5',
  scriptSource: `module.exports.compute = function compute(input, params) {
    const period = Number(params.period) || 5;
    return input.map((c, i) => {
      if (i < period - 1) return null;
      let sum = 0;
      for (let j = i - period + 1; j <= i; j += 1) sum += input[j].close;
      return sum / period;
    });
  };`,
};

function buildCases() {
  const candles = buildCandles(1000);
  const base = (params = {}) => ({ market: { candles }, account: { position: null }, params });
  return {
    ema_9_21: {
      source: EMA_SOURCE,
      baseContext: base(),
      customIndicators: [],
      sizingMode: 'usd',
      sizeUsd: 100,
      leverage: 1,
      feeBps: 5,
      slippageBps: 2,
    },
    sqzmom_ema55: {
      source: SQZMOM_EMA55_SOURCE,
      baseContext: base(getSqzmomEma55Params()),
      customIndicators: [],
      sizingMode: 'usd',
      sizeUsd: 100,
      leverage: 2,
      feeBps: 5,
      slippageBps: 2,
    },
    partial_target_sl_tp: {
      source: PARTIAL_SOURCE,
      baseContext: base(),
      customIndicators: [],
      sizingMode: 'usd',
      sizeUsd: 200,
      leverage: 3,
      stopLossPct: 1.5,
      takeProfitPct: 2,
      feeBps: 5,
      slippageBps: 2,
    },
    custom_indicator: {
      source: CUSTOM_SOURCE,
      baseContext: base(),
      customIndicators: [MEAN5_INDICATOR],
      sizingMode: 'pct_equity',
      pctEquity: 20,
      leverage: 1,
      feeBps: 5,
      slippageBps: 2,
    },
  };
}

const sha256Of = (result) => crypto.createHash('sha256').update(JSON.stringify(result)).digest('hex');

const MINUTE = 60_000;
const PARTIAL_PERCENT = { partial_target_sl_tp: 40, sqzmom_ema55: 50 };
const roundTo = (value, digits) => Number(value.toFixed(digits));

/** Las filas de `legacy-1`: una por salida, aunque fueran de la misma posición. */
function exitRows({ trades }, partialPercent) {
  let equity = 0;
  return trades.flatMap(({ fills, positionId: _id, riskHistory: _risk, funding, ...trade }) => {
    assert.equal(funding, 0);
    return (fills ?? [trade]).map((fill) => {
      const isWhole = !fills;
      const isPartial = fill.reason === 'partial_atr';
      const exitTime = isWhole ? trade.exitTime : fill.time;
      const sizeUsd = isWhole ? trade.sizeUsd : roundTo(fill.qty * trade.entryPrice, 4);
      equity += fill.pnl;
      return {
        ...trade,
        exitPrice: isWhole ? trade.exitPrice : fill.price,
        exitTime,
        closedAt: exitTime,
        qty: fill.qty,
        sizeUsd,
        marginUsed: isWhole ? trade.marginUsed : roundTo(sizeUsd / trade.leverage, 4),
        reason: fill.reason,
        fees: fill.fees,
        slippage: fill.slippage,
        barsHeld: ((exitTime - trade.entryTime) / MINUTE) + 1,
        pnl: fill.pnl,
        equity: roundTo(equity, 4),
        equityAfter: roundTo(equity, 4),
        meta: isPartial ? { kind: 'partial', partialPercent } : trade.meta,
      };
    });
  });
}

/** El resultado contado como lo hacía `legacy-1`. */
function asLegacyResult({ funding: _funding, assumptions: { gapMode: _gap, ...assumptions }, ...result }, { candles, partialPercent }) {
  const trades = exitRows(result, partialPercent);
  return {
    ...result,
    metrics: buildBacktestMetrics(trades, result.equitySeries, result.drawdownSeries, candles.length),
    candles,
    trades,
    positionSegments: trades.map(({ side, entryTime, exitTime, entryPrice, exitPrice, pnl, reason }) => ({
      side, entryTime, exitTime, entryPrice, exitPrice, pnl, reason,
    })),
    assumptions,
  };
}

function summarize(result) {
  const { metrics } = result;
  return {
    trades: result.trades.length,
    signals: result.signals.length,
    netPnl: metrics.netPnl,
    maxDrawdown: metrics.maxDrawdown,
  };
}

const cases = buildCases();

if (UPDATE_GOLDEN) {
  test('regenera el fixture golden del motor', async () => {
    const fixture = {};
    for (const [name, payload] of Object.entries(cases)) {
      const result = await runBacktest(payload);
      fixture[name] = { sha256: sha256Of(result), summary: summarize(result) };
    }
    fs.mkdirSync(path.dirname(FIXTURE_PATH), { recursive: true });
    fs.writeFileSync(FIXTURE_PATH, `${JSON.stringify(fixture, null, 2)}\n`);
  });
} else {
  const fixture = JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8'));
  const legacyFixture = JSON.parse(fs.readFileSync(LEGACY_FIXTURE_PATH, 'utf8'));
  for (const [name, payload] of Object.entries(cases)) {
    // Sin precio de apertura no hay huecos: lo único que cambia entre los dos motores.
    test(`golden: ${name}, sin huecos y contando por salidas, da lo mismo que legacy-1`, async () => {
      const { candles } = payload.baseContext.market;
      const withoutOpen = candles.map((candle) => ({ ...candle, open: null }));
      const result = await runBacktest({ ...payload, baseContext: { ...payload.baseContext, market: { candles: withoutOpen } } });
      const legacy = asLegacyResult(result, { candles, partialPercent: PARTIAL_PERCENT[name] });
      assert.deepEqual(summarize(legacy), legacyFixture[name].summary);
      assert.equal(sha256Of(legacy), legacyFixture[name].sha256);
    });

    test(`golden: ${name} reproduce el resultado del motor`, async () => {
      const result = await runBacktest(payload);
      assert.deepEqual(summarize(result), fixture[name].summary);
      assert.equal(sha256Of(result), fixture[name].sha256);
    });

    test(`golden: ${name} da lo mismo con el motor y la estrategia en sus procesos`, async () => {
      const { runJob } = createRunnerClient({ mode: 'embedded' });
      const result = await runJob({ type: 'backtest', lane: 'batch', timeoutMs: 120_000, payload });
      assert.equal(sha256Of(result), fixture[name].sha256);
    });
  }

  test('5000 velas con EMA 9/21 terminan en menos de 20 s', async () => {
    const candles = buildCandles(5000);
    const startedAt = Date.now();
    await runBacktest({
      ...cases.ema_9_21,
      baseContext: { market: { candles }, account: { position: null }, params: {} },
    });
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed < 20_000, `tardo ${elapsed} ms`);
  });
}

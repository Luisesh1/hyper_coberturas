const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { runBacktest } = require('./helpers/strategy-engine');
const { createRunnerClient } = require('../src/strategy-runner/client');
const {
  STRATEGY_SOURCE: SQZMOM_EMA55_SOURCE,
  getDefaultParams: getSqzmomEma55Params,
} = require('../src/scripts/seed-sqzmom-ema55-strategy');

// Regenerar el fixture (solo con un motor cuyo resultado se da por bueno):
//   UPDATE_GOLDEN=1 node --test test/strategy-engine.golden.test.js
const FIXTURE_PATH = path.join(__dirname, 'fixtures', 'strategy-engine-golden.json');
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

// Campos que el motor anadio despues de guardar los hashes (Task 5): se comparan
// sin ellos para que el resto del resultado siga siendo byte a byte el mismo.
const FIELDS_ADDED_AFTER_GOLDEN = ['positionId', 'riskHistory'];

function withoutNewFields(result) {
  return {
    ...result,
    trades: result.trades.map((trade) => {
      const rest = { ...trade };
      for (const field of FIELDS_ADDED_AFTER_GOLDEN) delete rest[field];
      return rest;
    }),
  };
}

function sha256Of(result) {
  return crypto.createHash('sha256').update(JSON.stringify(withoutNewFields(result))).digest('hex');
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
  for (const [name, payload] of Object.entries(cases)) {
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

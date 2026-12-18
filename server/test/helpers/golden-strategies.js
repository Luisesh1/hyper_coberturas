/**
 * Las estrategias del golden (strategy-engine.golden.test.js), también en la prueba
 * de paridad. Cambiarlas cambia el fixture del golden.
 */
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

module.exports = {
  CUSTOM_SOURCE, EMA_SOURCE, MEAN5_INDICATOR, PARTIAL_SOURCE,
};

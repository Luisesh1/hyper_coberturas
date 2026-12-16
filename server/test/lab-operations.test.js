const test = require('node:test');
const assert = require('node:assert/strict');

const { runBacktest } = require('../src/services/strategy-engine.core');
const { operationsFromBacktest } = require('../src/services/lab/operations');
const { resultSchemas } = require('../src/strategy-runner/schemas');
const { assertSafeResult } = require('../src/strategy-runner/run-job');

const START = Date.UTC(2024, 0, 1);
const MINUTE = 60_000;

function candle(i, open, high, low, close) {
  return {
    time: START + (i * MINUTE),
    closeTime: START + ((i + 1) * MINUTE),
    open, high, low, close, volume: 10, trades: 0,
  };
}

/** Vela plana alrededor de `price`, con mecha opcional. */
const flat = (i, price, high = price, low = price) => candle(i, price, high, low, price);

// Abre un largo en la vela 2 con parcial en 102; el resto de velas lo decide el test.
const LONG_WITH_PARTIAL = `module.exports.evaluate = async function evaluate(ctx) {
  const position = ctx.account.position();
  const count = ctx.market.candles().length;
  if (position || count !== 3) return signal.hold();
  return signal.long({ meta: { partialTarget: 102, partialPercent: 40, breakEvenAfterPartial: true } });
};`;

const LONG_PLAIN = `module.exports.evaluate = async function evaluate(ctx) {
  const position = ctx.account.position();
  if (position || ctx.market.candles().length !== 3) return signal.hold();
  return signal.long();
};`;

const run = (source, candles, extra = {}) => runBacktest({
  source,
  baseContext: { market: { candles }, account: { position: null }, params: {} },
  customIndicators: [],
  sizingMode: 'usd',
  sizeUsd: 1000,
  leverage: 1,
  feeBps: 5,
  slippageBps: 0,
  ...extra,
});

const sum = (items, key) => items.reduce((total, item) => total + item[key], 0);

test('una entrada con parcial y cierre produce una operacion con 2 salidas y pnl igual a su suma', async () => {
  // Entra en 100 (vela 2), la vela 3 toca 102 (parcial) y la 4 cae al break-even.
  const candles = [flat(0, 100), flat(1, 100), flat(2, 100), flat(3, 101, 103, 100.5), flat(4, 100, 100.5, 99)];
  const result = await run(LONG_WITH_PARTIAL, candles);
  assert.deepEqual(result.trades.map((trade) => trade.reason), ['partial_atr', 'stop_loss']);

  const operations = operationsFromBacktest(result);
  assert.equal(operations.length, 1);
  const [operation] = operations;
  assert.equal(operation.side, 'long');
  assert.equal(operation.status, 'closed');
  assert.equal(operation.exits.length, 2);
  assert.deepEqual(operation.exits.map((exit) => exit.reason), ['partial_atr', 'stop_loss']);
  assert.equal(operation.entry.price, 100);
  assert.equal(operation.entry.time, candles[2].closeTime);

  assert.equal(operation.pnl, Number(sum(operation.exits, 'pnl').toFixed(4)));
  // Reconcilia con el pnl del propio motor.
  assert.equal(operation.pnl, Number(sum(result.trades, 'pnl').toFixed(4)));
  assert.equal(operation.pnl, result.metrics.netPnl);
  assert.equal(operation.fees, Number(sum(result.trades, 'fees').toFixed(6)));
  assert.equal(operation.qty, Number(sum(result.trades, 'qty').toFixed(8)));
  assert.equal(operation.funding, 0);
  assert.ok(operation.exits.every((exit) => exit.qty > 0));
});

test('tras el parcial con break-even el stop tiene 2 tramos y el segundo vale el precio de entrada', async () => {
  const candles = [flat(0, 100), flat(1, 100), flat(2, 100), flat(3, 101, 103, 100.5), flat(4, 100, 100.5, 99)];
  const result = await run(LONG_WITH_PARTIAL, candles, { stopLossPct: 5, takeProfitPct: 10 });
  const [operation] = operationsFromBacktest(result);

  assert.equal(operation.stop.length, 2);
  assert.equal(operation.stop[0].price, 95);
  assert.equal(operation.stop[1].price, operation.entry.price);
  assert.equal(operation.stop[0].to, operation.stop[1].from);
  assert.equal(operation.stop[0].from, operation.entry.time);
  assert.equal(operation.stop[1].to, operation.exits[1].time);
  // El take profit no cambia: un solo tramo hasta el cierre.
  assert.equal(operation.takeProfit.length, 1);
  assert.equal(operation.takeProfit[0].price, 110);
  assert.equal(operation.takeProfit[0].to, operation.exits[1].time);
});

test('end_of_range conserva su motivo', async () => {
  const candles = [flat(0, 100), flat(1, 100), flat(2, 100), flat(3, 100.5, 101, 100), flat(4, 100.5, 101, 100.2)];
  const result = await run(LONG_PLAIN, candles);
  const [operation] = operationsFromBacktest(result);
  assert.equal(operation.exits.length, 1);
  assert.equal(operation.exits[0].reason, 'end_of_range');
  assert.equal(operation.status, 'closed');
  assert.equal(operation.pnl, operation.exits[0].pnl);
});

test('sin stop ni take profit las listas van vacias, no con precios nulos', async () => {
  const candles = [flat(0, 100), flat(1, 100), flat(2, 100), flat(3, 101), flat(4, 101)];
  const result = await run(LONG_PLAIN, candles);
  assert.deepEqual(result.trades[0].riskHistory, []);
  const [operation] = operationsFromBacktest(result);
  assert.deepEqual(operation.stop, []);
  assert.deepEqual(operation.takeProfit, []);
});

test('riskHistory no crece con las velas: solo cuando cambia el stop o el take profit', async () => {
  const candles = [flat(0, 100), flat(1, 100), flat(2, 100)];
  for (let i = 3; i < 400; i += 1) candles.push(flat(i, 100.2, 100.4, 100));
  const result = await run(LONG_PLAIN, candles, { stopLossPct: 5, takeProfitPct: 10 });
  assert.equal(result.trades.length, 1);
  assert.equal(result.trades[0].riskHistory.length, 1);
  assert.deepEqual(Object.keys(result.trades[0].riskHistory[0]), ['from', 'to', 'stopPrice', 'takeProfitPrice']);
});

test('cada posicion tiene su positionId y sus salidas lo comparten', async () => {
  const candles = [flat(0, 100), flat(1, 100), flat(2, 100), flat(3, 101, 103, 100.5), flat(4, 100, 100.5, 99)];
  const result = await run(LONG_WITH_PARTIAL, candles);
  assert.equal(result.trades[0].positionId, result.trades[1].positionId);
  assert.equal(typeof result.trades[0].positionId, 'string');
});

test('resultados guardados sin los campos nuevos no hacen fallar operationsFromBacktest', () => {
  const legacy = {
    trades: [
      { side: 'long', entryPrice: 100, exitPrice: 102, entryTime: 1, exitTime: 2, qty: 4, pnl: 7, fees: 0.5, reason: 'partial_atr' },
      { side: 'long', entryPrice: 100, exitPrice: 99, entryTime: 1, exitTime: 3, qty: 6, pnl: -7, fees: 0.5, reason: 'stop_loss' },
      { side: 'short', entryPrice: 50, exitPrice: 49, entryTime: 5, exitTime: 6, qty: 1, pnl: 1, fees: 0.1, reason: 'signal_close' },
    ],
  };
  const operations = operationsFromBacktest(legacy);
  assert.equal(operations.length, 2);
  assert.equal(operations[0].exits.length, 2);
  assert.equal(operations[0].pnl, 0);
  assert.deepEqual(operations[0].stop, []);
  assert.deepEqual(operations[0].takeProfit, []);
  assert.deepEqual(operationsFromBacktest({}), []);
  assert.deepEqual(operationsFromBacktest(null), []);
});

test('un backtest real con parcial y riesgo pasa la validacion estricta del runner', async () => {
  const candles = [flat(0, 100), flat(1, 100), flat(2, 100), flat(3, 101, 103, 100.5), flat(4, 100, 100.5, 99)];
  const result = await run(LONG_WITH_PARTIAL, candles, { stopLossPct: 5, takeProfitPct: 10 });
  assert.ok(result.trades.every((trade) => trade.positionId && trade.riskHistory.length > 0));

  const wire = JSON.parse(JSON.stringify(result));
  const parsed = resultSchemas.backtest.safeParse(wire);
  assert.equal(parsed.success, true, parsed.success ? '' : JSON.stringify(parsed.error.issues[0]));
  assertSafeResult(Buffer.from(JSON.stringify(wire)), 'backtest');

  // Los campos nuevos siguen acotados.
  const hostile = JSON.parse(JSON.stringify(result));
  hostile.trades[0].riskHistory = Array.from({ length: 10_000 }, () => hostile.trades[0].riskHistory[0]);
  assert.equal(resultSchemas.backtest.safeParse(hostile).success, false);
  const unknown = JSON.parse(JSON.stringify(result));
  unknown.trades[0].riskHistory[0].extra = 1;
  assert.equal(resultSchemas.backtest.safeParse(unknown).success, false);
  const longId = JSON.parse(JSON.stringify(result));
  longId.trades[0].positionId = 'x'.repeat(5_000);
  assert.equal(resultSchemas.backtest.safeParse(longId).success, false);
});

const test = require('node:test');
const assert = require('node:assert/strict');

const { runBacktest } = require('./helpers/strategy-engine');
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

const SHORT_PLAIN = `module.exports.evaluate = async function evaluate(ctx) {
  if (ctx.account.position() || ctx.market.candles().length !== 3) return signal.hold();
  return signal.short();
};`;

const SHORT_WITH_PARTIAL = `module.exports.evaluate = async function evaluate(ctx) {
  const position = ctx.account.position();
  if (position || ctx.market.candles().length !== 3) return signal.hold();
  return signal.short({ meta: { partialTarget: 98, partialPercent: 40, breakEvenAfterPartial: true } });
};`;

const REVERSE = `module.exports.evaluate = async function evaluate(ctx) {
  const count = ctx.market.candles().length;
  if (count === 3) return signal.long();
  if (count === 5) return signal.short();
  return signal.hold();
};`;

// Entra en la vela 3 y de nuevo en la 4 si ya no hay posicion (tras el stop de la vela 4).
const REENTER = `module.exports.evaluate = async function evaluate(ctx) {
  const position = ctx.account.position();
  const count = ctx.market.candles().length;
  if (position || count < 3 || count > 4) return signal.hold();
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
  assert.equal(result.metrics.trades, 1);
  assert.equal(result.trades.length, 1);
  assert.deepEqual(result.trades[0].fills.map((fill) => fill.reason), ['partial_atr', 'stop_loss']);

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

test('cada posicion es una operacion del motor, con su positionId', async () => {
  const candles = [flat(0, 100), flat(1, 100), flat(2, 100), flat(3, 101, 103, 100.5), flat(4, 100, 100.5, 99)];
  const result = await run(LONG_WITH_PARTIAL, candles);
  assert.deepEqual(result.trades.map((trade) => trade.positionId), ['pos-1']);
});

test('resultados guardados sin los campos nuevos no hacen fallar operationsFromBacktest', () => {
  const legacy = {
    trades: [
      { side: 'long', entryPrice: 100, exitPrice: 102, entryTime: 1, exitTime: 2, qty: 4, pnl: 7.25, fees: 0.5, reason: 'partial_atr' },
      { side: 'long', entryPrice: 100, exitPrice: 99, entryTime: 1, exitTime: 3, qty: 6, pnl: -3.5, fees: 0.25, reason: 'stop_loss' },
      { side: 'short', entryPrice: 50, exitPrice: 49, entryTime: 5, exitTime: 6, qty: 1, pnl: 1, fees: 0.1, reason: 'signal_close' },
    ],
  };
  const operations = operationsFromBacktest(legacy);
  assert.equal(operations.length, 2);
  assert.equal(operations[0].exits.length, 2);
  assert.equal(operations[0].pnl, 3.75);
  assert.equal(operations[0].fees, 0.75);
  assert.equal(operations[0].qty, 10);
  assert.deepEqual(operations[0].stop, []);
  assert.deepEqual(operations[0].takeProfit, []);
  assert.deepEqual(operationsFromBacktest({}), []);
  assert.deepEqual(operationsFromBacktest(null), []);
});

test('trades antiguos sin hora o precio de entrada no se funden en un grupo comun', () => {
  const operations = operationsFromBacktest({
    trades: [
      { side: 'long', exitTime: 2, exitPrice: 1, qty: 1, pnl: 1 },
      { side: 'long', exitTime: 3, exitPrice: 1, qty: 1, pnl: 2 },
      { side: 'long', entryTime: 1, exitTime: 3, exitPrice: 1, qty: 1, pnl: 4 },
    ],
  });
  assert.equal(operations.length, 3);
  assert.deepEqual(operations.map((operation) => operation.pnl), [1, 2, 4]);
});

test('los ids son unicos aunque un positionId guardado coincida con un id derivado', () => {
  const operations = operationsFromBacktest({
    trades: [
      { side: 'long', entryPrice: 100, entryTime: 1, exitTime: 2, exitPrice: 101, qty: 1, pnl: 1 },
      { positionId: 'legacy:long|1|100', side: 'long', entryPrice: 100, entryTime: 1, exitTime: 2, exitPrice: 101, qty: 1, pnl: 2 },
      { positionId: 'pos-1', side: 'short', entryPrice: 100, entryTime: 5, exitTime: 6, exitPrice: 99, qty: 1, pnl: 3 },
    ],
  });
  assert.equal(operations.length, 3);
  assert.equal(new Set(operations.map((operation) => operation.id)).size, 3);
  assert.equal(operations[2].id, 'pos-1');
});

test('un parcial con break-even tocado en la misma vela conserva el tramo de ancho cero (largo)', async () => {
  // Vela 3: toca 102 (parcial) y cae a 99 (stop en break-even) en la misma vela.
  const candles = [flat(0, 100), flat(1, 100), flat(2, 100), flat(3, 101, 103, 99), flat(4, 100)];
  const result = await run(LONG_WITH_PARTIAL, candles, { stopLossPct: 5 });
  const [operation] = operationsFromBacktest(result);
  assert.deepEqual(operation.exits.map((exit) => exit.reason), ['partial_atr', 'stop_loss']);
  const closeTime = candles[3].closeTime;
  assert.deepEqual(operation.stop, [
    { from: candles[2].closeTime, to: closeTime, price: 95 },
    { from: closeTime, to: closeTime, price: 100 },
  ]);
  assert.equal(operation.exits[1].time, closeTime);
  assert.equal(operation.exits[1].price, 100);
});

test('un parcial con break-even tocado en la misma vela conserva el tramo de ancho cero (corto)', async () => {
  const source = SHORT_WITH_PARTIAL;
  const candles = [flat(0, 100), flat(1, 100), flat(2, 100), flat(3, 99, 101, 97), flat(4, 100)];
  const result = await run(source, candles, { stopLossPct: 5 });
  const [operation] = operationsFromBacktest(result);
  assert.equal(operation.side, 'short');
  assert.deepEqual(operation.exits.map((exit) => exit.reason), ['partial_atr', 'stop_loss']);
  const closeTime = candles[3].closeTime;
  assert.deepEqual(operation.stop, [
    { from: candles[2].closeTime, to: closeTime, price: 105 },
    { from: closeTime, to: closeTime, price: 100 },
  ]);
  assert.equal(operation.exits[1].price, 100);
  assert.equal(operation.pnl, Number(sum(operation.exits, 'pnl').toFixed(4)));
});

test('una posicion corta con parcial reconcilia y su stop va por encima de la entrada', async () => {
  const candles = [flat(0, 100), flat(1, 100), flat(2, 100), flat(3, 99, 99.5, 97.5), flat(4, 98, 98.5, 97), flat(5, 98)];
  const result = await run(SHORT_WITH_PARTIAL, candles, { stopLossPct: 5, takeProfitPct: 10 });
  const [operation] = operationsFromBacktest(result);
  assert.equal(operation.side, 'short');
  assert.equal(operation.stop[0].price, 105);
  assert.equal(operation.stop[1].price, 100);
  assert.equal(operation.takeProfit.length, 1);
  assert.equal(operation.takeProfit[0].price, 90);
  assert.equal(operation.exits.length, 2);
  assert.equal(operation.exits[1].reason, 'end_of_range');
  assert.equal(operation.pnl, Number(sum(result.trades, 'pnl').toFixed(4)));
  assert.equal(operation.pnl, result.metrics.netPnl);
});

test('solo take profit: el stop va vacio y el take profit tiene un tramo', async () => {
  const candles = [flat(0, 100), flat(1, 100), flat(2, 100), flat(3, 100), flat(4, 100)];
  const result = await run(LONG_PLAIN, candles, { takeProfitPct: 4 });
  const [operation] = operationsFromBacktest(result);
  assert.deepEqual(operation.stop, []);
  assert.deepEqual(operation.takeProfit, [{ from: candles[2].closeTime, to: candles[4].closeTime, price: 104 }]);
});

test('una inversion produce dos operaciones con ids distintos y la segunda entra al cierre de la primera', async () => {
  const candles = [flat(0, 100), flat(1, 100), flat(2, 100), flat(3, 101), flat(4, 102), flat(5, 103)];
  const result = await run(REVERSE, candles);
  const operations = operationsFromBacktest(result);
  assert.equal(operations.length, 2);
  assert.deepEqual(operations.map((operation) => operation.side), ['long', 'short']);
  assert.deepEqual(operations.map((operation) => operation.exits[0].reason), ['signal_reverse', 'end_of_range']);
  assert.equal(operations[0].exits[0].time, operations[1].entry.time);
  assert.equal(new Set(operations.map((operation) => operation.id)).size, 2);
  assert.equal(Number(sum(operations, 'pnl').toFixed(4)), result.metrics.netPnl);
});

test('dos posiciones en la misma vela (cierre por stop y nueva entrada) son operaciones distintas', async () => {
  // Largo en la vela 2, el stop salta en la 3 y la estrategia vuelve a entrar en esa misma vela.
  const candles = [flat(0, 100), flat(1, 100), flat(2, 100), flat(3, 100, 100, 90), flat(4, 100)];
  const result = await run(REENTER, candles, { stopLossPct: 5 });
  const operations = operationsFromBacktest(result);
  assert.equal(operations.length, 2);
  assert.equal(operations[0].exits[0].reason, 'stop_loss');
  assert.equal(operations[0].exits[0].time, operations[1].entry.time);
  assert.notEqual(operations[0].id, operations[1].id);
  assert.equal(operations[1].exits[0].reason, 'end_of_range');
  assert.equal(operations[1].stop[0].from, candles[3].closeTime);
});

test('el esquema de riskHistory exige tiempos finitos ordenados, precios finitos o nulos y un maximo de tramos', async () => {
  const candles = [flat(0, 100), flat(1, 100), flat(2, 100), flat(3, 101, 103, 100.5), flat(4, 100, 100.5, 99)];
  const result = await run(LONG_WITH_PARTIAL, candles, { stopLossPct: 5, takeProfitPct: 10 });
  const forge = (change) => {
    const copy = JSON.parse(JSON.stringify(result));
    change(copy.trades[0].riskHistory, copy.trades[0]);
    return resultSchemas.backtest.safeParse(copy).success;
  };
  assert.equal(forge(() => {}), true);
  assert.equal(forge((history) => { history[0].from = null; }), false);
  assert.equal(forge((history) => { history[0].to = null; }), false);
  assert.equal(forge((history) => { delete history[0].from; }), false);
  assert.equal(forge((history) => { history[0].to = history[0].from - 1; }), false);
  assert.equal(forge((history) => { history[0].stopPrice = -1; }), true);
  assert.equal(forge((history) => { history[0].takeProfitPrice = -0.5; }), true);
  assert.equal(forge((history) => { history[0].stopPrice = 'x'; }), false);
  assert.equal(forge((history) => { history[0].takeProfitPrice = '5'; }), false);
  assert.equal(forge((history) => { history[0].stopPrice = Infinity; }), false);
  assert.equal(forge((history) => { history[0].takeProfitPrice = NaN; }), false);
  assert.equal(forge((history) => { history[0].from = Infinity; }), false);
  assert.equal(forge((history) => { history[0].stopPrice = null; }), true);
  assert.equal(forge((history, trade) => { trade.riskHistory = Array.from({ length: 1_000 }, () => history[0]); }), true);
  assert.equal(forge((history, trade) => { trade.riskHistory = Array.from({ length: 1_001 }, () => history[0]); }), false);
  // Un tramo de ancho cero es valido.
  assert.equal(forge((history) => { history[0].to = history[0].from; }), true);
});

test('un take profit corto del 150% y un stop largo del 150% dan precios negativos validos', async () => {
  const candles = [flat(0, 100), flat(1, 100), flat(2, 100), flat(3, 100), flat(4, 100)];
  const short = await run(SHORT_PLAIN, candles, { takeProfitPct: 150 });
  const long = await run(LONG_PLAIN, candles, { stopLossPct: 150 });
  assert.equal(short.trades[0].riskHistory[0].takeProfitPrice, -50);
  assert.equal(long.trades[0].riskHistory[0].stopPrice, -50);
  for (const result of [short, long]) {
    const parsed = resultSchemas.backtest.safeParse(JSON.parse(JSON.stringify(result)));
    assert.equal(parsed.success, true, parsed.success ? '' : JSON.stringify(parsed.error.issues[0]));
  }
  assert.equal(operationsFromBacktest(short)[0].takeProfit[0].price, -50);
  assert.deepEqual(operationsFromBacktest(short)[0].stop, []);
  assert.equal(operationsFromBacktest(long)[0].stop[0].price, -50);
  assert.deepEqual(operationsFromBacktest(long)[0].takeProfit, []);
});

test('un backtest real con parcial y riesgo pasa la validacion estricta del runner', async () => {
  const candles = [flat(0, 100), flat(1, 100), flat(2, 100), flat(3, 101, 103, 100.5), flat(4, 100, 100.5, 99)];
  const result = await run(LONG_WITH_PARTIAL, candles, { stopLossPct: 5, takeProfitPct: 10 });
  assert.ok(result.trades.every((trade) => trade.positionId && trade.riskHistory.length > 0));

  const wire = JSON.parse(JSON.stringify(result));
  const parsed = resultSchemas.backtest.safeParse(wire);
  assert.equal(parsed.success, true, parsed.success ? '' : JSON.stringify(parsed.error.issues[0]));
  await assertSafeResult(Buffer.from(JSON.stringify(wire)), 'backtest');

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

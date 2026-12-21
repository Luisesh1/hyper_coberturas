const test = require('node:test');
const assert = require('node:assert/strict');

const {
  MAX_FILLS, MAX_RISK_SEGMENTS, MAX_SNAPSHOT_BYTES, SNAPSHOT_VERSION, createSimulator,
} = require('../src/strategy-runner/simulator');
const { normalizeSizing } = require('../src/strategy-runner/contract/reducer');
const { operationsFromBacktest } = require('../src/services/lab/operations');
const { runBacktest } = require('./helpers/strategy-engine');

const HOUR = 3_600_000;
const bar = (i, open, high = open, low = open, close = open) => ({
  time: i * HOUR, closeTime: ((i + 1) * HOUR) - 1, open, high, low, close, volume: 1,
});

function simulator({ contract = 'v2', costs, ...sizing } = {}) {
  return createSimulator({
    sizing: normalizeSizing({
      contract, sizingMode: 'usd', sizeUsd: 1_000, equity: 1_000, ...(contract === 'v2' && { szDecimals: 4, minOrderUsd: 10 }), ...sizing,
    }),
    costs,
  });
}

/** Abre a 100 en la vela 0 y devuelve lo que pasa en la vela 1. */
function afterOpen(side, next, { intent, rates, ...options } = {}) {
  const sim = simulator(options);
  const first = bar(0, 100);
  sim.onCandle(first);
  const { actions, rejected } = sim.reduce([{ kind: 'open', side, reason: 'x', ...intent }], first);
  assert.deepEqual(rejected, []);
  sim.apply(actions, first);
  const trades = sim.onCandle(next, rates);
  return { sim, trades };
}
const exits = (trades) => trades.map(({ reason, exitPrice }) => [reason, exitPrice]);

test('una vela que abre más allá del stop lo ejecuta a la apertura, no al precio del stop', () => {
  for (const contract of ['v2', 'legacy']) {
    const options = { contract, stopLossPct: 5, takeProfitPct: 5 };
    assert.deepEqual(exits(afterOpen('long', bar(1, 90, 99, 85, 98), options).trades), [['stop_loss', 90]]);
    assert.deepEqual(exits(afterOpen('short', bar(1, 112, 113, 101, 102), options).trades), [['stop_loss', 112]]);
    // Sin hueco, al precio del stop.
    assert.deepEqual(exits(afterOpen('long', bar(1, 99, 99, 85, 98), options).trades), [['stop_loss', 95]]);
    assert.deepEqual(exits(afterOpen('short', bar(1, 101, 113, 101, 102), options).trades), [['stop_loss', 105]]);
    // Justo en el nivel es lo mismo.
    assert.deepEqual(exits(afterOpen('long', bar(1, 95, 99, 85, 98), options).trades), [['stop_loss', 95]]);
  }
});

test('el take profit se ejecuta a la apertura cuando es mejor, aunque luego la vela toque el stop', () => {
  for (const contract of ['v2', 'legacy']) {
    const options = { contract, stopLossPct: 5, takeProfitPct: 5 };
    assert.deepEqual(exits(afterOpen('long', bar(1, 110, 111, 80, 81), options).trades), [['take_profit', 110]]);
    assert.deepEqual(exits(afterOpen('short', bar(1, 90, 120, 89, 119), options).trades), [['take_profit', 90]]);
    assert.deepEqual(exits(afterOpen('long', bar(1, 101, 111, 100, 110), options).trades), [['take_profit', 105]]);
  }
});

test('si una vela toca el stop y un objetivo, cuenta el stop', () => {
  for (const contract of ['v2', 'legacy']) {
    const options = { contract, stopLossPct: 5, takeProfitPct: 5 };
    assert.deepEqual(exits(afterOpen('long', bar(1, 100, 106, 94, 100), options).trades), [['stop_loss', 95]]);
    assert.deepEqual(exits(afterOpen('short', bar(1, 100, 106, 94, 100), options).trades), [['stop_loss', 105]]);
  }
  const partial = { price: 103, percent: 40, breakEven: true };
  const { trades } = afterOpen('long', bar(1, 100, 104, 94, 100), { contract: 'legacy', stopLossPct: 5, intent: { partial } });
  assert.deepEqual(exits(trades), [['stop_loss', 95]]);
  assert.equal(trades[0].fills, undefined);
});

test('el parcial a la apertura es mejor, y si la vela vuelve a la entrada se cierra ahí', () => {
  const partial = { price: 103, percent: 40, breakEven: true };
  const options = { contract: 'legacy', stopLossPct: 5, intent: { partial } };
  const open = afterOpen('long', bar(1, 104, 106, 102, 105), options);
  assert.deepEqual(open.trades, []);
  assert.deepEqual([open.sim.position.qty, open.sim.position.risk.stopPrice, open.sim.realizedPnl], [6, 100, 16]);
  const [trade] = afterOpen('long', bar(1, 104, 106, 99, 105), options).trades;
  assert.deepEqual(trade.fills.map(({ reason, price, qty, pnl }) => [reason, price, qty, pnl]), [['partial_atr', 104, 4, 16], ['stop_loss', 100, 6, 0]]);
  assert.deepEqual([trade.exitPrice, trade.qty, trade.pnl, trade.sizeUsd], [101.6, 10, 16, 1_000]);
});

test('una entrada que ya pasó su propio nivel se cierra al cierre de la vela, deslizado una sola vez', () => {
  for (const side of ['long', 'short']) {
    const sim = simulator({ costs: { slippageRate: 0.01 } });
    const first = bar(0, 100);
    sim.onCandle(first);
    // El objetivo está del lado bueno del cierre, pero la entrada deslizada (101 o 99) ya lo pasa.
    const takeProfit = side === 'long' ? 100.5 : 99.5;
    const { actions } = sim.reduce([{ kind: 'open', side, takeProfit, reason: 'x' }], first);
    const { trades } = sim.apply(actions, first);
    assert.deepEqual(exits(trades), [['take_profit', side === 'long' ? 99 : 101]]);
  }
});

test('sin precio de apertura no hay hueco que mirar', () => {
  const { trades } = afterOpen('long', { ...bar(1, 90, 99, 85, 98), open: null }, { stopLossPct: 5 });
  assert.deepEqual(exits(trades), [['stop_loss', 95]]);
});

// ── Funding ──────────────────────────────────────────────────────────────────

const rate = (hour, value) => ({ time: hour * HOUR, rate: value });

test('con tasa positiva el long paga y el short cobra, y entra en el resultado', () => {
  for (const [side, sign] of [['long', -1], ['short', 1]]) {
    const { sim } = afterOpen(side, bar(1, 100), { rates: [rate(1, 0.001)] });
    assert.equal(sim.estimatePnl(100), sign);
    const [trade] = sim.closeAll('fin', bar(1, 100));
    assert.deepEqual([trade.funding, trade.pnl, trade.fees], [sign, sign, 0]);
    assert.equal(operationsFromBacktest({ trades: [trade] })[0].funding, sign);
  }
  const { sim } = afterOpen('long', bar(1, 100), { rates: [rate(1, -0.002)] });
  assert.equal(sim.closeAll('fin', bar(1, 100))[0].funding, 2);
});

test('quien sale a la apertura paga esa hora y no las siguientes; dentro de la vela, todas', () => {
  const fourHours = { ...bar(1, 90, 99, 85, 98), closeTime: (5 * HOUR) - 1 };
  const rates = [1, 2, 3, 4].map((hour) => rate(hour, 0.001));
  const [atOpen] = afterOpen('long', fourHours, { stopLossPct: 5, rates }).trades;
  assert.equal(atOpen.funding, -0.9);
  const [inside] = afterOpen('long', { ...fourHours, open: 100 }, { stopLossPct: 5, rates }).trades;
  assert.equal(inside.funding, -4);
});

test('el funding se reparte entre las salidas y la misma hora no se cobra dos veces', () => {
  const { sim } = afterOpen('long', bar(1, 100), { rates: [rate(1, 0.001)] });
  const closing = (fraction) => sim.reduce([{ kind: 'close', fraction, reason: 'parte' }], bar(1, 100)).actions;
  sim.apply(closing(0.25), bar(1, 100));
  sim.restore(sim.snapshot());
  sim.onCandle(bar(2, 100), [rate(1, 0.001), rate(2, 0.001)]);
  const { trades: [trade] } = sim.apply(closing(1), bar(2, 100));
  assert.deepEqual(trade.fills.map(({ funding }) => funding), [-0.25, -1.5]);
  assert.deepEqual([trade.funding, trade.pnl], [-1.75, -1.75]);
});

test('sin posición abierta no se paga funding', () => {
  const sim = simulator();
  sim.onCandle(bar(0, 100), [rate(0, 0.5)]);
  assert.equal(sim.estimatePnl(100), 0);
});

test('el backtest cobra el funding en legacy y en v2, y dice si está completo', async () => {
  const candles = [0, 1, 2, 3].map((i) => bar(i, 100));
  const base = { baseContext: { market: { candles } }, sizeUsd: 1_000, feeBps: 0, slippageBps: 0 };
  const legacy = { ...base, source: 'module.exports.evaluate = () => ({ type: "long" });' };
  const v2 = {
    ...base,
    contract: 'v2',
    market: { szDecimals: 4, minOrderUsd: 10 },
    source: "module.exports.onBar = (ctx) => (ctx.position ? [] : [{ kind: 'open', side: 'long', reason: 'x' }]);",
  };
  const rates = [0, 1, 2, 3].map((hour) => rate(hour, 0.001));
  for (const payload of [legacy, v2]) {
    const { funding, metrics, trades } = await runBacktest({ ...payload, funding: { rates, complete: true } });
    assert.deepEqual(funding, { total: -3, complete: true });
    assert.deepEqual([metrics.netPnl, trades[0].funding], [-3, -3]);
    assert.deepEqual((await runBacktest(payload)).funding, { total: 0, complete: false });
  }
});

// ── Estado guardado ──────────────────────────────────────────────────────────

function seededRandom(seed) {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomRun(random) {
  const pick = (items) => items[Math.floor(random() * items.length)];
  let price = 100;
  return Array.from({ length: 80 }, (_item, i) => {
    const open = price * (1 + ((random() - 0.5) * 0.04));
    price = Math.max(5, open * (1 + ((random() - 0.5) * 0.05)));
    const candle = bar(i, open, Math.max(open, price) * (1 + (random() * 0.02)), Math.min(open, price) * (1 - (random() * 0.02)), price);
    const side = pick(['long', 'short']);
    const levels = side === 'long' ? { stop: price * 0.97, takeProfit: price * 1.04 } : { stop: price * 1.03, takeProfit: price * 0.96 };
    const intents = pick([
      [], [], [],
      [{ kind: 'open', side, ...levels, reason: 'abrir' }],
      [{ kind: 'reverse', side, reason: 'girar' }],
      [{ kind: 'close', fraction: random() || 1, reason: 'parte' }],
      [{ kind: 'protect', ...levels, reason: 'mover' }],
      [{ kind: 'close', reason: 'cerrar' }, { kind: 'open', side, size: { equityPct: 50 }, reason: 'otra' }],
    ]);
    return { candle, intents, rates: random() < 0.9 ? [rate(i, (random() - 0.5) / 100)] : [] };
  });
}

test('propiedad: restaurar a mitad da el mismo final, y los importes cuadran', () => {
  const random = seededRandom(404);
  const options = { costs: { feeRate: 0.0005, slippageRate: 0.0002 }, stopLossPct: 3 };
  let partials = 0;
  for (let run = 0; run < 150; run += 1) {
    const steps = randomRun(random);
    const cut = Math.floor(random() * steps.length);
    const play = (restart) => {
      let sim = simulator(options);
      const trades = [];
      steps.forEach(({ candle, intents, rates }, index) => {
        if (restart && (index === cut || index === cut + 1)) {
          const saved = JSON.parse(JSON.stringify(sim.snapshot()));
          sim = simulator(options);
          sim.restore(saved);
        }
        trades.push(...sim.onCandle(candle, rates));
        trades.push(...sim.apply(sim.reduce(intents, candle).actions, candle).trades);
      });
      trades.push(...sim.closeAll('fin', steps.at(-1).candle));
      return { trades, pnl: sim.realizedPnl, state: sim.snapshot() };
    };
    const whole = play(false);
    assert.deepEqual(play(true), whole);

    const total = (items, key) => items.reduce((value, item) => value + item[key], 0);
    assert.ok(Math.abs(total(whole.trades, 'pnl') - whole.pnl) < 1e-6);
    assert.equal(new Set(whole.trades.map(({ positionId }) => positionId)).size, whole.trades.length);
    for (const trade of whole.trades.filter(({ fills }) => fills)) {
      partials += 1;
      for (const key of ['qty', 'pnl', 'fees', 'funding']) assert.ok(Math.abs(total(trade.fills, key) - trade[key]) < 1e-6, key);
      const gross = (trade.exitPrice - trade.entryPrice) * trade.qty * (trade.side === 'long' ? 1 : -1);
      assert.ok(Math.abs(gross - trade.fees + trade.funding - trade.pnl) < 0.01);
    }
  }
  assert.ok(partials > 20, `solo ${partials} con parciales`);
});

test('el estado es JSON con versión, y uno que no vale no se carga ni cambia nada', () => {
  const { sim } = afterOpen('long', bar(1, 100), { rates: [rate(1, 0.001)] });
  const saved = sim.snapshot();
  assert.equal(saved.version, SNAPSHOT_VERSION);
  assert.deepEqual(JSON.parse(JSON.stringify(saved)), saved);
  // Es una copia: lo que siga no la cambia.
  sim.apply(sim.reduce([{ kind: 'protect', stop: 90, reason: 'x' }], bar(1, 100)).actions, bar(1, 100));
  assert.equal(saved.position.risk.stopPrice, null);
  const before = sim.snapshot();
  const broken = [
    null, undefined, [], {}, { ...saved, version: SNAPSHOT_VERSION + 1 }, { ...saved, realizedPnl: null }, { ...saved, fills: null },
    { ...saved, position: { ...saved.position, qty: 0 } }, { ...saved, position: { ...saved.position, side: 'x' } },
    { ...saved, position: undefined }, { ...saved, riskLog: Array(MAX_RISK_SEGMENTS + 1).fill({}) }, { ...saved, extra: 'x'.repeat(MAX_SNAPSHOT_BYTES) },
  ];
  for (const snapshot of broken) assert.throws(() => sim.restore(snapshot), /estado guardado/);
  assert.deepEqual(sim.snapshot(), before);
});

test('el estado no crece sin límite: las salidas más antiguas se suman y los importes no cambian', () => {
  const sim = simulator({ szDecimals: 8, minOrderUsd: 0, sizeUsd: 1e6, equity: 1e6 });
  const reason = '\u0000'.repeat(300);
  const act = (intents, candle) => sim.apply(sim.reduce(intents, candle).actions, candle).trades;
  act([{ kind: 'open', side: 'long', stop: 50, reason }], bar(0, 100));
  for (let i = 1; i <= MAX_RISK_SEGMENTS + 100; i += 1) {
    const candle = bar(i, 100.123456 + (i / 1e4));
    assert.deepEqual(sim.onCandle(candle), []);
    act([{ kind: 'close', fraction: 0.005, reason }, { kind: 'protect', stop: 50 + (i / 1e4), reason }], candle);
  }
  const saved = sim.snapshot();
  assert.equal(saved.riskLog.length, MAX_RISK_SEGMENTS);
  assert.ok(saved.fills.length < MAX_FILLS);
  assert.ok(JSON.stringify(saved).length > MAX_SNAPSHOT_BYTES / 3);
  const [trade] = sim.closeAll('fin', bar(2_000, 101));
  assert.equal(trade.qty, 10_000);
  assert.ok(trade.fills.length <= MAX_FILLS);
  assert.ok(Math.abs(((trade.exitPrice - 100) * 10_000) - trade.pnl) < 0.1);
});

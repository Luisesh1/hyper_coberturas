const test = require('node:test');
const assert = require('node:assert/strict');

const TradingService = require('../src/services/trading.service');
const balanceCacheService = require('../src/services/balance-cache.service');
const { executeActions, orderCloid, settleOrders } = require('../src/services/lab/live-operator');
const { reduceIntents } = require('../src/strategy-runner/contract/reducer');
const { createFakeExchange } = require('./helpers/fake-exchange');

const BOT = { id: 31, accountId: 3, asset: 'ETH', leverage: 5, marginMode: 'cross' };
const MARKET = { szDecimals: 4, minOrderUsd: 10 };
const CANDLE = { closeTime: 1_700_000_000_000 - 1, close: 2000 };

function setup(t, options = {}) {
  t.mock.method(balanceCacheService, 'refreshSnapshot', async () => {});
  const exchange = createFakeExchange(options);
  const trading = new TradingService(1, { id: BOT.accountId, alias: 'bots' }, exchange.hl, {
    notifyTradeOpen() {}, notifyTradeClose() {},
  });
  // Lo que el bot guarda entre llamadas, como la base de datos.
  const store = { state: null, managed: null, marker: undefined, saves: 0 };
  const hooks = {
    save: async (state) => { store.saves += 1; store.state = structuredClone(state); },
    setManaged: async (record) => { store.managed = record; },
    beginEntry: async ({ record }) => { store.managed = record; return true; },
    setProtectionMarker: async (marker) => { store.marker = marker; },
    readPosition: async () => exchange.position(),
  };
  /** Una vela: lo que diría el reductor con la posición real, y su ejecución. */
  const run = (intents, { candle = CANDLE, sizing = {}, ...extra } = {}) => {
    const position = exchange.position();
    const { actions } = reduceIntents(position && { side: position.side }, intents, {
      contract: 'v2', price: candle.close, equity: 10_000, sizingMode: 'usd', sizeUsd: 1_000, ...MARKET, ...sizing,
    });
    return executeActions({
      bot: BOT, actions, candle, trading, position, market: MARKET, equity: 10_000, managed: store.managed, state: store.state, hooks, ...extra,
    });
  };
  return { exchange, trading, store, hooks, run };
}

test('el cloid sale del bot, la vela y la acción, y no de su posición en la lista', () => {
  const cloid = orderCloid(31, CANDLE.closeTime, 2, 'open');
  assert.match(cloid, /^0x[0-9a-f]{32}$/);
  assert.equal(cloid, orderCloid(31, CANDLE.closeTime, 2, 'open'));
  assert.notEqual(cloid, orderCloid(31, CANDLE.closeTime, 2, 'close'));
  assert.notEqual(cloid, orderCloid(31, CANDLE.closeTime + 1, 2, 'open'));
  assert.notEqual(cloid, orderCloid(32, CANDLE.closeTime, 2, 'open'));
  assert.notEqual(cloid, orderCloid(31, CANDLE.closeTime, 2, 'open', 'sl'));
});

test('abrir: tamaño al paso del activo, el SL justo después del llenado y antes que el TP, desde el precio medio', async (t) => {
  const { exchange, store, run } = setup(t, { impact: 0.001 });
  const result = await run([{ kind: 'open', side: 'long', size: { usd: 1_000 }, stop: undefined, reason: 'a' }], {
    sizing: { stopLossPct: 2, takeProfitPct: 4 },
  });
  assert.deepEqual(result.failed, []);
  const [open, sl, tp] = exchange.sent();
  assert.equal(open.method, 'placeOrder');
  assert.equal(open.size, '0.5000');
  assert.equal(open.reduceOnly, false);
  assert.equal(open.cloid, orderCloid(BOT.id, CANDLE.closeTime, 0, 'open'));
  assert.deepEqual([sl.method, tp.method], ['placeSL', 'placeTP']);
  // 2002 = 2000 con el deslizamiento: el stop sale de ahí, no del cierre de la vela.
  assert.equal(sl.triggerPx, '1962.0');
  assert.equal(tp.triggerPx, '2082.1');
  assert.equal(store.managed.side, 'long');
  assert.equal(store.managed.size, 0.5);
  assert.equal(store.managed.entryPrice, 2002);
  assert.equal(store.managed.entryId, open.cloid);
});

test('parcial real: reduce-only, al paso del activo, y el SL pasa al nuevo tamaño antes de quitar el anterior', async (t) => {
  const { exchange, run } = setup(t);
  await run([{ kind: 'open', side: 'long', size: { usd: 2_469 }, reason: 'a' }], { sizing: { stopLossPct: 2 } });
  assert.equal(exchange.position().qty, 1.2345);
  const before = exchange.sent().length;

  const next = { closeTime: CANDLE.closeTime + 3_600_000, close: 2000 };
  const result = await run([{ kind: 'close', fraction: 0.5, reason: 'b' }], { candle: next });
  assert.deepEqual(result.failed, []);
  const calls = exchange.sent().slice(before);
  assert.deepEqual(calls.map((call) => call.method), ['placeOrder', 'placeSL', 'cancelOrder']);
  // 1.2345 × 0.5 = 0.61725: se trunca al paso (0.6172), nunca se redondea hacia arriba.
  assert.equal(calls[0].size, '0.6172');
  assert.equal(calls[0].reduceOnly, true);
  assert.equal(calls[0].isBuy, false);
  assert.equal(exchange.position().qty, 0.6173);
  assert.equal(calls[1].size, '0.6173');
  assert.deepEqual(exchange.triggers(), [{ kind: 'sl', size: 0.6173, triggerPx: 1960 }]);
  assert.equal(result.managedPosition.size, 0.6173);
});

test('un parcial menor que la orden mínima se rechaza, se registra y no envía nada', async (t) => {
  const { exchange, run } = setup(t);
  await run([{ kind: 'open', side: 'long', size: { usd: 100 }, reason: 'a' }]);
  const before = exchange.sent().length;
  const next = { closeTime: CANDLE.closeTime + 3_600_000, close: 2000 };
  // 4 % de 0.05 son 4 USD.
  const result = await run([{ kind: 'close', fraction: 0.04, reason: 'b' }], { candle: next });
  assert.deepEqual(result.failed, [{ index: 0, kind: 'reduce', code: 'size_below_minimum', message: 'El tamaño no llega al mínimo que admite el mercado' }]);
  assert.equal(exchange.sent().length, before);
  assert.equal(exchange.position().qty, 0.05);
});

test('invertir con la apertura rechazada deja el bot plano y registrado', async (t) => {
  const { exchange, store, run } = setup(t);
  await run([{ kind: 'open', side: 'long', size: { usd: 1_000 }, reason: 'a' }], { sizing: { stopLossPct: 2 } });
  const next = { closeTime: CANDLE.closeTime + 3_600_000, close: 2000 };
  // El cierre pasa; la apertura del corto, no.
  let placed = 0;
  const original = exchange.hl.placeOrder;
  exchange.hl.placeOrder = async (params) => {
    placed += 1;
    if (placed === 2) {
      exchange.state.calls.push({ method: 'placeOrder', ...params });
      throw Object.assign(new Error('Orden rechazada: Insufficient margin'), { exchangeRejected: true });
    }
    return original(params);
  };
  const result = await run([{ kind: 'reverse', side: 'short', reason: 'b' }], { candle: next });
  assert.equal(exchange.position(), null);
  assert.equal(result.position, null);
  assert.equal(result.managedPosition, null);
  assert.equal(store.managed, null);
  assert.deepEqual(result.failed.map(({ kind, code }) => [kind, code]), [['open', 'open_rejected']]);
  assert.equal(result.results[0].kind, 'close');
  assert.equal(result.results[0].status, 'done');
  // Sin posición, el SL que quedaba ya no está.
  assert.deepEqual(exchange.triggers(), []);
});

test('invertir con el cierre a medias no abre: lo que queda conserva su stop y el cierre se reintenta', async (t) => {
  const { exchange, run } = setup(t);
  await run([{ kind: 'open', side: 'long', size: { usd: 1_000 }, reason: 'a' }], { sizing: { stopLossPct: 2 } });
  exchange.state.liquidity = 0.4;
  const next = { closeTime: CANDLE.closeTime + 3_600_000, close: 2000 };
  const result = await run([{ kind: 'reverse', side: 'short', reason: 'b' }], { candle: next });
  assert.equal(exchange.position().side, 'long');
  assert.equal(exchange.position().qty, 0.3);
  assert.deepEqual(result.failed.map(({ kind, code }) => [kind, code]), [['close', 'close_rejected'], ['open', 'not_flat']]);
  assert.equal(exchange.triggers()[0].kind, 'sl');
  assert.deepEqual(result.state.pendingClose, { side: 'long', reason: 'b', candleTime: next.closeTime });

  exchange.state.liquidity = 1;
  const later = { closeTime: next.closeTime + 3_600_000, close: 2000 };
  const retried = await run([], { candle: later });
  assert.equal(exchange.position(), null);
  assert.equal(retried.results[0].index, 'retry');
  assert.equal(retried.state.pendingClose, null);
});

test('reiniciar en la misma vela no repite ninguna orden', async (t) => {
  const { exchange, store, run } = setup(t);
  const intents = [{ kind: 'open', side: 'long', size: { usd: 1_000 }, reason: 'a' }];
  await run(intents, { sizing: { stopLossPct: 2 } });
  const sent = exchange.sent().length;
  // Mismo estado guardado y la posición ya abierta: la estrategia podría pedir otra cosa.
  const again = await run([{ kind: 'reverse', side: 'short', reason: 'x' }], { sizing: { stopLossPct: 2 } });
  assert.equal(exchange.sent().length, sent);
  assert.equal(again.results[0].repeated, true);
  assert.equal(store.state.candleTime, CANDLE.closeTime);
});

test('reiniciar tras invertir a medias sigue donde iba, sin volver a cerrar', async (t) => {
  const { exchange, store, run, trading, hooks } = setup(t);
  await run([{ kind: 'open', side: 'long', size: { usd: 1_000 }, reason: 'a' }]);
  const next = { closeTime: CANDLE.closeTime + 3_600_000, close: 2000 };
  // Se cae justo tras cerrar: la apertura del corto no llega a enviarse.
  const original = hooks.save;
  let crash = false;
  hooks.save = async (state) => {
    await original(state);
    if (crash) throw new Error('caída');
    const closed = Object.values(state.orders).some((order) => order.role === 'exit' && order.status === 'done');
    if (closed) crash = true;
  };
  await run([{ kind: 'reverse', side: 'short', reason: 'b' }], { candle: next });
  hooks.save = original;
  assert.equal(exchange.position(), null);
  const closes = exchange.orders().filter((call) => call.reduceOnly).length;

  const position = exchange.position();
  const result = await executeActions({
    bot: BOT, actions: [], candle: next, trading, position, market: MARKET, equity: 10_000, managed: store.managed, state: store.state, hooks,
  });
  assert.equal(exchange.orders().filter((call) => call.reduceOnly).length, closes);
  assert.equal(exchange.position().side, 'short');
  assert.equal(result.results.find((item) => item.kind === 'close').repeated, true);
});

test('respuesta perdida de una orden que sí entró: se consulta por cloid y no se reenvía', async (t) => {
  const { exchange, store, run, trading, hooks } = setup(t);
  exchange.failNext('placeOrder', 'timeout-applied');
  const first = await run([{ kind: 'open', side: 'long', size: { usd: 1_000 }, reason: 'a' }]);
  assert.equal(first.failed.length, 0);
  assert.equal(exchange.orders().length, 1);
  assert.equal(exchange.position().qty, 0.5);
  assert.ok(exchange.state.calls.some((call) => call.method === 'orderStatus'));
  assert.equal(store.managed.size, 0.5);

  // Y si además se cayó: al volver, la orden consta como hecha.
  const restarted = await settleOrders({ state: store.state, trading, candleTime: CANDLE.closeTime, hooks });
  assert.deepEqual(restarted.unresolved, []);
});

test('respuesta perdida de una orden que no entró: se reenvía una vez con el mismo cloid', async (t) => {
  const { exchange, run } = setup(t);
  exchange.failNext('placeOrder', 'timeout-lost');
  const result = await run([{ kind: 'open', side: 'long', size: { usd: 1_000 }, reason: 'a' }]);
  assert.deepEqual(result.failed, []);
  const orders = exchange.orders();
  assert.equal(orders.length, 2);
  assert.equal(orders[0].cloid, orders[1].cloid);
  assert.equal(exchange.position().qty, 0.5);
});

test('límite de peticiones y sin poder consultar: no se sabe, no abre nada más, pero puede cerrar', async (t) => {
  const { exchange, store, run, trading, hooks } = setup(t);
  exchange.failNext('placeOrder', 'rate-limit');
  exchange.failNext('placeOrder', 'rate-limit');
  const result = await run([{ kind: 'open', side: 'long', size: { usd: 1_000 }, reason: 'a' }]);
  assert.deepEqual(result.failed.map(({ code }) => code), ['order_unconfirmed']);
  assert.equal(result.unconfirmed, true);
  assert.equal(store.managed.pending, true);

  // Vela siguiente, aún sin poder consultar: abrir no pasa.
  exchange.state.statusDown = true;
  const next = { closeTime: CANDLE.closeTime + 3_600_000, close: 2000 };
  const { state, unresolved } = await settleOrders({ state: store.state, trading, candleTime: next.closeTime, hooks });
  assert.equal(unresolved.length, 1);
  const blocked = await executeActions({
    bot: BOT,
    actions: [{ type: 'open', side: 'short', size: { usd: 1_000 }, reason: 'x', intentIndex: 0 }],
    candle: next, trading, position: null, isConfirmed: true, market: MARKET, equity: 10_000, managed: store.managed, state, hooks,
  });
  assert.deepEqual(blocked.failed.map(({ code }) => code), ['position_unconfirmed']);
  assert.equal(exchange.orders().length, 2);

  // Con una posición a la vista, cerrar sí pasa.
  exchange.state.position = { side: 'long', qty: 0.5, entryPx: 2000 };
  const closing = await executeActions({
    bot: BOT,
    actions: [{ type: 'close', side: 'long', reason: 'y', intentIndex: 0 }],
    candle: { closeTime: next.closeTime + 3_600_000, close: 2000 },
    trading, position: exchange.position(), market: MARKET, equity: 10_000, managed: store.managed, state: blocked.state, hooks,
  });
  assert.deepEqual(closing.failed, []);
  assert.equal(exchange.position(), null);
});

test('una orden que Hyperliquid no conoce, de una vela anterior, se da por no enviada', async (t) => {
  const { exchange, store, run, trading, hooks } = setup(t);
  exchange.failNext('placeOrder', 'timeout-lost');
  exchange.failNext('placeOrder', 'timeout-lost');
  await run([{ kind: 'open', side: 'long', size: { usd: 1_000 }, reason: 'a' }]);
  const next = { closeTime: CANDLE.closeTime + 3_600_000, close: 2000 };
  const { unresolved, state } = await settleOrders({ state: store.state, trading, candleTime: next.closeTime, hooks });
  assert.deepEqual(unresolved, []);
  assert.equal(Object.values(state.orders)[0].status, 'failed');
});

test('un nivel que la ejecución ya pasó cierra en el momento', async (t) => {
  const { exchange, run } = setup(t, { impact: 0.01 });
  // Objetivo en 2010: válido al cierre (2000) pero la entrada se llena a 2020.
  const result = await run([{ kind: 'open', side: 'long', size: { usd: 1_000 }, takeProfit: 2010, reason: 'a' }]);
  assert.equal(exchange.position(), null);
  assert.deepEqual(exchange.sent().map((call) => [call.method, call.reduceOnly]), [['placeOrder', false], ['placeOrder', true]]);
  assert.equal(result.results.at(-1).reason, 'take_profit');
});

test('cambiar el stop pone el nuevo antes de quitar el anterior; uno ya pasado cierra', async (t) => {
  const { exchange, run } = setup(t);
  await run([{ kind: 'open', side: 'long', size: { usd: 1_000 }, reason: 'a' }], { sizing: { stopLossPct: 2 } });
  const before = exchange.sent().length;
  const next = { closeTime: CANDLE.closeTime + 3_600_000, close: 2000 };
  await run([{ kind: 'protect', stop: 1990, reason: 'b' }], { candle: next });
  assert.deepEqual(exchange.sent().slice(before).map((call) => call.method), ['placeSL', 'cancelOrder']);
  assert.deepEqual(exchange.triggers(), [{ kind: 'sl', size: 0.5, triggerPx: 1990 }]);

  exchange.state.mark = 1985;
  const later = { closeTime: next.closeTime + 3_600_000, close: 2000 };
  await run([{ kind: 'protect', stop: 1995, reason: 'c' }], { candle: later });
  assert.equal(exchange.position(), null);
});

test('salida parcial de legacy: TP reduce-only por la parte; ejecutada, el stop pasa a la entrada', async (t) => {
  const { exchange, run } = setup(t);
  await run([{
    kind: 'open', side: 'long', size: { usd: 1_000 }, reason: 'a', partial: { price: 2100, percent: 50, breakEven: true },
  }], { sizing: { stopLossPct: 2, contract: 'legacy' } });
  assert.deepEqual(exchange.triggers(), [{ kind: 'sl', size: 0.5, triggerPx: 1960 }, { kind: 'tp', size: 0.25, triggerPx: 2100 }]);
  // Salta el TP parcial.
  exchange.state.position.qty = 0.25;
  exchange.state.triggers = exchange.state.triggers.filter((item) => item.kind !== 'tp');
  exchange.state.mid = 2100;
  exchange.state.mark = 2100;
  const next = { closeTime: CANDLE.closeTime + 3_600_000, close: 2100 };
  await run([], { candle: next });
  assert.deepEqual(exchange.triggers(), [{ kind: 'sl', size: 0.25, triggerPx: 2000 }]);
});

test('un SL que no se puede poner se informa para reintentarlo', async (t) => {
  const { exchange, run } = setup(t);
  exchange.failNext('placeSL', 'reject');
  const result = await run([{ kind: 'open', side: 'long', size: { usd: 1_000 }, reason: 'a' }], { sizing: { stopLossPct: 2, takeProfitPct: 4 } });
  assert.deepEqual(result.missingProtection, ['sl']);
  assert.deepEqual(exchange.triggers().map(({ kind }) => kind), ['tp']);
});

test('propiedad: en secuencias al azar nunca se repite un cloid ni queda una posición sin su stop', async (t) => {
  let seed = 99;
  const random = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const modes = ['timeout-applied', 'timeout-lost', 'rate-limit', 'reject'];
  for (let round = 0; round < 40; round += 1) {
    const { exchange, run } = setup(t, { liquidity: 1 });
    for (let bar = 0; bar < 15; bar += 1) {
      const candle = { closeTime: CANDLE.closeTime + (bar * 3_600_000), close: 2000 };
      exchange.state.mid = 1900 + Math.floor(random() * 200);
      exchange.state.mark = exchange.state.mid;
      exchange.state.liquidity = random() < 0.15 ? 0.5 : 1;
      if (random() < 0.3) exchange.failNext(random() < 0.5 ? 'placeOrder' : 'placeSL', modes[Math.floor(random() * modes.length)]);
      const pick = random();
      let intents = [];
      if (pick < 0.25) intents = [{ kind: 'open', side: random() < 0.5 ? 'long' : 'short', reason: 'o' }];
      else if (pick < 0.45) intents = [{ kind: 'reverse', side: random() < 0.5 ? 'long' : 'short', reason: 'r' }];
      else if (pick < 0.6) intents = [{ kind: 'close', fraction: [0.25, 0.5, 1][Math.floor(random() * 3)], reason: 'c' }];
      await run(intents, { candle, sizing: { stopLossPct: 3 } });
      // Repetir la misma vela no envía nada nuevo.
      const sent = exchange.orders().length;
      await run(intents, { candle, sizing: { stopLossPct: 3 } });
      assert.equal(exchange.orders().length, sent, `ronda ${round}, vela ${bar}`);
    }
    const { executed } = exchange.state;
    assert.equal(new Set(executed).size, executed.length, 'un cloid se ejecuta una sola vez');
    const held = exchange.position();
    // Sin poder confirmar la entrada no se sabe qué proteger: eso lo resuelve el bot.
    if (held && exchange.state.failures.length === 0) {
      const stops = exchange.triggers().filter(({ kind }) => kind === 'sl').reduce((sum, { size }) => sum + size, 0);
      assert.ok(stops === 0 || stops >= held.qty - 1e-9, `ronda ${round}: stop ${stops} para ${held.qty}`);
    }
  }
});

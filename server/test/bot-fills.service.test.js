/**
 * Ejecuciones reales de los bots. Las que necesitan base, contra un Postgres
 * desechable (BOTS_TEST_DATABASE_URL). El exchange está simulado siempre.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const botsService = require('../src/services/bots.service');
const botRegistry = require('../src/services/bot.registry');
const botFills = require('../src/services/lab/bot-fills.service');
const botFillsRepository = require('../src/repositories/bot-fills.repository');
const accountsService = require('../src/services/hyperliquid-accounts.service');
const HyperliquidService = require('../src/services/hyperliquid.service');
const hlWeightBudget = require('../src/services/hl-weight-budget.service');
const logger = require('../src/services/logger.service');
const { operationsFromFills } = require('../src/services/lab/operations');
const { replayPosition, sortFills, toNumber } = require('../src/services/lab/fill-math');
const { position, setupLab } = require('./helpers/bot-lab');

const DATABASE_URL = process.env.BOTS_TEST_DATABASE_URL;
const skip = !DATABASE_URL && 'BOTS_TEST_DATABASE_URL no definido';

// ── Cuentas, sin base ────────────────────────────────────────────────────────

/** Encadena fills como el exchange: cada uno con la posición que había antes. */
function tape() {
  let held = 0n;
  let tid = 0;
  const units = (text) => BigInt(Math.round(Number(text) * 1e8));
  const text = (value) => (Number(value) / 1e8).toFixed(8);
  return (role, side, size, price, { oid = 100 + tid, time = (tid + 1) * 1000, fee = '0' } = {}) => {
    const fill = { tid: (tid += 1), oid, time, asset: 'BTC', side, price, size, fee, closedPnl: '0', startPosition: text(held), role, candleTime: null };
    held += side === 'buy' ? units(size) : -units(size);
    return fill;
  };
}

test('una entrada en dos fills es una operación con precio medio ponderado', () => {
  const add = tape();
  const [operation, ...rest] = operationsFromFills([
    add('entry', 'buy', '0.1', '100', { oid: 7, fee: '0.01' }),
    add('entry', 'buy', '0.3', '104', { oid: 7, fee: '0.03' }),
    add('take_profit', 'sell', '0.4', '110', { oid: 8, fee: '0.04' }),
  ]);
  assert.deepEqual(rest, []);
  assert.deepEqual(operation, {
    id: '7', side: 'long',
    entry: { time: 1000, price: 103, reason: null },
    exits: [{ time: 3000, price: 110, qty: 0.4, reason: 'take_profit', pnl: 2.72 }],
    qty: 0.4, stop: [], takeProfit: [], fees: 0.08, funding: 0, pnl: 2.72, status: 'closed',
  });
});

test('sin restos de coma flotante: 0,1 + 0,2 entra y 0,3 cierra, y las comisiones suman exacto', () => {
  const add = tape();
  const [operation] = operationsFromFills([
    add('entry', 'sell', '0.1', '3.3', { oid: 1, fee: '0.1' }), add('entry', 'sell', '0.2', '3.3', { oid: 1, fee: '0.2' }),
    add('stop', 'buy', '0.30000000', '3.4', { oid: 2, fee: '-0.1' }),
  ]);
  assert.deepEqual([operation.status, operation.qty, operation.fees, operation.pnl, operation.side], ['closed', 0.3, 0.2, -0.23, 'short']);
});

test('una posición abierta o cerrada a medias sigue abierta; una inversión cierra una y abre otra', () => {
  const add = tape();
  const operations = operationsFromFills([
    add('entry', 'buy', '1', '100'), add('exit', 'sell', '0.6', '110'),
    add('entry', 'sell', '1', '120'), // 0,4 cierran el largo y 0,6 abren el corto
    add('exit', 'buy', '0.1', '100'),
  ]);
  assert.deepEqual(operations.map(({ side, qty, status, pnl, exits }) => ({ side, qty, status, pnl, exits: exits.map((e) => e.qty) })), [
    { side: 'long', qty: 1, status: 'closed', pnl: 14, exits: [0.6, 0.4] },
    { side: 'short', qty: 0.6, status: 'open', pnl: 2, exits: [0.1] },
  ]);
});

test('en una posición ampliada a mano, la operación del bot solo lleva lo suyo', () => {
  const add = tape();
  const [operation, ...rest] = operationsFromFills([
    add('entry', 'buy', '1', '100', { fee: '1' }),
    add('manual', 'buy', '2', '130'),
    add('manual', 'sell', '1', '140'), // cierra parte de lo ajeno
    add('manual', 'sell', '1.5', '120', { fee: '3' }), // 1 ajeno y 0,5 del bot
    add('stop', 'sell', '0.5', '90'),
  ]);
  assert.deepEqual(rest, []);
  assert.deepEqual(operation.exits.map(({ qty, reason, pnl }) => [qty, reason, pnl]), [[0.5, 'manual', 8.5], [0.5, 'stop_loss', -5.5]]);
  assert.deepEqual([operation.status, operation.pnl, operation.fees], ['closed', 3, 2]);
});

test('lo que cierra la propia orden de la inversión lleva su motivo', () => {
  const add = tape();
  const [first, second] = operationsFromFills([add('entry', 'buy', '1', '100'), add('entry', 'sell', '2', '110')]);
  assert.deepEqual([first.exits.map(({ qty, reason }) => [qty, reason]), second.side, second.qty], [[[1, 'signal_reverse']], 'short', 1]);
});

test('si falta una salida, la siguiente entrada es otra operación y la anterior queda incompleta', () => {
  const entry = (time, oid) => ({ tid: oid, oid, time, asset: 'BTC', side: 'buy', price: '100', size: '1', fee: '0', startPosition: '0', role: 'entry' });
  assert.deepEqual(operationsFromFills([entry(1, 1), entry(2, 2)]).map((op) => [op.status, op.incomplete]), [['closed', true], ['open', undefined]]);
});

test('repaso: da igual el orden, y lo anterior a la entrada no cuenta', () => {
  const add = tape();
  const old = [add('entry', 'buy', '1', '100'), add('stop', 'sell', '1', '90')];
  const entry = add('entry', 'buy', '1', '100', { oid: 50 });
  const later = [add('manual', 'buy', '2', '100'), add('manual', 'sell', '1', '100', { time: 9000 }), add('stop', 'sell', '0.25', '95', { time: 9000 })];
  const own = (fills) => {
    const replay = replayPosition({ side: 'long', openedSize: 1, entryOid: 50, fills });
    return replay && toNumber(replay.own);
  };
  assert.equal(own([...old, entry, ...later]), 0.75);
  assert.equal(own([...later, entry, ...old].reverse()), 0.75);
  assert.equal(own([...old, ...later]), null, 'sin la entrada no se sabe');
  assert.deepEqual(sortFills([later[2], later[1]]).map((fill) => fill.tid), [later[1].tid, later[2].tid], 'mismo milisegundo');
  // Sin la posición previa no se sabe de quién era lo que se cerró a mano.
  assert.equal(own([entry, { ...later[1], startPosition: null }]), 1);
});

// ── Con base ─────────────────────────────────────────────────────────────────

const INPUT = { strategyId: 1, accountId: 1, asset: 'BTC', timeframe: '1h', sizeUsd: 100, leverage: 1, params: {} };
const ADDRESS = `0x${'1'.repeat(40)}`;

async function eventually(check) {
  for (const deadline = Date.now() + 5_000; ;) {
    try {
      return await check();
    } catch (err) {
      if (Date.now() > deadline) throw err;
      await new Promise((resolve) => { setTimeout(resolve, 10); });
    }
  }
}

/** Un exchange con una posición en BTC, sus fills tal como los da Hyperliquid, y un bot activo de 1 BTC. */
async function setup(t, extra = {}) {
  const lab = await setupLab(t, DATABASE_URL);
  const market = { fills: [], oid: 1000, tid: 5000, held: 0, time: Date.now(), byCloid: {}, status: {} };
  const fixed = (value) => Number(value.toFixed(8));
  /** Ejecuta en el exchange y devuelve el fill. No se lo cuenta a nadie. */
  const trade = (delta, { oid = (market.oid += 1), price = 100, ...more } = {}) => {
    market.time += 1;
    const fill = {
      coin: 'BTC', px: String(price), sz: String(Math.abs(delta)), side: delta > 0 ? 'B' : 'A', time: market.time,
      startPosition: String(market.held), dir: 'x', closedPnl: '0.0', hash: '0x', oid, crossed: true, fee: '0.045', tid: (market.tid += 1), feeToken: 'USDC', ...more,
    };
    market.held = fixed(market.held + delta);
    market.fills.push(fill);
    lab.ex.positions = market.held ? [position(market.held > 0 ? 'long' : 'short', Math.abs(market.held))] : [];
    return fill;
  };
  lab.ex.open = ({ side, size, cloid }) => {
    const fill = trade(side === 'long' ? size : -size);
    market.byCloid[cloid] = fill.oid;
    return { filledQty: size, result: { avgPx: 100, filledSz: size, oid: fill.oid } };
  };
  lab.ex.close = (_open, { size, cloid }) => {
    const before = Math.abs(market.held);
    const closed = Math.min(size ?? before, before);
    const fill = trade(market.held > 0 ? -closed : closed);
    market.byCloid[cloid] = fill.oid;
    return { action: 'close', closedSide: fill.side === 'A' ? 'long' : 'short', closedSize: closed, requestedSize: closed, positionSize: before, partial: false, result: { oid: fill.oid } };
  };
  lab.ex.sltp = ({ slPrice }) => ({ result: slPrice ? { slOid: (market.slOid = market.oid += 1) } : { tpOid: (market.tpOid = market.oid += 1) } });
  market.reads = 0;
  lab.ex.reader = {
    getUserFillsByTime: async ({ startTime }) => { market.reads += 1; return market.fills.filter((fill) => fill.time >= startTime); },
    getOrderStatus: async (id) => {
      if (typeof id === 'number') return market.status[id] ?? { status: 'order', order: { order: { oid: id }, status: 'open' } };
      return market.byCloid[id] ? { status: 'order', order: { order: { oid: market.byCloid[id] }, status: 'filled' } } : { status: 'unknownOid' };
    },
  };
  const online = lab.ex.reader;
  const { limits } = botFills;
  const original = { ...limits };
  // Sin repasos por su cuenta: cada prueba decide cuándo llegan los fills.
  Object.assign(limits, { minIntervalMs: 0, afterOrderMs: 3_600_000, retryMs: 3_600_000 });
  t.after(() => Object.assign(limits, original));

  const bot = await botsService.createBot(1, { ...INPUT, ...extra });
  const runtime = await botRegistry.getOrCreate(1, bot.id);
  t.after(() => botRegistry.destroy(1, bot.id));
  await runtime.activate();
  runtime.stopLoop();
  return {
    ...lab, market, trade, runtime, id: bot.id,
    step: async (signal) => { lab.ex.signal = signal; const result = await runtime.evaluateLatest({ force: true }); await runtime._applyingFills; return result; },
    /** Los fills llegan por WebSocket. */
    push: async (...fills) => { await botFills.ingestFills({ userId: 1, accountId: 1, fills }); await runtime._applyingFills; },
    sync: async () => { const isDone = await botFills.syncFills({ id: bot.id, userId: 1, accountId: 1 }); await runtime._applyingFills; return isDone; },
    record: async () => (await lab.botRow(bot.id)).managed_position_json,
    stored: async () => (await lab.pool.query('SELECT * FROM bot_fills ORDER BY time, id')).rows,
    roles: async () => (await lab.pool.query('SELECT role FROM bot_fills ORDER BY time, id')).rows.map((row) => row.role),
    /** Que el registro deje de ser reciente: una lectura ya puede borrarlo. */
    age: async () => {
      await lab.pool.query(`UPDATE bot_instances SET managed_position_json = managed_position_json || '{"openedAt":5}'`);
      await runtime.refresh();
    },
    /** Sin consultar las ejecuciones por HTTP: solo las que lleguen. */
    online: () => { lab.ex.reader = online; },
    /** Lo que dice `orderStatus` de un SL de 1 BTC ejecutado cuando ese fill. */
    executed: (fill) => ({ status: 'order', order: { order: { side: 'A', sz: '0.0', origSz: '1.0' }, status: 'triggered', statusTimestamp: fill.time } }),
    runs: async (action) => (await lab.pool.query('SELECT 1 FROM bot_runs WHERE action = $1', [action])).rows.length,
    offline: () => { lab.ex.reader = { getUserFillsByTime: async () => { throw new Error('sin red'); }, getOrderStatus: async () => { throw new Error('sin red'); } }; },
  };
}

test('el mismo tid por WebSocket y por el repaso se guarda una vez, con sus decimales y su vela', { skip }, async (t) => {
  const s = await setup(t);
  await s.step('long');
  const [fill] = s.market.fills;
  await Promise.all([s.push(fill), s.push(fill, fill), s.sync()]);
  await s.sync();
  const rows = await s.stored();
  assert.equal(rows.length, 1);
  const { tid, oid, side, price, size, fee, role, user_id: userId, candle_time: candle, start_position: start } = rows[0];
  assert.deepEqual([Number(tid), Number(oid), side, price, size, fee, role, userId, start], [fill.tid, fill.oid, 'buy', '100', '1', '0.045', 'entry', 1, '0']);
  assert.equal(Number(candle), s.runtime.bot.lastCandleAt);
});

test('un SL deja managedPosition en null y su operación, cerrada', { skip }, async (t) => {
  const s = await setup(t, { stopLossPct: 2, takeProfitPct: 4 });
  await s.step('long');
  assert.deepEqual((await s.pool.query('SELECT role FROM bot_orders ORDER BY role')).rows.map((r) => r.role), ['entry', 'stop', 'take_profit']);
  await s.push(s.market.fills[0]);
  assert.equal((await s.record()).size, 1);
  await s.push(s.trade(-1, { oid: s.market.slOid, price: 98 }));
  assert.equal(await s.record(), null);
  assert.equal(s.runtime.bot.managedPosition, null);
  const [operation] = operationsFromFills(await botFillsRepository.listByBot(1, s.id));
  assert.deepEqual([operation.status, operation.exits[0].reason, operation.pnl], ['closed', 'stop_loss', -2.09]);
});

test('un cierre manual parcial lo reduce, sin dejar restos al acabar', { skip }, async (t) => {
  const s = await setup(t);
  await s.step('long');
  await s.push(s.market.fills[0]);
  await s.push(s.trade(-0.7));
  assert.equal((await s.record()).size, 0.3);
  await s.push(s.trade(-0.1));
  assert.equal((await s.record()).size, 0.2);
  await s.push(s.trade(-0.2));
  assert.equal(await s.record(), null);
  assert.deepEqual(await s.roles(), ['entry', 'manual', 'manual', 'manual']);
});

test('ampliada a mano y cerrada su parte por el SL: la siguiente señal de cierre no toca lo del usuario', { skip }, async (t) => {
  const s = await setup(t, { stopLossPct: 2 });
  await s.step('long');
  await s.age();
  s.trade(2);
  s.trade(-1, { oid: s.market.slOid, price: 98 });
  await s.push(...s.market.fills);
  assert.equal(await s.record(), null);
  for (const signal of ['close', 'short', 'long']) await s.step(signal);
  assert.deepEqual([s.ex.closes.length, s.market.held], [0, 2]);
});

test('lo mismo si el WebSocket no avisó: se repasan las ejecuciones antes de decidir', { skip }, async (t) => {
  const s = await setup(t, { stopLossPct: 2 });
  await s.step('long');
  await s.age();
  s.trade(2);
  s.trade(-1, { oid: s.market.slOid, price: 98 });
  await s.step('close');
  assert.deepEqual([s.ex.closes.length, s.market.held, await s.record()], [0, 2, null]);
});

for (const [name, cut] of [
  ['el repaso falla', (s) => s.offline()],
  ['no queda peso de Hyperliquid', (s, t) => {
    const { getSnapshot } = hlWeightBudget;
    s.online = () => { hlWeightBudget.getSnapshot = getSnapshot; };
    t.after(s.online);
    hlWeightBudget.getSnapshot = () => ({ used: 700, hardLimit: 1200 });
  }],
]) {
  test(`ampliada y sin ejecuciones al día (${name}): no cierra, avisa una vez y lo aplica al saberse`, { skip }, async (t) => {
    const s = await setup(t, { stopLossPct: 2 });
    await s.step('long');
    await s.age();
    const candle = (await s.botRow(s.id)).last_candle_at;
    cut(s, t);
    s.trade(2);
    s.trade(-1, { oid: s.market.slOid, price: 98 });
    for (const signal of ['close', 'short', 'hold']) await s.step(signal);
    const row = await s.botRow(s.id);
    assert.deepEqual([s.ex.closes, s.market.held, row.status, row.runtime_state, row.last_candle_at], [[], 2, 'active', 'degraded', candle]);
    assert.match(row.last_error, /no envía el cierre, y lo reintentará solo.*cierra la posición entera, o redúcela hasta 1/);
    assert.ok(Number(row.next_retry_at) > Date.now());
    assert.deepEqual([await s.runs('position_not_owned'), await s.runs('close_deferred')], [1, 1]);
    s.online();
    await s.step('hold');
    assert.deepEqual([s.ex.closes, s.market.held, await s.record()], [[], 2, null], 'lo que queda es del usuario');
  });
}

test('un cierre aplazado se envía al confirmarse que su parte sigue abierta, aunque la señal ya no lo pida', { skip }, async (t) => {
  const s = await setup(t, { stopLossPct: 2 });
  await s.step('long');
  await s.age();
  s.trade(2);
  await s.step('hold');
  s.offline();
  await s.step('close');
  await s.step('hold');
  assert.deepEqual(s.ex.closes, []);
  assert.equal(await s.runs('position_not_owned'), 2, 'el de ampliada y el del cierre aplazado');
  s.online();
  await s.step('hold');
  assert.deepEqual([s.ex.closes.map(({ size }) => size), s.market.held], [[1], 2]);
  await s.step('hold');
  assert.equal(s.ex.closes.length, 1);
});

test('si la estrategia vuelve a pedir el mismo lado, el cierre aplazado se descarta', { skip }, async (t) => {
  const s = await setup(t);
  await s.step('long');
  await s.age();
  s.trade(2);
  s.offline();
  for (const signal of ['close', 'long']) await s.step(signal);
  s.online();
  await s.step('hold');
  assert.deepEqual(s.ex.closes, []);
});

test('una posición solo suya se cierra sin ejecuciones y sin esperarlas', { skip }, async (t) => {
  const s = await setup(t);
  await s.step('long');
  await s.age();
  let reads = 0;
  s.ex.reader.getUserFillsByTime = () => { reads += 1; return new Promise(() => {}); };
  await s.step('close');
  assert.deepEqual([s.ex.closes.length, s.market.held, reads], [1, 0, 0]);
});

test('las ejecuciones han de explicar la posición que se ve: si falta alguna, no cierra', { skip }, async (t) => {
  const s = await setup(t, { stopLossPct: 2 });
  await s.step('long');
  await s.age();
  s.trade(2);
  s.trade(-1, { oid: s.market.slOid });
  const late = s.market.fills.pop();
  await s.step('close');
  assert.deepEqual(s.ex.closes, []);
  s.market.fills.push(late);
  await s.step('close');
  assert.deepEqual([s.ex.closes, await s.record()], [[], null]);
});

test('un SL ejecutado con otro oid se reconoce por lado, tamaño y hora', { skip }, async (t) => {
  const s = await setup(t, { stopLossPct: 2, takeProfitPct: 4 });
  await s.step('long');
  await s.age();
  s.trade(2);
  const parts = [s.trade(-0.4, { oid: 777, price: 98 }), s.trade(-0.6, { oid: 777, price: 98 })];
  s.market.status[s.market.slOid] = s.executed(parts[1]);
  await s.push(...s.market.fills);
  assert.deepEqual([await s.roles(), (await s.record()).size], [['entry', 'manual', 'manual', 'manual'], 1]);
  await s.step('close');
  assert.deepEqual([s.ex.closes, s.market.held, await s.record()], [[], 2, null]);
  assert.deepEqual(await s.roles(), ['entry', 'manual', 'stop', 'stop']);
});

test('un SL ejecutado con otro oid justo después de un repaso: no cierra hasta preguntar por él', { skip }, async (t) => {
  const s = await setup(t, { stopLossPct: 2 });
  await s.step('long');
  await s.age();
  assert.equal(await s.sync(), true);
  let asked = 0;
  const { getOrderStatus } = s.ex.reader;
  s.ex.reader.getOrderStatus = (id) => { asked += 1; return getOrderStatus(id); };
  botFills.limits.minIntervalMs = 10_000; // el repaso anterior aún vale como reciente
  await s.push(s.trade(2));
  const fill = s.trade(-1, { oid: 777, price: 98 });
  s.market.status[s.market.slOid] = s.executed(fill);
  await s.push(fill);
  await s.step('close');
  assert.deepEqual([s.ex.closes, s.market.held, asked], [[], 2, 0]);
  assert.match((await s.botRow(s.id)).last_error, /no envía el cierre/);
  botFills.limits.minIntervalMs = 0;
  await s.step('hold');
  assert.deepEqual([s.ex.closes, s.market.held, await s.record()], [[], 2, null]);
});

test('sin SL ni TP que preguntar, un fill manual recién llegado no aplaza el cierre', { skip }, async (t) => {
  const s = await setup(t);
  await s.step('long');
  await s.age();
  await s.sync();
  botFills.limits.minIntervalMs = 10_000;
  await s.push(s.trade(2));
  await s.step('close');
  assert.deepEqual([s.ex.closes.map(({ size }) => size), s.market.held], [[1], 2]);
});

test('sin constar cuánto abrió, no cierra si sus ejecuciones no cubren lo registrado', { skip }, async (t) => {
  const s = await setup(t);
  await s.step('long');
  await s.age();
  s.trade(2);
  s.trade(-2.6); // 2 ajenos y 0,6 suyos
  s.trade(2);
  await s.pool.query("UPDATE bot_instances SET managed_position_json = managed_position_json - 'openedSize'");
  await s.step('close');
  assert.deepEqual([s.ex.closes, s.market.held], [[], 2.4]);
  s.trade(-2); // reducida a lo que le queda: solo suya, se cierra ya
  s.offline();
  await s.step('close');
  assert.deepEqual([s.ex.closes.length, s.market.held], [1, 0]);
});

for (const [name, prepare] of [
  ['dos fills cuadran', (s) => { s.market.status[s.market.slOid] = s.executed(s.trade(-1)); s.trade(-1); }],
  ['ninguno cuadra', (s) => { s.market.status[s.market.slOid] = s.executed(s.trade(-2)); }],
  ['el que cuadra es de otra hora', (s) => { s.trade(-1); s.market.status[s.market.slOid] = s.executed({ time: s.market.time + 60_000 }); s.trade(-0.4); s.trade(-0.6); }],
  ['el exchange no lo conoce', (s) => { s.trade(-2); s.market.status[s.market.slOid] = { status: 'unknownOid' }; }],
]) {
  test(`un SL ejecutado sin saber con qué fills (${name}): no cierra y lo dice; con la posición reducida a su parte, sí`, { skip }, async (t) => {
    const s = await setup(t, { stopLossPct: 2 });
    await s.step('long');
    await s.age();
    s.trade(4);
    prepare(s);
    for (const signal of ['close', 'close']) await s.step(signal);
    assert.deepEqual([s.ex.closes, s.market.held], [[], 3]);
    assert.match((await s.botRow(s.id)).last_error, /no confirman que su parte \(1\) siga abierta/);
    s.trade(-2); // lo que pide el aviso
    await s.step('hold');
    assert.deepEqual([s.ex.closes.length, s.market.held], [1, 0]);
  });
}

test('con su SL aún abierto, lo vendido a mano es manual y el cierre sale', { skip }, async (t) => {
  const s = await setup(t, { stopLossPct: 2 });
  await s.step('long');
  await s.age();
  s.trade(2);
  s.trade(-1);
  await s.step('close');
  assert.deepEqual([s.ex.closes.map(({ size }) => size), s.market.held], [[1], 1]);
});

test('una salida hecha a mano que no se pudo leer al desaparecer la posición se recoge después', { skip }, async (t) => {
  const s = await setup(t);
  await s.step('long');
  await s.push(s.market.fills[0]);
  await s.age();
  s.offline();
  s.trade(-1);
  await s.step('hold');
  assert.equal(await s.record(), null);
  // Y el usuario opera después por su cuenta.
  const foreign = [s.trade(2), s.trade(-1)];
  await s.push(foreign[1]);
  assert.deepEqual(await s.roles(), ['entry']);
  s.online();
  await botFills.syncOpenPositions(0);
  await eventually(async () => assert.deepEqual(await s.roles(), ['entry', 'manual']));
  const [operation] = operationsFromFills(await botFillsRepository.listByBot(1, s.id));
  assert.deepEqual([operation.status, operation.exits[0].reason], ['closed', 'manual']);
  await s.push(s.trade(-0.5));
  await s.sync();
  assert.deepEqual(await s.roles(), ['entry', 'manual'], 'lo ajeno posterior no es suyo');
  assert.deepEqual(await botFillsRepository.listOpenPeriods(1, 1), []);
});

test('una salida que tarda en publicarse se vuelve a buscar sola', { skip }, async (t) => {
  const s = await setup(t);
  await s.step('long');
  await s.age();
  s.trade(-1);
  const late = s.market.fills.pop();
  Object.assign(botFills.limits, { afterOrderMs: 10, retryMs: 20 });
  await s.step('hold');
  assert.deepEqual([await s.record(), await s.roles()], [null, ['entry']]);
  s.market.fills.push(late);
  await eventually(async () => assert.deepEqual(await s.roles(), ['entry', 'manual']));
});

test('lo pendiente de una cuenta se recoge aunque el bot ya opere en otra', { skip }, async (t) => {
  const s = await setup(t);
  await s.step('long');
  await s.age();
  s.offline();
  s.trade(-1);
  await s.step('hold');
  await s.runtime.pause();
  await botsService.updateBot(1, s.id, { ...INPUT, accountId: 2 });
  await botFills.recordOrder({ userId: 1, botId: s.id, accountId: 2, asset: 'BTC', role: 'entry', oid: 9 });
  s.online();
  const { fills } = s.market;
  s.market.fills = [];
  assert.equal(await botFills.syncFills({ userId: 1, accountId: 2 }), true);
  s.market.fills = fills;
  await s.pool.query('UPDATE bot_fill_syncs SET synced_until = synced_until + 600000');
  await s.sync();
  assert.deepEqual(await s.roles(), ['entry', 'manual']);
});

test('una reducción manual de una posición ampliada quita primero lo ajeno', { skip }, async (t) => {
  const s = await setup(t);
  await s.step('long');
  await s.push(s.market.fills[0], s.trade(2), s.trade(-1));
  assert.equal((await s.record()).size, 1);
  await s.push(s.trade(-1.5));
  assert.equal((await s.record()).size, 0.5);
});

test('fills repetidos, desordenados o atrasados no cambian un registro que ya los refleja', { skip }, async (t) => {
  const s = await setup(t, { stopLossPct: 2 });
  await s.step('long');
  await s.age();
  const partial = s.trade(-0.4, { oid: s.market.slOid });
  // La lectura del exchange ve el cierre antes que los fills.
  s.offline();
  await s.step('hold');
  assert.equal((await s.record()).size, 0.6);
  await s.push(partial);
  await s.push(s.market.fills[0]);
  await s.push(partial, s.market.fills[0]);
  assert.equal((await s.record()).size, 0.6, 'no se descuenta dos veces');
});

test('los fills de una posición anterior, al llegar tarde, no tocan la actual', { skip }, async (t) => {
  const s = await setup(t, { stopLossPct: 2 });
  await s.step('long');
  const old = [s.market.fills[0], s.trade(-1, { oid: s.market.slOid })];
  const foreign = [s.trade(1), s.trade(-1)]; // a mano, ya sin posición del bot
  s.offline();
  await s.age();
  await s.step('hold');
  assert.equal(await s.record(), null);
  await s.step('long');
  const current = await s.record();
  await s.push(s.market.fills.at(-1));
  await s.push(...old, ...foreign);
  await s.push(...foreign, ...old);
  assert.deepEqual(await s.record(), current);
  assert.deepEqual(await s.roles(), ['entry', 'stop', 'entry'], 'lo hecho a mano fuera de una posición suya no se guarda');
});

test('un fill manual que llega antes que el de la entrada no se atribuye a ciegas; el repaso lo recoge', { skip }, async (t) => {
  const s = await setup(t);
  await s.step('long');
  const manual = s.trade(-0.25);
  await s.push(manual);
  assert.deepEqual([await s.roles(), (await s.record()).size], [[], 1]);
  await s.sync();
  assert.deepEqual([await s.roles(), (await s.record()).size], [['entry', 'manual'], 0.75]);
});

test('lo que llega durante una evaluación se aplica al acabar, no a mitad de una orden', { skip }, async (t) => {
  const s = await setup(t, { stopLossPct: 2 });
  await s.step('long');
  await s.push(s.market.fills[0]);
  await s.age();
  s.trade(2);
  const { close } = s.ex;
  let during;
  s.ex.close = async (...args) => {
    await botFills.ingestFills({ userId: 1, accountId: 1, fills: [s.trade(-0.5, { oid: s.market.slOid })] });
    await new Promise((resolve) => { setTimeout(resolve, 100); });
    during = s.runtime.managed.size;
    throw Object.assign(new Error('rechazada'), { exchangeRejected: true, args });
  };
  await s.step('close');
  s.ex.close = close;
  assert.equal(during, 1);
  assert.equal((await s.record()).size, 0.5);
});

test('un registro más nuevo en la base no se pisa', { skip }, async (t) => {
  const s = await setup(t, { stopLossPct: 2 });
  await s.step('long');
  const newer = { side: 'short', size: 3, openedAt: 9 };
  await s.pool.query('UPDATE bot_instances SET managed_position_json = $1', [JSON.stringify(newer)]);
  await s.push(s.market.fills[0], s.trade(-1, { oid: s.market.slOid }));
  assert.deepEqual(await s.record(), newer);
});

test('si la base falla, la orden sigue, se avisa y al volver se guarda', { skip }, async (t) => {
  const s = await setup(t, { stopLossPct: 2 });
  const { saveOrder } = botFillsRepository;
  const { warn } = logger;
  const warnings = [];
  logger.warn = (event, ...rest) => { warnings.push(event); return warn(event, ...rest); };
  botFillsRepository.saveOrder = async () => { throw new Error('base caída'); };
  t.after(() => { botFillsRepository.saveOrder = saveOrder; logger.warn = warn; });
  const result = await s.step('long');
  assert.equal(result.execution.action, 'open_long');
  assert.deepEqual(s.ex.orders, ['open_long', 'sltp']);
  await eventually(() => assert.equal(warnings.filter((event) => event === 'bot_order_record_failed').length, 4));
  botFillsRepository.saveOrder = saveOrder;
  await s.push(s.market.fills[0]);
  assert.deepEqual(await s.roles(), ['entry']);
});

test('una orden no espera a la base: con su registro colgado, sale igual', { skip }, async (t) => {
  const s = await setup(t);
  const { saveOrder } = botFillsRepository;
  let release;
  const hung = new Promise((resolve) => { release = resolve; });
  botFillsRepository.saveOrder = async (...args) => { await hung; return saveOrder(...args); };
  t.after(() => { botFillsRepository.saveOrder = saveOrder; });
  const result = await s.step('long');
  assert.equal(result.execution.action, 'open_long');
  release();
  await s.push(s.market.fills[0]);
  assert.deepEqual(await s.roles(), ['entry']);
});

test('entrada cuya respuesta se pierde: su fill espera, y el repaso averigua la orden por su cloid', { skip }, async (t) => {
  const s = await setup(t);
  const { open } = s.ex;
  s.ex.open = (args) => { open(args); throw new Error('timeout'); };
  await s.step('long');
  assert.equal((await s.record()).side, 'long', 'la lectura de la cuenta la confirma, como antes');
  await s.push(s.market.fills[0]);
  assert.deepEqual(await s.roles(), [], 'no se da por manual');
  assert.equal(await s.sync(), true);
  assert.deepEqual(await s.roles(), ['entry']);
  await s.push(s.trade(-0.5));
  assert.equal((await s.record()).size, 0.5);
});

test('cierre cuya respuesta se pierde: su fill no se da por manual y acaba siendo la salida', { skip }, async (t) => {
  const s = await setup(t);
  await s.step('long');
  await s.push(s.market.fills[0]);
  const { close } = s.ex;
  s.ex.close = (...args) => { close(...args); throw new Error('timeout'); };
  await s.step('close');
  await s.pool.query('UPDATE bot_instances SET managed_position_json = $1', [JSON.stringify({ side: 'long', size: 1, openedAt: 5, entryId: s.runtime.managed?.entryId ?? (await s.pool.query("SELECT cloid FROM bot_orders WHERE role = 'entry'")).rows[0].cloid, openedSize: 1 })]);
  await s.push(s.market.fills[1]);
  assert.deepEqual(await s.roles(), ['entry']);
  await s.sync();
  assert.deepEqual(await s.roles(), ['entry', 'exit']);
});

test('al arrancar también se repasa un bot en pausa con posición; al eliminarlo, antes de perder su registro', { skip }, async (t) => {
  const s = await setup(t);
  await s.step('long');
  await s.age();
  await s.runtime.pause();
  await botRegistry.destroy(1, s.id);
  await botFills.syncOpenPositions(0);
  await eventually(async () => assert.deepEqual(await s.roles(), ['entry']));
  s.trade(-1);
  botFills.limits.afterOrderMs = 10; // si el del arranque sigue en marcha, hace falta otro
  await botsService.deleteBot(1, s.id);
  await eventually(async () => assert.deepEqual(await s.roles(), ['entry', 'manual']));
  const [operation] = operationsFromFills(await botFillsRepository.listByBot(1, s.id));
  assert.equal(operation.status, 'closed');
});

test('una orden rechazada o que el exchange no conoce deja de esperarse', { skip }, async (t) => {
  const s = await setup(t);
  const { open } = s.ex;
  s.ex.open = () => { throw Object.assign(new Error('margen'), { exchangeRejected: true }); };
  await s.step('long');
  const orders = async () => (await s.pool.query('SELECT * FROM bot_orders')).rows;
  await eventually(async () => assert.equal((await orders()).length, 0));
  s.ex.open = () => { throw new Error('timeout'); };
  await s.step('long');
  await s.sync();
  assert.equal((await orders()).length, 1, 'aún puede aparecer');
  await s.pool.query('UPDATE bot_orders SET created_at = created_at - 200000');
  await s.sync();
  assert.equal((await orders()).length, 0);
  s.ex.open = open;
});

test('un fill guardado como manual recupera su papel al conocerse su orden', { skip }, async (t) => {
  const s = await setup(t);
  await s.step('long');
  const fill = s.trade(-0.5, { oid: 777 });
  await s.push(s.market.fills[0], fill);
  assert.deepEqual(await s.roles(), ['entry', 'manual']);
  await botFills.recordOrder({ userId: 1, botId: s.id, accountId: 1, asset: 'BTC', role: 'stop', oid: 777 });
  assert.deepEqual(await s.roles(), ['entry', 'stop']);
});

for (const [name, change] of [
  ['otra cuenta con la misma wallet', `INSERT INTO hyperliquid_accounts(id,user_id,alias,address,created_at,updated_at) VALUES (9,2,'Copia',' ${ADDRESS.toUpperCase().replace('0X', '0x')}',1,1)`],
  ['wallet de coberturas', "UPDATE wallet_purposes SET purpose = 'hedge'"],
  ['wallet sin uso asignado', 'DELETE FROM wallet_purposes'],
]) {
  test(`${name}: no se guarda nada ni se toca ningún bot, ni se consulta a Hyperliquid`, { skip }, async (t) => {
    const s = await setup(t, { stopLossPct: 2 });
    await s.step('long');
    const before = await s.record();
    await s.pool.query(change);
    s.trade(-1, { oid: s.market.slOid });
    await s.push(...s.market.fills);
    assert.equal(await s.sync(), true);
    assert.deepEqual([await s.stored(), await s.record(), s.market.reads], [[], before, 0]);
  });
}

test('la cuenta de otro usuario u otros activos no tocan al bot, ni un fill ilegible para el resto', { skip }, async (t) => {
  const s = await setup(t);
  await s.step('long');
  const [entry] = s.market.fills;
  await botFills.ingestFills({ userId: 2, accountId: 1, fills: [entry] });
  assert.deepEqual(await s.stored(), []);
  const reduce = s.trade(-0.5);
  await s.push(entry, { ...reduce, coin: 'ETH' }, { ...reduce, tid: 8, sz: 'x' }, { ...reduce, tid: 2 ** 60 }, null);
  assert.deepEqual([await s.roles(), (await s.record()).size], [['entry'], 1]);
});

test('con dos bots con posición en el mismo activo, un fill desconocido no es de ninguno', { skip }, async (t) => {
  const s = await setup(t);
  await s.step('long');
  const other = await botsService.createBot(1, INPUT);
  await s.pool.query('UPDATE bot_instances SET managed_position_json = $1 WHERE id = $2', [JSON.stringify({ side: 'long', size: 1, openedAt: 1 }), other.id]);
  await s.push(s.market.fills[0], s.trade(-0.5));
  assert.deepEqual([await s.roles(), (await s.record()).size], [['entry'], 1]);
});

test('con el bot en pausa: se guarda y baja su registro; al activar no toma como suya la del usuario', { skip }, async (t) => {
  const s = await setup(t, { stopLossPct: 2 });
  await s.step('long');
  await s.age();
  await s.runtime.pause();
  s.trade(-1, { oid: s.market.slOid });
  s.trade(1); // el usuario abre otra igual
  await assert.rejects(s.runtime.activate(), { status: 400 });
  assert.equal(await s.record(), null);
});

/** Pausa el bot y reinicia: su runtime deja de estar cargado. */
async function unload(s) {
  await s.runtime.pause();
  await botRegistry.destroy(1, s.id);
}

/** El registro, en cuanto deje de ser `previous` (o al agotarse la espera). */
async function nextRecord(s, previous) {
  for (let i = 0; i < 100; i += 1) {
    const record = await s.record();
    if (record?.size !== previous) return record;
    await new Promise((resolve) => { setTimeout(resolve, 20); });
  }
  return s.record();
}

test('en pausa y sin cargar tras reiniciar: un SL o un cierre a mano se ven, sin cargarlo', { skip }, async (t) => {
  const s = await setup(t, { stopLossPct: 2 });
  await s.step('long');
  await s.push(s.market.fills[0]);
  await unload(s);
  await s.push(s.trade(-0.4));
  assert.equal((await nextRecord(s, 1)).size, 0.6);
  assert.deepEqual((await botsService.getBot(1, s.id)).managedPosition.size, 0.6);
  await s.push(s.trade(-0.6, { oid: s.market.slOid, price: 98 }));
  assert.equal(await nextRecord(s, 0.6), null);
  const bot = await botsService.getBot(1, s.id);
  assert.deepEqual([bot.managedPosition, bot.status, botRegistry.get(1, s.id)], [null, 'paused', null]);
  assert.deepEqual(await botsService.deleteBot(1, s.id), { removed: true });
});

const ACTIONS = {
  archivar: (id) => botsService.deleteBot(1, id),
  editar: (id) => botsService.updateBot(1, id, { stopLossPct: 3 }),
  'actualizar la versión': (id) => botsService.updateBotVersion(1, id),
};

/**
 * En pausa y sin cargar, su posición se cierra sin que nadie lo haya visto aún: lo ve
 * el repaso que hace la propia acción. `during` corre cuando ya se corrigió el registro.
 */
async function closedUnseen(t, { marker = null, during = () => {} } = {}) {
  const s = await setup(t, { stopLossPct: 2 });
  await s.step('long');
  await s.push(s.market.fills[0]);
  await s.age();
  await unload(s);
  if (marker) await s.pool.query('UPDATE bot_instances SET runtime_context_json = $1', [JSON.stringify({ pendingProtection: marker })]);
  s.trade(-1, { oid: s.market.slOid, price: 98 });
  s.ex.beforeRead = async () => {
    s.ex.beforeRead = null;
    await eventually(async () => {
      const row = await s.botRow(s.id);
      assert.deepEqual([row.managed_position_json, JSON.parse(row.runtime_context_json || '{}').pendingProtection], [null, undefined]);
    });
    await during(s);
  };
  return s;
}

const MARKER = { asset: 'BTC', accountId: 1, side: 'long', referencePrice: 100, confirmed: true, since: 1 };
for (const [name, act] of Object.entries(ACTIONS)) {
  for (const marker of [null, MARKER]) {
    test(`${name} justo tras cerrarse su posición${marker ? ', que estaba sin SL/TP' : ''}: ver el cierre no cuenta como un cambio ajeno`, { skip }, async (t) => {
      const s = await closedUnseen(t, { marker });
      await act(s.id);
      assert.equal(await s.record(), null);
      assert.equal(s.ex.beforeRead, null, 'el cierre se vio durante la acción');
    });
  }

  test(`${name} mientras otro edita el bot de verdad se rechaza, aunque a la vez se vea el cierre`, { skip }, async (t) => {
    const s = await closedUnseen(t, { during: ({ id }) => botsService.updateBot(1, id, { sizeUsd: 777 }) });
    await assert.rejects(act(s.id), { status: 409, code: 'BOT_CHANGED' });
    const row = await s.botRow(s.id);
    assert.deepEqual([Number(row.size), Number(row.stop_loss_pct), row.archived_at], [777, 2, null], 'queda lo del otro');
  });
}

test('un bot activo sin cargar no se toca: lo revisa al cargarse', { skip }, async (t) => {
  const s = await setup(t);
  await s.step('long');
  await botRegistry.destroy(1, s.id);
  await s.push(s.market.fills[0], s.trade(-1));
  await new Promise((resolve) => { setTimeout(resolve, 200); });
  assert.equal((await s.record()).size, 1);
  assert.equal(botRegistry.get(1, s.id), null, 'ni arranca');
});

test('repaso: una vez por cuenta a la vez, desde el último, y sin gastar el peso de las coberturas', { skip }, async (t) => {
  const s = await setup(t);
  assert.equal(await s.sync(), true);
  assert.equal(s.market.reads, 0, 'sin órdenes no hay nada que repasar');
  await s.step('long');
  await Promise.all([s.sync(), s.sync(), s.sync()]);
  assert.equal(s.market.reads, 2);
  botFills.limits.minIntervalMs = 60_000;
  assert.equal(await s.sync(), false);
  botFills.limits.minIntervalMs = 0;

  const starts = [];
  const read = s.ex.reader.getUserFillsByTime;
  s.ex.reader.getUserFillsByTime = (args) => { starts.push(args.startTime); return read(args); };
  await s.sync();
  assert.ok(Date.now() - starts[0] < 65_000);

  const { getSnapshot } = hlWeightBudget;
  hlWeightBudget.getSnapshot = () => ({ used: 700, hardLimit: 1200 });
  t.after(() => { hlWeightBudget.getSnapshot = getSnapshot; });
  assert.equal(await s.sync(), false);
  assert.equal(starts.length, 2, 'una con fills y otra que no trae nada nuevo');
});

test('repaso: pagina hasta un máximo y sigue donde lo dejó; un fallo no avanza', { skip }, async (t) => {
  const s = await setup(t);
  await s.step('long');
  const cursor = async () => Number((await s.pool.query('SELECT synced_until FROM bot_fill_syncs')).rows[0].synced_until);
  const [entry] = s.market.fills;
  const base = entry.time;
  const starts = [];
  s.ex.reader.getUserFillsByTime = async ({ startTime }) => {
    starts.push(startTime);
    // Siempre hay otra página llena, de otro activo.
    return Array.from({ length: 2000 }, (_, i) => ({ ...entry, coin: 'ETH', tid: starts.length * 10_000 + i, oid: 5, time: base + starts.length * 1000 }));
  };
  assert.equal(await s.sync(), false);
  assert.equal(starts.length, 6);
  assert.deepEqual(starts.slice(1), [1, 2, 3, 4, 5].map((page) => base + page * 1000));
  assert.equal(await cursor(), base + 6000);
  s.offline();
  assert.equal(await s.sync(), false);
  assert.equal(await cursor(), base + 6000);
});

test('repaso: con páginas más cortas que el límite documentado no se deja nada', { skip }, async (t) => {
  const s = await setup(t);
  await s.step('long');
  for (let i = 0; i < 1200; i += 1) s.trade(i % 2 ? -0.1 : 0.1);
  s.trade(-1);
  const { getUserFillsByTime: read } = s.ex.reader;
  s.ex.reader.getUserFillsByTime = async (args) => (await read(args)).slice(0, 500);
  assert.equal(await s.sync(), true);
  assert.equal((await s.stored()).length, 1202);
  assert.equal(await s.record(), null);
});

test('archivar un bot conserva su historial, y la cuenta con la que operó no se puede borrar', { skip }, async (t) => {
  const s = await setup(t);
  await s.step('long');
  await s.step('close');
  await s.sync();
  await s.runtime.pause();
  await botsService.deleteBot(1, s.id);
  assert.deepEqual(await s.roles(), ['entry', 'exit']);
  await assert.rejects(accountsService.deleteAccount(1, 1), (err) => err.status === 400 && /historial/.test(err.message));
  const { rows } = await s.pool.query(`SELECT confdeltype FROM pg_constraint
    WHERE contype = 'f' AND conrelid IN ('bot_orders'::regclass, 'bot_fills'::regclass, 'bot_fill_syncs'::regclass)`);
  assert.deepEqual([rows.length, rows.every((row) => row.confdeltype === 'r')], [7, true]);
});

test('el cliente pide los fills por tiempo, sin reintentar, y apunta su peso', async (t) => {
  const client = new HyperliquidService({ address: ADDRESS });
  const posts = [];
  client._post = async (_url, body, options) => { posts.push([body, options]); return Array.from({ length: 45 }, () => ({})); };
  const { record } = hlWeightBudget;
  const weights = [];
  hlWeightBudget.record = (endpoint, options) => weights.push([endpoint, options]);
  t.after(() => { hlWeightBudget.record = record; });
  await client.getUserFillsByTime({ startTime: 5 });
  await client.getOrderStatus('0xabc');
  assert.deepEqual(posts, [
    [{ type: 'userFillsByTime', user: ADDRESS, startTime: 5 }, { endpoint: 'userFillsByTime', maxRetries: 0 }],
    [{ type: 'orderStatus', user: ADDRESS, oid: '0xabc' }, { endpoint: 'orderStatus', maxRetries: 0 }],
  ]);
  assert.deepEqual(weights, [['userFillsByTime', { weightOverride: 2 }]]);
});

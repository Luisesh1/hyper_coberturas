/**
 * Un bot opera su posición y solo la suya. Contra Postgres desechable
 * (BOTS_TEST_DATABASE_URL), con el exchange simulado.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const botsService = require('../src/services/bots.service');
const botRegistry = require('../src/services/bot.registry');
const botsRepository = require('../src/repositories/bots.repository');
const { BotRuntime } = require('../src/services/bot.service');
const { position, setupLab } = require('./helpers/bot-lab');

const DATABASE_URL = process.env.BOTS_TEST_DATABASE_URL;
const skip = !DATABASE_URL && 'BOTS_TEST_DATABASE_URL no definido';
const INPUT = { strategyId: 1, accountId: 1, asset: 'BTC', timeframe: '1h', sizeUsd: 100, leverage: 1, params: {} };

/** Un bot activo de 1 BTC por entrada. `age()` hace que su registro deje de ser reciente. */
async function setup(t, extra = {}) {
  const lab = await setupLab(t, DATABASE_URL);
  const bot = await botsService.createBot(1, { ...INPUT, ...extra });
  const events = [];
  const tg = { notifyBotRuntimeEvent: (event, _bot, payload) => events.push({ event, ...payload }) };
  const load = async () => {
    const runtime = new BotRuntime(1, await botsRepository.getById(1, bot.id), { tg });
    t.after(() => runtime.destroy());
    return runtime;
  };
  const state = { runtime: await load() };
  await state.runtime.activate();
  state.runtime.stopLoop();
  return {
    ...lab, id: bot.id, state, events, load,
    step: (signal) => { lab.ex.signal = signal; return state.runtime.evaluateLatest({ force: true }); },
    row: () => lab.botRow(bot.id),
    // Sin la identidad de la entrada, que es aleatoria: la prueba bot-fills.service.test.js.
    record: async () => {
      const { entryId: _id, openedSize: _opened, ...record } = (await lab.botRow(bot.id)).managed_position_json ?? {};
      return record.side ? record : null;
    },
    setRecord: (record) => lab.pool.query('UPDATE bot_instances SET managed_position_json = $1', [record && JSON.stringify(record)]),
    age: () => lab.pool.query(`UPDATE bot_instances SET managed_position_json = managed_position_json || '{"openedAt":5}'
      || CASE WHEN managed_position_json ? 'settleFrom' THEN '{"settleFrom":5}'::jsonb ELSE '{}'::jsonb END`),
    warnings: () => events.filter((item) => item.event === 'runtime_warning' && item.stage === 'position'),
    runs: async (action) => (await lab.pool.query('SELECT * FROM bot_runs WHERE action = $1 ORDER BY id', [action])).rows,
  };
}

const own = (side, size) => ({ side, size, openedAt: 5, entryPrice: 100 });
const sizes = (ex) => ex.closes.map(({ side, size }) => [side, Number(Number(size).toFixed(6))]);

// ── El registro no se pierde por el precio ───────────────────────────────────

test('invertir tras un cierre parcial: el precio medio de la orden no es el de la posición y sigue siendo suya', { skip }, async (t) => {
  const s = await setup(t);
  await s.step('long');
  s.ex.close = () => ({ action: 'close', closedSide: 'long', closedSize: 0.6, requestedSize: 1, partial: true });
  // Quedaban 0,4 largos: la venta de 1 llena 0,4 a 99,9 y 0,6 a 99,7.
  s.ex.open = () => { s.ex.positions = [position('short', 0.6, { entryPrice: 99.7 })]; return { filledQty: 1, result: { avgPx: 99.78 } }; };
  await s.step('short');
  await s.age();
  await s.step('hold');
  assert.deepEqual(await s.record(), { side: 'short', size: 0.6, openedAt: 5, entryPrice: 99.7 });
  await s.state.runtime.pause();
  await s.state.runtime.activate();
  s.ex.close = null;
  await s.step('close');
  assert.deepEqual(s.ex.positions, []);
  assert.deepEqual(s.warnings(), []);
});

test('con SL: una inversión sobre un cierre parcial tampoco la da por ajena al reintentar el SL', { skip }, async (t) => {
  const s = await setup(t, { stopLossPct: 2 });
  await s.step('long');
  s.ex.close = () => ({ action: 'close', closedSide: 'long', closedSize: 0.6, requestedSize: 1, partial: true });
  s.ex.open = () => { s.ex.positions = [position('short', 0.6, { entryPrice: 99.7 })]; return { filledQty: 1, result: { avgPx: 99.78 } }; };
  s.ex.sltp = async () => { throw Object.assign(new Error('rechazado'), { exchangeRejected: true }); };
  await s.step('short');
  s.ex.sltp = null;
  await s.step('hold');
  assert.equal((await s.runs('protection_confirmed')).length, 1);
  assert.equal((await s.runs('protection_not_needed')).length, 0);
});

test('un pequeño añadido manual (hasta el 101 %) no la deja sin dueño', { skip }, async (t) => {
  const s = await setup(t);
  await s.step('long');
  await s.age();
  s.ex.positions = [position('long', 1.005, { entryPrice: 100.03 })];
  await s.step('hold');
  assert.deepEqual(await s.record(), { side: 'long', size: 1, openedAt: 5, entryPrice: 100.03 });
  await s.state.runtime.pause();
  await s.state.runtime.activate();
  await s.step('close');
  assert.deepEqual([sizes(s.ex), s.ex.positions], [[['long', 1.005]], []], 'se cierra entera, sin dejar restos');
});

test('cerrada y reabierta a mano del mismo lado con el bot pausado: se toma como suya si no pasa del 101 %', { skip }, async (t) => {
  const s = await setup(t);
  await s.step('long');
  await s.age();
  await s.state.runtime.pause();
  s.ex.positions = [position('long', 1.5, { entryPrice: 120 })];
  await assert.rejects(s.state.runtime.activate(), { status: 400 });
  assert.equal((await s.record()).size, 1, 'rechazarla no borra el registro');
  s.ex.positions = [position('long', 0.8, { entryPrice: 120 })];
  await s.state.runtime.activate();
  assert.equal((await s.record()).size, 0.8);
});

// ── Posiciones que no son suyas ──────────────────────────────────────────────

for (const [name, record, seen] of [
  ['sin registro', null, position('long', 5)],
  ['del lado contrario al registro', own('short', 1), position('long', 5)],
]) {
  test(`una posición ajena (${name}) no se cierra, ni se invierte, ni se amplía; se avisa una vez`, { skip }, async (t) => {
    const s = await setup(t);
    await s.setRecord(record);
    s.ex.positions = [seen];
    for (const signal of ['hold', 'close', 'short', 'long']) {
      await s.step(signal);
      const row = await s.row();
      assert.equal(row.status, 'active');
      assert.match(row.last_error, /LONG.*BTC.*no abrió este bot/);
    }
    assert.deepEqual([s.ex.orders, s.ex.positions], [[], [seen]]);
    assert.equal(s.warnings().length, 1);
    assert.equal((await s.runs('position_not_owned')).length, 1);
    assert.equal((await s.runs('skip_not_owned')).length, 3);
    assert.equal((await botsService.getBot(1, s.id)).runtime.state, 'degraded');

    // Al desaparecer, vuelve a operar; si aparece otra, vuelve a avisar.
    s.ex.positions = [];
    await s.step('long');
    assert.deepEqual(s.ex.orders, ['open_long']);
    assert.equal((await s.row()).last_error, null);
    s.ex.positions = [position('short', 2)];
    await s.age();
    await s.step('close');
    assert.equal(s.warnings().length, 2);
    assert.deepEqual(s.ex.orders, ['open_long']);
  });
}

test('un fallo entre medias o reiniciar el servidor no repiten el aviso', { skip }, async (t) => {
  const s = await setup(t);
  s.ex.positions = [position('long', 5)];
  await s.step('hold');
  s.ex.down = true;
  await s.step('close');
  s.ex.down = false;
  s.state.runtime = await s.load();
  await s.step('close');
  assert.equal(s.warnings().length, 1);
  assert.deepEqual(s.ex.orders, []);
});

for (const signal of ['close', 'short']) {
  test(`ampliada a mano por encima del 101 %: ${signal} cierra solo lo suyo y no abre`, { skip }, async (t) => {
    const s = await setup(t, { stopLossPct: 2 });
    await s.step('long');
    await s.age();
    s.ex.positions = [position('long', 3, { entryPrice: 104 })];
    await s.step('hold');
    await s.step('long');
    assert.match((await s.row()).last_error, /mayor que la que abrió este bot/);
    await s.step(signal);
    assert.deepEqual(s.ex.orders, ['open_long', 'sltp', 'close'], 'ni se quita el SL ni se abre la contraria');
    assert.deepEqual(sizes(s.ex), [['long', 1]]);
    assert.equal(await s.record(), null);

    // Lo que queda ya no es suyo.
    for (const next of ['close', 'long', 'short']) await s.step(next);
    assert.deepEqual([s.ex.closes.length, Number(s.ex.positions[0].size)], [1, 2]);
    assert.equal(s.warnings().length, 1);
  });
}

test('un cierre dudoso de su parte no se repite sobre la ajena', { skip }, async (t) => {
  const s = await setup(t);
  await s.step('long');
  await s.age();
  s.ex.positions = [position('long', 3)];
  s.ex.close = () => { s.ex.positions = [position('long', 2)]; throw new Error('timeout'); };
  await s.step('close');
  s.ex.close = null;
  await s.step('close');
  assert.deepEqual([s.ex.closes.length, Number(s.ex.positions[0].size)], [1, 2]);
  assert.equal(await s.record(), null);
});

test('lo mismo si el proceso cae entre ese cierre y su registro; y si no cerró nada, se repite', { skip }, async (t) => {
  const s = await setup(t);
  await s.step('long');
  await s.age();
  s.ex.positions = [position('long', 3)];
  let during;
  s.ex.close = async () => { during = await s.record(); throw new Error('no llegó'); };
  await s.step('close');
  assert.equal((await s.record()).size, 1);
  await s.setRecord(during);
  s.ex.positions = [position('long', 2.4)];
  s.ex.close = null;
  s.state.runtime = await s.load();
  await s.step('close');
  assert.deepEqual(sizes(s.ex), [['long', 1], ['long', 0.4]]);
});

test('con su cierre sin confirmar sobre una ampliada, un respaldo no permite cerrar nada más', { skip }, async (t) => {
  const s = await setup(t);
  await s.step('long');
  await s.age();
  s.ex.positions = [position('long', 3)];
  // La orden llegó a cerrar su parte, pero la respuesta se perdió.
  s.ex.close = () => { s.ex.down = true; s.ex.positions = [position('long', 2)]; throw new Error('timeout'); };
  s.ex.cached = [position('long', 3)];
  await s.step('close');
  assert.equal((await s.record()).closingFrom, 3);
  s.ex.close = null;
  for (const signal of ['close', 'short']) await s.step(signal);
  assert.deepEqual([s.ex.closes.length, Number(s.ex.positions[0].size)], [1, 2], 'lo que queda es del usuario');
  s.ex.down = false;
  await s.step('close');
  assert.deepEqual([s.ex.closes.length, await s.record()], [1, null]);
});

// ── Nunca ignora la suya ─────────────────────────────────────────────────────

test('una entrada dudosa que aún no se ve no se repite ni gasta la vela; al verse, se opera', { skip }, async (t) => {
  const s = await setup(t);
  s.ex.open = async () => { throw new Error('timeout'); };
  await s.step('long');
  s.ex.open = null;
  const before = (await s.row()).last_candle_at;
  await s.step('long');
  assert.deepEqual(s.ex.orders, ['open_long']);
  assert.equal((await s.row()).last_candle_at, before);
  s.ex.positions = [position('long', 0.7)];
  await s.step('close');
  assert.deepEqual([s.ex.orders, s.ex.positions], [['open_long', 'close'], []]);
  assert.deepEqual(s.warnings(), []);
});

test('una entrada dudosa que nunca se llenó deja de bloquear pasado el margen', { skip }, async (t) => {
  const s = await setup(t);
  s.ex.open = async () => { throw new Error('timeout'); };
  await s.step('long');
  await s.age();
  s.ex.open = null;
  await s.step('long');
  assert.deepEqual(s.ex.orders, ['open_long', 'open_long']);
});

test('una entrada sin confirmar con una posición que no encaja no se opera, pero tampoco se olvida', { skip }, async (t) => {
  const s = await setup(t);
  s.ex.open = async () => { throw new Error('timeout'); };
  await s.step('long');
  await s.age();
  s.ex.positions = [position('long', 4)];
  for (const signal of ['close', 'short']) await s.step(signal);
  assert.deepEqual(s.ex.orders, ['open_long']);
  assert.equal(s.warnings().length, 1);
  assert.match((await s.row()).last_error, /no se puede confirmar/);
  assert.equal((await s.record()).pending, true);
  s.ex.positions = [position('long', 1)];
  await s.step('close');
  assert.deepEqual(s.ex.positions, []);
});

test('con el registro sin guardar, tras una caída o con la lectura atrasada, sigue operando la suya', { skip }, async (t) => {
  const s = await setup(t);
  const original = botsRepository.updateManagedPosition;
  t.after(() => { botsRepository.updateManagedPosition = original; });
  s.ex.open = async ({ side, size }) => {
    botsRepository.updateManagedPosition = async () => { throw new Error('DB down'); };
    s.ex.positions = [position(side, size)];
    return { filledQty: size, result: { avgPx: 100 } };
  };
  await s.step('long');
  await s.step('close');
  assert.deepEqual([s.ex.orders, s.ex.positions], [['open_long', 'close'], []]);

  // Caída: la base solo tiene la intención.
  botsRepository.updateManagedPosition = original;
  let during;
  s.ex.open = async ({ side, size }) => {
    during = await s.record();
    s.ex.positions = [position(side, size * 0.4)];
    return { filledQty: size * 0.4, result: { avgPx: 100 } };
  };
  await s.step('short');
  await s.setRecord(during);
  s.state.runtime = await s.load();
  await s.step('close');
  assert.deepEqual(s.ex.positions, []);

  // Recién abierta y aún sin verse: ni otra entrada ni un cierre perdido.
  s.ex.open = null;
  await s.step('long');
  const [seen] = s.ex.positions;
  const { length } = s.ex.orders;
  s.ex.positions = [];
  for (const signal of ['long', 'short', 'close']) await s.step(signal);
  assert.equal(s.ex.orders.length, length);
  s.ex.positions = [seen];
  await s.step('close');
  assert.deepEqual(s.ex.positions, []);
  assert.deepEqual(s.warnings(), []);
});

test('con un respaldo viejo de la cuenta no abre sobre la suya, no avisa de ajenas y cierra como mucho lo suyo', { skip }, async (t) => {
  const s = await setup(t);
  s.ex.cached = [position('long', 5)];
  s.ex.down = true;
  await s.step('close');
  assert.deepEqual([s.ex.orders, s.warnings()], [[], []]);
  s.ex.down = false;
  await s.step('long');
  await s.age();
  s.ex.down = true;
  s.ex.cached = [];
  await s.step('short');
  assert.deepEqual(s.ex.orders, ['open_long']);
  s.ex.cached = [position('long', 1)];
  s.ex.positions = [position('long', 4)];
  await s.step('close');
  assert.deepEqual(sizes(s.ex), [['long', 1]]);
});

test('ampliada entre la lectura y el cierre de una inversión: cierra lo que vio y no abre contra el resto', { skip }, async (t) => {
  const s = await setup(t);
  await s.step('long');
  await s.age();
  s.ex.down = true;
  s.ex.cached = s.ex.positions;
  s.ex.positions = [position('long', 4)];
  await s.step('short');
  assert.deepEqual([s.ex.orders, sizes(s.ex), Number(s.ex.positions[0].size)], [['open_long', 'close'], [['long', 1]], 3]);
  s.ex.down = false;
  await s.step('close');
  assert.equal(s.ex.closes.length, 1);
  assert.equal(s.warnings().length, 1);
});

test('el SL pendiente cubre solo su parte, y colocarlo no borra ni repite el aviso', { skip }, async (t) => {
  const s = await setup(t, { stopLossPct: 2 });
  const sent = [];
  s.ex.sltp = async (args) => { sent.push(args.size); throw Object.assign(new Error('rechazado'), { exchangeRejected: true }); };
  await s.step('long');
  await s.age();
  s.ex.positions = [position('long', 3)];
  await s.step('hold');
  assert.match((await s.row()).last_error, /sin .*SL.*mayor que la que abrió este bot/);
  s.ex.sltp = async (args) => { sent.push(args.size); return { result: { slOid: 1 } }; };
  await s.step('hold');
  assert.deepEqual(new Set(sent), new Set([1]));
  const row = await s.row();
  assert.equal(JSON.parse(row.runtime_context_json).pendingProtection, undefined);
  assert.match(row.last_error, /^La posición LONG en BTC es mayor/);
  assert.equal(s.warnings().length, 1);
});

test('una lectura atrasada justo después de cerrar no se toma por una posición ajena', { skip }, async (t) => {
  const s = await setup(t);
  await s.step('long');
  const late = s.ex.positions;
  await s.step('close');
  s.ex.positions = late;
  await s.step('close');
  assert.deepEqual([s.ex.orders, s.warnings()], [['open_long', 'close'], []]);
});

test('una inversión cuyo cierre falla no da por abierta una posición ajena', { skip }, async (t) => {
  const s = await setup(t);
  await s.step('long');
  s.ex.close = () => { s.ex.positions = [position('short', 5)]; throw new Error('timeout'); };
  await s.step('short');
  assert.equal((await s.runs('open_short')).length, 0);
  assert.equal((await s.runs('execution_reconciled')).length, 0);
});

// ── SL pendiente de su posición ──────────────────────────────────────────────

const markerOf = (row) => JSON.parse(row.runtime_context_json).pendingProtection;
const rejectSl = async () => { throw Object.assign(new Error('rechazado'), { exchangeRejected: true }); };

/** Con la entrada llena y el SL rechazado. `sent` recoge los SL que se envían después. */
async function setupUnprotected(t) {
  const s = await setup(t, { stopLossPct: 2 });
  const sent = [];
  s.ex.sltp = rejectSl;
  await s.step('long');
  assert.ok(markerOf(await s.row()));
  const accept = () => { s.ex.sltp = async (args) => { sent.push(args); return { result: { slOid: 1 } }; }; };
  return { ...s, sent, accept };
}

for (const aged of [false, true]) {
  test(`un añadido manual que mueve el precio de entrada no le quita el SL a su posición (${aged ? 'pasado' : 'dentro de'} el margen)`, { skip }, async (t) => {
    const s = await setupUnprotected(t);
    if (aged) await s.age();
    s.ex.positions = [position('long', 1.005, { entryPrice: 100.03 })];
    for (let i = 0; i < 2; i += 1) {
      await s.step('hold');
      const row = await s.row();
      assert.ok(markerOf(row), 'se sigue intentando');
      assert.equal(row.runtime_state, 'degraded');
      assert.match(row.last_error, /abierta sin .*SL/);
    }
    s.accept();
    await s.step('hold');
    assert.deepEqual(s.sent.map(({ side, size }) => [side, size]), [['long', 1]], 'solo por lo registrado');
    const row = await s.row();
    assert.deepEqual([markerOf(row), row.last_error, row.runtime_state], [undefined, null, 'healthy']);
  });
}

test('lo mismo con el precio ya pasado del SL: no lo envía, pero sigue avisando y lo pone si vuelve', { skip }, async (t) => {
  const s = await setupUnprotected(t);
  s.accept();
  s.ex.mark = 97;
  s.ex.positions = [position('long', 1.005, { entryPrice: 100.03 })];
  for (let i = 0; i < 2; i += 1) {
    await s.step('hold');
    const row = await s.row();
    assert.deepEqual([s.sent.length, row.runtime_state], [0, 'degraded']);
    assert.match(row.last_error, /sin .*SL.*ya superó/);
  }
  s.ex.mark = 100;
  await s.step('hold');
  assert.equal(s.sent.length, 1);
  assert.equal((await s.row()).runtime_state, 'healthy');
});

for (const [name, seen] of [['cerrada', null], ['invertida', position('short', 1)]]) {
  test(`${name} por fuera: una lectura que puede ir atrasada no quita la marca del SL`, { skip }, async (t) => {
    const s = await setupUnprotected(t);
    const { positions } = s.ex;
    s.accept();
    s.ex.positions = seen ? [seen] : [];
    await s.step('close');
    assert.ok(markerOf(await s.row()), 'recién abierta: aún puede no verse');
    assert.match((await s.row()).last_error, /sin .*SL/);
    assert.deepEqual([s.sent.length, s.ex.closes.length], [0, 0]);
    s.ex.positions = positions;
    await s.step('hold');
    assert.equal(s.sent.length, 1);
  });

  test(`${name} por fuera, pasado el margen: se quita la marca del SL`, { skip }, async (t) => {
    const s = await setupUnprotected(t);
    await s.age();
    s.accept();
    s.ex.positions = seen ? [seen] : [];
    await s.step('hold');
    const row = await s.row();
    assert.deepEqual([markerOf(row), s.sent.length], [undefined, 0]);
    if (seen) assert.match(row.last_error, /SHORT.*no abrió este bot/);
    else assert.deepEqual([row.last_error, row.runtime_state], [null, 'healthy']);
  });
}

test('una entrada que no se pudo confirmar sigue avisando, también en pausa, y recupera su SL si al final es suya', { skip }, async (t) => {
  const s = await setup(t, { stopLossPct: 2 });
  const sent = [];
  s.ex.sltp = async (args) => { sent.push(args); return { result: { slOid: 1 } }; };
  s.ex.open = async () => { throw new Error('timeout'); };
  await s.step('long');
  const before = s.events.length;
  s.ex.positions = [position('long', 4)];
  await s.step('hold');
  let row = await s.row();
  assert.deepEqual([row.runtime_state, sent.length], ['degraded', 0]);
  assert.match(row.last_error, /LONG.*BTC/);
  await s.age();
  await s.step('hold');
  assert.deepEqual(s.events.slice(before).map(({ event }) => event), ['runtime_warning'], 'un solo aviso');

  for (const action of ['pause', 'stop']) {
    await s.state.runtime[action]();
    row = await s.row();
    assert.match(row.last_error, /no se puede confirmar/);
    assert.equal(row.runtime_state, 'degraded');
  }
  await assert.rejects(s.state.runtime.activate(), { status: 400 });
  assert.match((await s.row()).last_error, /no se puede confirmar/);

  s.ex.positions = [position('long', 1)];
  await s.state.runtime.activate();
  s.state.runtime.stopLoop();
  assert.match((await s.row()).last_error, /sin .*SL/, 'es suya y no tiene SL');
  await s.step('hold');
  row = await s.row();
  assert.deepEqual([sent.length, row.last_error, row.runtime_state], [1, null, 'healthy']);
});

test('editar sin posición también retira el aviso de la entrada sin confirmar', { skip }, async (t) => {
  const s = await setup(t);
  t.after(() => botRegistry.destroyAll());
  s.ex.open = async () => { throw new Error('timeout'); };
  await s.step('long');
  await s.age();
  s.ex.positions = [position('long', 4)];
  await s.step('hold');
  await s.state.runtime.pause();
  await botRegistry.getOrCreate(1, s.id);
  s.ex.positions = [];
  await botsService.updateBot(1, s.id, { ...INPUT, asset: 'ETH' });
  await botRegistry.stop(1, s.id);
  const bot = await botsService.getBot(1, s.id);
  assert.deepEqual([bot.lastError, bot.runtime.state], [null, 'healthy']);
});

// ── Respaldo de la cuenta ────────────────────────────────────────────────────

test('sin lectura fresca no abre, no gasta la vela, avisa una vez y sigue solo al volver', { skip }, async (t) => {
  const s = await setup(t);
  s.ex.down = true;
  s.ex.cached = [];
  for (let i = 0; i < 3; i += 1) await s.step('long');
  assert.deepEqual([s.ex.orders, (await s.row()).last_candle_at, (await s.row()).status], [[], null, 'active']);
  assert.equal((await s.runs('fallback_cache_used')).length, 1);
  assert.equal(s.events.filter(({ event }) => event === 'runtime_fallback_applied').length, 1);
  s.ex.down = false;
  await s.state.runtime.evaluateLatest(); // el ciclo normal, sin forzar
  const row = await s.row();
  assert.deepEqual([s.ex.orders, row.last_error, row.runtime_state], [['open_long'], null, 'healthy']);
  assert.ok(Number(row.last_candle_at) > 0);
});

test('invertir con un respaldo cierra lo suyo y deja la apertura para la siguiente lectura fresca', { skip }, async (t) => {
  const s = await setup(t);
  await s.step('long');
  const before = (await s.row()).last_candle_at;
  s.ex.down = true;
  s.ex.cached = s.ex.positions;
  await s.step('short');
  assert.deepEqual(s.ex.orders, ['open_long', 'close']);
  assert.equal((await s.row()).last_candle_at, before);
  s.ex.down = false;
  await s.step('short');
  assert.deepEqual(s.ex.orders, ['open_long', 'close', 'open_short']);
});

for (const signal of ['short', 'close']) {
  test(`cerrar con un respaldo (${signal}) no anuncia que el bot se ha recuperado; la siguiente lectura fresca, sí`, { skip }, async (t) => {
    const s = await setup(t);
    await s.step('long');
    const recovered = () => s.events.filter(({ event }) => event === 'runtime_recovered').length;
    s.ex.down = true;
    s.ex.cached = s.ex.positions;
    await s.step(signal);
    assert.deepEqual(s.ex.orders, ['open_long', 'close']);
    assert.equal(recovered(), 0);
    const row = await s.row();
    assert.deepEqual([row.status, row.runtime_state], ['active', 'degraded']);
    assert.match(row.last_error, /HL caído/);
    s.ex.down = false;
    await s.step('hold');
    assert.deepEqual([recovered(), (await s.row()).runtime_state, (await s.row()).last_error], [1, 'healthy', null]);
  });
}

test('un respaldo con la posición ampliada no avisa de nada: puede no ser verdad ya', { skip }, async (t) => {
  const s = await setup(t);
  await s.step('long');
  await s.age();
  s.ex.down = true;
  s.ex.cached = [position('long', 3)];
  for (const signal of ['hold', 'short']) await s.step(signal);
  assert.deepEqual(s.warnings(), []);
  assert.equal((await s.runs('position_not_owned')).length, 0);
});

// ── Pausa pendiente y edición ────────────────────────────────────────────────

test('la API enseña una pausa pendiente de guardar hasta que se guarda', { skip }, async (t) => {
  const s = await setup(t);
  t.after(() => botRegistry.destroyAll());
  const runtime = await botRegistry.getOrCreate(1, s.id);
  runtime.turnLimitMs = 30;
  const original = botsRepository.updateRuntime;
  t.after(() => { botsRepository.updateRuntime = original; });
  let fail;
  botsRepository.updateRuntime = () => new Promise((_resolve, reject) => { fail = reject; });
  const shown = async () => {
    const bots = [await botsService.getBot(1, s.id), ...await botsService.listBots(1)];
    return bots.map((bot) => [bot.status, bot.pendingStop]);
  };
  assert.deepEqual(await shown(), [['active', null], ['active', null]]);
  await assert.rejects(botRegistry.pause(1, s.id), { status: 409 });
  assert.deepEqual(await shown(), [['active', 'paused'], ['active', 'paused']]);
  botsRepository.updateRuntime = original;
  fail(new Error('DB down'));

  // Apagado ordenado: un último intento, sin esperar al siguiente reintento.
  await botRegistry.flushPendingStops();
  assert.equal((await s.row()).status, 'paused');
  assert.deepEqual(await shown(), [['paused', null], ['paused', null]]);
});

test('el último intento al apagar está acotado, no falla y no toca a los demás bots', { skip }, async (t) => {
  const s = await setup(t);
  t.after(() => botRegistry.destroyAll());
  const runtime = await botRegistry.getOrCreate(1, s.id);
  const original = botsRepository.updateRuntime;
  t.after(() => { botsRepository.updateRuntime = original; });
  let writes = 0;
  botsRepository.updateRuntime = () => { writes += 1; return new Promise(() => {}); };
  await botRegistry.flushPendingStops(30);
  assert.equal(writes, 0, 'sin pausa pendiente no escribe');
  runtime.turnLimitMs = 10;
  await assert.rejects(botRegistry.pause(1, s.id), { status: 409 });
  const startedAt = Date.now();
  await botRegistry.flushPendingStops(30);
  assert.ok(Date.now() - startedAt < 500);
  botsRepository.updateRuntime = async () => { throw new Error('DB down'); };
  await botRegistry.flushPendingStops(30);
});

test('tras editar, el runtime cargado no resucita el aviso ni el registro de la posición anterior', { skip }, async (t) => {
  for (const edit of ['updateBot', 'updateBotVersion']) {
    await t.test(edit, async (st) => {
      const s = await setup(st, { stopLossPct: 2 });
      st.after(() => botRegistry.destroyAll());
      await s.state.runtime.pause();
      const marker = { asset: 'BTC', accountId: 1, side: 'long', referencePrice: 100, confirmed: true, since: 1, missing: ['sl'] };
      await s.pool.query(`UPDATE bot_instances SET runtime_context_json = $1, managed_position_json = $2`,
        [JSON.stringify({ pendingProtection: marker }), JSON.stringify(own('long', 1))]);
      const runtime = await botRegistry.getOrCreate(1, s.id);
      // Quedaron además sin guardar: al recargar la fila mandarían las de memoria.
      runtime._unsavedMarker = { marker, candle: null };
      runtime._unsavedManaged = { record: own('long', 1) };
      if (edit === 'updateBot') await botsService.updateBot(1, s.id, { ...INPUT, asset: 'ETH', stopLossPct: 3 });
      else await botsService.updateBotVersion(1, s.id);
      assert.equal(runtime.bot.stopLossPct, edit === 'updateBot' ? 3 : 2);
      await botRegistry.stop(1, s.id);
      const bot = await botsService.getBot(1, s.id);
      assert.deepEqual([bot.status, bot.lastError, bot.runtime.state, bot.managedPosition], ['stopped', null, 'healthy', null]);
      assert.equal(bot.runtime.context.pendingProtection, undefined);
    });
  }
});

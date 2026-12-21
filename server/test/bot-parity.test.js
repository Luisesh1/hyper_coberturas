const test = require('node:test');
const assert = require('node:assert/strict');

const { createFakeExchange } = require('./helpers/fake-exchange');
const { createBotHarness } = require('./helpers/bot-runtime-harness');
const { strategyPosition } = require('../src/services/bot-parity.mixin');
const { matchManagedPosition } = require('../src/services/bot-managed-position');

require('./helpers/free-wallets').useFreeWallets();

const PARITY = { execution_profile: 'parity' };
const parse = (value) => (typeof value === 'string' ? JSON.parse(value) : value);
const runsOf = (harness) => harness.runs.map((row) => ({ ...row, details: parse(row.details_json) }));

test('parity con una estrategia legacy: abre al paso del activo y pone el SL desde el precio medio', async (t) => {
  const exchange = createFakeExchange({ mid: 2000, impact: 0.001 });
  const harness = createBotHarness(t, {
    exchange, row: { ...PARITY, stop_loss_pct: 2 }, decide: () => ({ signal: { type: 'long' } }),
  });
  await harness.next();
  const [open, sl] = exchange.sent();
  assert.equal(open.size, '0.5000');
  assert.equal(sl.method, 'placeSL');
  assert.equal(sl.triggerPx, '1962.0');
  const [run] = runsOf(harness);
  assert.equal(run.action, 'open_long');
  assert.equal(run.details.executionProfile, 'parity');
  assert.equal(harness.runtime.managed.entryPrice, 2002);
  assert.equal(harness.runtime.bot.runtime.context.pendingProtection, undefined);
});

test('parity: invertir con la apertura rechazada deja el bot plano y lo registra', async (t) => {
  const exchange = createFakeExchange({ mid: 2000 });
  const signals = ['long', 'short'];
  const harness = createBotHarness(t, {
    exchange, row: { ...PARITY, stop_loss_pct: 2 }, decide: (step) => ({ signal: { type: signals[step - 1] } }),
  });
  await harness.next();
  const original = exchange.hl.placeOrder;
  exchange.hl.placeOrder = async (params) => {
    if (!params.reduceOnly) throw Object.assign(new Error('Orden rechazada: Insufficient margin'), { exchangeRejected: true });
    return original(params);
  };
  await harness.next();
  assert.equal(exchange.position(), null);
  assert.equal(harness.runtime.managed, null);
  assert.equal(harness.row.managed_position_json, null);
  const last = runsOf(harness).at(-1);
  assert.equal(last.action, 'close');
  assert.deepEqual(last.details.failed.map(({ kind, code }) => [kind, code]), [['open', 'open_rejected']]);
  assert.equal(harness.runtime.bot.runtime.context.pendingProtection, undefined, 'sin marca de SL/TP de una posición que no existe');
});

test('parity: reiniciar el servidor en la misma vela no repite la orden', async (t) => {
  const exchange = createFakeExchange({ mid: 2000 });
  const harness = createBotHarness(t, {
    exchange, row: { ...PARITY, stop_loss_pct: 2 }, decide: () => ({ signal: { type: 'long' } }),
  });
  await harness.next();
  const sent = exchange.sent().length;
  // Se cae antes de dar la vela por evaluada.
  harness.row = { ...harness.row, last_candle_at: null };
  const restarted = harness.restart();
  await harness.again(restarted);
  assert.equal(exchange.sent().length, sent);
  assert.equal(exchange.position().qty, 0.5);
});

test('parity: sin poder confirmar una orden avisa, no abre y sí cierra; al saberlo vuelve a healthy', async (t) => {
  const exchange = createFakeExchange({ mid: 2000 });
  const signals = ['long', 'close', 'long'];
  const harness = createBotHarness(t, {
    exchange, row: PARITY, decide: (step) => ({ signal: { type: signals[step - 1] ?? 'hold' } }),
  });
  exchange.failNext('placeOrder', 'timeout-applied');
  exchange.state.statusDown = true;
  await harness.next();
  assert.equal(exchange.position().qty, 0.5, 'la orden entró, aunque no se sepa');
  const { runtime } = harness.runtime.bot;
  assert.equal(runtime.state, 'degraded');
  assert.equal(runtime.context.unownedPosition.kind, 'orders_unconfirmed');
  assert.ok(runtime.nextRetryAt > Date.now());
  assert.ok(runsOf(harness).some((row) => row.action === 'orders_unconfirmed'));

  // Vela siguiente, aún sin respuesta: la estrategia pide cerrar y se cierra.
  await harness.next();
  assert.equal(exchange.position(), null);
  // Y abrir no: la primera orden sigue sin confirmarse.
  await harness.next();
  assert.equal(exchange.position(), null);
  assert.equal(exchange.orders().filter((call) => !call.reduceOnly).length, 1);
  assert.deepEqual(runsOf(harness).at(-1).details.failed.map(({ code }) => code), ['position_unconfirmed']);

  exchange.state.statusDown = false;
  harness.runtime.bot.runtime.nextRetryAt = Date.now() - 1; // llega la hora del reintento
  await harness.again();
  assert.equal(harness.runtime.bot.runtime.state, 'healthy');
});

test('parity: un SL que no se pudo poner queda marcado y se reintenta con su precio', async (t) => {
  const exchange = createFakeExchange({ mid: 2000 });
  const harness = createBotHarness(t, {
    exchange, row: { ...PARITY, stop_loss_pct: 2 }, decide: () => ({ signal: { type: 'long' } }),
  });
  exchange.failNext('placeSL', 'reject');
  await harness.next();
  const marker = harness.runtime.bot.runtime.context.pendingProtection;
  assert.deepEqual(marker.levels, { sl: 1960, tp: null });
  assert.equal(harness.runtime.bot.runtime.state, 'degraded');
  harness.runtime.bot.runtime.nextRetryAt = Date.now() - 1; // llega la hora del reintento
  await harness.again();
  assert.deepEqual(exchange.triggers(), [{ kind: 'sl', size: 0.5, triggerPx: 1960 }]);
  assert.equal(harness.runtime.bot.runtime.context.pendingProtection, undefined);
});

test('parity con una estrategia v2: recibe su state de la vela anterior y lo guarda al terminar', async (t) => {
  const exchange = createFakeExchange({ mid: 2000 });
  const requests = [];
  const harness = createBotHarness(t, {
    exchange,
    row: PARITY,
    version: { contract: 'v2' },
    decide: (step, request) => {
      requests.push(request);
      const intents = step === 1 ? [{ kind: 'open', side: 'short', stop: 2100, reason: 'a' }] : [{ kind: 'close', fraction: 0.5, reason: 'b' }];
      return { contract: 'v2', intents, state: { count: (request.context.state.count ?? 0) + 1 }, plots: {} };
    },
  });
  await harness.next();
  await harness.next();
  assert.equal(requests[0].contract, 'v2');
  assert.deepEqual(requests.map((request) => request.context.state), [{}, { count: 1 }]);
  assert.deepEqual(requests[1].context.position && requests[1].context.position.side, 'short');
  assert.equal(requests[1].context.equity, 10_000);
  assert.deepEqual(parse(harness.row.strategy_state_json).strategy, { count: 2 });
  assert.equal(exchange.position().qty, 0.25);
  assert.deepEqual(exchange.triggers(), [{ kind: 'sl', size: 0.25, triggerPx: 2100 }]);
});

test('parity: sin el valor de la cuenta, un bot en % del capital no abre lo que pida la estrategia y lo anota', async (t) => {
  for (const accountValue of [null, 'NaN', '0']) {
    const exchange = createFakeExchange({ mid: 2000 });
    const harness = createBotHarness(t, {
      exchange,
      accountValue,
      row: { ...PARITY, sizing_mode: 'pct_equity', pct_equity: 10 },
      version: { contract: 'v2' },
      decide: () => ({ contract: 'v2', intents: [{ kind: 'open', side: 'long', size: { usd: 50_000 }, reason: 'a' }], state: {}, plots: {} }),
    });
    await harness.next();
    assert.deepEqual(exchange.sent(), [], `${accountValue}: ninguna orden`);
    const [run] = runsOf(harness);
    assert.equal(run.action, 'rejected', String(accountValue));
    assert.deepEqual(run.details.rejected.map(({ code }) => code), ['no_equity'], String(accountValue));
  }
});

test('parity: entre velas, ejecutada la parcial, el stop pasa a la entrada sin esperar a la vela', async (t) => {
  const exchange = createFakeExchange({ mid: 2000 });
  const harness = createBotHarness(t, {
    exchange,
    row: { ...PARITY, stop_loss_pct: 2 },
    decide: (step) => ({ signal: step === 1 ? { type: 'long', partialTarget: 2100, partialPercent: 50 } : { type: 'hold' } }),
  });
  await harness.next();
  assert.deepEqual(exchange.triggers(), [{ kind: 'sl', size: 0.5, triggerPx: 1960 }, { kind: 'tp', size: 0.25, triggerPx: 2100 }]);
  // Un tick sin nada nuevo: solo consulta la parcial.
  await harness.again();
  assert.deepEqual(exchange.sent().filter((call) => call.method !== 'orderStatus').length, 3);

  exchange.state.mid = 2100;
  exchange.state.mark = 2100;
  exchange.fire((item) => item.kind === 'tp');
  await harness.again(); // misma vela: el bucle del bot, cada pocos segundos
  assert.deepEqual(exchange.triggers(), [{ kind: 'sl', size: 0.25, triggerPx: 2000 }]);
  assert.equal(runsOf(harness).at(-1).action, 'partial_filled');
});

test('parity: una pausa a mitad de vela no pierde el state de la estrategia de las órdenes ya enviadas', async (t) => {
  const exchange = createFakeExchange({ mid: 2000 });
  const requests = [];
  let harness;
  harness = createBotHarness(t, {
    exchange,
    row: PARITY,
    version: { contract: 'v2' },
    decide: (step, request) => {
      requests.push(request.context.state);
      const intents = step === 1 ? [{ kind: 'open', side: 'long', stop: 1900, reason: 'a' }] : [];
      return { contract: 'v2', intents, state: { count: (request.context.state.count ?? 0) + 1 }, plots: {} };
    },
  });
  // La persona pausa justo cuando sale la orden.
  const original = exchange.hl.placeOrder;
  exchange.hl.placeOrder = async (params) => {
    harness.row = { ...harness.row, status: 'paused' };
    return original(params);
  };
  await harness.next();
  assert.equal(exchange.position().qty, 0.5);
  assert.deepEqual(parse(harness.row.strategy_state_json).strategy, { count: 1 }, 'guardado antes de enviar');
  exchange.hl.placeOrder = original;

  // Se reanuda (en memoria también, como hace activar).
  harness.row = { ...harness.row, status: 'active' };
  harness.runtime.bot.status = 'active';
  await harness.next();
  assert.deepEqual(requests, [{}, { count: 1 }]);
});

test('parity: repetir la misma vela tras un reinicio parte del state de antes de ella', async (t) => {
  const exchange = createFakeExchange({ mid: 2000 });
  const requests = [];
  const harness = createBotHarness(t, {
    exchange,
    row: PARITY,
    version: { contract: 'v2' },
    decide: (_step, request) => {
      requests.push(request.context.state);
      return { contract: 'v2', intents: [], state: { count: (request.context.state.count ?? 0) + 1 }, plots: {} };
    },
  });
  await harness.next();
  harness.row = { ...harness.row, last_candle_at: null };
  await harness.again(harness.restart());
  assert.deepEqual(requests, [{}, {}]);
  assert.deepEqual(parse(harness.row.strategy_state_json).strategy, { count: 1 });
});

test('un bot con una ejecución que este servidor no conoce no se evalúa, ni como legacy', async (t) => {
  const exchange = createFakeExchange({ mid: 2000 });
  let decided = 0;
  const harness = createBotHarness(t, {
    exchange, row: { execution_profile: 'parity-v9', stop_loss_pct: 2 }, decide: () => { decided += 1; return { signal: { type: 'long' } }; },
  });
  await harness.next();
  assert.equal(decided, 0);
  assert.deepEqual(exchange.sent(), []);
  assert.equal(harness.row.status, 'error');
  assert.match(harness.row.last_error, /no conoce \(parity-v9\)/);
  assert.equal(runsOf(harness).at(-1).action, 'execution_profile_unknown');
});

test('parity: el TP que falta se repone por la posición entera; la parcial no cuenta como TP', async (t) => {
  const exchange = createFakeExchange({ mid: 2000 });
  const harness = createBotHarness(t, {
    exchange,
    row: { ...PARITY, stop_loss_pct: 2, take_profit_pct: 10 },
    decide: () => ({ signal: { type: 'long', partialTarget: 2100, partialPercent: 50 } }),
  });
  exchange.failNext('placeTP', 'reject'); // el TP; la parcial sí entra
  await harness.next();
  assert.deepEqual(exchange.triggers(), [{ kind: 'sl', size: 0.5, triggerPx: 1960 }, { kind: 'tp', size: 0.25, triggerPx: 2100 }]);
  harness.runtime.bot.runtime.nextRetryAt = Date.now() - 1;
  await harness.again();
  assert.deepEqual(exchange.triggers(), [
    { kind: 'sl', size: 0.5, triggerPx: 1960 }, { kind: 'tp', size: 0.25, triggerPx: 2100 }, { kind: 'tp', size: 0.5, triggerPx: 2200 },
  ]);
});

test('parity: una salida parcial que se rechaza siempre deja de reintentarse y el bot lo avisa', async (t) => {
  const exchange = createFakeExchange({ mid: 2000 });
  const harness = createBotHarness(t, {
    exchange,
    row: { ...PARITY, stop_loss_pct: 2 },
    decide: (step) => ({ signal: step === 1 ? { type: 'long', partialTarget: 2100, partialPercent: 50 } : { type: 'hold' } }),
  });
  const warnings = [];
  harness.runtime.on('runtime_warning', (_bot, payload) => warnings.push(payload));
  for (let i = 0; i < 10; i += 1) exchange.failNext('placeTP', 'reject');
  await harness.next();
  for (let i = 0; i < 8; i += 1) await harness.again();
  assert.equal(exchange.sent().filter((call) => call.method === 'placeTP').length, 5);
  assert.ok(warnings.some((item) => /ya no se reintenta/.test(item.message)));
  assert.ok(runsOf(harness).some((row) => (row.details.results ?? []).some((item) => item.code === 'partial_abandoned')));
});

test('la pantalla enseña los mismos cambios que pide aceptar el servidor', () => {
  const { PARITY_CHANGES } = require('../src/services/bots.service');
  const screen = require('node:fs').readFileSync(require('node:path').join(__dirname, '../../client/src/pages/Bots/botView.js'), 'utf8');
  for (const change of PARITY_CHANGES) assert.ok(screen.includes(change), change);
});

test('un bot con una ejecución desconocida no se puede cambiar aquí, ni por una persona ni por un agente', () => {
  const { resolveProfile } = require('../src/services/bots.service');
  const current = { executionProfile: 'parity-v9' };
  for (const person of [true, false]) {
    assert.throws(() => resolveProfile(current, { sizingMode: 'usd' }, { person, acceptParity: true }), (error) => error.code === 'EXECUTION_PROFILE_UNKNOWN' && error.status === 409);
  }
  const config = require('../src/config');
  const original = config.bots.parityEnabled;
  try {
    config.bots.parityEnabled = true;
    assert.equal(resolveProfile({ executionProfile: 'parity' }, { sizingMode: 'usd' }, { person: true }), 'parity');
    config.bots.parityEnabled = false;
    assert.equal(resolveProfile({ executionProfile: 'parity' }, { sizingMode: 'usd' }, { person: true }), null, 'apagado: se queda como esté');
    assert.throws(() => resolveProfile(current, { sizingMode: 'usd' }, { person: true }), { code: 'EXECUTION_PROFILE_UNKNOWN' }, 'también apagado');
  } finally {
    config.bots.parityEnabled = original;
  }
});

test('parity: las velas desde la entrada se cuentan por tiempo, también más allá de las que carga el bot', () => {
  const HOUR = 3_600_000;
  const close = (index) => ((index + 1) * HOUR) - 1;
  // El bot solo tiene las 300 últimas velas; la entrada fue hace 699.
  const window = Array.from({ length: 300 }, (_, i) => ({ closeTime: close(700 + i) }));
  const managed = { side: 'long', size: 1, openedAt: Date.now(), entryCandle: close(300) };
  const position = { side: 'long', size: 1, entryPrice: 100 };
  for (const contract of ['v2', 'legacy']) {
    const seen = strategyPosition({
      contract, position, managed, closedCandles: window, interval: HOUR,
    });
    assert.equal(seen.barsSinceEntry, 699, contract);
    if (contract === 'legacy') assert.equal(seen.position.entryBarsAgo, 699);
  }
  // Sin la vela de entrada (un registro anterior), desde cuándo se abrió: las cerradas después.
  const old = strategyPosition({
    contract: 'v2', position, managed: { ...managed, entryCandle: undefined, openedAt: close(990) + 5_000 }, closedCandles: window, interval: HOUR,
  });
  assert.equal(old.barsSinceEntry, 9);
});

test('parity: la vela de entrada se conserva al confirmar una entrada que estaba en duda', () => {
  const record = {
    side: 'long', size: 1, requestedSize: 1, openedAt: 5, entryCandle: 4, pending: true, referencePrice: 2000, midPrice: 2000, entryId: 'e1',
  };
  const confirmed = matchManagedPosition(record, { side: 'long', size: 1, entryPrice: 2000 }, 6);
  assert.equal(confirmed.pending, undefined);
  assert.equal(confirmed.entryCandle, 4);
  const { entryCandle: _candle, ...legacy } = record;
  assert.equal(Object.hasOwn(matchManagedPosition(legacy, { side: 'long', size: 1, entryPrice: 2000 }, 6), 'entryCandle'), false);
});

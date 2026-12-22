/**
 * Límites de los bots reales (fase 5, tarea 4): tamaño, apalancamiento y pérdida
 * diaria. Solo impiden abrir; cerrar, reducir y proteger siempre se puede. Con el
 * Hyperliquid de mentira (fake-exchange.js): ninguna orden sale de aquí.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const botsRepository = require('../src/repositories/bots.repository');
const botFills = require('../src/services/lab/bot-fills.service');
const { DAY, checkLimits, dailyLoss, dayStartOf, unrealizedPnl } = require('../src/services/lab/risk-limits');
const { createFakeExchange } = require('./helpers/fake-exchange');
const { createBotHarness } = require('./helpers/bot-runtime-harness');

require('./helpers/free-wallets').useFreeWallets();

const DATABASE_URL = process.env.BOTS_TEST_DATABASE_URL;
const skipDb = !DATABASE_URL && 'BOTS_TEST_DATABASE_URL no definido';

const HOUR_MS = 3_600_000;
const NOW = Date.UTC(2026, 11, 21, 15);
const TODAY = dayStartOf(NOW);
const LIMITED = {
  leverage: 3, maxSizeUsd: 1_000, maxLeverage: 3, maxDailyLossUsd: 50, dayStartEquity: 0, dayStartAt: TODAY,
};
const open = (qty = 0.5, price = 2_000, step = 0.0001) => ({ type: 'open', qty, price, step });

// ── Las reglas ───────────────────────────────────────────────────────────────

test('sin límites (los bots de siempre) todo se permite', () => {
  const bot = { leverage: 40, maxSizeUsd: null, maxLeverage: null, maxDailyLossUsd: null };
  assert.deepEqual(checkLimits({ bot, action: open(100), equity: -1e6, now: NOW }), { allowed: true });
  assert.deepEqual(checkLimits({ bot: {}, action: open(), now: NOW }), { allowed: true });
});

test('reducir, cerrar y proteger se permiten siempre, aunque se haya pasado todo', () => {
  const bot = { ...LIMITED, leverage: 50 };
  for (const type of ['reduce', 'close', 'set_protection']) {
    assert.deepEqual(checkLimits({ bot, action: { type, qty: 999, price: 2_000 }, equity: -1_000, now: NOW }), { allowed: true }, type);
  }
});

test('apalancamiento: el aprobado vale, uno mayor no abre', () => {
  assert.equal(checkLimits({ bot: LIMITED, action: open(), equity: 0, now: NOW }).allowed, true);
  const verdict = checkLimits({ bot: { ...LIMITED, leverage: 4 }, action: open(), equity: 0, now: NOW });
  assert.equal(verdict.allowed, false);
  assert.equal(verdict.code, 'leverage_limit');
  assert.match(verdict.reason, /x4.*máximo aprobado \(x3\)/);
});

test('tamaño: hasta el máximo más un paso del activo (el redondeo); más, no abre', () => {
  // 0.5 × 2000 = 1000; con el paso de 0.0001 cabe 0.2 USD más.
  assert.equal(checkLimits({ bot: LIMITED, action: open(0.5), equity: 0, now: NOW }).allowed, true);
  assert.equal(checkLimits({ bot: LIMITED, action: open(0.5001), equity: 0, now: NOW }).allowed, true);
  const verdict = checkLimits({ bot: LIMITED, action: open(0.5002), equity: 0, now: NOW });
  assert.equal(verdict.code, 'size_limit');
  assert.match(verdict.reason, /1000\.4 USD supera el tamaño máximo aprobado \(1000 USD\)/);
  // Con un paso grueso, el redondeo de una unidad no frena.
  assert.equal(checkLimits({ bot: LIMITED, action: open(1, 1_200, 1), equity: 0, now: NOW }).allowed, true);
  assert.equal(checkLimits({ bot: LIMITED, action: open(2, 1_200, 1), equity: 0, now: NOW }).allowed, false);
});

test('pérdida diaria: por debajo abre; al llegar a la máxima, no; se reanuda al día siguiente', () => {
  assert.equal(checkLimits({ bot: LIMITED, action: open(), equity: -49.99, now: NOW }).allowed, true);
  const verdict = checkLimits({ bot: LIMITED, action: open(), equity: -50, now: NOW });
  assert.equal(verdict.allowed, false);
  assert.equal(verdict.code, 'daily_loss_limit');
  assert.equal(verdict.loss, 50);
  assert.match(verdict.reason, /No abre hasta mañana \(00:00 UTC\); puede cerrar y mantiene el SL\/TP/);
  // Lo ganado antes del día no tapa lo perdido hoy: cuenta desde el valor de las 00:00.
  const gained = { ...LIMITED, dayStartEquity: 500 };
  assert.equal(checkLimits({ bot: gained, action: open(), equity: 450, now: NOW }).allowed, false);
  assert.equal(checkLimits({ bot: gained, action: open(), equity: 460, now: NOW }).allowed, true);
  // Al día siguiente lo de ayer ya no vale: hasta medir las 00:00 de hoy, no abre.
  const tomorrow = TODAY + DAY + 60_000;
  assert.equal(checkLimits({ bot: LIMITED, action: open(), equity: -50, now: tomorrow }).code, 'daily_loss_unknown');
  // Medido el de hoy (el valor de ayer al cierre), vuelve a abrir.
  assert.equal(checkLimits({ bot: { ...LIMITED, dayStartEquity: -50, dayStartAt: TODAY + DAY }, action: open(), equity: -50, now: tomorrow }).allowed, true);
});

test('sin poder medir la pérdida del día no abre', () => {
  assert.equal(checkLimits({ bot: LIMITED, action: open(), equity: null, now: NOW }).code, 'daily_loss_unknown');
  assert.equal(checkLimits({ bot: { ...LIMITED, dayStartAt: null, dayStartEquity: null }, action: open(), equity: 0, now: NOW }).code, 'daily_loss_unknown');
  assert.equal(dailyLoss({ ...LIMITED, dayStartAt: NOW + 1 }, 0, NOW), null, 'uno del futuro no vale');
});

test('lo abierto de la posición', () => {
  assert.equal(unrealizedPnl(null, 100), 0);
  assert.equal(unrealizedPnl({ side: 'long', qty: 0.5, entryPrice: 2_000 }, 1_900), -50);
  assert.equal(unrealizedPnl({ side: 'short', qty: 0.5, entryPrice: 2_000 }, 1_900), 50);
  assert.equal(unrealizedPnl({ side: 'long', qty: 0.5, entryPrice: null }, 1_900), null);
});

// ── El bot ───────────────────────────────────────────────────────────────────

/**
 * Las pruebas del día con el bot en marcha, a las 12:30 UTC de hoy: necesitan velas de
 * hoy ya cerradas, y en la primera hora tras las 00:00 UTC no las hay. Solo se fija
 * Date; los temporizadores siguen siendo los de verdad. Devuelve las 00:00 de ese día.
 */
function middayToday(t) {
  const today = dayStartOf(Date.now());
  t.mock.timers.enable({ apis: ['Date'], now: today + (12.5 * HOUR_MS) });
  return today;
}

const PARITY = { execution_profile: 'parity', leverage: 3, max_size_usd: 1_000, max_leverage: 3, max_daily_loss_usd: 50 };
const parse = (value) => (typeof value === 'string' ? JSON.parse(value) : value);
const runsOf = (harness) => harness.runs.map((row) => ({ ...row, details: parse(row.details_json) }));

/** Lo que el bot guarda y lee de la base, en memoria: lo realizado y el valor de las 00:00. */
function useLedger(t, harness, { realized = () => 0, fills = [] } = {}) {
  const ledger = { realized, sets: [], fills };
  t.mock.method(botsRepository, 'listFillsSince', async () => ledger.fills);
  t.mock.method(botFills, 'syncWithin', async () => true);
  t.mock.method(botsRepository, 'realizedPnl', async (_userId, _botId, options = {}) => ledger.realized(options));
  t.mock.method(botsRepository, 'setDayStart', async (_userId, _botId, { equity, at }) => {
    if (harness.row.day_start_at != null && harness.row.day_start_at >= at) return null;
    ledger.sets.push({ equity, at });
    harness.row = { ...harness.row, day_start_equity: equity, day_start_at: at };
    return { day_start_equity: equity, day_start_at: at };
  });
  t.mock.method(botsRepository, 'getDayStart', async () => ({ day_start_equity: harness.row.day_start_equity, day_start_at: harness.row.day_start_at }));
  return ledger;
}

test('pérdida diaria superada con una posición abierta: deja de abrir y avisa, pero mantiene el SL y puede cerrar', async (t) => {
  const exchange = createFakeExchange({ mid: 2000 });
  const signals = ['long', 'hold', 'close', 'long', 'long'];
  const today = middayToday(t);
  const harness = createBotHarness(t, {
    exchange,
    row: { ...PARITY, stop_loss_pct: 10, day_start_equity: 0, day_start_at: today },
    decide: (step) => ({ signal: { type: signals[step - 1] ?? 'hold' } }),
  });
  useLedger(t, harness, { realized: ({ before }) => (before == null && !exchange.position() && exchange.state.mid < 2000 ? -55 : 0) });
  await harness.next();
  assert.equal(exchange.position().qty, 0.5);
  // Cae: −55 USD abiertos, más que la máxima de 50.
  exchange.state.mid = 1890;
  await harness.next();
  assert.equal(exchange.triggers().length, 1, 'el SL sigue puesto');
  // Cerrar se puede.
  await harness.next();
  assert.equal(exchange.position(), null);
  // Abrir, no: ni una vez ni la siguiente. Avisa una sola vez.
  await harness.next();
  await harness.next();
  assert.equal(exchange.position(), null);
  assert.equal(exchange.orders().filter((call) => !call.reduceOnly).length, 1, 'solo la primera apertura salió');
  const runs = runsOf(harness);
  assert.deepEqual(runs.at(-1).details.failed.map(({ code }) => code), ['daily_loss_limit']);
  const warnings = runs.filter((row) => row.action === 'daily_loss_limit');
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].status, 'warning');
  assert.match(warnings[0].details.message, /Pérdida del día 55 USD/);
});

test('cambio de día UTC con la posición abierta: la pérdida se mide desde el valor de las 00:00', async (t) => {
  const today = middayToday(t);
  // Abrió ayer a 2000; el valor de partida guardado es de ayer.
  const exchange = createFakeExchange({ mid: 1900, position: { side: 'long', qty: 0.5, entryPx: 2000 } });
  const managed = { side: 'long', size: 0.5, openedSize: 0.5, entryPrice: 2000, openedAt: today - (5 * HOUR_MS), entryCandle: today - (5 * HOUR_MS) };
  const signals = ['hold', 'short'];
  const harness = createBotHarness(t, {
    exchange,
    row: { ...PARITY, managed_position_json: managed, day_start_equity: 0, day_start_at: today - DAY },
    decide: (step) => ({ signal: { type: signals[step - 1] ?? 'hold' } }),
    recentCandles: true,
    closeAt: (time) => (time + HOUR_MS === today ? 1900 : null),
  });
  const ledger = useLedger(t, harness);
  // Primer repaso de hoy: el valor de las 00:00 es la posición de ayer al cierre de las 00:00 (1900).
  await harness.next();
  assert.deepEqual(ledger.sets, [{ equity: -50, at: today }]);
  // Baja a 1890: desde la entrada serían 55 de pérdida (más que la máxima); desde las 00:00, 5.
  exchange.state.mid = 1890;
  exchange.state.mark = 1890;
  await harness.next();
  assert.equal(exchange.position()?.side, 'short', 'cierra el largo y abre el corto');
  assert.deepEqual(runsOf(harness).at(-1).details.failed, []);
  assert.equal(ledger.sets.length, 1, 'el valor de las 00:00 se mide una vez al día');
});

/** Un largo de 0,5 abierto ayer a 2000 que sigue abierto; el valor de partida guardado es de ayer. */
function heldSinceYesterday(t, { midnightClose, mid, signals, row = {}, exchangePosition = { side: 'long', qty: 0.5, entryPx: 2000 } }) {
  const today = middayToday(t);
  const exchange = createFakeExchange({ mid, position: exchangePosition });
  const managed = { side: 'long', size: 0.5, openedSize: 0.5, entryPrice: 2000, openedAt: today - (5 * HOUR_MS), entryCandle: today - (5 * HOUR_MS) };
  const harness = createBotHarness(t, {
    exchange,
    row: { ...PARITY, managed_position_json: managed, day_start_equity: 0, day_start_at: today - DAY, ...row },
    decide: (step) => ({ signal: { type: signals[step - 1] ?? 'hold' } }),
    // Sin `midnightClose`, las velas son de hace 2000 h: la de las 00:00 de hoy no está.
    recentCandles: midnightClose != null,
    closeAt: midnightClose == null ? null : (time) => (time + HOUR_MS === today ? midnightClose : null),
  });
  return { today, exchange, harness, ledger: useLedger(t, harness) };
}

test('el primer repaso del día no es el de las 00:00: lo perdido desde entonces cuenta (el cierre de la vela de las 00:00, no el precio de ahora)', async (t) => {
  // A las 00:00 valía 1950 (−25 abiertos); ahora 1890 (−55): 30 de pérdida hoy, más que la máxima de 25.
  const { today, exchange, harness, ledger } = heldSinceYesterday(t, { midnightClose: 1950, mid: 1890, signals: ['short'], row: { max_daily_loss_usd: 25 } });
  exchange.state.mark = 1890;
  await harness.next();
  assert.deepEqual(ledger.sets, [{ equity: -25, at: today }]);
  assert.equal(exchange.position(), null, 'cierra el largo, pero no abre el corto');
  assert.deepEqual(runsOf(harness).at(-1).details.failed.map(({ code }) => code), ['daily_loss_limit']);
});

test('sin la vela de las 00:00 entre las cargadas, con posición, no se adivina: no abre y no guarda el valor del día', async (t) => {
  const { exchange, harness, ledger } = heldSinceYesterday(t, { midnightClose: null, mid: 1990, signals: ['short'] });
  exchange.state.mark = 1990;
  await harness.next();
  assert.deepEqual(ledger.sets, []);
  assert.equal(exchange.position(), null, 'cerrar sí; abrir, no');
  assert.deepEqual(runsOf(harness).at(-1).details.failed.map(({ code }) => code), ['daily_loss_unknown']);
});

// Las velas en que no se llega a medir: esperando a ver la posición, una ajena o dudosa,
// una entrada sin resolver y un cierre aplazado. Se fuerzan en la primera vela del día.
for (const [name, skip] of [
  ['esperando a ver la posición', (runtime, t) => t.mock.method(runtime, '_classifyPosition', () => 'wait', { times: 1 })],
  ['una posición ajena', (runtime, t) => t.mock.method(runtime, '_classifyPosition', () => 'foreign', { times: 1 })],
  ['una posición dudosa', (runtime, t) => t.mock.method(runtime, '_classifyPosition', () => 'uncertain', { times: 1 })],
  ['una entrada sin resolver', (runtime, t) => t.mock.method(runtime, '_isEntryUnresolved', () => true, { times: 1 })],
  ['un cierre aplazado (mayor sin confirmar)', (runtime, t) => t.mock.method(runtime, '_classifyPosition', () => 'unconfirmed', { times: 1 })],
]) {
  test(`una vela en que no se mide (${name}) no deja fuera lo perdido desde las 00:00`, async (t) => {
    // A las 00:00 valía 1950 (−25 abiertos); ahora 1890 (−55): 30 de pérdida hoy, más que la máxima de 25.
    const { today, exchange, harness, ledger } = heldSinceYesterday(t, {
      midnightClose: 1950, mid: 1890, signals: ['close', 'short'], row: { max_daily_loss_usd: 25 },
    });
    exchange.state.mark = 1890;
    skip(harness.runtime, t);
    await harness.next();
    assert.equal(ledger.sets.length, 0, 'sin medir en esa vela');
    assert.equal(exchange.position()?.qty, 0.5, 'ni cierra ni abre');
    // En la vela siguiente mide con el cierre de las 00:00, no con el de ahora: no abre el corto.
    await harness.next();
    assert.deepEqual(ledger.sets, [{ equity: -25, at: today }]);
    assert.equal(exchange.position(), null, 'cierra el largo');
    assert.deepEqual(runsOf(harness).at(-1).details.failed.map(({ code }) => code), ['daily_loss_limit']);
  });
}

test('lo cerrado hoy de una posición de ayer cuenta desde las 00:00: el ejemplo de la revisión, reducido a la mitad', async (t) => {
  const today = middayToday(t);
  // Largo de 2 desde 1000; a las 00:00, 1100 (+200). Hoy se redujo 1 a 1050 (+50 cerrado). Ahora 1050.
  const exchange = createFakeExchange({ mid: 1050, position: { side: 'long', qty: 1, entryPx: 1000 } });
  exchange.state.mark = 1050;
  const managed = { side: 'long', size: 1, openedSize: 2, entryPrice: 1000, openedAt: today - (5 * HOUR_MS), entryCandle: today - (5 * HOUR_MS) };
  const harness = createBotHarness(t, {
    exchange,
    row: { ...PARITY, max_size_usd: 5_000, managed_position_json: managed, day_start_equity: 0, day_start_at: today - DAY },
    decide: () => ({ signal: { type: 'short' } }),
    recentCandles: true,
    closeAt: (time) => (time + HOUR_MS === today ? 1100 : null),
  });
  const ledger = useLedger(t, harness, {
    realized: ({ before }) => (before == null ? 50 : 0),
    fills: [{ time: today + HOUR_MS, side: 'sell', price: 1050, size: 1, closedPnl: 50, role: 'exit' }],
  });
  await harness.next();
  // 00:00: 1 abierto (+100) y 1 cerrado hoy (+100). Ahora: 50 cerrado + 50 abierto. Pérdida de hoy, 100.
  assert.deepEqual(ledger.sets, [{ equity: 200, at: today }]);
  assert.equal(exchange.position(), null, 'cierra, pero no abre el corto');
  assert.deepEqual(runsOf(harness).at(-1).details.failed.map(({ code }) => code), ['daily_loss_limit']);
});

test('una posición de ayer cerrada hoy por SL/TP con menos de lo que valía a las 00:00: no vuelve a entrar', async (t) => {
  const today = middayToday(t);
  // Largo de 0,5 desde 2000: +50 a las 00:00 (2100); el TP lo cerró hoy a 2050 (+25). Plano. Máxima: 20.
  const exchange = createFakeExchange({ mid: 2050 });
  const harness = createBotHarness(t, {
    exchange,
    row: { ...PARITY, max_daily_loss_usd: 20, day_start_equity: 0, day_start_at: today - DAY },
    decide: () => ({ signal: { type: 'long' } }),
    recentCandles: true,
    closeAt: (time) => (time + HOUR_MS === today ? 2100 : null),
  });
  const ledger = useLedger(t, harness, {
    realized: ({ before }) => (before == null ? 25 : 0),
    fills: [{ time: today + HOUR_MS, side: 'sell', price: 2050, size: 0.5, closedPnl: 25, role: 'take_profit' }],
  });
  await harness.next();
  assert.deepEqual(ledger.sets, [{ equity: 50, at: today }]);
  assert.equal(exchange.position(), null);
  assert.equal(exchange.sent().length, 0, 'sin órdenes');
  assert.deepEqual(runsOf(harness).at(-1).details.failed.map(({ code }) => code), ['daily_loss_limit']);
});

test('lo cerrado hoy: solo lo anterior a la primera entrada de hoy; un corto también; sin la vela, no se sabe', () => {
  const { carriedExits, closedSinceUnrealized } = require('../src/services/lab/risk-limits');
  const fills = [
    { side: 'buy', price: 90, size: 2, closedPnl: 20, role: 'stop' }, // cierra un corto desde 100
    { side: 'sell', price: 95, size: 1, closedPnl: 0, role: 'entry' }, // abre hoy: lo de después es de hoy
    { side: 'buy', price: 80, size: 1, closedPnl: 15, role: 'exit' },
  ];
  assert.equal(carriedExits(fills).length, 1);
  // A las 00:00 a 85: el corto desde 100 ganaba 15 × 2.
  assert.equal(closedSinceUnrealized(carriedExits(fills), 85), 30);
  assert.equal(closedSinceUnrealized([], 85), 0);
  assert.equal(closedSinceUnrealized(carriedExits(fills), null), null);
});

test('la pérdida diaria no se puede medir con velas de más de un día', () => {
  const { dailyLossTimeframeProblem } = require('../src/services/lab/risk-limits');
  assert.equal(dailyLossTimeframeProblem(DAY), null);
  assert.equal(dailyLossTimeframeProblem(HOUR_MS), null);
  assert.match(dailyLossTimeframeProblem(7 * DAY), /más de 1 día/);
});

test('un SL ejecutado cuya ejecución aún no consta: lo registrado es más de lo que se ve, no se sabe la pérdida y no vuelve a entrar', async (t) => {
  const today = middayToday(t);
  // El bot registró 0,5 en largo, pero el exchange ya no tiene nada y bot_fills aún no trae la salida.
  const exchange = createFakeExchange({ mid: 1800 });
  const managed = { side: 'long', size: 0.5, openedSize: 0.5, entryPrice: 2000, openedAt: today + 1, entryCandle: today + 1 };
  const harness = createBotHarness(t, {
    exchange,
    row: { ...PARITY, managed_position_json: managed, day_start_equity: 0, day_start_at: today },
    decide: () => ({ signal: { type: 'long' } }),
  });
  useLedger(t, harness);
  const runtime = harness.runtime;
  const result = await runtime._botEquity({
    position: null, ownership: 'none', candle: { close: 1800, time: Date.now() - HOUR_MS }, candles: [], trading: { getMidPrice: async () => 1800 }, now: Date.now(),
  });
  assert.equal(result, null);
});

test('el mismo caso sin cambio de día: con el valor de partida de hoy en 0, no abre', async (t) => {
  const today = middayToday(t);
  const exchange = createFakeExchange({ mid: 1890, position: { side: 'long', qty: 0.5, entryPx: 2000 } });
  const managed = { side: 'long', size: 0.5, openedSize: 0.5, entryPrice: 2000, openedAt: today + 1, entryCandle: today + 1 };
  const harness = createBotHarness(t, {
    exchange,
    row: { ...PARITY, managed_position_json: managed, day_start_equity: 0, day_start_at: today },
    decide: () => ({ signal: { type: 'short' } }),
  });
  useLedger(t, harness);
  await harness.next();
  assert.equal(exchange.position(), null, 'cierra, pero no abre el corto');
  assert.deepEqual(runsOf(harness).at(-1).details.failed.map(({ code }) => code), ['daily_loss_limit']);
});

test('un bot sin límites no mide nada ni cambia lo que hace', async (t) => {
  const exchange = createFakeExchange({ mid: 2000 });
  const harness = createBotHarness(t, { exchange, row: { execution_profile: 'parity' }, decide: () => ({ signal: { type: 'long' } }) });
  const sync = t.mock.method(botFills, 'syncWithin', async () => true);
  const realized = t.mock.method(botsRepository, 'realizedPnl', async () => 0);
  await harness.next();
  assert.equal(exchange.position().qty, 0.5);
  assert.equal(sync.mock.callCount(), 0);
  assert.equal(realized.mock.callCount(), 0);
});

test('sin poder leer las ejecuciones del bot, no abre (con pérdida diaria máxima)', async (t) => {
  const exchange = createFakeExchange({ mid: 2000 });
  const harness = createBotHarness(t, {
    exchange, row: { ...PARITY, day_start_equity: 0, day_start_at: dayStartOf(Date.now()) }, decide: () => ({ signal: { type: 'long' } }),
  });
  useLedger(t, harness);
  t.mock.method(botFills, 'syncWithin', async () => false);
  await harness.next();
  assert.equal(exchange.position(), null);
  assert.deepEqual(runsOf(harness).at(-1).details.failed.map(({ code }) => code), ['daily_loss_unknown']);
});

test('tamaño o apalancamiento por encima de lo aprobado: no abre, y no se envía nada', async (t) => {
  for (const [row, code] of [[{ size: 2_000 }, 'size_limit'], [{ leverage: 5 }, 'leverage_limit']]) {
    const exchange = createFakeExchange({ mid: 2000 });
    const harness = createBotHarness(t, {
      exchange, row: { ...PARITY, max_daily_loss_usd: null, ...row }, decide: () => ({ signal: { type: 'long' } }),
    });
    await harness.next();
    assert.equal(exchange.position(), null, code);
    assert.equal(exchange.sent().length, 0, code);
    assert.deepEqual(runsOf(harness).at(-1).details.failed.map((item) => item.code), [code]);
    harness.runtime.destroy();
  }
});

// ── Base de datos ────────────────────────────────────────────────────────────

test('migración 073: un bot que opera sigue igual; se puede repetir; lo realizado y el día, por bot', { skip: skipDb }, async (t) => {
  const { createSchema } = require('./helpers/pg-schema');
  const pool = await createSchema(t, DATABASE_URL);
  await pool.query("INSERT INTO users(id,username,password_hash,name,created_at,updated_at) VALUES (1,'u1','x','U1',1,1),(2,'u2','x','U2',1,1)");
  await pool.query(`INSERT INTO hyperliquid_accounts(id,user_id,alias,address,private_key_encrypted,created_at,updated_at)
    VALUES (1,1,'A','0x${'1'.repeat(40)}','x',1,1)`);
  await pool.query("INSERT INTO strategies(id,user_id,name,script_source,default_params_json,created_at,updated_at) VALUES (1,1,'S','x','{}',1,1)");
  const { rows: [bot] } = await pool.query(`INSERT INTO bot_instances (user_id,strategy_id,hyperliquid_account_id,asset,timeframe,status,managed_position_json,created_at,updated_at)
    VALUES (1,1,1,'BTC','1h','active','{"side":"long","size":0.1}',1,7) RETURNING *`);
  const migration = fs.readFileSync(path.join(__dirname, '../src/db/migrations/073_bot_limits.sql'), 'utf8');
  const client = await pool.connect();
  try {
    for (let i = 0; i < 2; i += 1) {
      await client.query('BEGIN');
      await client.query(migration);
      await client.query('COMMIT');
    }
  } finally {
    client.release();
  }
  const { rows: [after] } = await pool.query('SELECT * FROM bot_instances WHERE id = $1', [bot.id]);
  assert.deepEqual(after, { ...bot }, 'activo, con su posición, y sin límites');
  await assert.rejects(pool.query('UPDATE bot_instances SET max_size_usd = 0 WHERE id = $1', [bot.id]), /max_size_check/);
  await assert.rejects(pool.query('UPDATE bot_instances SET max_leverage = 0 WHERE id = $1', [bot.id]), /max_leverage_check/);
  await assert.rejects(pool.query('UPDATE bot_instances SET day_start_at = 1 WHERE id = $1', [bot.id]), /day_start_check/);

  // Lo realizado, neto de comisiones; antes de una hora, solo lo de antes; de otro usuario, nada.
  await pool.query(`INSERT INTO bot_fills (bot_instance_id,user_id,tid,oid,time,asset,side,price,size,fee,closed_pnl,role,created_at)
    VALUES ($1,1,1,1,100,'BTC','sell',1,1,0.5,10,'exit',1),($1,1,2,2,200,'BTC','sell',1,1,0.25,-30,'stop',1)`, [bot.id]);
  assert.equal(await botsRepository.realizedPnl(1, bot.id), -20.75);
  assert.equal(await botsRepository.realizedPnl(1, bot.id, { before: 200 }), 9.5);
  assert.equal(await botsRepository.realizedPnl(2, bot.id), 0);
  // El valor de las 00:00: una vez por día, y sin tocar updated_at.
  assert.ok(await botsRepository.setDayStart(1, bot.id, { equity: -5, at: TODAY }));
  assert.equal(await botsRepository.setDayStart(1, bot.id, { equity: 99, at: TODAY }), null);
  assert.equal(await botsRepository.setDayStart(2, bot.id, { equity: 99, at: TODAY + DAY }), null);
  const { rows: [day] } = await pool.query('SELECT day_start_equity, day_start_at, updated_at FROM bot_instances WHERE id = $1', [bot.id]);
  assert.deepEqual([Number(day.day_start_equity), Number(day.day_start_at), Number(day.updated_at)], [-5, TODAY, 7]);
});

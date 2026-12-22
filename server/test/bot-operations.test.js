/**
 * Las operaciones de un bot para la gráfica (GET /api/bots/:id/operations): las reales,
 * de sus fills con su precio y hora; las de la sombra, de su estado. Por páginas y con
 * tope. Lo de otro usuario da 404: lo prueba también lab-ownership.test.js.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const jwt = require('jsonwebtoken');

const app = require('../src/app');
const config = require('../src/config');
const authService = require('../src/services/auth.service');
const botsService = require('../src/services/bots.service');
const botsRepository = require('../src/repositories/bots.repository');
const shadowRepository = require('../src/repositories/shadow-bots.repository');
const fillsRepository = require('../src/repositories/bot-fills.repository');
const botOperations = require('../src/services/lab/bot-operations.service');
const { setupLab } = require('./helpers/bot-lab');

const DATABASE_URL = process.env.BOTS_TEST_DATABASE_URL;
const skip = !DATABASE_URL && 'BOTS_TEST_DATABASE_URL no definido';
const HOUR = 3_600_000;
const CANDLE = Date.UTC(2026, 0, 5, 10);

const fill = (tid, oid, time, side, price, size, role, extra = {}) => ({
  tid, oid, time, asset: 'BTC', side, price: String(price), size: String(size), fee: '0.1', closedPnl: '0', startPosition: null, role, candleTime: CANDLE, ...extra,
});

// ── Sin base: el cálculo y las páginas ───────────────────────────────────────

function mockLive(t, fills, versions = new Map()) {
  t.mock.method(botsRepository, 'getById', async () => ({ id: 4, strategy_id: 1, strategy_version_id: 9, strategy_version_number: 2, strategy_name: 'S', asset: 'BTC', timeframe: '1h', status: 'active' }));
  const calls = [];
  t.mock.method(fillsRepository, 'listRecentByBot', async (...args) => { calls.push(args); return fills; });
  t.mock.method(fillsRepository, 'listOrderVersions', async () => versions);
  return calls;
}

test('en real: el precio y la hora son los de los fills, no los de la vela', async (t) => {
  // La entrada se llenó en dos trozos, 7 y 12 minutos después de abrir la vela.
  mockLive(t, [
    fill(1, 50, CANDLE + 7 * 60_000, 'buy', 100, 1, 'entry'),
    fill(2, 50, CANDLE + 12 * 60_000, 'buy', 103, 1, 'entry'),
    fill(3, 51, CANDLE + 2 * HOUR + 5_000, 'sell', 110, 2, 'take_profit'),
  ]);
  const result = await botOperations.listBotOperations(1, 4, {});
  assert.equal(result.mode, 'live');
  assert.equal(result.operations.length, 1);
  const [operation] = result.operations;
  assert.equal(operation.entry.time, CANDLE + 7 * 60_000);
  assert.equal(operation.entry.price, 101.5);
  assert.deepEqual(operation.exits.map(({ time, price, reason }) => ({ time, price, reason })), [{ time: CANDLE + 2 * HOUR + 5_000, price: 110, reason: 'take_profit' }]);
  assert.equal(operation.status, 'closed');
});

test('por páginas: las más recientes primero y `before` da las anteriores', async (t) => {
  const fills = [];
  for (let i = 0; i < 5; i += 1) {
    fills.push(fill(10 * i + 1, 100 + 2 * i, CANDLE + i * HOUR, 'buy', 100 + i, 1, 'entry'));
    fills.push(fill(10 * i + 2, 101 + 2 * i, CANDLE + i * HOUR + 30 * 60_000, 'sell', 101 + i, 1, 'exit'));
  }
  mockLive(t, fills);
  const first = await botOperations.listBotOperations(1, 4, { limit: '2' });
  assert.deepEqual(first.operations.map(({ entry }) => entry.time), [CANDLE + 3 * HOUR, CANDLE + 4 * HOUR]);
  assert.equal(first.omitted, 3);
  assert.equal(first.nextBefore, CANDLE + 3 * HOUR);
  const second = await botOperations.listBotOperations(1, 4, { limit: '2', before: String(first.nextBefore) });
  assert.deepEqual(second.operations.map(({ entry }) => entry.time), [CANDLE + HOUR, CANDLE + 2 * HOUR]);
  const last = await botOperations.listBotOperations(1, 4, { limit: '2', before: String(second.nextBefore) });
  assert.equal(last.operations.length, 1);
  assert.equal(last.nextBefore, null);
});

test('con más fills que el tope: se avisa y no se pinta una entrada a medias', async (t) => {
  const many = botOperations.MAX_FILLS + 1;
  const fills = [];
  // La primera orden tiene un trozo dentro de lo leído y otro (el leído de más) fuera.
  fills.push(fill(1, 7, CANDLE, 'buy', 90, 1, 'entry'));
  fills.push(fill(2, 7, CANDLE + 1, 'buy', 91, 1, 'entry'));
  for (let i = fills.length; i < many; i += 2) {
    fills.push(fill(i + 1, 1000 + i, CANDLE + i * 60_000, 'buy', 100, 1, 'entry'));
    fills.push(fill(i + 2, 1001 + i, CANDLE + i * 60_000 + 1, 'sell', 101, 1, 'exit'));
  }
  const calls = mockLive(t, fills.slice(0, many));
  const result = await botOperations.listBotOperations(1, 4, { limit: '500' });
  assert.equal(calls[0][2], botOperations.MAX_FILLS + 1);
  assert.equal(result.isCapped, true);
  assert.ok(result.operations.every(({ entry }) => entry.price !== 90 && entry.price !== 91 && entry.price !== 90.5));
  assert.equal(result.operations.length, 500);
});

test('`limit` y `before` fuera de rango dan 400', async () => {
  for (const query of [{ limit: '0' }, { limit: '501' }, { limit: 'x' }, { before: '-1' }, { before: '1.5' }]) {
    assert.throws(() => botOperations.parsePage(query), { status: 400 });
  }
  assert.throws(() => botOperations.parsePage({ beforeId: 'pos-1' }), { status: 400 }); // sin `before`
  assert.throws(() => botOperations.parsePage({ before: '5', beforeId: 'a b' }), { status: 400 });
  assert.deepEqual(botOperations.parsePage({}), { limit: botOperations.DEFAULT_LIMIT, before: null, beforeId: null });
});

test('por páginas no se salta ninguna que empiece a la misma hora que la del corte', () => {
  const at = (id, time) => ({ id, entry: { time } });
  const operations = [at('a', 1), at('b', 2), at('c', 2), at('d', 2), at('e', 3)];
  const seen = [];
  let cursor = {};
  for (let i = 0; i < 5; i += 1) {
    const result = botOperations.page(operations, { limit: 2, ...cursor });
    seen.unshift(...result.operations.map(({ id }) => id));
    if (result.nextBefore == null) break;
    cursor = { before: result.nextBefore, beforeId: result.nextBeforeId };
  }
  assert.deepEqual(seen, ['a', 'b', 'c', 'd', 'e']);
});

test('cada operación real lleva su activo y la versión con la que se envió su entrada', async (t) => {
  mockLive(t, [
    fill(1, 50, CANDLE, 'buy', 60_000, 1, 'entry'),
    fill(2, 51, CANDLE + HOUR, 'sell', 60_500, 1, 'exit'),
    fill(3, 52, CANDLE + 2 * HOUR, 'buy', 2300, 1, 'entry', { asset: 'ETH' }),
    fill(4, 53, CANDLE + 3 * HOUR, 'sell', 2305, 1, 'exit', { asset: 'ETH' }),
    fill(5, 54, CANDLE + 4 * HOUR, 'buy', 2310, 1, 'entry', { asset: 'ETH' }),
  ], new Map([[50, { versionId: 8, versionNumber: 1 }], [52, { versionId: 9, versionNumber: 2 }]]));
  const result = await botOperations.listBotOperations(1, 4, {});
  assert.deepEqual(result.operations.map(({ entry, asset, versionNumber }) => [entry.price, asset, versionNumber]), [
    [60_000, 'BTC', 1], [2300, 'ETH', 2], [2310, 'ETH', null], // la última, de antes de guardarse la versión
  ]);
});

test('en sombra: las cerradas guardadas, la abierta y cuántas ya no se guardan', async (t) => {
  t.mock.method(botsRepository, 'getById', async () => null);
  t.mock.method(shadowRepository, 'getForStep', async () => ({
    id: 8, strategy_id: 1, strategy_version_id: 9, strategy_version_number: 2, strategy_name: 'S', asset: 'BTC', timeframe: '1h', status: 'active',
    shadow_state_json: JSON.stringify({
      gaps: [],
      simulator: { positionCount: 2, position: { side: 'short', entryTime: CANDLE + 3 * HOUR, entryPrice: 120, qty: 1, entryFee: 0.1 }, fills: [], riskLog: [] },
    }),
  }));
  t.mock.method(shadowRepository, 'getTrades', async () => ({
    trades: [{ positionId: 'pos-1', side: 'long', entryTime: CANDLE, entryPrice: 100, exitTime: CANDLE + HOUR, exitPrice: 110, qty: 1, pnl: 9.8, fees: 0.2 }],
    dropped: { count: 37, evidence: 30, pnl: 12, evidencePnl: 10 },
  }));
  const result = await botOperations.listBotOperations(1, 8, {});
  assert.equal(result.mode, 'shadow');
  assert.equal(result.dropped, 37);
  assert.deepEqual(result.operations.map(({ id, status, asset, versionNumber }) => [id, status, asset, versionNumber]), [
    ['pos-1', 'closed', 'BTC', 2], ['pos-2', 'open', 'BTC', 2],
  ]);
});

test('sin bot real ni sombra suya: 404', async (t) => {
  t.mock.method(botsRepository, 'getById', async () => null);
  t.mock.method(shadowRepository, 'getForStep', async () => null);
  await assert.rejects(botOperations.listBotOperations(2, 8, {}), { status: 404 });
});

// ── Contra Postgres: la consulta y la ruta ───────────────────────────────────

test('la ruta lee los fills más recientes del dueño, y a otro usuario le da 404', { skip }, async (t) => {
  const { pool } = await setupLab(t, DATABASE_URL);
  t.mock.method(authService, 'validateSessionToken', async (token) => {
    const { userId } = jwt.verify(token, config.jwt.secret);
    return { userId, username: `u${userId}`, role: 'user', active: true };
  });
  const bot = await botsService.createBot(1, { strategyId: 1, accountId: 1, asset: 'BTC', timeframe: '1h', sizeUsd: 100, leverage: 1, params: {} });
  const rows = [
    [1, 50, CANDLE + 60_000, 'buy', 100, 'entry'],
    [2, 51, CANDLE + HOUR + 60_000, 'sell', 105, 'exit'],
    [3, 52, CANDLE + 2 * HOUR + 60_000, 'buy', 104, 'entry'],
  ];
  for (const [tid, oid, time, side, price, role] of rows) {
    await pool.query(`INSERT INTO bot_fills (bot_instance_id,user_id,tid,oid,time,asset,side,price,size,fee,closed_pnl,role,candle_time,created_at)
      VALUES ($1,1,$2,$3,$4,'BTC',$5,$6,1,0.05,0,$7,$8,1)`, [bot.id, tid, oid, time, side, price, role, CANDLE]);
  }
  const recent = await fillsRepository.listRecentByBot(1, bot.id, 2);
  assert.deepEqual(recent.map(({ tid }) => tid), [2, 3]);
  assert.deepEqual(await fillsRepository.listRecentByBot(2, bot.id, 10), []);

  const server = http.createServer(app);
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  const get = async (userId) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/bots/${bot.id}/operations`, {
      headers: { authorization: `Bearer ${jwt.sign({ userId }, config.jwt.secret)}` },
    });
    return { status: response.status, body: await response.json() };
  };
  const own = await get(1);
  assert.equal(own.status, 200);
  assert.deepEqual(own.body.data.operations.map(({ entry, status }) => [entry.time, entry.price, status]), [
    [CANDLE + 60_000, 100, 'closed'], [CANDLE + 2 * HOUR + 60_000, 104, 'open'],
  ]);
  const foreign = await get(2);
  assert.equal(foreign.status, 404);
  assert.doesNotMatch(JSON.stringify(foreign.body), /BTC|Principal/);
});

test('un bot que cambia de activo y de versión: cada operación dice las suyas, y se avisa a la gráfica', { skip }, async (t) => {
  const { pool } = await setupLab(t, DATABASE_URL);
  const bot = await botsService.createBot(1, { strategyId: 1, accountId: 1, asset: 'BTC', timeframe: '1h', sizeUsd: 100, leverage: 1, params: {} });
  const store = async (tid, oid, time, asset, side, price, role) => {
    if (role !== 'exit') await fillsRepository.saveOrder({ userId: 1, botId: bot.id, accountId: 1, asset, role, oid, createdAt: time });
    await pool.query(`INSERT INTO bot_fills (bot_instance_id,user_id,tid,oid,time,asset,side,price,size,fee,closed_pnl,role,candle_time,created_at)
      VALUES ($1,1,$2,$3,$4,$5,$6,$7,1,0.05,0,$8,$9,1)`, [bot.id, tid, oid, time, asset, side, price, role, CANDLE]);
  };
  await store(1, 50, CANDLE, 'BTC', 'buy', 60_000, 'entry');
  await fillsRepository.saveOrder({ userId: 1, botId: bot.id, accountId: 1, asset: 'BTC', role: 'exit', oid: 51, createdAt: CANDLE + HOUR });
  await store(2, 51, CANDLE + HOUR, 'BTC', 'sell', 60_500, 'exit');

  const changed = [];
  t.after(botOperations.onChanged((event) => changed.push(event)));
  await botsService.updateBot(1, bot.id, { asset: 'ETH', params: { period: 20, fast: 3 } });
  assert.deepEqual(changed, [{ userId: 1, botId: bot.id }]);
  await store(3, 52, CANDLE + 2 * HOUR, 'ETH', 'buy', 2300, 'entry');

  const result = await botOperations.listBotOperations(1, bot.id, {});
  assert.equal(result.asset, 'ETH');
  assert.notEqual(result.number, bot.version.number);
  assert.deepEqual(result.operations.map(({ entry, status, asset, versionNumber }) => [entry.price, status, asset, versionNumber]), [
    [60_000, 'closed', 'BTC', bot.version.number], [2300, 'open', 'ETH', result.number],
  ]);
});

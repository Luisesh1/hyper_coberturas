/**
 * Bots en sombra (fase 5, tarea 1): una versión corre con velas reales cerradas y
 * capital simulado, con el mismo simulador que el backtest. Nunca toca el exchange.
 *
 * Contra Postgres real solo con BOTS_TEST_DATABASE_URL. Mercado, funding y ejecutor
 * van simulados: ninguna prueba sale a la red.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createSchema } = require('./helpers/pg-schema');

const DATABASE_URL = process.env.BOTS_TEST_DATABASE_URL;
const skip = !DATABASE_URL && 'BOTS_TEST_DATABASE_URL no definido';

const HOUR = 3_600_000;
const BASE = Date.UTC(2026, 11, 1);
const V2_SOURCE = 'module.exports.onBar = function onBar() { return []; };';

/** Velas de 1h que empiezan en BASE. `price(i)` es su cierre. */
function series(count, price = () => 100) {
  return Array.from({ length: count }, (_, i) => {
    const time = BASE + (i * HOUR);
    const close = price(i);
    return { time, closeTime: time + HOUR - 1, open: close, high: close + 1, low: close - 1, close, volume: 1 };
  });
}

/**
 * Esquema, datos y todo lo externo simulado. `world.candles`: lo que Hyperliquid
 * conserva; `world.now`: el reloj. `world.plan[i]`: intenciones de la estrategia en
 * la vela i (v2). `world.trading` cuenta cualquier intento de llegar al exchange.
 */
async function setup(t) {
  const pool = await createSchema(t, DATABASE_URL);
  await pool.query(`INSERT INTO users(id,username,password_hash,name,created_at,updated_at)
    VALUES (1,'u1','x','U1',1,1),(2,'u2','x','U2',1,1)`);
  await pool.query(`INSERT INTO strategies(id,user_id,name,script_source,default_params_json,created_at,updated_at)
    VALUES (1,1,'Principal',$1,'{}',1,1),(2,2,'Ajena',$1,'{}',1,1)`, [V2_SOURCE]);
  await pool.query(`INSERT INTO strategy_versions(id,strategy_id,number,script_source,params_json,contract,content_hash,created_by_user_id,created_at)
    VALUES (1,1,1,$1,'{"rapida":3}','v2','h1',1,1),(2,2,1,$1,'{}','v2','h2',2,1)`, [V2_SOURCE]);

  const marketDataService = require('../src/services/market-data.service');
  const strategyEngine = require('../src/services/strategy-engine.service');
  const fundingService = require('../src/services/lab/funding.service');
  const runInputs = require('../src/services/lab/run-inputs.service');
  const tradingFactory = require('../src/services/trading.factory');
  const HyperliquidService = require('../src/services/hyperliquid.service');
  const balanceCacheService = require('../src/services/balance-cache.service');

  const world = {
    candles: series(10),
    now: BASE + (2 * HOUR),
    plan: {},
    evaluated: [],
    trading: [],
    lanes: new Set(),
  };
  const indexOf = (candle) => Math.round((candle.time - BASE) / HOUR);
  t.mock.method(Date, 'now', () => world.now);
  t.mock.method(marketDataService, 'getCandles', async (_asset, timeframe, { startTime, endTime, limit } = {}) => {
    assert.equal(timeframe, '1h');
    const end = endTime ?? world.now;
    const start = startTime ?? (end - ((limit ?? 200) * HOUR));
    // Como Hyperliquid: también la vela en curso.
    return world.candles.filter((c) => c.time >= start && c.time <= end && c.time <= world.now);
  });
  t.mock.method(strategyEngine, 'describeStrategy', async ({ lane }) => {
    world.lanes.add(lane);
    return { contract: 'v2', data: { extra: [], warmup: 3 }, params: {}, plots: {} };
  });
  t.mock.method(strategyEngine, 'validateStrategy', async ({ lane, context, contract }) => {
    world.lanes.add(lane);
    assert.equal(contract, 'v2');
    const last = context.market.candles.at(-1);
    assert.ok(context.market.candles.every((c) => c.closeTime < world.now), 'solo velas cerradas');
    const index = indexOf(last);
    world.evaluated.push({ index, position: context.position, state: context.state, equity: context.equity });
    return { intents: world.plan[index] ?? [], state: { seen: (context.state?.seen ?? 0) + 1 } };
  });
  t.mock.method(fundingService, 'loadFunding', async () => ({ rates: [], complete: true }));
  t.mock.method(runInputs, 'loadMarketLimits', async () => ({ szDecimals: 5, minOrderUsd: 10 }));
  const refuse = (name) => async () => { world.trading.push(name); throw new Error(`${name} no debe llamarse`); };
  t.mock.method(tradingFactory, 'getTradingService', refuse('getTradingService'));
  t.mock.method(balanceCacheService, 'getSnapshot', refuse('getSnapshot'));
  for (const name of ['openPosition', 'closePosition', 'setSLTP', 'placeOrder', 'getClearinghouseState']) {
    if (typeof HyperliquidService.prototype[name] === 'function') t.mock.method(HyperliquidService.prototype, name, refuse(name));
  }

  const shadows = require('../src/services/lab/shadow-runtime');
  shadows._forget();
  t.after(() => shadows._forget());
  const row = async (id) => (await pool.query('SELECT * FROM bot_instances WHERE id = $1', [id])).rows[0];
  return { pool, world, shadows, row };
}

const CONFIG = { asset: 'BTC', timeframe: '1h', sizingMode: 'usd', sizeUsd: 100, leverage: 2, marginMode: 'cross', feeBps: 0, slippageBps: 0 };
const startOne = (shadows, overrides = {}) => shadows.startShadow(1, { versionId: 1, config: CONFIG, equityUsd: 1_000, ...overrides });

test('el código de la sombra no puede llegar al exchange: ni lo importa', () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/services/lab/shadow-runtime.js'), 'utf8');
  const required = [...source.matchAll(/require\(['"]([^'"]+)['"]\)/g)].map((match) => match[1]);
  const forbidden = ['trading.factory', 'trading.service', 'hyperliquid.service', 'hyperliquid.registry', 'balance-cache', 'live-operator', 'bot.service', 'bot.registry', 'settings.crypto'];
  for (const name of forbidden) assert.ok(!required.some((item) => item.includes(name)), `shadow-runtime.js no debe importar ${name}`);
});

test('una sombra opera sin llamar nunca a getTradingService ni firmar nada', { skip }, async (t) => {
  const { world, shadows, row } = await setup(t);
  world.plan = {
    2: [{ kind: 'open', side: 'long', reason: 'entrada' }],
    4: [{ kind: 'reverse', side: 'short', reason: 'giro' }],
    6: [{ kind: 'close', reason: 'salida' }],
  };
  const bot = await startOne(shadows, { tokenId: 7 });
  assert.equal(bot.mode, 'shadow');
  assert.equal(bot.account, null);
  assert.equal(bot.executionProfile, 'parity');
  assert.equal((await row(bot.id)).hyperliquid_account_id, null);
  assert.equal((await row(bot.id)).created_by_grant_id, 7);

  world.now = BASE + (8 * HOUR) + 60_000;
  await shadows.runOnce();
  assert.deepEqual(world.evaluated.map(({ index }) => index), [2, 3, 4, 5, 6, 7]);
  assert.deepEqual(world.trading, []);
  // Los bots de siempre no ven la sombra: no se puede activar, pausar ni editar por ahí.
  const botRegistry = require('../src/services/bot.registry');
  const botsService = require('../src/services/bots.service');
  await assert.rejects(botRegistry.activate(1, bot.id), { status: 404 });
  await assert.rejects(botRegistry.pause(1, bot.id), { status: 404 });
  await assert.rejects(botsService.updateBot(1, bot.id, { sizeUsd: 5 }), { status: 404 });
  assert.equal((await botsService.listBots(1)).length, 0);
  assert.deepEqual(world.trading, []);
  // Solo el carril de los bots, nunca el de la pantalla.
  assert.deepEqual([...world.lanes], ['live']);

  const operations = shadows.operationsFromShadow(await shadows.getShadow(1, bot.id));
  assert.deepEqual(operations.map(({ side, status }) => [side, status]), [['long', 'closed'], ['short', 'closed']]);
  assert.equal(operations[0].entry.time, world.candles[2].closeTime);
  assert.equal(operations[1].exits.at(-1).time, world.candles[6].closeTime);
});

test('la sexta sombra activa de una persona se rechaza con 400', { skip }, async (t) => {
  const { shadows } = await setup(t);
  const started = [];
  for (let i = 0; i < 5; i += 1) started.push(await startOne(shadows));
  await assert.rejects(startOne(shadows), (error) => error.status === 400 && /5 sombras/.test(error.message));
  // La de otra persona no cuenta, y una versión ajena es como si no existiera.
  await shadows.startShadow(2, { versionId: 2, config: CONFIG, equityUsd: 500 });
  await assert.rejects(shadows.startShadow(2, { versionId: 1, config: CONFIG, equityUsd: 500 }), { status: 404 });
  await assert.rejects(shadows.stopShadow(2, started[0].id), { status: 404 });
  // Al detener una, queda hueco.
  const stopped = await shadows.stopShadow(1, started[0].id);
  assert.equal(stopped.status, 'stopped');
  await startOne(shadows);
  // Con cinco a la vez, solo entran las que caben.
  await shadows.stopShadow(1, started[1].id);
  await shadows.stopShadow(1, started[2].id);
  const results = await Promise.allSettled([startOne(shadows), startOne(shadows), startOne(shadows)]);
  assert.deepEqual(results.map(({ status }) => status).sort(), ['fulfilled', 'fulfilled', 'rejected']);
});

test('tras reiniciar, la sombra sigue con su posición y su estado', { skip }, async (t) => {
  const { world, shadows } = await setup(t);
  world.plan = { 2: [{ kind: 'open', side: 'long', stop: 50, reason: 'entrada' }] };
  const bot = await startOne(shadows);
  world.now = BASE + (4 * HOUR) + 60_000;
  await shadows.runOnce();
  assert.deepEqual(world.evaluated.map(({ index }) => index), [2, 3]);
  const before = await shadows.getShadow(1, bot.id);
  assert.equal(before.shadow.position.side, 'long');

  // Reinicio: nada en memoria, todo sale de la base.
  shadows._forget();
  await shadows.runOnce(); // sin vela nueva no evalúa ni repite ninguna
  assert.equal(world.evaluated.length, 2);
  world.now = BASE + (5 * HOUR) + 60_000;
  await shadows.runOnce();
  const last = world.evaluated.at(-1);
  assert.equal(last.index, 4);
  assert.deepEqual(last.state, { seen: 2 });
  assert.equal(last.position.side, 'long');
  assert.equal(last.position.entryPrice, before.shadow.position.entryPrice);
  assert.equal(last.position.stop, 50);
  const after = await shadows.getShadow(1, bot.id);
  assert.equal(after.shadow.position.entryTime, before.shadow.position.entryTime);
  assert.equal(after.lastCandleAt, world.candles[4].closeTime);

  // Detenida no avanza, ni con velas nuevas.
  await shadows.stopShadow(1, bot.id);
  world.now = BASE + (7 * HOUR) + 60_000;
  await shadows.runOnce();
  assert.equal(world.evaluated.length, 3);
});

test('seis velas perdidas mientras el servidor estaba parado se procesan en orden', { skip }, async (t) => {
  const { world, shadows } = await setup(t);
  world.candles = series(20, (i) => 100 + i);
  world.plan = { 3: [{ kind: 'open', side: 'long', reason: 'entrada' }], 7: [{ kind: 'close', reason: 'salida' }] };
  const bot = await startOne(shadows);
  world.now = BASE + (3 * HOUR) + 60_000;
  await shadows.runOnce();
  assert.deepEqual(world.evaluated.map(({ index }) => index), [2]);

  shadows._forget();
  world.now = BASE + (9 * HOUR) + 60_000; // seis velas cerradas sin servidor
  await shadows.runOnce();
  assert.deepEqual(world.evaluated.map(({ index }) => index), [2, 3, 4, 5, 6, 7, 8]);
  // Cada una ve solo lo que había al cerrarse, con la posición de entonces.
  assert.equal(world.evaluated[1].position, null);
  assert.equal(world.evaluated[2].position.side, 'long');
  assert.deepEqual(world.evaluated.map(({ state }) => state?.seen ?? 0), [0, 1, 2, 3, 4, 5, 6]);
  const shadow = await shadows.getShadow(1, bot.id);
  assert.deepEqual(shadow.shadow.gaps, []);
  const [operation] = shadows.operationsFromShadow(shadow);
  assert.equal(operation.entry.time, world.candles[3].closeTime);
  assert.equal(operation.exits[0].time, world.candles[7].closeTime);
  assert.equal(operation.pnl, Number((4 * operation.qty).toFixed(4)));
  assert.equal(operation.evidence, true);
});

test('un hueco que Hyperliquid ya no tiene queda marcado y no cuenta como evidencia', { skip }, async (t) => {
  const { world, shadows } = await setup(t);
  world.candles = series(20, (i) => 100 + i);
  world.plan = {
    2: [{ kind: 'open', side: 'long', reason: 'antes' }],
    8: [{ kind: 'close', reason: 'despues' }],
    9: [{ kind: 'open', side: 'short', reason: 'limpia' }],
    10: [{ kind: 'close', reason: 'limpia' }],
  };
  const bot = await startOne(shadows);
  world.now = BASE + (4 * HOUR) + 60_000;
  await shadows.runOnce();
  // Velas 4, 5 y 6 no llegan nunca.
  world.candles = world.candles.filter((_, i) => i < 4 || i > 6);
  shadows._forget();
  world.now = BASE + (11 * HOUR) + 60_000;
  await shadows.runOnce();
  assert.deepEqual(world.evaluated.map(({ index }) => index), [2, 3, 7, 8, 9, 10]);

  const shadow = await shadows.getShadow(1, bot.id);
  assert.deepEqual(shadow.shadow.gaps, [{
    from: BASE + (4 * HOUR), to: BASE + (7 * HOUR), missingCandles: 3, reason: 'missing_candles', detectedAt: world.now,
  }]);
  const operations = shadows.operationsFromShadow(shadow);
  assert.deepEqual(operations.map(({ side, evidence }) => [side, evidence]), [['long', false], ['short', true]]);
  const evidence = shadows.shadowEvidence(shadow, { now: world.now });
  assert.equal(evidence.closedOperations, 1);
  assert.equal(evidence.gapMs, 3 * HOUR);
  assert.equal(evidence.activeMs, (world.now - shadow.createdAt) - (3 * HOUR));
  assert.equal(evidence.hasGaps, true);
});

test('las novedades de una sombra llegan solo a su dueño', { skip }, async (t) => {
  const { world, shadows } = await setup(t);
  const received = [];
  t.after(shadows.subscribe((userId, payload) => received.push({ userId, payload })));
  const bot = await startOne(shadows);
  world.now = BASE + (3 * HOUR) + 60_000;
  await shadows.runOnce();
  assert.ok(received.length >= 2);
  assert.ok(received.every(({ userId }) => userId === 1));
  const { payload } = received.at(-1);
  assert.equal(payload.type, 'shadow_event');
  assert.equal(payload.shadow.id, bot.id);
  assert.equal(JSON.stringify(payload).includes(V2_SOURCE), false);
});

test('migración 070: los bots de siempre siguen igual y la versión anterior no ve las sombras', { skip }, async (t) => {
  const { pool, shadows } = await setup(t);
  await pool.query(`INSERT INTO hyperliquid_accounts(id,user_id,alias,address,private_key_encrypted,created_at,updated_at)
    VALUES (1,1,'Alfa','0x${'1'.repeat(40)}','x',1,1)`);
  // Un INSERT como el de la versión anterior: sin `mode`.
  const { rows: [live] } = await pool.query(`INSERT INTO bot_instances
    (user_id,strategy_id,strategy_version_id,hyperliquid_account_id,asset,status,created_at,updated_at)
    VALUES (1,1,1,1,'BTC','active',1,1) RETURNING id, mode`);
  assert.equal(live.mode, 'live');
  const shadow = await startOne(shadows);
  await assert.rejects(pool.query(`INSERT INTO bot_instances (user_id,strategy_id,asset,created_at,updated_at)
    VALUES (1,1,'BTC',1,1)`), { constraint: 'bot_instances_account_required_check' });
  await assert.rejects(pool.query('UPDATE bot_instances SET hyperliquid_account_id = 1 WHERE id = $1', [shadow.id]), { constraint: 'bot_instances_shadow_shape_check' });
  await assert.rejects(pool.query("UPDATE bot_instances SET mode = 'paper' WHERE id = $1", [live.id]), { constraint: 'bot_instances_mode_check' });
  // Las consultas de la versión anterior unen la cuenta con JOIN: la sombra no sale.
  const { rows: seen } = await pool.query(`SELECT b.id FROM bot_instances b
    JOIN strategies s ON s.id = b.strategy_id JOIN hyperliquid_accounts a ON a.id = b.hyperliquid_account_id
    WHERE b.user_id = 1 AND b.status = 'active' ORDER BY b.id`);
  assert.deepEqual(seen.map(({ id }) => id), [live.id]);
  // Ni la lista de los bots de ahora, ni el informe de wallets.
  const botsRepository = require('../src/repositories/bots.repository');
  assert.deepEqual((await botsRepository.listActiveByUser(1)).map(({ id }) => id), [live.id]);
  const { loadWalletUsage } = require('../src/services/wallet-purpose/usage');
  const client = await pool.connect();
  try {
    const groups = await loadWalletUsage(client);
    assert.ok(!groups.some(({ group }) => group === 'unresolved'));
    // Se puede repetir.
    await client.query('BEGIN');
    await client.query(fs.readFileSync(path.join(__dirname, '../src/db/migrations/070_bot_modes.sql'), 'utf8'));
    await client.query('COMMIT');
  } finally {
    client.release();
  }
});

test('el WebSocket entrega las sombras solo a su dueño', async (t) => {
  const http = require('node:http');
  const { once } = require('node:events');
  const WebSocket = require('ws');
  const authService = require('../src/services/auth.service');
  const hedgeRegistry = require('../src/services/hedge.registry');
  const botRegistry = require('../src/services/bot.registry');
  const hlWsClient = require('../src/websocket/hyperliquidWs');
  const shadows = require('../src/services/lab/shadow-runtime');
  const { createWsServer } = require('../src/websocket/wsServer');
  t.mock.method(hlWsClient, 'subscribe', () => {});
  t.mock.method(hlWsClient, 'addSubscriber', () => () => {});
  t.mock.method(hedgeRegistry, 'onCreate', () => {});
  t.mock.method(botRegistry, 'onCreate', () => {});
  t.mock.method(authService, 'validateSessionToken', async (token) => ({ id: Number(token), role: 'user', name: 'u' }));
  const server = http.createServer();
  const wss = createWsServer(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const clients = [];
  t.after(() => { clients.forEach(({ socket }) => socket.terminate()); wss.close(); server.close(); });
  for (const user of [1, 2]) {
    const socket = new WebSocket(`ws://127.0.0.1:${server.address().port}/ws?token=${user}`);
    const client = { socket, messages: [] };
    clients.push(client);
    socket.on('message', (data) => client.messages.push(JSON.parse(data)));
    await once(socket, 'message'); // connected
  }
  const row = {
    id: 9, user_id: 1, strategy_id: 1, strategy_version_id: 1, asset: 'BTC', timeframe: '1h', size: 100, leverage: 1,
    status: 'active', shadow_equity_usd: 1000, shadow_state_json: { gaps: [] }, created_at: 1, updated_at: 1,
  };
  shadows._publishForTests('updated', shadows.mapShadow(row));
  await once(clients[0].socket, 'message');
  await new Promise((resolve) => { setTimeout(resolve, 50); });
  const received = clients.map(({ messages }) => messages.filter(({ type }) => type === 'shadow_event'));
  assert.deepEqual(received.map((list) => list.length), [1, 0]);
  assert.equal(received[0][0].shadow.id, 9);
});

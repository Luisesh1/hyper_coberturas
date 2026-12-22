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

/** Velas de `interval` (1h) que empiezan en BASE. `price(i)` es su cierre. */
function series(count, price = () => 100, interval = HOUR) {
  return Array.from({ length: count }, (_, i) => {
    const time = BASE + (i * interval);
    const close = price(i);
    return { time, closeTime: time + interval - 1, open: close, high: close + 1, low: close - 1, close, volume: 1, trades: 1 };
  });
}

/**
 * Esquema, datos y todo lo externo simulado. `world.candles`: lo que Hyperliquid
 * conserva (`world.markets[activo]` si es otro); `world.now`: el reloj. `world.plan[i]`:
 * intenciones de la estrategia en la vela i (v2). `world.trading` cuenta cualquier
 * intento de llegar al exchange; `world.fetches`, cada lectura de velas con su carril.
 */
async function setup(t) {
  const pool = await createSchema(t, DATABASE_URL);
  await pool.query(`INSERT INTO users(id,username,password_hash,name,created_at,updated_at)
    VALUES (1,'u1','x','U1',1,1),(2,'u2','x','U2',1,1)`);
  await pool.query(`INSERT INTO strategies(id,user_id,name,script_source,default_params_json,created_at,updated_at)
    VALUES (1,1,'Principal',$1,'{}',1,1),(2,2,'Ajena',$1,'{}',1,1)`, [V2_SOURCE]);
  await pool.query(`INSERT INTO strategy_versions(id,strategy_id,number,script_source,params_json,contract,content_hash,created_by_user_id,created_at)
    VALUES (1,1,1,$1,'{"rapida":3}','v2','h1',1,1),(2,2,1,$1,'{}','v2','h2',2,1),
           (3,1,2,$1,'{}','v2','h3',1,1),(4,1,3,'module.exports.evaluate = () => ({ type: "hold" });','{}','legacy','h4',1,1)`, [V2_SOURCE]);
  // La aplicación 7 de la persona 1 (agent_grants, 057): una sombra que inicia la cita (075).
  await pool.query("INSERT INTO oauth_clients VALUES ('c1','Agente','{http://localhost/callback}',1)");
  await pool.query(`INSERT INTO agent_grants(id,user_id,client_id,client_name,redirect_uri,scopes,resource,created_at)
    VALUES (7,1,'c1','Agente','http://localhost/callback','{research}','http://localhost/mcp',1)`);

  const marketDataService = require('../src/services/market-data.service');
  const strategyEngine = require('../src/services/strategy-engine.service');
  const fundingService = require('../src/services/lab/funding.service');
  const runInputs = require('../src/services/lab/run-inputs.service');
  const tradingFactory = require('../src/services/trading.factory');
  const HyperliquidService = require('../src/services/hyperliquid.service');
  const balanceCacheService = require('../src/services/balance-cache.service');

  const world = {
    candles: series(10),
    markets: {},
    now: BASE + (2 * HOUR),
    plan: {},
    evaluated: [],
    trading: [],
    lanes: new Set(),
    fetches: [],
    warmup: 3,
    // Como Hyperliquid: como mucho 500 por respuesta, aquí las más antiguas.
    pageLimit: 500,
    funding: [],
    fundingRate: 0,
    fundingFails: 0,
    hold: null, // promesa que retiene describeStrategy en el carril batch
  };
  const intervalOf = (timeframe) => marketDataService.TIMEFRAME_TO_MS[timeframe];
  const indexOf = (candle, timeframe = '1h') => Math.round((candle.time - BASE) / intervalOf(timeframe));
  t.mock.method(Date, 'now', () => world.now);
  t.mock.method(marketDataService, 'getCandles', async (asset, timeframe, { startTime, endTime, limit, turn } = {}) => {
    const interval = intervalOf(timeframe);
    const end = endTime ?? world.now;
    const start = startTime ?? (end - ((limit ?? 200) * interval));
    world.fetches.push({ asset, lane: turn?.lane ?? null, startTime: start, endTime: end });
    // Como Hyperliquid: también la vela en curso. `endMatch`: cómo se lee endTime (por
    // defecto, la apertura, incluida; también el cierre incluido o la apertura excluida).
    const within = {
      'open-inclusive': (c) => c.time <= end,
      'close-inclusive': (c) => c.time + interval - 1 <= end,
      'open-exclusive': (c) => c.time < end,
    }[world.endMatch ?? 'open-inclusive'];
    return (world.markets[asset] ?? world.candles)
      .filter((c) => c.time >= start && within(c) && c.time <= world.now)
      .slice(0, world.pageLimit);
  });
  t.mock.method(strategyEngine, 'describeStrategy', async ({ lane }) => {
    world.lanes.add(lane);
    if (lane === 'batch' && world.hold) await world.hold;
    return { contract: 'v2', data: { extra: [], warmup: world.warmup }, params: {}, plots: {} };
  });
  t.mock.method(strategyEngine, 'validateStrategy', async ({ lane, context, contract }) => {
    world.lanes.add(lane);
    const last = context.market.candles.at(-1);
    assert.ok(context.market.candles.every((c) => c.closeTime < world.now), 'solo velas cerradas');
    const index = indexOf(last, world.timeframe);
    if (contract !== 'v2') {
      world.evaluated.push({ index, lane, legacy: true, position: context.account.position, visible: context.market.candles.length });
      return { signal: world.plan[index] ?? { type: 'hold' } };
    }
    world.evaluated.push({ index, lane, position: context.position, state: context.state, equity: context.equity, visible: context.market.candles.length });
    const planned = world.plan[index];
    const intents = typeof planned === 'function' ? planned(context) : planned;
    return { intents: intents ?? [], state: world.bigState ?? { seen: (context.state?.seen ?? 0) + 1 } };
  });
  t.mock.method(fundingService, 'loadFunding', async ({ from, to }) => {
    world.funding.push({ from, to });
    if (world.fundingFails > 0) {
      world.fundingFails -= 1;
      throw new Error('Hyperliquid no responde');
    }
    const rates = [];
    for (let time = Math.ceil(from / HOUR) * HOUR; time <= to; time += HOUR) rates.push({ time, rate: world.fundingRate });
    return { rates, complete: true };
  });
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
  // Un repaso entero: el de las sombras al día y el de las atrasadas.
  const pass = async () => {
    await shadows.runOnce();
    await shadows.idle();
  };
  return { pool, world, shadows, row, pass };
}

const CONFIG = { asset: 'BTC', timeframe: '1h', sizingMode: 'usd', sizeUsd: 100, leverage: 2, marginMode: 'cross', feeBps: 0, slippageBps: 0 };
const startOne = (shadows, overrides = {}) => shadows.startShadow(1, { versionId: 1, config: CONFIG, equityUsd: 1_000, ...overrides });

test('el código de la sombra no puede llegar al exchange: ni lo importa', () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/services/lab/shadow-runtime.js'), 'utf8');
  const required = [...source.matchAll(/require\(['"]([^'"]+)['"]\)/g)].map((match) => match[1]);
  const forbidden = ['trading.factory', 'trading.service', 'hyperliquid.service', 'hyperliquid.registry', 'balance-cache', 'live-operator', 'bot.service', 'bot.registry', 'settings.crypto'];
  for (const name of forbidden) assert.ok(!required.some((item) => item.includes(name)), `shadow-runtime.js no debe importar ${name}`);
  // Ni a través de otro: todo lo que se carga con él, en un proceso limpio.
  const { execFileSync } = require('node:child_process');
  const loaded = JSON.parse(execFileSync(process.execPath, ['-e', `
    require('./src/services/lab/shadow-runtime');
    process.stdout.write(JSON.stringify(Object.keys(require.cache)));
  `], { cwd: path.join(__dirname, '..'), env: { ...process.env, LOG_LEVEL: 'silent' }, stdio: ['ignore', 'pipe', 'ignore'] }).toString());
  const files = loaded.map((file) => path.relative(path.join(__dirname, '../src'), file)).filter((file) => !file.startsWith('..'));
  assert.ok(files.includes(path.join('services', 'lab', 'shadow-runtime.js')));
  const closure = ['trading.factory', 'trading.service', 'hyperliquid.registry', 'balance-cache', 'live-operator', 'bot.service', 'bot.registry', 'settings.crypto'];
  assert.deepEqual(files.filter((file) => closure.some((name) => path.basename(file).startsWith(name))), []);
});

test('una sombra opera sin llamar nunca a getTradingService ni firmar nada', { skip }, async (t) => {
  const { world, shadows, row, pass } = await setup(t);
  world.plan = {
    2: [{ kind: 'open', side: 'long', reason: 'entrada' }],
    4: [{ kind: 'reverse', side: 'short', reason: 'giro' }],
    6: [{ kind: 'close', reason: 'salida' }],
  };
  const bot = await shadows.startShadow(1, { versionId: 1, config: CONFIG, equityUsd: 1_000 }, { agent: { grantId: 7, idempotencyKey: 'sombra-1' } });
  assert.equal(bot.mode, 'shadow');
  assert.equal(bot.account, null);
  assert.equal(bot.executionProfile, 'parity');
  assert.equal((await row(bot.id)).hyperliquid_account_id, null);
  assert.equal((await row(bot.id)).created_by_grant_id, 7);

  world.now = BASE + (8 * HOUR) + 60_000;
  await pass();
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
  // Poniéndose al día cede la máquina, también en la última vela. Nunca el de la pantalla.
  assert.deepEqual(world.evaluated.map(({ lane }) => lane), ['batch', 'batch', 'batch', 'batch', 'batch', 'batch']);
  assert.equal(world.lanes.has('interactive'), false);

  const operations = shadows.operationsFromShadow(await shadows.getShadow(1, bot.id));
  assert.deepEqual(operations.map(({ side, status }) => [side, status]), [['long', 'closed'], ['short', 'closed']]);
  assert.equal(operations[0].entry.time, world.candles[2].closeTime);
  assert.equal(operations[1].exits.at(-1).time, world.candles[6].closeTime);
});

test('con la ejecución nueva apagada (BOTS_PARITY_ENABLED), la sombra arranca y opera igual', { skip }, async (t) => {
  const config = require('../src/config');
  const { world, shadows, pass } = await setup(t);
  const original = config.bots.parityEnabled;
  t.after(() => { config.bots.parityEnabled = original; });
  config.bots.parityEnabled = false;
  world.plan = { 2: [{ kind: 'open', side: 'long', reason: 'entrada' }], 4: [{ kind: 'close', reason: 'salida' }] };
  const bot = await startOne(shadows);
  assert.equal(bot.executionProfile, 'parity');
  world.now = BASE + (6 * HOUR) + 60_000;
  await pass();
  assert.deepEqual(world.evaluated.map(({ index }) => index), [2, 3, 4, 5]);
  assert.deepEqual(world.trading, []);
  const operations = shadows.operationsFromShadow(await shadows.getShadow(1, bot.id));
  assert.deepEqual(operations.map(({ status }) => status), ['closed']);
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
  const { world, shadows, pass } = await setup(t);
  world.plan = { 2: [{ kind: 'open', side: 'long', stop: 50, reason: 'entrada' }] };
  const bot = await startOne(shadows);
  world.now = BASE + (4 * HOUR) + 60_000;
  await pass();
  assert.deepEqual(world.evaluated.map(({ index }) => index), [2, 3]);
  const before = await shadows.getShadow(1, bot.id);
  assert.equal(before.shadow.position.side, 'long');

  // Reinicio: nada en memoria, todo sale de la base.
  shadows._forget();
  await pass(); // sin vela nueva no evalúa ni repite ninguna
  assert.equal(world.evaluated.length, 2);
  world.now = BASE + (5 * HOUR) + 60_000;
  await pass();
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
  await pass();
  assert.equal(world.evaluated.length, 3);
});

test('seis velas perdidas mientras el servidor estaba parado se procesan en orden', { skip }, async (t) => {
  const { world, shadows, pass } = await setup(t);
  world.candles = series(20, (i) => 100 + i);
  world.plan = { 3: [{ kind: 'open', side: 'long', reason: 'entrada' }], 7: [{ kind: 'close', reason: 'salida' }] };
  const bot = await startOne(shadows);
  world.now = BASE + (3 * HOUR) + 60_000;
  await pass();
  assert.deepEqual(world.evaluated.map(({ index }) => index), [2]);

  shadows._forget();
  world.now = BASE + (9 * HOUR) + 60_000; // seis velas cerradas sin servidor
  await pass();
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
  const { world, shadows, pass } = await setup(t);
  world.candles = series(20, (i) => 100 + i);
  world.plan = {
    2: [{ kind: 'open', side: 'long', reason: 'antes' }],
    8: [{ kind: 'close', reason: 'despues' }],
    9: [{ kind: 'open', side: 'short', reason: 'limpia' }],
    10: [{ kind: 'close', reason: 'limpia' }],
  };
  const bot = await startOne(shadows);
  world.now = BASE + (4 * HOUR) + 60_000;
  await pass();
  // Velas 4, 5 y 6 no llegan nunca.
  world.candles = world.candles.filter((_, i) => i < 4 || i > 6);
  shadows._forget();
  world.now = BASE + (11 * HOUR) + 60_000;
  await pass();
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
  // Hasta el cierre de la última vela contada (la 10), sin el hueco.
  assert.equal(evidence.activeMs, (BASE + (11 * HOUR)) - shadow.createdAt - (3 * HOUR));
  assert.equal(evidence.hasGaps, true);
});

test('las novedades de una sombra llegan solo a su dueño', { skip }, async (t) => {
  const { pool, world, shadows, pass } = await setup(t);
  const received = [];
  t.after(shadows.subscribe((userId, payload) => received.push({ userId, payload })));
  world.plan = {
    2: [{ kind: 'open', side: 'long', reason: 'entrada' }], 3: [{ kind: 'close', reason: 'salida' }],
    4: [{ kind: 'open', side: 'short', reason: 'entrada' }], 5: [{ kind: 'close', reason: 'salida' }],
  };
  const bot = await startOne(shadows);
  world.now = BASE + (7 * HOUR) + 60_000;
  await pass();
  assert.ok(received.length >= 2);
  assert.ok(received.every(({ userId }) => userId === 1));
  const { payload } = received.at(-1);
  assert.equal(payload.type, 'shadow_event');
  assert.equal(payload.shadow.id, bot.id);
  // Las cerradas de verdad, aunque el aviso salga de la fila sin operaciones: la gráfica no repide si no cambia.
  const closed = shadows.operationsFromShadow(await shadows.getShadow(1, bot.id)).filter(({ status }) => status === 'closed').length;
  assert.ok(closed >= 2, `cerró ${closed}`);
  assert.equal(payload.shadow.closedTrades, closed);
  // Las que ya no caben también cuentan.
  await pool.query(`UPDATE bot_instances SET shadow_trades_json = jsonb_set(shadow_trades_json, '{dropped}', '{"count":3,"evidence":1,"pnl":0,"evidencePnl":0}') WHERE id = $1`, [bot.id]);
  await shadows.stopShadow(1, bot.id);
  assert.equal(received.at(-1).payload.shadow.closedTrades, closed + 3);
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

// ── Ronda 1 de la revisión ───────────────────────────────────────────────────

const MINUTE = 60_000;
const QUARTER = 15 * MINUTE;

test('el funding se pide al cruzar una hora que no tiene, no con cada vela', { skip }, async (t) => {
  const { world, shadows, pass } = await setup(t);
  world.timeframe = '15m';
  world.candles = series(40, () => 100, QUARTER);
  world.now = BASE + 1;
  await startOne(shadows, { config: { ...CONFIG, timeframe: '15m' } });
  await startOne(shadows, { config: { ...CONFIG, timeframe: '15m' } }); // mismo activo: comparte las tasas
  // Ocho velas de 15m, una a una: dos horas.
  for (let i = 0; i < 8; i += 1) {
    world.now = BASE + ((i + 1) * QUARTER) + MINUTE;
    await pass();
  }
  assert.equal(world.evaluated.length, 16);
  assert.deepEqual(world.funding.map(({ from }) => from), [BASE, BASE + HOUR]);
});

test('si el funding falla, la vela espera al siguiente intento y el funding sigue completo', { skip }, async (t) => {
  const { world, shadows, pass } = await setup(t);
  world.plan = { 2: [{ kind: 'open', side: 'long', reason: 'entrada' }] };
  world.fundingRate = 0.0001;
  const bot = await startOne(shadows);
  world.now = BASE + (3 * HOUR) + MINUTE;
  await pass(); // vela 2: abre
  assert.deepEqual(world.evaluated.map(({ index }) => index), [2]);

  world.fundingFails = 1;
  world.now = BASE + (4 * HOUR) + MINUTE;
  await pass(); // vela 3: Hyperliquid no responde
  assert.deepEqual(world.evaluated.map(({ index }) => index), [2]);
  let shadow = await shadows.getShadow(1, bot.id);
  assert.match(shadow.lastError, /No se pudo avanzar la sombra: Hyperliquid no responde/);
  assert.equal(shadow.runtime.state, 'retrying');
  assert.equal(shadow.runtime.nextRetryAt, world.now + 15_000);
  const calls = world.funding.length;
  await pass(); // antes de su hora no se reintenta
  assert.equal(world.funding.length, calls);

  world.now += 15_000;
  await pass();
  assert.deepEqual(world.evaluated.map(({ index }) => index), [2, 3]);
  shadow = await shadows.getShadow(1, bot.id);
  assert.equal(shadow.lastError, null);
  assert.equal(shadow.runtime.state, 'healthy');
  assert.deepEqual(shadow.shadow.funding, { complete: true, incompleteFrom: null });
  assert.ok(shadow.shadowState.simulator.positionFunding < 0, 'la hora de la vela 3 se cobró');
});

test('las velas atrasadas van por el carril batch y la cola del historial, con tope por repaso', { skip }, async (t) => {
  const { world, shadows, pass } = await setup(t);
  world.candles = series(200);
  world.now = BASE + 1;
  await startOne(shadows);
  await startOne(shadows);
  world.now = BASE + (80 * HOUR) + MINUTE; // 80 velas cada una
  await pass();
  assert.equal(world.evaluated.length, shadows.MAX_BACKLOG_CANDLES_PER_PASS);
  assert.ok(world.evaluated.every(({ lane }) => lane === 'batch'));
  assert.ok(world.fetches.length > 0);
  assert.ok(world.fetches.every(({ lane }) => lane === 'batch'), 'las lecturas de las atrasadas esperan su turno');
  await pass();
  assert.equal(world.evaluated.length, 160);
  // También la última de cada una, la recién cerrada: aún se estaba poniendo al día.
  assert.deepEqual(world.evaluated.filter(({ lane }) => lane === 'live'), []);

  // Ya al día: la siguiente vela, por el carril live y sin cola, pidiendo solo lo nuevo.
  world.fetches = [];
  world.now += HOUR;
  await pass();
  assert.deepEqual(world.evaluated.slice(160).map(({ index, lane }) => [index, lane]), [[80, 'live'], [80, 'live']]);
  assert.ok(world.fetches.every(({ lane, startTime }) => lane === null && startTime >= BASE + (80 * HOUR)));
  // Hasta el cierre de la última vela cerrada, no hasta ahora: la misma petición para las dos.
  assert.deepEqual([...new Set(world.fetches.map(({ endTime }) => endTime))], [BASE + (81 * HOUR) - 1]);
});

test('al día, una sombra espera al siguiente repaso si el cupo de Hyperliquid pasa de la parte del historial', { skip }, async (t) => {
  const { world, shadows, pass } = await setup(t);
  const marketDataService = require('../src/services/market-data.service');
  let hasBudget = true;
  const asked = [];
  t.mock.method(marketDataService, 'hasBudget', (datasource, lane) => {
    asked.push([datasource, lane]);
    return hasBudget;
  });
  world.candles = series(20);
  await startOne(shadows);
  world.now = BASE + (3 * HOUR) + MINUTE;
  await pass();
  const counted = world.evaluated.length;
  assert.ok(counted > 0);
  hasBudget = false;
  world.fetches = [];
  world.now += HOUR;
  await pass();
  assert.equal(world.evaluated.length, counted, 'sin cupo no cuenta la vela');
  assert.deepEqual(world.fetches, [], 'ni pide velas');
  assert.deepEqual(asked.at(-1), ['hyperliquid', 'batch']);
  hasBudget = true;
  await pass();
  assert.equal(world.evaluated.length, counted + 1);
  assert.equal(world.evaluated.at(-1).lane, 'live');
});

test('una sombra que se pone al día no retrasa a las que están al día', { skip }, async (t) => {
  const { world, shadows, pass } = await setup(t);
  world.candles = series(20);
  const upToDate = await startOne(shadows);
  world.now = BASE + (3 * HOUR) + MINUTE;
  await pass();
  // Otra versión, que aún hay que describir: se queda esperando en el carril batch.
  const behind = await startOne(shadows, { versionId: 3 });
  let release;
  world.hold = new Promise((resolve) => { release = resolve; });
  world.now = BASE + (4 * HOUR) + MINUTE;
  await shadows.runOnce();
  assert.equal(world.evaluated.at(-1).index, 3, 'la que estaba al día ya contó su vela');
  assert.equal((await shadows.getShadow(1, upToDate.id)).lastCandleAt, world.candles[3].closeTime);
  assert.equal((await shadows.getShadow(1, behind.id)).lastCandleAt, null);
  release();
  await shadows.idle();
  assert.deepEqual(world.evaluated.map(({ index }) => index), [2, 3, 3]);
  assert.equal((await shadows.getShadow(1, behind.id)).lastCandleAt, world.candles[3].closeTime);
});

test('el estado que se escribe con cada vela no lleva las operaciones cerradas y tiene tope', { skip }, async (t) => {
  const { pool, world, shadows, pass } = await setup(t);
  const shadowRepository = require('../src/repositories/shadow-bots.repository');
  world.candles = series(60, (i) => 100 + i);
  // Stop que sube con cada vela, y una operación cada tres.
  world.plan = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [i, (context) => {
    if (i % 3 === 0) return [{ kind: 'open', side: 'long', stop: 50, reason: 'entrada' }];
    if (i % 3 === 1) return [{ kind: 'protect', stop: 60 + i, reason: 'sube' }];
    return context.position ? [{ kind: 'close', reason: 'salida' }] : [];
  }]));
  const writes = [];
  const saveStep = shadowRepository.saveStep;
  t.mock.method(shadowRepository, 'saveStep', async (...args) => {
    writes.push({ state: Buffer.byteLength(JSON.stringify(args[2].state)), trades: args[2].trades });
    return saveStep(...args);
  });
  world.now = BASE + 1;
  const bot = await startOne(shadows);
  world.now = BASE + (60 * HOUR) + MINUTE;
  await pass();
  await pass();
  const withTrades = writes.filter(({ trades }) => trades);
  assert.equal(withTrades.length, 20, 'solo se escriben al cerrar una');
  assert.equal(withTrades.at(-1).trades.trades.length, 20);
  // El estado no crece con las operaciones.
  const sizes = writes.map(({ state }) => state);
  assert.ok(Math.max(...sizes) < 8_000, `estado de ${Math.max(...sizes)} bytes`);
  const { rows: [{ state, trades }] } = await pool.query(
    'SELECT pg_column_size(shadow_state_json) AS state, jsonb_array_length(shadow_trades_json -> \'trades\') AS trades FROM bot_instances WHERE id = $1',
    [bot.id],
  );
  assert.ok(state < 8_000);
  assert.equal(trades, 20);
  assert.equal(shadows.operationsFromShadow(await shadows.getShadow(1, bot.id)).length, 20);

  // Un `state` que no cabe: la sombra se para y dice por qué.
  world.bigState = { blob: 'x'.repeat(shadows.MAX_STATE_BYTES) };
  world.candles = series(70, (i) => 100 + i);
  world.now = BASE + (61 * HOUR) + MINUTE;
  await pass();
  const halted = await shadows.getShadow(1, bot.id);
  assert.equal(halted.status, 'error');
  assert.match(halted.lastError, /El estado de la sombra ocupa \d+ KB y el máximo es 768 KB/);
});

test('un mercado sin operaciones no deja huecos: cuenta la vela plana que publicará Hyperliquid', { skip }, async (t) => {
  const { world, shadows, pass } = await setup(t);
  const eth = series(10, (i) => 50 + i);
  world.markets = { ETH: eth.slice(0, 6), BTC: series(10) };
  world.now = BASE + (2 * HOUR);
  const bot = await shadows.startShadow(1, { versionId: 1, config: { ...CONFIG, asset: 'ETH' }, equityUsd: 1_000 });
  // Sin operaciones desde la vela 5, y Hyperliquid tampoco tiene BTC: no se sabe si está al día. Espera.
  world.markets.BTC = series(6);
  world.now = BASE + (8 * HOUR) + (2 * MINUTE);
  await pass();
  assert.deepEqual(world.evaluated.map(({ index }) => index), [2, 3, 4, 5]);
  // BTC sí tiene sus velas: las de ETH que faltan son planas.
  world.markets.BTC = series(10);
  shadows._forget();
  await pass();
  assert.deepEqual(world.evaluated.map(({ index }) => index), [2, 3, 4, 5, 6, 7]);
  let shadow = await shadows.getShadow(1, bot.id);
  assert.deepEqual(shadow.shadow.gaps, []);
  // Vuelve a operar: Hyperliquid publica la 8 y rellena la 6 y la 7.
  world.markets.ETH = [...eth.slice(0, 6), ...[6, 7].map((i) => ({ ...eth[i], open: 55, high: 55, low: 55, close: 55, volume: 0, trades: 0 })), eth[8]];
  world.now = BASE + (9 * HOUR) + MINUTE;
  await pass();
  assert.deepEqual(world.evaluated.map(({ index }) => index), [2, 3, 4, 5, 6, 7, 8]);
  shadow = await shadows.getShadow(1, bot.id);
  assert.deepEqual(shadow.shadow.gaps, []);
});

test('una ventana de más de una respuesta de Hyperliquid llega entera, sin huecos falsos', { skip }, async (t) => {
  const { world, shadows, pass } = await setup(t);
  world.warmup = 1_200;
  world.candles = series(1_300);
  world.now = BASE + (1_250 * HOUR) + 1;
  const bot = await startOne(shadows);
  world.now = BASE + (1_252 * HOUR) + MINUTE;
  await pass();
  assert.deepEqual(world.evaluated.map(({ index, visible }) => [index, visible]), [[1_250, 1_200], [1_251, 1_200]]);
  assert.deepEqual((await shadows.getShadow(1, bot.id)).shadow.gaps, []);
});

test('una versión con el contrato anterior también corre en sombra', { skip }, async (t) => {
  const { world, shadows, pass } = await setup(t);
  world.plan = { 2: { type: 'long' }, 5: { type: 'close' } };
  const bot = await startOne(shadows, { versionId: 4 });
  world.now = BASE + (7 * HOUR) + MINUTE;
  await pass();
  assert.deepEqual(world.evaluated.map(({ index, legacy }) => [index, legacy]), [[2, true], [3, true], [4, true], [5, true], [6, true]]);
  // La posición le llega como a un bot, con las velas desde la entrada.
  assert.equal(world.evaluated[1].position.side, 'long');
  assert.equal(world.evaluated[2].position.entryBarsAgo, 2);
  const [operation] = shadows.operationsFromShadow(await shadows.getShadow(1, bot.id));
  assert.equal(operation.side, 'long');
  assert.equal(operation.status, 'closed');
  assert.equal(operation.exits.at(-1).time, world.candles[5].closeTime);
});

test('una legacy que pide más tamaño (sizeMultiplier > 1) no abre en sombra, como en real con el máximo aprobado, y lo avisa', { skip }, async (t) => {
  const { world, shadows, pass } = await setup(t);
  // Abre con x2 (no abre); luego x1 (abre); se da la vuelta con x3: cierra y no abre el corto.
  world.plan = { 2: { type: 'long', sizeMultiplier: 2 }, 3: { type: 'long' }, 5: { type: 'short', sizeMultiplier: 3 } };
  const bot = await startOne(shadows, { versionId: 4 });
  world.now = BASE + (7 * HOUR) + MINUTE;
  await pass();
  assert.equal(world.evaluated[1].position, null, 'con x2 no abrió');
  assert.equal(world.evaluated[2].position.side, 'long');
  assert.equal(world.evaluated[4].position, null, 'la vuelta con x3 solo cerró');
  const shown = await shadows.getShadow(1, bot.id);
  const operations = shadows.operationsFromShadow(shown);
  assert.deepEqual(operations.map(({ side, status }) => [side, status]), [['long', 'closed']]);
  assert.match(shown.shadow.warning, /3× el tamaño/);
  assert.match(shown.shadow.warning, /En real .*no abriría/);
  // Con un multiplicador menor que 1 abre, más pequeño: en real tampoco pasa del máximo.
  world.plan = { 7: { type: 'long', sizeMultiplier: 0.5 } };
  world.now = BASE + (9 * HOUR) + MINUTE;
  await pass();
  assert.equal(world.evaluated.at(-1).position.side, 'long');
});

test('un fallo que no es de la estrategia se enseña al dueño y se reintenta cada vez más tarde', { skip }, async (t) => {
  const { world, shadows, pass } = await setup(t);
  const runInputs = require('../src/services/lab/run-inputs.service');
  let fails = 2;
  t.mock.method(runInputs, 'loadMarketLimits', async () => {
    if (fails > 0) {
      fails -= 1;
      throw new Error('Hyperliquid no da los decimales de BTC');
    }
    return { szDecimals: 5, minOrderUsd: 10 };
  });
  const bot = await startOne(shadows);
  world.now = BASE + (3 * HOUR) + MINUTE;
  await pass();
  let shadow = await shadows.getShadow(1, bot.id);
  assert.equal(shadow.runtime.nextRetryAt, world.now + 15_000);
  world.now += 15_000;
  await pass();
  shadow = await shadows.getShadow(1, bot.id);
  assert.equal(shadow.runtime.consecutiveFailures, 2);
  assert.equal(shadow.runtime.nextRetryAt, world.now + 30_000);
  assert.match(shadow.lastError, /decimales/);
  world.now += 30_000;
  await pass();
  shadow = await shadows.getShadow(1, bot.id);
  assert.equal(shadow.status, 'active');
  assert.equal(shadow.lastError, null);
  assert.deepEqual(world.evaluated.map(({ index }) => index), [2]);
});

// ── Ronda 2: velas planas comprobadas ────────────────────────────────────────

/** ETH sin operaciones desde la vela 5 y BTC al día: la sombra rellena la 6 y la 7. */
async function quietEth(t) {
  const s = await setup(t);
  const eth = series(60, (i) => 50 + i);
  s.world.markets = { ETH: eth.slice(0, 6), BTC: series(60) };
  s.world.plan = { 5: [{ kind: 'open', side: 'long', reason: 'entrada' }], 8: [{ kind: 'close', reason: 'salida' }] };
  s.world.now = BASE + (2 * HOUR);
  const bot = await s.shadows.startShadow(1, { versionId: 1, config: { ...CONFIG, asset: 'ETH' }, equityUsd: 1_000 });
  s.world.now = BASE + (8 * HOUR) + (2 * MINUTE);
  await s.pass();
  assert.deepEqual(s.world.evaluated.map(({ index }) => index), [2, 3, 4, 5, 6, 7]);
  return { ...s, eth, bot };
}

test('una vela plana que luego sale con operaciones deja hueco, también tras reiniciar', { skip }, async (t) => {
  const { world, shadows, pass, eth, bot } = await quietEth(t);
  assert.deepEqual((await shadows.getShadow(1, bot.id)).shadowState.filled, [{ from: BASE + (6 * HOUR), to: BASE + (8 * HOUR), price: 55 }]);
  shadows._forget(); // reinicio: lo rellenado solo está en el estado
  // Hyperliquid publica la 6 plana, pero la 7 tuvo operaciones: no era un mercado quieto.
  const flat6 = { ...eth[6], open: 55, high: 55, low: 55, close: 55, volume: 0, trades: 0 };
  world.markets.ETH = [...eth.slice(0, 6), flat6, eth[7], eth[8]];
  world.now = BASE + (9 * HOUR) + MINUTE;
  await pass();
  assert.equal(world.evaluated.at(-1).index, 8);
  const shadow = await shadows.getShadow(1, bot.id);
  assert.deepEqual(shadow.shadow.gaps.map(({ from, to, reason }) => [from, to, reason]), [[BASE + (7 * HOUR), BASE + (8 * HOUR), 'filled_mismatch']]);
  assert.deepEqual(shadow.shadowState.filled, []);
  const [operation] = shadows.operationsFromShadow(shadow);
  assert.equal(operation.evidence, false, 'estuvo abierta durante la vela que no se pudo comprobar');
  assert.equal(shadows.shadowEvidence(shadow, { now: world.now }).closedOperations, 0);
});

test('una vela plana que sale de la ventana sin publicarse deja hueco y la operación no es evidencia', { skip }, async (t) => {
  const { world, shadows, pass, bot } = await quietEth(t);
  // ETH vuelve a operar desde la 8, pero Hyperliquid nunca publica la 6 ni la 7.
  const eth = series(330, (i) => 50 + i);
  world.markets.ETH = eth.filter((_, i) => i !== 6 && i !== 7);
  world.markets.BTC = series(330);
  world.now = BASE + (320 * HOUR) + (2 * MINUTE);
  for (let i = 0; i < 10 && world.evaluated.at(-1).index < 319; i += 1) await pass();
  assert.equal(world.evaluated.at(-1).index, 319);
  const shadow = await shadows.getShadow(1, bot.id);
  assert.deepEqual(
    shadow.shadow.gaps.map(({ from, to, reason }) => [from, to, reason]),
    [[BASE + (6 * HOUR), BASE + (8 * HOUR), 'filled_unverified']],
  );
  assert.deepEqual(shadow.shadowState.filled, []);
  const [operation] = shadows.operationsFromShadow(shadow);
  assert.equal(operation.evidence, false, 'estuvo abierta durante velas que nunca se pudieron comprobar');
  const evidence = shadows.shadowEvidence(shadow, { now: world.now });
  assert.equal(evidence.closedOperations, 0);
  assert.equal(evidence.gapMs, 2 * HOUR);
});

test('un mercado que no publica velas en horas no suma días: hueco y aviso al dueño', { skip }, async (t) => {
  const { world, shadows, pass, bot } = await quietEth(t);
  // 48 h sin ninguna vela de ETH, con BTC al día.
  world.markets.BTC = series(60);
  world.now = BASE + (56 * HOUR) + (2 * MINUTE);
  for (let i = 0; i < 3; i += 1) await pass();
  const shadow = await shadows.getShadow(1, bot.id);
  const silent = shadow.shadow.gaps.filter(({ reason }) => reason === 'market_silent');
  assert.equal(silent.length, 1);
  // Seis horas planas como mucho (velas 6 a 11); desde la 12, hueco.
  assert.equal(silent[0].from, BASE + (12 * HOUR));
  assert.equal(silent[0].to, BASE + (56 * HOUR));
  assert.match(shadow.shadow.warning, /Hyperliquid no publica velas de ETH/);
  assert.equal(world.evaluated.at(-1).index, 11);
  const evidence = shadows.shadowEvidence(shadow, { now: world.now });
  assert.ok(evidence.gapMs >= 44 * HOUR);
});

test('en otro mercado la referencia es de ese mercado, no BTC', { skip }, async (t) => {
  const { world, shadows, pass } = await setup(t);
  const runInputs = require('../src/services/lab/run-inputs.service');
  t.mock.method(runInputs, 'listMarketAssets', async (dex) => {
    assert.equal(dex, 'xyz');
    return ['xyz:ABC', 'xyz:DEF'];
  });
  world.markets = { 'xyz:ABC': series(6), 'xyz:DEF': series(6), BTC: series(10) };
  world.now = BASE + (2 * HOUR);
  await shadows.startShadow(1, { versionId: 1, config: { ...CONFIG, asset: 'xyz:ABC' }, equityUsd: 1_000 });
  world.now = BASE + (8 * HOUR) + (2 * MINUTE);
  await pass();
  // BTC está al día, pero el mercado xyz no: espera, sin rellenar ni marcar hueco.
  assert.deepEqual(world.evaluated.map(({ index }) => index), [2, 3, 4, 5]);
  world.markets['xyz:DEF'] = series(10);
  shadows._forget();
  await pass();
  assert.deepEqual(world.evaluated.map(({ index }) => index), [2, 3, 4, 5, 6, 7]);
});

test('las cerradas que ya no caben siguen contando: cuántas, cuáles eran evidencia y su resultado', () => {
  const shadows = require('../src/services/lab/shadow-runtime');
  const trade = (i, pnl) => ({
    side: 'long', entryTime: BASE + (i * HOUR), entryPrice: 100, exitTime: BASE + (i * HOUR) + 1, exitPrice: 101, qty: 1, pnl, fees: 0, funding: 0, reason: 'x',
  });
  const gaps = [{ from: BASE, to: BASE + HOUR, missingCandles: 1, reason: 'missing_candles' }];
  const closed = { trades: Array.from({ length: 500 }, (_, i) => trade(i, 1)), dropped: 3 };
  const next = shadows._withTradesForTests(closed, [trade(500, 2), trade(501, 2)], gaps);
  assert.equal(next.trades.length, 500);
  // Se van la 0 (en el hueco) y la 1; las tres de antes no se sabe si eran evidencia.
  assert.deepEqual(next.dropped, { count: 5, evidence: 1, pnl: 2, evidencePnl: 1 });
});

test('las listas no leen las operaciones ni el estado de la estrategia, y cuentan la evidencia igual', { skip }, async (t) => {
  const { pool, world, shadows, pass } = await setup(t);
  world.plan = { 2: [{ kind: 'open', side: 'long', reason: 'a' }], 3: [{ kind: 'close', reason: 'b' }], 4: [{ kind: 'open', side: 'long', reason: 'c' }], 5: [{ kind: 'close', reason: 'd' }] };
  world.bigState = { blob: 'x'.repeat(10_000) };
  const bot = await startOne(shadows);
  const other = await startOne(shadows, { versionId: 3 });
  world.now = BASE + (8 * HOUR) + MINUTE;
  await pass();
  const full = await shadows.getShadow(1, bot.id);
  // Lo que se pide a la base para la lista, sin las operaciones ni el `state` de la estrategia.
  const queries = [];
  const db = require('../src/db');
  const original = db.query.bind(db);
  t.mock.method(db, 'query', async (text, params) => {
    queries.push(String(text));
    const result = await original(text, params);
    return result;
  });
  const page = await shadows.listShadows(1, { strategyId: 1 });
  t.mock.restoreAll();
  assert.ok(queries.length > 0);
  assert.ok(queries.every((text) => !/shadow_trades_json\s*(,|AS|FROM|$)/.test(text) && !/SELECT b\.\*/.test(text)), queries.join('\n'));
  assert.deepEqual(page.items.map(({ id }) => id), [other.id, bot.id]);
  assert.equal(page.activeCount, 2);
  const listed = page.items.find(({ id }) => id === bot.id);
  assert.equal(listed.shadowState.strategy, undefined, 'sin el state de la estrategia');
  assert.deepEqual(listed.shadowState.trades, []);
  assert.deepEqual(shadows.shadowEvidence(listed, { now: world.now }), shadows.shadowEvidence(full, { now: world.now }));
  assert.equal(listed.shadow.closedTrades, full.shadow.closedTrades);
  assert.equal(listed.shadow.closedTrades, 2);
  assert.deepEqual(shadows.presentShadow(listed).evidence, shadows.presentShadow(full).evidence);
  // Por páginas: de la más nueva a la más antigua, y la siguiente desde el cursor.
  const first = await shadows.listShadows(1, { limit: 1 });
  assert.deepEqual([first.items.map(({ id }) => id), first.nextCursor], [[other.id], other.id]);
  const second = await shadows.listShadows(1, { limit: 1, cursor: first.nextCursor });
  assert.deepEqual([second.items.map(({ id }) => id), second.nextCursor], [[bot.id], null]);
  // Una de antes del resumen de operaciones se lee entera y cuenta lo mismo.
  await pool.query("UPDATE bot_instances SET shadow_state_json = shadow_state_json - 'tradesSummary' WHERE id = $1", [bot.id]);
  const old = (await shadows.listShadows(1, {})).items.find(({ id }) => id === bot.id);
  assert.equal(shadows.shadowEvidence(old, { now: world.now }).closedOperations, shadows.shadowEvidence(full, { now: world.now }).closedOperations);
});

test('las detenidas pasan del máximo: las más antiguas se archivan solas, nunca una con solicitud pendiente', { skip }, async (t) => {
  const { pool, shadows } = await setup(t);
  const repository = require('../src/repositories/shadow-bots.repository');
  const policy = require('../src/services/lab/lab-policy.service');
  t.mock.method(policy, 'getPolicy', async () => ({ maxActiveShadows: 50 }));
  const ids = [];
  for (let i = 0; i < repository.MAX_STOPPED + 2; i += 1) {
    const bot = await startOne(shadows);
    ids.push(bot.id);
    if (i === 0) {
      await pool.query(`INSERT INTO live_requests(user_id,shadow_id,strategy_id,strategy_version_id,asset,timeframe,config_json,status,created_at,expires_at)
        VALUES (1,$1,1,1,'BTC','1h','{}','pending',1,$2)`, [bot.id, Date.now() + 86_400_000]);
    }
    await shadows.stopShadow(1, bot.id);
  }
  const { rows } = await pool.query("SELECT id FROM bot_instances WHERE mode = 'shadow' AND archived_at IS NOT NULL ORDER BY id");
  // Se conservan las MAX_STOPPED más nuevas y, aparte, la de la solicitud pendiente, que no se toca.
  assert.deepEqual(rows.map(({ id }) => id), [ids[1]]);
  const visible = await shadows.listShadows(1, { limit: 100 });
  assert.equal(visible.items.length, repository.MAX_STOPPED + 1);
  assert.ok(visible.items.some(({ id }) => id === ids[0]));
  // La persona no archiva una con solicitud pendiente; una aplicación, tampoco las de otra.
  await assert.rejects(shadows.archiveShadow(1, ids[0]), { code: 'SHADOW_HAS_PENDING_REQUEST' });
  await assert.rejects(shadows.archiveShadow(2, ids[3]), { status: 404 });
});

test('las detenidas de una aplicación tienen su propio máximo', { skip }, async (t) => {
  const { pool, shadows } = await setup(t);
  const repository = require('../src/repositories/shadow-bots.repository');
  const ids = [];
  for (let i = 0; i < repository.MAX_STOPPED_PER_APP + 1; i += 1) {
    const bot = await shadows.startShadow(1, { versionId: 1, config: CONFIG, equityUsd: 1_000 }, { agent: { grantId: 7, idempotencyKey: `app-${i}` } });
    ids.push(bot.id);
    await shadows.stopShadow(1, bot.id, { agent: { grantId: 7 } });
  }
  const own = await startOne(shadows);
  await shadows.stopShadow(1, own.id);
  const { rows } = await pool.query("SELECT id FROM bot_instances WHERE mode = 'shadow' AND archived_at IS NOT NULL ORDER BY id");
  assert.deepEqual(rows.map(({ id }) => id), [ids[0]]);
});

test('al día, la vela más nueva llega lea Hyperliquid endTime como apertura, como cierre o sin incluirla', { skip }, async (t) => {
  for (const mode of ['open-inclusive', 'close-inclusive', 'open-exclusive']) {
    await t.test(mode, async (st) => {
      const { world, shadows, pass } = await setup(st);
      world.endMatch = mode;
      world.candles = series(20, (i) => 100 + i);
      await startOne(shadows);
      world.now = BASE + (3 * HOUR) + 60_000;
      await pass();
      world.now += HOUR;
      await pass();
      world.now += HOUR;
      await pass();
      assert.deepEqual(world.evaluated.map(({ index }) => index), [2, 3, 4], mode);
      const shadow = await shadows.getShadow(1, (await shadows.listShadows(1, {})).items[0].id);
      assert.deepEqual(shadow.shadow.gaps, [], mode);
    });
  }
});

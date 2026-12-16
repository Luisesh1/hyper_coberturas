/**
 * Una wallet, un uso, contra Postgres real: solo corre con BOTS_TEST_DATABASE_URL
 * apuntando a una base desechable. Hyperliquid está simulado siempre.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const walletPurpose = require('../src/services/wallet-purpose/wallet-purpose.service');
const accountsService = require('../src/services/hyperliquid-accounts.service');
const HyperliquidService = require('../src/services/hyperliquid.service');
const purposesRepository = require('../src/repositories/wallet-purposes.repository');
const hedgeRepository = require('../src/repositories/hedge.repository');
const { createSchema } = require('./helpers/pg-schema');
const { UNAVAILABLE } = walletPurpose;

const DATABASE_URL = process.env.BOTS_TEST_DATABASE_URL;
const skip = !DATABASE_URL && 'BOTS_TEST_DATABASE_URL no definido';

// Cuentas 1 (usuario 1) y 2 (usuario 2): la misma wallet, escrita distinto.
const SHARED = '0xAbCdEf0000000000000000000000000000001111';
const OTHER = `0x${'5'.repeat(40)}`;
const EMPTY = { getClearinghouseState: async () => ({ assetPositions: [] }), getOpenOrders: async () => [] };

async function setup(t) {
  const pool = await createSchema(t, DATABASE_URL);
  walletPurpose.forgetAll();
  const original = {
    state: HyperliquidService.prototype.getClearinghouseState, orders: HyperliquidService.prototype.getOpenOrders,
  };
  HyperliquidService.prototype.getClearinghouseState = EMPTY.getClearinghouseState;
  HyperliquidService.prototype.getOpenOrders = EMPTY.getOpenOrders;
  t.after(() => {
    HyperliquidService.prototype.getClearinghouseState = original.state;
    HyperliquidService.prototype.getOpenOrders = original.orders;
  });
  await pool.query(`
    INSERT INTO users(id,username,password_hash,name,created_at,updated_at) VALUES (1,'u1','x','U1',1,1),(2,'u2','x','U2',1,1);
    INSERT INTO hyperliquid_accounts(id,user_id,alias,address,is_default,created_at,updated_at) VALUES
      (1,1,'A','${SHARED}',true,1,1),(2,2,'B','${SHARED.toLowerCase()}',true,1,1),(3,1,'C','${OTHER}',false,1,1);
    SELECT setval('hyperliquid_accounts_id_seq', 100);
    INSERT INTO strategies(id,user_id,name,script_source,created_at,updated_at) VALUES (1,1,'S','s',1,1),(2,2,'S','s',1,1);`);
  const db = require('../src/db');
  return {
    pool,
    claim: (accountId, purpose, { userId = 1, hl = EMPTY } = {}) => db.transaction((client) => walletPurpose.claim(client, { userId, accountId, purpose, hl })),
    purposes: async () => Object.fromEntries((await pool.query('SELECT address, purpose FROM wallet_purposes')).rows.map((r) => [r.address, r.purpose])),
    addHedge: (userId, accountId, status = 'open') => pool.query(
      "INSERT INTO hedges(user_id,hyperliquid_account_id,asset,entry_price,exit_price,size,status,created_at) VALUES ($1,$2,'ETH',1,1,1,$3,1)",
      [userId, accountId, status],
    ),
    addBot: (userId, accountId) => pool.query(
      "INSERT INTO bot_instances(user_id,strategy_id,hyperliquid_account_id,asset,status,created_at,updated_at) VALUES ($1,$1,$2,'ETH','paused',1,1)",
      [userId, accountId],
    ),
    addOrchestrator: (accountId) => pool.query(
      `INSERT INTO lp_orchestrators(user_id,name,network,version,wallet_address,token0_address,token1_address,token0_symbol,token1_symbol,status,initial_total_usd,strategy_config_json,protection_config_json,accounting_json,created_at,updated_at)
       VALUES (1,'o','n','v3','0x','0x','0x','A','B','active',1,'{}',$1,'{}',1,1)`,
      [JSON.stringify({ accountId })],
    ),
  };
}

/** Repite una comprobación hasta que pase, o falla a los 3 s. */
async function eventually(check) {
  for (const deadline = Date.now() + 3_000; ;) {
    try {
      return await check();
    } catch (err) {
      if (Date.now() > deadline) throw err;
      await new Promise((resolve) => { setTimeout(resolve, 10); });
    }
  }
}

const rejectsWith = (promise, message, status = 400) => assert.rejects(promise, (err) => {
  if (message instanceof RegExp) assert.match(err.message, message);
  else assert.equal(err.message, message);
  assert.equal(err.status, status, err.stack);
  return true;
});

test('dos reservas simultáneas de la misma wallet, también de dos usuarios: gana una', { skip }, async (t) => {
  for (const [label, second] of [['mismo usuario', { userId: 1, accountId: 1 }], ['otro usuario', { userId: 2, accountId: 2 }]]) {
    await t.test(label, async (tt) => {
      const { claim, purposes } = await setup(tt);
      const results = await Promise.allSettled([claim(1, 'hedge'), claim(second.accountId, 'bots', { userId: second.userId })]);
      const failed = results.filter(({ status }) => status === 'rejected');
      assert.equal(failed.length, 1);
      assert.equal(failed[0].reason.message, UNAVAILABLE, 'no dice quién la usa');
      assert.equal(failed[0].reason.status, 400);
      const winner = results[0].status === 'fulfilled' ? 'hedge' : 'bots';
      assert.deepEqual(await purposes(), { [SHARED.toLowerCase()]: winner });
    });
  }
});

test('reservar dos veces para lo mismo vale; si la transacción se deshace, la reserva también', { skip }, async (t) => {
  const { claim, purposes } = await setup(t);
  await claim(1, 'hedge');
  await claim(2, 'hedge', { userId: 2 });
  await rejectsWith(walletPurpose.withClaim({ userId: 1, accountId: 3, purpose: 'hedge' }, async () => { throw Object.assign(new Error('falló'), { status: 400 }); }), 'falló');
  assert.deepEqual(await purposes(), { [SHARED.toLowerCase()]: 'hedge' });
});

test('para bots, la wallet no puede tener posiciones, órdenes ni coberturas, y hay que poder comprobarlo', { skip }, async (t) => {
  const { claim, purposes, addHedge } = await setup(t);
  const withState = (state, orders = []) => ({ getClearinghouseState: async () => state, getOpenOrders: async () => orders });
  const position = withState({ assetPositions: [{ position: { coin: 'ETH', szi: '-0.5' } }] });
  await rejectsWith(claim(3, 'bots', { hl: position }), /no puede haber posiciones ni órdenes/);
  await rejectsWith(claim(3, 'bots', { hl: withState({ assetPositions: [] }, [{ oid: 1 }]) }), /no puede haber posiciones ni órdenes/);
  await rejectsWith(claim(3, 'bots', { hl: withState({}) }), /No se pudo comprobar/, 409);
  const down = { getClearinghouseState: async () => { throw new Error('sin red'); }, getOpenOrders: async () => [] };
  await rejectsWith(claim(3, 'bots', { hl: down }), /No se pudo comprobar/, 409);
  await addHedge(2, 2);
  await rejectsWith(claim(1, 'bots'), UNAVAILABLE); // la cobertura es de otro usuario
  assert.deepEqual(await purposes(), {});

  // Una cobertura no lo necesita: puede estar ya operando.
  await claim(3, 'hedge', { hl: down });
  assert.deepEqual(await purposes(), { [OTHER]: 'hedge' });
});

test('una cuenta de otro usuario no se puede reservar', { skip }, async (t) => {
  const { claim } = await setup(t);
  await rejectsWith(claim(2, 'hedge', { userId: 1 }), 'Cuenta de Hyperliquid no encontrada');
});

test('crear una cobertura reserva su wallet; en una de bots no se crea nada', { skip }, async (t) => {
  const { pool, claim, purposes } = await setup(t);
  const hedge = (accountId) => ({ userId: 1, accountId, asset: 'ETH', direction: 'short', entryPrice: 1, exitPrice: 2, size: 1, leverage: 2, label: 'x', createdAt: 1, positionKey: 'ETH' });
  assert.ok(await hedgeRepository.create(hedge(1)));
  await claim(3, 'bots');
  await rejectsWith(hedgeRepository.create(hedge(3)), UNAVAILABLE);
  assert.deepEqual(await purposes(), { [SHARED.toLowerCase()]: 'hedge', [OTHER]: 'bots' });
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM hedges')).rows[0].n, 1);
});

test('liberar: solo sin usos vivos de nadie, posiciones ni órdenes; si no se puede comprobar, sigue reservada', { skip }, async (t) => {
  const { pool, claim, purposes, addHedge, addBot, addOrchestrator } = await setup(t);
  await claim(1, 'hedge');
  await claim(3, 'bots');
  const reserved = await purposes();

  await addHedge(1, 1, 'closed'); // terminada: no cuenta
  await addHedge(2, 2);
  await rejectsWith(walletPurpose.release(1, 1), UNAVAILABLE); // la usa otro usuario: no se dice
  await pool.query("UPDATE hedges SET status = 'closed'");
  await addOrchestrator(1);
  await rejectsWith(walletPurpose.release(1, 1), /No se puede cambiar el uso/);
  await addBot(1, 3);
  await rejectsWith(walletPurpose.release(1, 3), /No se puede cambiar el uso/);
  await pool.query("UPDATE lp_orchestrators SET status = 'archived'; UPDATE bot_instances SET archived_at = 1");

  const busy = { ...EMPTY, getOpenOrders: async () => [{ oid: 1 }] };
  await rejectsWith(walletPurpose.release(1, 1, { hl: busy }), /no puede haber posiciones ni órdenes/);
  const down = { ...EMPTY, getOpenOrders: async () => { throw new Error('sin red'); } };
  await rejectsWith(walletPurpose.release(1, 1, { hl: down }), /No se pudo comprobar/, 409);
  assert.deepEqual(await purposes(), reserved);

  await walletPurpose.release(1, 1);
  await walletPurpose.setPurpose(1, 3, 'hedge');
  assert.deepEqual(await purposes(), { [OTHER]: 'hedge' });
  await walletPurpose.setPurpose(1, 3, null);
  assert.deepEqual(await purposes(), {});
});

test('una wallet de bots con coberturas vivas y sin bots se puede corregir aunque tenga posiciones', { skip }, async (t) => {
  const { pool, purposes, addHedge, addBot } = await setup(t);
  await pool.query(`INSERT INTO wallet_purposes VALUES ('${OTHER}', 'bots', 1)`);
  HyperliquidService.prototype.getOpenOrders = async () => [{ oid: 1 }];
  await rejectsWith(walletPurpose.setPurpose(1, 3, 'hedge'), /no puede haber posiciones ni órdenes/); // sin coberturas, como siempre
  await addHedge(1, 3);
  await addBot(1, 3);
  await assert.rejects(walletPurpose.setPurpose(1, 3, 'hedge'), { status: 400 });
  await pool.query('UPDATE bot_instances SET archived_at = 1');
  await rejectsWith(walletPurpose.assertOrderAllowed({ address: OTHER, origin: 'hedge' }), UNAVAILABLE);
  await walletPurpose.setPurpose(1, 3, 'hedge');
  assert.deepEqual(await purposes(), { [OTHER]: 'hedge' });
  await walletPurpose.assertOrderAllowed({ address: OTHER, origin: 'hedge' });
  await assert.rejects(walletPurpose.setPurpose(1, 3, 'bots'), { status: 400 });
});

test('si otro la corrigió a coberturas un momento antes, pedir coberturas no falla', { skip }, async (t) => {
  const { pool, purposes, addHedge } = await setup(t);
  await pool.query(`INSERT INTO wallet_purposes VALUES ('${OTHER}', 'bots', 1)`);
  HyperliquidService.prototype.getOpenOrders = async () => [{ oid: 1 }];
  await addHedge(1, 3);
  // Se lee 'bots' y, antes de tomar el candado, otra petición la corrige.
  const { get } = purposesRepository;
  t.after(() => { purposesRepository.get = get; });
  purposesRepository.get = async (...args) => {
    purposesRepository.get = get;
    const read = await get(...args);
    await pool.query("UPDATE wallet_purposes SET purpose = 'hedge'");
    return read;
  };
  await walletPurpose.setPurpose(1, 3, 'hedge');
  assert.deepEqual(await purposes(), { [OTHER]: 'hedge' });
});

test('isConfirmedForBots: solo si consta ahora; sin poder leerlo, no, aunque se recuerde', { skip }, async (t) => {
  const { pool } = await setup(t);
  assert.equal(await walletPurpose.isConfirmedForBots(OTHER), false);
  await pool.query(`INSERT INTO wallet_purposes VALUES ('${OTHER}', 'bots', 1)`);
  assert.equal(await walletPurpose.isConfirmedForBots(OTHER.toUpperCase().replace('0X', '0x')), true);
  const { get } = purposesRepository;
  t.after(() => { purposesRepository.get = get; });
  purposesRepository.get = async () => { throw new Error('base caída'); };
  assert.equal(await walletPurpose.isConfirmedForBots(OTHER), false);
});

test('cuentas: reservar al crearla, cambiar la dirección o borrarla solo sin usos vivos', { skip }, async (t) => {
  const { pool, claim, purposes, addOrchestrator } = await setup(t);
  const fresh = `0x${'7'.repeat(40)}`;
  const created = await accountsService.createAccount(1, { alias: 'Bots', address: fresh, privateKey: 'k', purpose: 'bots' });
  assert.equal((await purposes())[fresh], 'bots');
  await claim(1, 'hedge');
  await rejectsWith(accountsService.createAccount(2, { address: fresh, privateKey: 'k', purpose: 'hedge' }), UNAVAILABLE);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM hyperliquid_accounts WHERE user_id = 2')).rows[0].n, 1, 'no queda la cuenta a medias');

  // Con un orquestador vivo, que no tiene clave foránea en su configuración.
  await addOrchestrator(1);
  await rejectsWith(accountsService.updateAccount(1, 1, { address: `0x${'8'.repeat(40)}` }), /No se puede cambiar la dirección/);
  await rejectsWith(accountsService.deleteAccount(1, 1), /No se puede eliminar una cuenta con/);
  const edited = await accountsService.updateAccount(1, 1, { alias: 'Nuevo alias', address: SHARED.toLowerCase(), privateKey: 'otra' });
  assert.equal(edited.alias, 'Nuevo alias');

  // Sin usos: se puede, y la wallet queda libre si nadie más la tiene.
  // La respuesta no espera a Hyperliquid: la wallet se libera después.
  let answer;
  HyperliquidService.prototype.getOpenOrders = () => new Promise((resolve) => { answer = resolve; });
  await accountsService.updateAccount(1, created.id, { address: `0x${'9'.repeat(40)}` });
  await eventually(() => assert.ok(answer));
  assert.equal((await purposes())[fresh], 'bots');
  HyperliquidService.prototype.getOpenOrders = EMPTY.getOpenOrders;
  answer([]);
  await eventually(async () => assert.equal((await purposes())[fresh], undefined));
  await pool.query("UPDATE lp_orchestrators SET status = 'archived'");
  await accountsService.deleteAccount(1, 1);
  await walletPurpose.releaseIfOrphan(SHARED);
  assert.equal((await purposes())[SHARED.toLowerCase()], 'hedge', 'la cuenta 2 es la misma wallet');
  await accountsService.deleteAccount(2, 2);
  await eventually(async () => assert.deepEqual(await purposes(), {}));
});

test('sin elegir cuenta, una cobertura no recibe la predeterminada si es de bots', { skip }, async (t) => {
  const { claim } = await setup(t);
  assert.equal((await accountsService.resolveAccount(1, null, { defaultFor: 'hedge' })).id, 1);
  await claim(1, 'bots');
  await rejectsWith(accountsService.resolveAccount(1, null, { defaultFor: 'hedge' }), /reservada para otro uso/);
  assert.equal((await accountsService.resolveAccount(1, null)).id, 1, 'para consultar, sí');
});

test('la primera orden de una cobertura reserva una wallet sin asignar, y bloquea a los bots', { skip }, async (t) => {
  const { claim, purposes } = await setup(t);
  await walletPurpose.assertOrderAllowed({ address: OTHER, origin: 'hedge' });
  assert.deepEqual(await purposes(), { [OTHER]: 'hedge' });
  await rejectsWith(claim(3, 'bots'), UNAVAILABLE);
  await rejectsWith(walletPurpose.assertOrderAllowed({ address: OTHER, origin: 'bot' }), UNAVAILABLE);
});

// ── Quién reserva ────────────────────────────────────────────────────────────

const NEW_ORCHESTRATOR = {
  name: 'o', network: 'arbitrum', version: 'v3', walletAddress: '0x1', token0Address: '0x2', token1Address: '0x3',
  token0Symbol: 'WETH', token1Symbol: 'USDC', initialTotalUsd: 100, strategyConfig: { rangeWidthPct: 5 },
};

test('un orquestador solo usa cuentas propias y que no sean de bots, al crearlo y al editarlo', { skip }, async (t) => {
  const { pool, claim, purposes } = await setup(t);
  const service = require('../src/services/lp-orchestrator.service');
  const create = (config) => service.createOrchestrator({ userId: 1, ...NEW_ORCHESTRATOR, ...config });
  const count = async () => (await pool.query('SELECT count(*)::int AS n FROM lp_orchestrators')).rows[0].n;

  await claim(3, 'bots');
  const notFound = 'Cuenta de Hyperliquid no encontrada';
  await rejectsWith(create({ accountId: 2 }), notFound);
  await rejectsWith(create({ protectionConfig: { enabled: true, accountId: 2 } }), notFound);
  await rejectsWith(create({ protectionConfig: { enabled: false, accountId: 2 } }), notFound);
  await rejectsWith(create({ accountId: 1, protectionConfig: { enabled: true, accountId: 3 } }), UNAVAILABLE);
  assert.equal(await count(), 0);
  assert.deepEqual(await purposes(), { [OTHER]: 'bots' }, 'la primera cuenta tampoco queda reservada');

  const plain = await create({ protectionConfig: { enabled: false, accountId: 3 } });
  assert.deepEqual(await purposes(), { [OTHER]: 'bots' }, 'sin cobertura no reserva nada');
  const edit = (protectionConfig) => service.updateConfig({ userId: 1, orchestratorId: plain.id, protectionConfig });
  await rejectsWith(edit({ enabled: true, accountId: 2 }), notFound);
  await rejectsWith(edit({ enabled: true, accountId: 3 }), UNAVAILABLE);
  assert.equal((await service.repo.getById(1, plain.id)).protectionConfig.enabled, false);
  await edit({ enabled: true, accountId: 1 });
  assert.equal((await purposes())[SHARED.toLowerCase()], 'hedge');
});

test('crear un LP reserva la cuenta antes de firmar; reintentar la cobertura en una de bots se rechaza', { skip }, async (t) => {
  const { pool, claim, purposes } = await setup(t);
  const { LpCreateSaga } = require('../src/services/lp-orchestrator/create-saga');
  const created = [];
  const saga = new LpCreateSaga({
    orchestratorService: { createOrchestrator: async (input) => { created.push(input); throw new Error('sin red'); } },
    protectionService: {}, logger: { warn() {} },
  });
  const plan = (accountId, extra = {}) => ({ name: 'p', network: 'arbitrum', version: 'v3', walletAddress: '0x1', capitalUsd: 100, protection: { enabled: true, accountId }, ...extra });
  const operations = async () => (await pool.query('SELECT status FROM position_action_operations ORDER BY id')).rows.map(({ status }) => status);

  await claim(3, 'bots');
  await rejectsWith(saga.beginIntent({ userId: 1, plan: plan(3) }), UNAVAILABLE);
  assert.deepEqual(await operations(), []);
  await saga.beginIntent({ userId: 1, plan: plan(3, { mode: 'standalone' }) });

  const { operationKey } = await saga.beginIntent({ userId: 1, plan: plan(1) });
  assert.equal((await purposes())[SHARED.toLowerCase()], 'hedge');
  await pool.query("UPDATE position_action_operations SET status = 'compensated', result_json = $2 WHERE operation_key = $1",
    [operationKey, JSON.stringify({ survivingLp: { positionIdentifier: '9' } })]);

  // Con otra cuenta en el reintento, o con la del plan si entretanto pasó a bots.
  await rejectsWith(saga.retryCommit({ userId: 1, operationKey, protection: { enabled: true, accountId: 3 } }), UNAVAILABLE);
  await pool.query("UPDATE wallet_purposes SET purpose = 'bots'");
  await rejectsWith(saga.retryCommit({ userId: 1, operationKey }), UNAVAILABLE);
  assert.deepEqual([created.length, (await operations())[1]], [0, 'compensated'], 'no se reabre');
  await pool.query("UPDATE wallet_purposes SET purpose = 'hedge'");
  await saga.retryCommit({ userId: 1, operationKey });
  assert.equal(created.length, 1);
});

test('la comprobación previa de un LP avisa si la cuenta es de bots', { skip }, async (t) => {
  const { claim } = await setup(t);
  const { runProtectionPreflight } = require('../src/services/lp-orchestrator/protection-preflight');
  await claim(3, 'bots');
  const result = await runProtectionPreflight({ userId: 1, plan: { protection: { enabled: true, accountId: 3 } } }, { marketService: {}, balanceCache: {} });
  assert.equal(result.ok, false);
  assert.match(result.blockingReason, new RegExp(UNAVAILABLE));
});

test('crear, duplicar, cambiar de cuenta y activar un bot reservan la wallet o fallan', { skip }, async (t) => {
  const { pool, claim, purposes } = await setup(t);
  const botsService = require('../src/services/bots.service');
  const versions = require('../src/services/lab/strategy-versions.service');
  const engine = require('../src/services/strategy-engine.service');
  const market = require('../src/services/market-data.service');
  const balances = require('../src/services/balance-cache.service');
  const { BotRuntime } = require('../src/services/bot.service');
  const originals = [[versions, 'saveVersion', versions.saveVersion], [engine, 'validateStrategy', engine.validateStrategy],
    [market, 'getCandles', market.getCandles], [balances, 'getSnapshot', balances.getSnapshot]];
  t.after(() => originals.forEach(([object, name, value]) => { object[name] = value; }));
  await pool.query(`INSERT INTO strategy_versions(id,strategy_id,number,script_source,content_hash,created_by_user_id,created_at) VALUES (1,1,1,'s','h',1,1);
    INSERT INTO hyperliquid_accounts(id,user_id,alias,address,created_at,updated_at) VALUES (4,1,'D','0x${'4'.repeat(40)}',1,1)`);
  versions.saveVersion = async () => ({ id: 1 });
  engine.validateStrategy = async () => ({});
  market.getCandles = async () => [];
  balances.getSnapshot = async () => ({ positions: [] });
  const count = async () => (await pool.query('SELECT count(*)::int AS n FROM bot_instances')).rows[0].n;

  await claim(1, 'hedge');
  await rejectsWith(botsService.createBot(1, { strategyId: 1, accountId: 1, asset: 'BTC', sizeUsd: 10 }), UNAVAILABLE);
  assert.equal(await count(), 0);
  const bot = await botsService.createBot(1, { strategyId: 1, accountId: 3, asset: 'BTC', sizeUsd: 10 });
  assert.equal((await purposes())[OTHER], 'bots');
  await botsService.duplicateBot(1, bot.id);
  await rejectsWith(botsService.updateBot(1, bot.id, { accountId: 1 }), UNAVAILABLE);
  await botsService.updateBot(1, bot.id, { accountId: 4 });
  assert.equal((await purposes())[`0x${'4'.repeat(40)}`], 'bots');

  const runtime = new BotRuntime(1, await botsService.getBot(1, bot.id));
  t.after(() => runtime.destroy?.());
  await pool.query("UPDATE wallet_purposes SET purpose = 'hedge'");
  await rejectsWith(runtime.activate(), UNAVAILABLE);
  assert.equal((await botsService.getBot(1, bot.id)).status, 'draft');
  await pool.query('DELETE FROM wallet_purposes');
  await runtime.activate();
  assert.deepEqual([(await botsService.getBot(1, bot.id)).status, await purposes()], ['active', { [`0x${'4'.repeat(40)}`]: 'bots' }]);
});

test('rutas: la lista de cuentas dice su uso y se puede cambiar; un uso desconocido es un 400', { skip }, async (t) => {
  const { claim, addHedge } = await setup(t);
  const http = require('node:http');
  const jwt = require('jsonwebtoken');
  const authService = require('../src/services/auth.service');
  const balances = require('../src/services/balance-cache.service');
  const original = { validate: authService.validateSessionToken, enrich: balances.enrichAccounts };
  authService.validateSessionToken = async () => ({ id: 1, userId: 1, username: 'x', role: 'user', active: true });
  balances.enrichAccounts = async (_userId, accounts) => accounts;
  const server = http.createServer(require('../src/app'));
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => {
    authService.validateSessionToken = original.validate;
    balances.enrichAccounts = original.enrich;
    server.close();
  });
  const token = jwt.sign({ userId: 1, username: 'x', role: 'user' }, require('../src/config').jwt.secret);
  const api = async (method, url, body) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/settings/hyperliquid-accounts${url}`, {
      method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: body && JSON.stringify(body),
    });
    return { status: res.status, ...(await res.json()) };
  };

  await claim(1, 'hedge');
  const list = async () => (await api('GET', '')).data.map(({ id, purpose }) => [id, purpose]).sort();
  assert.deepEqual(await list(), [[1, 'hedge'], [3, null]]);
  assert.equal((await api('PUT', '/3/purpose', { purpose: 'bots' })).status, 200);
  assert.deepEqual(await list(), [[1, 'hedge'], [3, 'bots']]);
  for (const body of [{ purpose: 'otro' }, {}]) assert.equal((await api('PUT', '/3/purpose', body)).status, 400);
  assert.equal((await api('PUT', '/2/purpose', { purpose: null })).status, 400, 'cuenta de otro usuario');
  await addHedge(1, 1);
  assert.equal((await api('PUT', '/1/purpose', { purpose: null })).status, 400);
  assert.equal((await api('PUT', '/1', { address: `0x${'8'.repeat(40)}` })).status, 400);
  assert.equal((await api('POST', '', { address: `0x${'8'.repeat(40)}`, privateKey: 'k', purpose: 'otro' })).status, 400);
});

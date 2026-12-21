/**
 * Cada orden dice en nombre de quién va y solo sale si su wallet es para eso.
 * Sin base de datos ni red: las dos están simuladas.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const httpClient = require('../src/shared/platform/http/http-client');
const HyperliquidService = require('../src/services/hyperliquid.service');
const repository = require('../src/repositories/wallet-purposes.repository');
const walletPurpose = require('../src/services/wallet-purpose/wallet-purpose.service');
const { analyze, callersOf } = require('./helpers/origin-coverage');

// Claves públicas de pruebas (cuentas de ejemplo de Hardhat).
const KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const ADDRESS = `0x${'a'.repeat(40)}`;
const ORDER = { assetIndex: 1, isBuy: true, size: '1', price: '10' };
const PUBLIC = /^(Esta cuenta no está disponible para ese uso|Esta cuenta es para bots: a mano solo se pueden cerrar o reducir posiciones y cancelar órdenes)$/;

/** `purpose`: lo que hay en la base, o un Error si falla, o una promesa. */
function setup(t, purpose = null) {
  const state = { purpose, reads: 0, claims: 0, posted: [] };
  const original = { get: repository.get, claim: repository.claim, post: httpClient.post, limits: { ...walletPurpose.limits } };
  repository.get = async () => {
    state.reads += 1;
    if (state.purpose instanceof Error) throw state.purpose;
    return state.purpose;
  };
  repository.claim = async (_address, wanted) => {
    state.claims += 1;
    if (state.claimError) throw state.claimError;
    const created = state.purpose === null;
    state.purpose ??= wanted;
    return { purpose: state.purpose, created };
  };
  httpClient.post = async (_url, body) => {
    state.posted.push(body);
    return { data: { status: 'ok', response: { data: { statuses: (body.action.orders || []).map(() => ({ resting: { oid: 1 } })) } } } };
  };
  walletPurpose.forgetAll();
  t.after(() => {
    Object.assign(repository, { get: original.get, claim: original.claim });
    httpClient.post = original.post;
    Object.assign(walletPurpose.limits, original.limits);
    walletPurpose.forgetAll();
  });
  const client = new HyperliquidService({ privateKey: KEY, address: ADDRESS });
  return { state, client, as: (origin) => client.withOrigin(origin) };
}

const rejected = (promise) => assert.rejects(promise, (err) => {
  assert.equal(err.orderNotSent, true, err.stack);
  assert.equal(err.status, 400);
  assert.match(err.message, PUBLIC, 'no dice quién la usa');
  return true;
});

test('una orden sin origen se rechaza antes de firmar', async (t) => {
  const { state, client } = setup(t, 'hedge');
  client._signAction = async () => { throw new Error('no debía firmar'); };
  for (const send of [() => client.placeOrder(ORDER), () => client.cancelOrder(1, 2), () => client.updateLeverage(1, false, 2), () => client.updateIsolatedMargin(1, true, 5)]) {
    await assert.rejects(send(), (err) => /sin origen/.test(err.message) && err.orderNotSent === true);
  }
  assert.equal(state.posted.length, 0);
  assert.throws(() => client.withOrigin('otro'), /Origen/);
});

test('cada origen, solo en las wallets de su uso', async (t) => {
  const { state, as } = setup(t, 'bots');
  await rejected(as('hedge').placeOrder(ORDER));
  await as('bot').placeOrder(ORDER);
  walletPurpose.forgetAll();
  state.purpose = 'hedge';
  await as('hedge').placeOrder(ORDER);
  await rejected(as('bot').placeOrder(ORDER));
  state.purpose = null;
  await rejected(as('bot').placeOrder(ORDER));
  assert.equal(state.posted.length, 2);
});

test('a mano, en una wallet de bots solo se cierra, se reduce o se cancela; en las demás, todo', async (t) => {
  const { state, as } = setup(t, 'bots');
  const manual = as('manual');
  await rejected(manual.placeOrder(ORDER));
  await rejected(manual.placeTriggerEntry({ ...ORDER, triggerPx: '10' }));
  await rejected(manual.placeStopEntryWithSL({ ...ORDER, entryTriggerPx: '10', exitTriggerPx: '9' })); // una reduce, la otra no
  await rejected(manual.updateLeverage(1, false, 3));
  await rejected(manual.updateIsolatedMargin(1, true, -5));
  assert.equal(state.posted.length, 0);

  state.purpose = new Error('base caída'); // cerrar no depende de ella
  await manual.placeOrder({ ...ORDER, reduceOnly: true });
  await manual.placeSL({ ...ORDER, triggerPx: '9' });
  await manual.placeTP({ ...ORDER, triggerPx: '11' });
  await manual.cancelOrder(1, 2);
  assert.equal(state.posted.length, 4);

  for (const purpose of ['hedge', null]) {
    state.purpose = purpose;
    await manual.placeOrder(ORDER);
    await manual.updateLeverage(1, false, 3);
  }
});

test('abrir a mano en una wallet de bots no cambia antes su apalancamiento', async (t) => {
  const { state, as } = setup(t, 'bots');
  const TradingService = require('../src/services/trading.service');
  const hl = as('manual');
  Object.assign(hl, {
    getAssetMeta: async () => ({ index: 1, szDecimals: 2, maxLeverage: 20 }),
    getAllMids: async () => ({ ETH: '10' }),
    getPosition: async () => null,
    getClearinghouseState: async () => ({ withdrawable: '100', assetPositions: [], marginSummary: {} }),
  });
  await rejected(new TradingService(1, { id: 1 }, hl, null).openPosition({ asset: 'ETH', side: 'long', size: 1, leverage: 2 }));
  assert.equal(state.posted.length, 0);
});

test('cerrar, reducir o cancelar una cobertura no se impide nunca, ni espera a la base', async (t) => {
  const { state, as } = setup(t, 'bots');
  const hedge = as('hedge');
  const reduce = async () => {
    await hedge.placeOrder({ ...ORDER, reduceOnly: true });
    await hedge.placeSL({ ...ORDER, triggerPx: '9' });
    await hedge.cancelOrder(1, 2);
  };
  await rejected(hedge.placeOrder(ORDER)); // queda en memoria que es de bots
  await reduce();
  state.purpose = new Error('base caída');
  await reduce();
  repository.get = () => new Promise(() => {});
  await reduce();
  assert.equal(state.posted.length, 9);
});

test('una lectura lenta no recupera un uso anterior al último cambio', async (t) => {
  const { state, as } = setup(t, 'bots');
  const db = require('../src/db');
  const original = { query: db.query, transaction: db.transaction, remove: repository.remove, lock: repository.lock };
  t.after(() => { Object.assign(db, { query: original.query, transaction: original.transaction }); Object.assign(repository, { remove: original.remove, lock: original.lock }); });
  const rows = async (sql) => ({ rows: /FROM hyperliquid_accounts WHERE user_id/.test(sql) ? [{ id: 1, address: ADDRESS }] : [] });
  db.query = rows;
  db.transaction = (run) => run({ query: rows });
  repository.lock = async () => state.purpose;
  repository.remove = async () => { state.purpose = null; };

  let answer;
  const { get } = repository;
  repository.get = () => new Promise((resolve) => { answer = resolve; }); // una orden lee «bots»…
  const order = as('hedge').placeOrder(ORDER);
  await new Promise(setImmediate);
  repository.get = get;
  await walletPurpose.release(1, 1, { hl: { getClearinghouseState: async () => ({ assetPositions: [] }), getOpenOrders: async () => [] } });
  answer('bots'); // …y la respuesta llega después de liberarla
  await order;
  repository.get = async () => { throw new Error('base caída'); };
  await as('hedge').placeOrder(ORDER);
  assert.equal(state.posted.length, 2);
});

test('con la base caída, la cobertura sigue y el bot no, salvo con un uso ya confirmado', async (t) => {
  const { state, as } = setup(t, new Error('base caída'));
  await as('hedge').placeOrder(ORDER);
  await assert.rejects(as('bot').placeOrder(ORDER), (err) => err.code === 'WALLET_PURPOSE_UNKNOWN' && err.orderNotSent);
  await assert.rejects(as('manual').placeOrder(ORDER), { code: 'WALLET_PURPOSE_UNKNOWN' });

  walletPurpose.forgetAll();
  state.purpose = 'bots';
  await as('bot').placeOrder(ORDER);
  state.purpose = new Error('base caída');
  await as('bot').placeOrder(ORDER);
  await rejected(as('hedge').placeOrder(ORDER)); // lo último que se supo: es de bots
  assert.equal(state.posted.length, 3);
});

test('una wallet sin asignar con una cobertura viva queda para coberturas; si no se puede, la orden sale igual', async (t) => {
  const { state, as } = setup(t, null);
  state.claimError = new Error('no se pudo escribir');
  await as('hedge').placeOrder(ORDER);
  assert.equal(state.purpose, null);
  walletPurpose.forgetAll();
  state.claimError = null;
  await as('hedge').placeOrder(ORDER);
  assert.equal(state.purpose, 'hedge');
  assert.equal(state.posted.length, 2);
});

test('la comprobación no retrasa una cobertura: una lectura, y con la base colgada una sola espera corta', async (t) => {
  const { state, as } = setup(t, 'hedge');
  const hl = as('hedge');
  for (let i = 0; i < 20; i += 1) await hl.placeOrder(ORDER);
  assert.equal(state.reads, 1);

  walletPurpose.forgetAll();
  walletPurpose.limits.hedgeWaitMs = 40;
  let asked = 0;
  repository.get = () => { asked += 1; return new Promise(() => {}); };
  const started = performance.now();
  for (let i = 0; i < 10; i += 1) await walletPurpose.assertOrderAllowed({ address: ADDRESS, origin: 'hedge' });
  const elapsed = performance.now() - started;
  assert.ok(elapsed >= 35 && elapsed < 200, `${elapsed} ms`);
  assert.equal(asked, 1, 'las consultas colgadas no se acumulan');
});

test('dos orígenes, o dos cuentas con la misma clave, no repiten nonce en el mismo milisegundo', async (t) => {
  const { state, as } = setup(t, 'hedge');
  const realNow = Date.now;
  const frozen = realNow() + 60_000;
  Date.now = () => frozen;
  t.after(() => { Date.now = realNow; });
  const other = new HyperliquidService({ privateKey: KEY, address: `0x${'b'.repeat(40)}` }).withOrigin('hedge');
  await Promise.all([as('hedge').placeOrder(ORDER), as('manual').placeOrder(ORDER), other.placeOrder(ORDER), as('hedge').cancelOrder(1, 2)]);
  assert.deepEqual(state.posted.map(({ nonce }) => nonce).sort(), [0, 1, 2, 3].map((n) => frozen + n));
});

test('un bot no firma con la clave principal de una wallet de coberturas', async (t) => {
  const { as, client } = setup(t, 'bots');
  const signer = client.signerAddress.toLowerCase();
  repository.get = async (address) => (address === signer ? 'hedge' : 'bots');
  await rejected(as('bot').placeOrder(ORDER));
});

// ── Cobertura: ningún archivo firma con un cliente sin origen ────────────────

const SRC = path.join(__dirname, '../src');
const read = (file) => fs.readFileSync(path.join(SRC, file), 'utf8');
const SIGNING = ['services/hyperliquid.service.js', 'services/protection.service.js', 'services/trading.service.js']
  .reduce((methods, file) => callersOf(read(file), methods), new Set(['_sendAction']));

// Los que nombran un método que firma, y de dónde sale su cliente. Antes de
// añadir uno, comprueba que su cliente lleva el origen que le corresponde.
const SIGNERS = {
  'services/hyperliquid.service.js': 'define los métodos y comprueba el origen',
  'services/trading.service.js': 'lo recibe de quien lo crea',
  'services/protection.service.js': 'lo recibe de hedge.service o de trading.service',
  'routes/trading.routes.js': 'manual',
  'services/hedge.service.js': 'hedge, de hedge.registry',
  'services/hedge-monitor.mixin.js': 'hedge, de hedge.registry',
  'services/protected-pool-delta-neutral.service.js': 'hedge',
  'services/protected-pool-delta-neutral/execution.js': 'hedge, de evaluate.js o del servicio',
  'services/protected-pool-delta-neutral/margin.js': 'hedge, de evaluate.js o del servicio',
  'services/bot.service.js': 'bot',
  'services/bot-protection.mixin.js': 'bot',
  'services/bot-managed-position.js': 'bot, de bot.service',
  'services/lab/live-operator.js': 'bot, recibe el trading del bot (bot-parity.mixin)',
  'scripts/ops/margin-topup.js': 'hedge',
  'scripts/debug-delta-neutral-position-gap.js': 'simulado; para leer, hedge',
  // Solo testnet (exige la URL exacta y lo comprueba antes de firmar), con su propio
  // cliente y sin base de datos: no hay propósito de wallet que comprobar.
  'scripts/lab-testnet-checks.js': 'testnet, cliente propio',
  // Binance o simulaciones: el método se llama igual, no es Hyperliquid.
  'repositories/options-strategies.repository.js': 'base de datos',
  'routes/options-auto-bots.routes.js': 'Binance',
  'routes/options.routes.js': 'Binance',
  'services/options/binance-options.client.js': 'Binance',
  'services/options/options-auto-trading.service.js': 'Binance',
  'services/options/options-backtest.service.js': 'simulación',
  'services/options/options-live-execution.service.js': 'Binance',
  'services/options/options-strategy-runner.service.js': 'Binance',
  'strategy-runner/simulator.js': 'simulación',
};

// Los que obtienen un cliente sin origen: solo consultan.
const READERS = [
  'services/balance-cache.service.js',
  'services/hyperliquid-stream.service.js',
  'services/hyperliquid.registry.js', // el que guarda; se entrega con withOrigin
  'services/market.service.js',
  'services/marketdata-providers/hyperliquid.provider.js',
  'services/trading.factory.js', // pasa el origen que le dan
  'services/wallet-metrics/collector.js',
  'services/wallet-purpose/wallet-purpose.service.js',
  'websocket/wsServer.js',
];

// Quién obtiene clientes con origen, cuál y cuántas veces. Uno equivocado aunque
// válido bloquearía coberturas vivas o dejaría a un bot operar en su wallet.
const ORIGINS = {
  'routes/trading.routes.js': ['manual', 1],
  'services/telegram-command.service.js': ['manual', 1],
  'services/hedge.registry.js': ['hedge', 1],
  'services/uniswap-protection.service.js': ['hedge', 2],
  'services/delta-neutral-integrity.service.js': ['hedge', 1],
  'services/protected-pool-delta-neutral.service.js': ['hedge', 4],
  'services/protected-pool-delta-neutral/evaluate.js': ['hedge', 2],
  'services/bot.service.js': ['bot', 1],
  'services/bot-parity.mixin.js': ['bot', 1],
  'services/bot-protection.mixin.js': ['bot', 1],
  'scripts/verify-hedge-fix-live.js': ['hedge', 1],
  'scripts/debug-delta-neutral-position-gap.js': ['hedge', 1],
  'scripts/ops/desvincular-y-archivar.js': ['hedge', 1],
  'scripts/ops/margin-probe.js': ['hedge', 1],
  'scripts/ops/margin-topup.js': ['hedge', 1],
};

test('cobertura: todo el que firma obtiene su cliente con origen', () => {
  const signers = [];
  const readers = [];
  const found = {};
  for (const file of fs.readdirSync(SRC, { recursive: true }).filter((name) => /\.[cm]?js$/.test(name))) {
    const { problems, readers: withoutOrigin, signs, origins } = analyze(read(file), SIGNING);
    assert.deepEqual(problems, [], file);
    if (signs.length) signers.push(file);
    if (origins.length) found[file] = [[...new Set(origins)].join(), origins.length];
    if (/delta-neutral|hedge|protection\.service/.test(file)) assert.ok(origins.every((origin) => origin === 'hedge'), `${file} opera coberturas: solo hedge`);
    if (withoutOrigin.length) readers.push(file);
    if (signs.length) assert.deepEqual(withoutOrigin, [], `${file} firma (${signs}) con un cliente sin origen`);
  }
  assert.deepEqual(signers.sort(), Object.keys(SIGNERS).sort(), 'archivos que nombran un método que firma');
  assert.deepEqual(readers.sort(), [...READERS].sort(), 'archivos con un cliente sin origen');
  assert.deepEqual(found, ORIGINS, 'origen con el que firma cada archivo');
});

test('cobertura: conoce todos los métodos que firman', () => {
  for (const name of ['placeOrder', 'placeSL', 'cancelOrder', 'updateLeverage', 'updateIsolatedMargin', 'openPosition', 'closePosition', 'setSLTP', 'placePositionProtection']) {
    assert.ok(SIGNING.has(name), name);
  }
  for (const name of ['getPosition', 'getAssetMeta', 'withOrigin', 'getAccount']) assert.ok(!SIGNING.has(name), name);
});

test('cobertura: detecta también las rutas disimuladas', () => {
  const registry = "const hlRegistry = require('./hyperliquid.registry');";
  const factory = "const { getTradingService } = require('./trading.factory');";
  const missed = {
    directo: `${registry} async () => { const hl = await hlRegistry.getOrCreate(1, 2); await hl.placeOrder({}); }`,
    'origen desconocido': `${registry} async () => { await (await hlRegistry.getOrCreate(1, 2, { origin: 'x' })).placeOrder({}); }`,
    'origen variable': `${registry} async (origin) => { await (await hlRegistry.getOrCreate(1, 2, { origin })).placeOrder({}); }`,
    'método desestructurado': `${registry} async () => { const { placeOrder: send } = await hlRegistry.getOrCreate(1, 2); await send({}); }`,
    'método entre corchetes': `${registry} async () => { const hl = await hlRegistry.getOrCreate(1, 2); await hl['cancelOrder'](1, 2); }`,
    'getOrCreate desestructurado': "const { getOrCreate: client } = require('./hyperliquid.registry'); async () => (await client(1, 2)).placeSL({});",
    'require en línea': "async () => (await require('./hyperliquid.registry').getOrCreate(1, 2)).placeSL({});",
    'registro inyectado': "class A { constructor(deps) { this.reg = deps.reg || require('./hyperliquid.registry'); } async go() { (await this.reg.getOrCreate(1, 2)).placeTP({}); } }",
    'registro inyectado sin valor por defecto': 'class A { async go() { (await this.clients.getOrCreate(1, 2)).placeTP({}); } }',
    'registro por parámetro': "async ({ reg = require('./hyperliquid.registry') }) => (await reg.getOrCreate(1, 2)).placeTP({});",
    'registro pasado a otra función': `${registry} run(hlRegistry);`,
    'registro con método dinámico': `${registry} (name) => hlRegistry[name](1, 2);`,
    'fábrica renombrada': "const { getTradingService: make } = require('./trading.factory'); async () => (await make(1, 2)).closePosition({});",
    'fábrica inyectada': `${factory} async (deps) => { const make = deps.make || getTradingService; (await make(1, 2)).openPosition({}); }`,
    'fábrica por módulo': "const f = require('./trading.factory'); async () => (await f.getTradingService(1, 2)).setSLTP({});",
    'cliente propio': "const HL = require('./hyperliquid.service'); async () => new HL({ privateKey: 'k' }).updateLeverage(1, true, 2);",
    'cliente del registro': `${registry} () => hlRegistry.get(1, 2).cancelOrder(1, 2);`,
  };
  for (const [label, source] of Object.entries(missed)) {
    const { problems, readers, signs } = analyze(source, SIGNING);
    assert.ok(problems.length || (readers.length && signs.length), label);
  }
  // Un cliente que llega ya hecho: el archivo aparece como uno más que firma.
  assert.deepEqual(analyze('(deps) => deps.hl.updateIsolatedMargin(1, true, 5);', SIGNING).signs, ['updateIsolatedMargin']);

  const fine = `${registry} ${factory} const tg = require('./telegram.registry');
    async () => { await tg.getOrCreate(1); (await hlRegistry.getOrCreate(1, 2, { origin: 'hedge' })).placeOrder({}); (await getTradingService(1, 2, { origin: 'bot' })).closePosition({}); };`;
  assert.deepEqual(analyze(fine, SIGNING), { problems: [], readers: [], signs: ['closePosition', 'placeOrder'], origins: ['hedge', 'bot'] });
});

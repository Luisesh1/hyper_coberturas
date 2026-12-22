/**
 * Desactivar una proteccion delta-neutral mientras una evaluacion esta a
 * medio camino. La desactivacion y la evaluacion actuan sobre el mismo short
 * de Hyperliquid: si no van en serie, la evaluacion abre el short despues del
 * cierre y queda un short huerfano sobre una fila `inactive` que ya nadie
 * gestiona (auditoria C1).
 *
 * El exchange es de mentira: guarda la posicion y cada orden en orden.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { ProtectedPoolDeltaNeutralService } = require('../src/services/protected-pool-delta-neutral.service');
const timeInRangeService = require('../src/services/time-in-range.service');
const protectedPoolDeltaNeutralService = require('../src/services/protected-pool-delta-neutral.service');
const protectedPoolRepo = require('../src/repositories/protected-uniswap-pool.repository');
const protectedPoolRefreshService = require('../src/services/protected-pool-refresh.service');
const { updateProtectionRecords } = require('../src/services/uniswap/actions/finalize');

const PRICE = 2500;
const addr = (n) => `0x${String(n).padStart(40, '0')}`;

function pool(strategyState) {
  return {
    id: 55, userId: 1, accountId: 8, status: 'active', protectionMode: 'delta_neutral',
    inferredAsset: 'ETH', network: 'arbitrum', version: 'v3', positionIdentifier: '999',
    walletAddress: addr(1), poolAddress: addr(2), leverage: 7, executionMode: 'ioc',
    rangeLowerPrice: 2000, rangeUpperPrice: 3000, priceCurrent: PRICE,
    snapshotStatus: 'ready', snapshotFreshAt: Date.now(), minOrderNotionalUsd: 11,
    policyVersion: 'net_profit_v2', targetHedgeRatio: 0.6,
    poolSnapshot: {
      mode: 'lp_position', version: 'v3', network: 'arbitrum', identifier: '999', positionIdentifier: '999',
      owner: addr(1), creator: addr(1), poolAddress: addr(2), token0Address: addr(3), token1Address: addr(4),
      token0: { symbol: 'WETH', address: addr(3), decimals: 18 },
      token1: { symbol: 'USDC', address: addr(4), decimals: 6 },
      tickLower: 74000, tickUpper: 79000, liquidity: '2000000000000',
      rangeLowerPrice: 2000, rangeUpperPrice: 3000, priceCurrent: PRICE, currentValueUsd: 2500,
      inRange: true, unclaimedFees0: 0.01, unclaimedFees1: 12, snapshotFreshAt: Date.now(),
    },
    strategyState,
  };
}

function fakeExchange(initialShortQty) {
  const ex = { szi: -initialShortQty || 0, orders: [] };
  ex.hl = {
    address: addr(9),
    getPosition: async () => (ex.szi === 0 ? null : {
      coin: 'ETH', szi: String(ex.szi), entryPx: String(PRICE),
      leverage: { type: 'isolated', value: 7 }, marginUsed: '100', liquidationPx: '9000',
    }),
    getClearinghouseState: async () => ({ withdrawable: '100000', assetPositions: [] }),
    getCandleSnapshot: async () => [],
    getUserFills: async () => [],
    getAssetMeta: async () => ({ index: 1, szDecimals: 4 }),
    updateLeverage: async () => {},
    updateIsolatedMargin: async () => {},
  };
  ex.trading = {
    openPosition: async ({ side, size }) => {
      ex.orders.push({ kind: 'open', side, size });
      ex.szi -= size;
      return { fillPrice: PRICE, filledQty: size };
    },
    closePosition: async ({ size }) => {
      const qty = Math.min(size, Math.abs(ex.szi));
      ex.orders.push({ kind: 'close', size: qty });
      ex.szi += qty;
      return { closePrice: PRICE, filledQty: qty, closedSize: qty, requestedSize: size };
    },
  };
  return ex;
}

function service(row, ex, extraDeps = {}) {
  const svc = new ProtectedPoolDeltaNeutralService({
    protectedPoolRepository: {
      getById: async () => ({ ...row, strategyState: row.strategyState ? { ...row.strategyState } : null }),
      updateStrategyState: async (_u, _id, payload) => { row.strategyState = payload.strategyState; },
      deactivate: async () => { row.status = 'inactive'; },
      requestDeactivation: async (_u, _id, at) => {
        if (row.status !== 'active') return null;
        row.deactivationRequestedAt = row.deactivationRequestedAt ?? at;
        return row.deactivationRequestedAt;
      },
    },
    protectionDecisionLogRepository: { create: async () => {} },
    deltaRebalanceLogRepository: { create: async () => {} },
    hlRegistry: { getOrCreate: async () => ex.hl },
    getTradingService: async () => ex.trading,
    marketService: { getAssetContexts: async () => [] },
    settingsService: { getDeltaNeutralRiskControls: async () => null },
    telegramRegistry: { get: () => null },
    logger: { info() {}, warn() {}, error() {} },
    centerDeadZonePct: 0,
    db: {},
    useDistributedLocks: false,
    hyperliquidStreamService: {
      trackProtection() {}, start() {}, stop() {},
      getMidPrice: async () => null, getBbo: async () => null, getActiveAssetCtx: async () => null,
      getClearinghouseState: async () => null, getDiagnostics: () => ({ enabled: false }),
    },
    rpcBudgetManager: { canSpend: () => ({ allowed: true, snapshot: null }), getSnapshot: () => null, record() {} },
    ...extraDeps,
  });
  svc._fetchSpot = async () => ({ priceCurrent: PRICE });
  return svc;
}

// Suspende la evaluacion a medio camino en `method`: `_executeRebalance` (ya
// decidio rebalancear, aun no relee la posicion) o `_ensureIsolatedMarginBuffer`
// (ya releyo la posicion y calculo el drift, justo antes de la orden). Es la
// ventana real de 0,5-3 s entre leer la fila y mandar la orden.
function suspendAt(svc, method) {
  let release;
  let reached;
  const reachedP = new Promise((resolve) => { reached = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  const original = svc[method].bind(svc);
  let first = true;
  svc[method] = async (...args) => {
    if (first) {
      first = false;
      reached();
      await gate;
    }
    return original(...args);
  };
  return { release, reached: reachedP };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

async function deactivateDuringEvaluation(t, { initialShortQty, suspendMethod }) {
  t.mock.method(timeInRangeService, 'computeIncrementalRangeMetrics', async () => null);
  const row = pool({ pendingForceReason: 'segment_opened', executionIntent: 'live', policyVersion: 'net_profit_v2' });
  const ex = fakeExchange(initialShortQty);
  const svc = service(row, ex);
  const { release, reached } = suspendAt(svc, suspendMethod);

  const evaluation = svc.evaluateProtection(row).catch((err) => err);
  await reached;
  const deactivation = svc.requestDeactivate(row);
  // La evaluacion sigue parada un rato mientras llega la desactivacion.
  for (let i = 0; i < 20; i += 1) await tick();
  release();
  await Promise.all([evaluation, deactivation]);
  return { row, ex };
}

function assertFlatAndInactive({ row, ex }) {
  const kinds = ex.orders.map((o) => o.kind);
  const lastClose = kinds.lastIndexOf('close');
  const afterClose = lastClose >= 0 ? ex.orders.slice(lastClose + 1) : ex.orders;
  assert.deepEqual(afterClose, [], `ninguna orden despues del cierre: ${JSON.stringify(ex.orders)}`);
  assert.equal(ex.szi, 0, `la posicion queda plana: ${JSON.stringify(ex.orders)}`);
  assert.equal(row.status, 'inactive');
}

test('C1: desactivar con la evaluacion parada justo antes de la orden no deja short abierto', async (t) => {
  assertFlatAndInactive(await deactivateDuringEvaluation(t, {
    initialShortQty: 0.0001, suspendMethod: '_ensureIsolatedMarginBuffer',
  }));
});

test('C1: desactivar sin short abierto con la evaluacion a punto de abrirlo no deja short', async (t) => {
  assertFlatAndInactive(await deactivateDuringEvaluation(t, {
    initialShortQty: 0, suspendMethod: '_executeRebalance',
  }));
});

test('C1: tras desactivar, una evaluacion que llega despues no abre nada', async (t) => {
  t.mock.method(timeInRangeService, 'computeIncrementalRangeMetrics', async () => null);
  const row = pool({ pendingForceReason: 'segment_opened', executionIntent: 'live', policyVersion: 'net_profit_v2' });
  const ex = fakeExchange(0.0001);
  const svc = service(row, ex);

  await svc.requestDeactivate(row);
  await svc.evaluateProtection(row, { forceRebalance: true, forceReason: 'boundary_cross' });

  assert.deepEqual(ex.orders.map((o) => o.kind), ['close']);
  assert.equal(ex.szi, 0);
  assert.equal(row.status, 'inactive');
});

test('C1: forceCloseHedge durante una evaluacion en curso no deja short abierto', async (t) => {
  t.mock.method(timeInRangeService, 'computeIncrementalRangeMetrics', async () => null);
  const row = pool({ pendingForceReason: 'segment_opened', executionIntent: 'live', policyVersion: 'net_profit_v2' });
  const ex = fakeExchange(0.0001);
  const svc = service(row, ex);
  const { release, reached } = suspendAt(svc, '_ensureIsolatedMarginBuffer');

  const evaluation = svc.evaluateProtection(row).catch((err) => err);
  await reached;
  const forced = svc.forceCloseHedge(row);
  for (let i = 0; i < 20; i += 1) await tick();
  release();
  await Promise.all([evaluation, forced]);

  assertFlatAndInactive({ row, ex });
});

// Candado consultivo de mentira: ocupado por "otro proceso" las primeras
// `busyPolls` consultas.
function fakeAdvisoryPool(busyPolls) {
  const calls = [];
  let polls = 0;
  return {
    calls,
    pool: {
      connect: async () => ({
        query: async (sql) => {
          calls.push(sql.includes('unlock') ? 'unlock' : 'try');
          if (sql.includes('unlock')) return { rows: [{}] };
          polls += 1;
          return { rows: [{ acquired: polls > busyPolls }] };
        },
        release() {},
      }),
    },
  };
}

test('C1: la desactivacion espera al candado consultivo de otro proceso y lo suelta', async (t) => {
  t.mock.method(timeInRangeService, 'computeIncrementalRangeMetrics', async () => null);
  const row = pool({});
  const ex = fakeExchange(0.0001);
  const advisory = fakeAdvisoryPool(2);
  const svc = service(row, ex, { db: { pool: advisory.pool }, useDistributedLocks: true, evaluationLockPollMs: 1 });

  await svc.requestDeactivate(row);

  assert.deepEqual(advisory.calls, ['try', 'try', 'try', 'unlock']);
  assert.deepEqual(ex.orders.map((o) => o.kind), ['close']);
  assert.equal(ex.szi, 0);
  assert.equal(row.status, 'inactive');
});

test('C1: si otro proceso no suelta el candado, la desactivacion queda pedida sin tocar nada', async (t) => {
  t.mock.method(timeInRangeService, 'computeIncrementalRangeMetrics', async () => null);
  const row = pool({});
  const ex = fakeExchange(0.0001);
  const advisory = fakeAdvisoryPool(Infinity);
  const svc = service(row, ex, {
    db: { pool: advisory.pool }, useDistributedLocks: true, evaluationLockPollMs: 1, deactivationLockWaitMs: 20,
  });

  // Revision I-1: ya no falla; queda pedida (guardada en la fila) y la cumple
  // la siguiente evaluacion que consiga el candado.
  const result = await svc.requestDeactivate(row);
  assert.equal(result.deactivation?.state, 'requested');
  assert.ok(row.deactivationRequestedAt > 0);
  assert.deepEqual(ex.orders, []);
  assert.equal(row.status, 'active');
  assert.deepEqual(row.strategyState, {}, 'no escribe estado sin el candado');
  assert.equal(svc.evaluationLocks.size, 0, 'suelta el candado en proceso');
});

// --- H2: cortar un TWAP por desactivacion --------------------------------------

test('H2: desactivar a mitad de un TWAP de subida no manda la IOC de emergencia por el resto', async (t) => {
  t.mock.method(timeInRangeService, 'computeIncrementalRangeMetrics', async () => null);
  const row = pool({ pendingForceReason: 'segment_opened', executionIntent: 'live', policyVersion: 'net_profit_v2' });
  // Politica clasica: net_profit en vivo fuerza IOC.
  Object.assign(row, { policyVersion: null, executionMode: 'twap', twapSlices: 5, twapDurationSec: 0.004 });
  row.strategyState = { pendingForceReason: 'segment_opened' };
  // LP de ~$96k en rango: objetivo ~10,5 ETH, el resto del TWAP supera con
  // mucho el umbral de la emergencia ($250).
  row.poolSnapshot = {
    ...row.poolSnapshot, tickLower: -200311, tickUpper: -196256, liquidity: '10000000000000000', currentValueUsd: 96354,
  };
  const ex = fakeExchange(0);
  const svc = service(row, ex);
  let deactivation = null;
  const open = ex.trading.openPosition;
  ex.trading.openPosition = async (args) => {
    const result = await open(args);
    // La persona pulsa "desactivar" justo despues del primer tramo.
    if (!deactivation) deactivation = svc.requestDeactivate(row);
    return result;
  };

  await svc.evaluateProtection(row).catch((err) => err);
  await deactivation;

  const opens = ex.orders.filter((o) => o.kind === 'open');
  assert.equal(opens.length, 1, `solo el primer tramo sube el short: ${JSON.stringify(ex.orders)}`);
  assert.deepEqual(ex.orders.map((o) => o.kind), ['open', 'close']);
  assert.equal(ex.szi, 0);
  assert.equal(row.status, 'inactive');
});

test('H2: un tramo que falla con la proteccion activa sigue mandando la IOC de emergencia', async () => {
  const svc = new ProtectedPoolDeltaNeutralService({ logger: { info() {}, warn() {}, error() {} } });
  const ex = fakeExchange(0);
  let calls = 0;
  const open = ex.trading.openPosition;
  ex.trading.openPosition = async (args) => {
    calls += 1;
    if (calls === 2) throw new Error('slice failed');
    return open(args);
  };

  const result = await svc._runTwap({
    protection: { id: 78, inferredAsset: 'ETH', leverage: 5, twapSlices: 5, twapDurationSec: 0.004 },
    tradingService: ex.trading,
    hl: ex.hl,
    currentPrice: PRICE,
    driftQty: 1,
  });

  assert.deepEqual(ex.orders.map((o) => o.kind), ['open', 'open']);
  assert.ok(Math.abs(ex.orders[1].size - 0.8) < 1e-9, `la emergencia completa el resto: ${ex.orders[1].size}`);
  assert.equal(result.partial, false);
});

// --- M1: cerrar el LP cuando el cierre del short falla ---------------------------

test('M1: si el cierre del short falla al cerrar el LP, la proteccion sigue gestionada y el siguiente tick lo cierra', async (t) => {
  t.mock.method(timeInRangeService, 'computeIncrementalRangeMetrics', async () => null);
  const row = pool({ status: 'healthy' });
  const ex = fakeExchange(0.5);
  // Repo compartido por finalize (singleton) y por el motor (inyectado).
  t.mock.method(protectedPoolRepo, 'findByPositionIdentifier', async () => [{ ...row }]);
  t.mock.method(protectedPoolRepo, 'getById', async () => ({ ...row }));
  t.mock.method(protectedPoolRepo, 'updateOnchainOperation', async () => row.id);
  t.mock.method(protectedPoolRepo, 'updateStrategyState', async (_u, _id, payload) => { row.strategyState = payload.strategyState; });
  t.mock.method(protectedPoolRepo, 'deactivate', async () => { row.status = 'inactive'; });
  t.mock.method(protectedPoolRepo, 'requestDeactivation', async (_u, _id, at) => {
    row.deactivationRequestedAt = row.deactivationRequestedAt ?? at;
    return row.deactivationRequestedAt;
  });
  t.mock.method(protectedPoolRefreshService, 'refreshUser', async () => {});
  // Falla antes de tocar el exchange (p. ej. no se pueden descifrar las credenciales).
  t.mock.method(protectedPoolDeltaNeutralService, 'requestDeactivate', async () => {
    throw new Error('credentials decrypt failed');
  });

  await updateProtectionRecords({
    userId: 1, network: 'arbitrum', version: 'v3', walletAddress: addr(1), action: 'close-keep-assets',
    oldPositionIdentifier: '999', newPositionIdentifier: null, txHashes: ['0x1'], refreshedSnapshot: null,
  });

  assert.equal(row.status, 'active', 'no queda inactive con el short abierto');
  // Revision I-2/m-7: la peticion va en su propia columna, escrita antes de
  // intentar desactivar; ya no se reescribe el estado entero fuera del candado.
  assert.ok(row.deactivationRequestedAt > 0, 'la peticion de desactivar queda guardada');
  assert.equal(ex.szi, -0.5, 'el short sigue abierto: nadie lo ha cerrado aun');

  // El bucle delta-neutral solo lista filas `active`: el siguiente tick lo cierra.
  await service(row, ex).evaluateProtection(row);
  assert.deepEqual(ex.orders.map((o) => o.kind), ['close']);
  assert.equal(ex.szi, 0);
  assert.equal(row.status, 'inactive');
});

// --- M5: tramo de TWAP que da timeout pero se lleno ------------------------------

test('M5: si un tramo da timeout y si se lleno, la IOC de emergencia solo manda lo que falta de verdad', async () => {
  const svc = new ProtectedPoolDeltaNeutralService({ logger: { info() {}, warn() {}, error() {} } });
  const ex = fakeExchange(0.5);
  let calls = 0;
  const open = ex.trading.openPosition;
  ex.trading.openPosition = async (args) => {
    calls += 1;
    const result = await open(args);
    // Hyperliquid lo ejecuto, pero la respuesta no llego.
    if (calls === 2) throw new Error('Request timed out');
    return result;
  };

  const result = await svc._runTwap({
    protection: { id: 79, inferredAsset: 'ETH', leverage: 5, twapSlices: 5, twapDurationSec: 0.004 },
    tradingService: ex.trading,
    hl: ex.hl,
    currentPrice: PRICE,
    driftQty: 1,
    actualQty: 0.5,
  });

  assert.ok(Math.abs(ex.szi - -1.5) < 1e-9, `objetivo 1.5 de short, hay ${-ex.szi}: ${JSON.stringify(ex.orders)}`);
  assert.equal(ex.orders.length, 3);
  assert.ok(Math.abs(ex.orders[2].size - 0.6) < 1e-9, `la emergencia manda 0.6: ${ex.orders[2].size}`);
  assert.equal(result.partial, false);
});

test('M5: si no se puede leer la posicion tras el fallo, no se manda emergencia a ciegas', async () => {
  const svc = new ProtectedPoolDeltaNeutralService({ logger: { info() {}, warn() {}, error() {} } });
  const ex = fakeExchange(0);
  let calls = 0;
  const open = ex.trading.openPosition;
  ex.trading.openPosition = async (args) => {
    calls += 1;
    const result = await open(args);
    if (calls === 2) throw new Error('Request timed out');
    return result;
  };
  ex.hl.getPosition = async () => { throw new Error('info unavailable'); };

  const result = await svc._runTwap({
    protection: { id: 80, inferredAsset: 'ETH', leverage: 5, twapSlices: 5, twapDurationSec: 0.004 },
    tradingService: ex.trading,
    hl: ex.hl,
    currentPrice: PRICE,
    driftQty: 1,
  });

  assert.equal(ex.orders.length, 2, JSON.stringify(ex.orders));
  assert.equal(result.partial, true);
});

// --- Revision I-2: la peticion de desactivar sobrevive a un reinicio ---------------

test('I-2: la peticion de desactivar se guarda antes de esperar; si el proceso muere esperando, al volver se cumple', async (t) => {
  t.mock.method(timeInRangeService, 'computeIncrementalRangeMetrics', async () => null);
  const row = pool({ pendingForceReason: 'segment_opened', executionIntent: 'live', policyVersion: 'net_profit_v2' });
  const ex = fakeExchange(0.0001);
  const svc = service(row, ex);
  const { reached } = suspendAt(svc, '_ensureIsolatedMarginBuffer');

  // Una evaluacion parada con el candado; la desactivacion espera detras y el
  // proceso muere (SIGTERM, drain de 30 s) antes de que la evaluacion acabe.
  svc.evaluateProtection(row).catch(() => {});
  await reached;
  svc.requestDeactivate(row).catch(() => {});
  for (let i = 0; i < 20; i += 1) await tick();
  const ordersBeforeRestart = ex.orders.length;

  // Reinicio: otra instancia del motor sobre la misma fila y el mismo exchange.
  const restarted = service(row, ex);
  await restarted.evaluateProtection(row);

  const afterRestart = ex.orders.slice(ordersBeforeRestart);
  assert.deepEqual(afterRestart.map((o) => o.kind), ['close'], `tras el reinicio solo se cierra: ${JSON.stringify(afterRestart)}`);
  assert.equal(ex.szi, 0);
  assert.equal(row.status, 'inactive');
});

test('I-2: pedir desactivar dos veces guarda la primera peticion y cierra una sola vez', async (t) => {
  t.mock.method(timeInRangeService, 'computeIncrementalRangeMetrics', async () => null);
  const row = pool({ status: 'healthy' });
  const ex = fakeExchange(0.5);
  const svc = service(row, ex);
  let now = 1_000;
  t.mock.method(Date, 'now', () => now);

  const first = svc.requestDeactivate(row);
  now = 2_000;
  const second = svc.requestDeactivate(row);
  await Promise.all([first, second]);

  assert.equal(row.deactivationRequestedAt, 1_000);
  assert.deepEqual(ex.orders.map((o) => o.kind), ['close']);
  assert.equal(row.status, 'inactive');
});

// --- Revision I-1: apagar siempre es posible, aunque la evaluacion no acabe ---------

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(predicate, ms = 2000) {
  const deadline = Date.now() + ms;
  while (!predicate() && Date.now() < deadline) await sleep(5);
  return predicate();
}

test('I-1: con una evaluacion colgada, desactivar responde a tiempo "pedida", la evaluacion no manda nada y al acabar se cumple', async (t) => {
  t.mock.method(timeInRangeService, 'computeIncrementalRangeMetrics', async () => null);
  const row = pool({ pendingForceReason: 'segment_opened', executionIntent: 'live', policyVersion: 'net_profit_v2' });
  const ex = fakeExchange(0.0001);
  const svc = service(row, ex, { deactivationLockWaitMs: 50 });
  // La evaluacion se para justo antes de mandar la orden y no sigue sola.
  const { release, reached } = suspendAt(svc, '_ensureIsolatedMarginBuffer');
  const evaluation = svc.evaluateProtection(row).catch((err) => err);
  await reached;

  const result = await Promise.race([svc.requestDeactivate(row), sleep(2000).then(() => 'colgada')]);
  assert.notEqual(result, 'colgada', 'desactivar no puede quedarse esperando sin limite');
  assert.equal(result?.deactivation?.state, 'requested', JSON.stringify(result));
  assert.ok(row.deactivationRequestedAt > 0, 'la peticion queda guardada');
  assert.deepEqual(ex.orders, [], 'nada enviado mientras tanto');

  // La evaluacion sigue: no puede subir el short contra el "apagar".
  release();
  await evaluation;
  assert.ok(await until(() => row.status === 'inactive'), `se cumple al acabar la evaluacion: ${row.status}`);
  assert.deepEqual(ex.orders.map((o) => o.kind), ['close'], JSON.stringify(ex.orders));
  assert.equal(ex.szi, 0);
});

test('I-1: forceCloseHedge con una evaluacion colgada responde a tiempo y se cumple al acabar', async (t) => {
  t.mock.method(timeInRangeService, 'computeIncrementalRangeMetrics', async () => null);
  const row = pool({ pendingForceReason: 'segment_opened', executionIntent: 'live', policyVersion: 'net_profit_v2' });
  const ex = fakeExchange(0.0001);
  const svc = service(row, ex, { deactivationLockWaitMs: 50 });
  const { release, reached } = suspendAt(svc, '_ensureIsolatedMarginBuffer');
  const evaluation = svc.evaluateProtection(row).catch((err) => err);
  await reached;

  const result = await Promise.race([svc.forceCloseHedge(row), sleep(2000).then(() => 'colgada')]);
  assert.notEqual(result, 'colgada');
  assert.equal(result?.deactivation?.state, 'requested', JSON.stringify(result));

  release();
  await evaluation;
  assert.ok(await until(() => row.status === 'inactive'), `se cumple al acabar la evaluacion: ${row.status}`);
  assert.deepEqual(ex.orders.map((o) => o.kind), ['close'], JSON.stringify(ex.orders));
  assert.equal(ex.szi, 0);
});

test('m-6: una desactivacion que llega antes de que empiece el TWAP no deja salir ningun tramo', async (t) => {
  t.mock.method(timeInRangeService, 'computeIncrementalRangeMetrics', async () => null);
  const row = pool({ pendingForceReason: 'segment_opened', executionIntent: 'live', policyVersion: 'net_profit_v2' });
  Object.assign(row, { policyVersion: null, executionMode: 'twap', twapSlices: 5, twapDurationSec: 0.004 });
  row.strategyState = { pendingForceReason: 'segment_opened' };
  row.poolSnapshot = {
    ...row.poolSnapshot, tickLower: -200311, tickUpper: -196256, liquidity: '10000000000000000', currentValueUsd: 96354,
  };
  const ex = fakeExchange(0);
  const svc = service(row, ex);
  // La evaluacion ya decidio el TWAP pero aun no lo ha empezado.
  const { release, reached } = suspendAt(svc, '_runTwap');
  const evaluation = svc.evaluateProtection(row).catch((err) => err);
  await reached;
  const deactivation = svc.requestDeactivate(row);
  for (let i = 0; i < 20; i += 1) await tick();
  release();
  await Promise.all([evaluation, deactivation]);

  assert.deepEqual(ex.orders.filter((o) => o.kind === 'open'), [], `ningun tramo: ${JSON.stringify(ex.orders)}`);
  assert.equal(ex.szi, 0);
  assert.equal(row.status, 'inactive');
});

// --- Revision I-3: una lectura vacia tras un tramo fallido es "no se sabe" ---------

test('I-3: si tras un tramo fallido la posicion sale vacia, no se manda la emergencia y queda parcial y avisado', async () => {
  const notices = [];
  const svc = new ProtectedPoolDeltaNeutralService({ logger: { info() {}, warn() {}, error() {} } });
  svc._notifyBlock = async (_p, notice) => { notices.push(notice); };
  // Hay 5 ETH de short y el drift es +2: objetivo 7.
  const ex = fakeExchange(5);
  let calls = 0;
  let emptyRead = false;
  const getPosition = ex.hl.getPosition;
  // Un clearinghouseState degradado devuelve una vez `assetPositions` vacio.
  ex.hl.getPosition = async (...args) => {
    if (emptyRead) { emptyRead = false; return null; }
    return getPosition(...args);
  };
  const open = ex.trading.openPosition;
  ex.trading.openPosition = async (args) => {
    calls += 1;
    if (calls === 2) { emptyRead = true; throw new Error('slice rejected: 502'); }
    return open(args);
  };

  const result = await svc._runTwap({
    protection: { id: 81, inferredAsset: 'ETH', leverage: 5, twapSlices: 5, twapDurationSec: 0.004 },
    tradingService: ex.trading,
    hl: ex.hl,
    currentPrice: PRICE,
    driftQty: 2,
    actualQty: 5,
  });

  assert.deepEqual(ex.orders.map((o) => o.size), [0.4], `solo el primer tramo: ${JSON.stringify(ex.orders)}`);
  assert.ok(Math.abs(-ex.szi - 5.4) < 1e-9);
  assert.equal(result.partial, true);
  assert.equal(notices.length, 1, 'la persona recibe el aviso');
  assert.equal(notices[0].blockType, 'twap_partial');
});

// --- Revision m-1 / m-2: lo que se lee antes del candado puede estar viejo --------

test('m-1: una segunda desactivacion con la fila vieja no cierra un short que ya no es suyo', async (t) => {
  t.mock.method(timeInRangeService, 'computeIncrementalRangeMetrics', async () => null);
  const row = pool({ status: 'healthy' });
  const ex = fakeExchange(0.5);
  const svc = service(row, ex);
  const stale = { ...row, strategyState: { ...row.strategyState } };

  await svc.requestDeactivate(row);
  assert.equal(row.status, 'inactive');
  // Otra proteccion de la misma cuenta y activo abre su short despues.
  ex.szi = -0.3;
  // Doble clic / cierre del LP a la vez: la segunda llego con la fila activa.
  await svc.requestDeactivate(stale);

  assert.deepEqual(ex.orders.map((o) => o.kind), ['close'], JSON.stringify(ex.orders));
  assert.equal(ex.szi, -0.3, 'el short de la otra proteccion sigue');
});

test('m-2: forceCloseHedge escribe sobre la fila releida, no sobre la que leyo la ruta', async (t) => {
  t.mock.method(timeInRangeService, 'computeIncrementalRangeMetrics', async () => null);
  const row = pool({ status: 'healthy', hedgeRealizedPnlUsd: 1, lastReconciledFillsAt: 10 });
  const ex = fakeExchange(0.5);
  const svc = service(row, ex);
  const readByRoute = { ...row, strategyState: { ...row.strategyState } };
  // Mientras la ruta esperaba, la evaluacion contabilizo un fill.
  row.strategyState = { ...row.strategyState, hedgeRealizedPnlUsd: 7, lastReconciledFillsAt: 20 };

  await svc.forceCloseHedge(readByRoute);

  assert.equal(row.strategyState.hedgeRealizedPnlUsd, 7, 'no se pierde lo contabilizado por la evaluacion');
  assert.equal(row.strategyState.status, 'inactive');
  assert.equal(ex.szi, 0);
});

// --- Revision m-3: un unlock que falla no devuelve al pool un cliente con el candado ---

test('m-3: si pg_advisory_unlock falla, la conexion se destruye en vez de volver al pool con el candado', async (t) => {
  t.mock.method(timeInRangeService, 'computeIncrementalRangeMetrics', async () => null);
  const row = pool({ status: 'healthy' });
  const ex = fakeExchange(0.5);
  const releases = [];
  const advisoryPool = {
    connect: async () => ({
      query: async (sql) => {
        if (sql.includes('unlock')) throw new Error('connection reset');
        return { rows: [{ acquired: true }] };
      },
      release(destroy) { releases.push(destroy === true); },
    }),
  };
  const svc = service(row, ex, { db: { pool: advisoryPool }, useDistributedLocks: true, evaluationLockPollMs: 1 });

  await svc.requestDeactivate(row);

  assert.equal(row.status, 'inactive');
  assert.deepEqual(releases, [true], 'release(true): pg destruye el cliente y con el su candado');
});

// --- Revision 2, N-1: una fila activa con el LP cerrado se desactiva siempre ---

test('N-1: una delta-neutral activa con el LP cerrado y sin peticion guardada cierra el short y se desactiva', async (t) => {
  t.mock.method(timeInRangeService, 'computeIncrementalRangeMetrics', async () => null);
  // Peticion perdida (p. ej. su escritura fallo): solo queda la marca del cierre.
  const row = { ...pool({ status: 'healthy' }), lastOnchainAction: 'close-keep-assets', deactivationRequestedAt: null };
  const ex = fakeExchange(0.5);

  await service(row, ex).evaluateProtection(row);

  assert.deepEqual(ex.orders.map((o) => o.kind), ['close'], JSON.stringify(ex.orders));
  assert.equal(ex.szi, 0);
  assert.equal(row.status, 'inactive');
});

test('N-1: una accion que no cierra el LP no desactiva', async (t) => {
  t.mock.method(timeInRangeService, 'computeIncrementalRangeMetrics', async () => null);
  const row = { ...pool({ status: 'healthy' }), lastOnchainAction: 'rebalance', deactivationRequestedAt: null };
  const ex = fakeExchange(0.5);

  await service(row, ex).evaluateProtection(row);

  assert.equal(row.status, 'active');
  assert.equal(ex.orders.some((o) => o.kind === 'close' && o.size >= 0.5), false, JSON.stringify(ex.orders));
});

// --- Revision 2, N-2: si no se puede guardar la peticion, no queda bloqueada la subida ---

test('N-2: si guardar la peticion de desactivar falla, la proteccion no queda marcada en memoria', async (t) => {
  t.mock.method(timeInRangeService, 'computeIncrementalRangeMetrics', async () => null);
  const row = pool({ status: 'healthy' });
  const ex = fakeExchange(0.5);
  const svc = service(row, ex);
  svc.repo.requestDeactivation = async () => { throw new Error('connection terminated'); };

  await assert.rejects(svc.requestDeactivate(row), /connection terminated/);
  assert.deepEqual([...svc.deactivationRequests], []);
  assert.equal(svc._deactivationRequested(row), false);

  await assert.rejects(svc.forceCloseHedge(row), /connection terminated/);
  assert.deepEqual([...svc.deactivationRequests], []);
  assert.equal(svc._deactivationRequested(row), false);
});

// --- Revision 2, N-4: una peticion pendiente se reintenta con la cadencia normal ---

test('N-4: una desactivacion pendiente que no se cumple se reintenta cada 30 s, no en cada tick', async (t) => {
  const row = { ...pool({ status: 'healthy' }), deactivationRequestedAt: 1 };
  const svc = service(row, fakeExchange(0.5), { fullEvalMs: 30_000 });
  let now = 1_800_000_000_000;
  t.mock.method(Date, 'now', () => now);

  assert.ok(await svc._tickProtection(row), 'la primera vuelta (p. ej. tras un reinicio) la evalua');
  now += 2_000;
  assert.equal(await svc._tickProtection(row), null, 'a los 2 s no vuelve a mandar el cierre');
  now += 28_000;
  assert.ok(await svc._tickProtection(row), 'a los 30 s lo reintenta');
});

test('N-4: con el precio en el borde tampoco se reintenta en cada tick', async (t) => {
  // 2995 en un rango 2000-3000: zona de borde, el camino urgente evaluaria cada 2 s.
  const row = { ...pool({ status: 'healthy' }), priceCurrent: 2995, deactivationRequestedAt: 1 };
  row.poolSnapshot = { ...row.poolSnapshot, priceCurrent: 2995 };
  const svc = service(row, fakeExchange(0.5), { fullEvalMs: 30_000 });
  let now = 1_800_000_000_000;
  t.mock.method(Date, 'now', () => now);

  assert.ok(await svc._tickProtection(row));
  now += 2_000;
  assert.equal(await svc._tickProtection(row), null);
  // Control: sin peticion, la misma fila en el borde si se evalua a los 2 s.
  const live = { ...row, deactivationRequestedAt: null };
  assert.ok(await svc._tickProtection(live));
});

test('N-4: una fila con solo la marca de LP cerrado tambien va cada 30 s, aunque el precio este en el borde', async (t) => {
  const row = { ...pool({ status: 'healthy' }), priceCurrent: 2995, lastOnchainAction: 'close-to-usdc', deactivationRequestedAt: null };
  row.poolSnapshot = { ...row.poolSnapshot, priceCurrent: 2995 };
  const svc = service(row, fakeExchange(0.5), { fullEvalMs: 30_000 });
  let now = 1_800_000_000_000;
  t.mock.method(Date, 'now', () => now);

  assert.ok(await svc._tickProtection(row));
  now += 2_000;
  assert.equal(await svc._tickProtection(row), null);
  now += 28_000;
  assert.ok(await svc._tickProtection(row));
});

// --- Redespliegue v3 en dos fases (#70): el LP retirado a medio camino no es un cierre ---
//
// La fase 1 (retiro + swap) solo registra lp_redeploys (redeploy.service
// recordWithdrawn): no pasa por updateProtectionRecords ni toca la proteccion,
// asi que last_onchain_action se queda como estaba. La fase 2 migra la
// proteccion con la accion del redespliegue ('modify-range' o 'rebalance').
// Ninguna de las dos deja una marca de cierre ni una peticion de desactivar.

for (const action of ['modify-range', 'rebalance']) {
  test(`#70: la migracion de la fase 2 (${action}) no pide desactivar ni desactiva`, async (t) => {
    const row = { ...pool({ status: 'healthy' }), lastOnchainAction: 'create-position' };
    const calls = [];
    t.mock.method(protectedPoolRepo, 'findByPositionIdentifier', async () => [{ ...row }]);
    t.mock.method(protectedPoolRepo, 'updateOnchainOperation', async (_u, _id, p) => { calls.push(['op', p.lastOnchainAction]); return row.id; });
    t.mock.method(protectedPoolRepo, 'migratePositionIdentity', async (_u, _id, p) => { calls.push(['migrate', p.lastOnchainAction]); });
    t.mock.method(protectedPoolRepo, 'requestDeactivation', async () => { calls.push(['request']); return 1; });
    t.mock.method(protectedPoolRepo, 'deactivate', async () => { calls.push(['deactivate']); });
    t.mock.method(protectedPoolDeltaNeutralService, 'requestDeactivate', async () => { calls.push(['requestDeactivate']); });
    t.mock.method(protectedPoolDeltaNeutralService, 'resetForNewSegment', async () => {});
    t.mock.method(protectedPoolRefreshService, 'refreshUser', async () => {});

    await updateProtectionRecords({
      userId: 1, network: 'arbitrum', version: 'v3', walletAddress: addr(1), action,
      oldPositionIdentifier: '999', newPositionIdentifier: '1000', txHashes: ['0x1', '0x2'], refreshedSnapshot: null,
    });

    assert.deepEqual(calls.filter(([k]) => ['request', 'deactivate', 'requestDeactivate'].includes(k)), [], JSON.stringify(calls));
    assert.ok(calls.some(([k, a]) => k === 'migrate' && a === action), JSON.stringify(calls));
  });
}

test('#70: con el LP a medio redesplegar (marca de la fase 2 o la de antes) la evaluacion no va a desactivar', async (t) => {
  t.mock.method(timeInRangeService, 'computeIncrementalRangeMetrics', async () => null);
  for (const lastOnchainAction of ['create-position', 'modify-range', 'rebalance', null]) {
    const row = { ...pool({ status: 'healthy' }), lastOnchainAction, deactivationRequestedAt: null };
    const svc = service(row, fakeExchange(0.5));
    let continued = false;
    svc._continueDeactivation = async () => { continued = true; return null; };
    await svc.evaluateProtection(row);
    assert.equal(continued, false, String(lastOnchainAction));
    assert.equal(row.status, 'active', String(lastOnchainAction));
  }
});

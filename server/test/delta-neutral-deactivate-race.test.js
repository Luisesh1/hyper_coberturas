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
  const ex = { szi: -initialShortQty, orders: [] };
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

test('C1: si otro proceso no suelta el candado, la desactivacion falla sin tocar nada', async (t) => {
  t.mock.method(timeInRangeService, 'computeIncrementalRangeMetrics', async () => null);
  const row = pool({});
  const ex = fakeExchange(0.0001);
  const advisory = fakeAdvisoryPool(Infinity);
  const svc = service(row, ex, {
    db: { pool: advisory.pool }, useDistributedLocks: true, evaluationLockPollMs: 1, deactivationLockWaitMs: 20,
  });

  await assert.rejects(svc.requestDeactivate(row), { code: 'EVALUATION_LOCK_BUSY' });
  assert.deepEqual(ex.orders, []);
  assert.equal(row.status, 'active');
  assert.deepEqual(row.strategyState, {}, 'no escribe estado sin el candado');
  assert.equal(svc.evaluationLocks.size, 0, 'suelta el candado en proceso');
});

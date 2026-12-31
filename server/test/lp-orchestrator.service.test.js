const test = require('node:test');
const assert = require('node:assert/strict');

const { LpOrchestratorService: RealLpOrchestratorService } = require('../src/services/lp-orchestrator.service');
const gasCalibration = require('../src/services/cross-chain/gas-calibration');
const { makeSegmentFakeRepo } = require('./support/segment-fake-repo');

// Al finalizar una tx se lee su recibo en segundo plano, por el RPC real.
gasCalibration.observeTxHashes = async () => {};

// Estos tests no cubren los tramos: por defecto un repo de tramos en memoria
// sin log de rebalanceos y db sin transacciones, para que el corte nunca
// toque pg.
class LpOrchestratorService extends RealLpOrchestratorService {
  constructor(deps = {}) {
    super({
      segmentRepository: makeSegmentFakeRepo(),
      rebalanceRepository: { listByProtectedPoolId: async () => [] },
      // El corte es transaccional: sin db fake caería al pool real.
      db: { transaction: async (fn) => fn(undefined) },
      // Sin redespliegues en curso: que la consulta nunca llegue a pg.
      redeployRepository: { findLiveForPosition: async () => null },
      redeployService: { sweepIdle: async () => [] },
      ...deps,
    });
  }
}
const accounting = require('../src/services/lp-orchestrator/accounting');

// Fake db para los tests que exercitan rutas con _withTransaction:
// ejecuta fn(undefined) → los repos caen al path no-transaccional contra
// el fake repo, sin tocar pg.
const fakeDb = { transaction: async (fn) => fn(undefined) };

test('el cierre automático considera USDG estable en Robinhood', () => {
  const service = new LpOrchestratorService();
  assert.equal(service._hasStableInPair({ token0Symbol: 'ETH', token1Symbol: 'USDG' }), true);
});

function makeFakeRepo() {
  const orchestrators = new Map();
  const log = [];
  const repo = {
    log,
    orchestrators,
    async create(record) {
      const id = (orchestrators.size || 0) + 1;
      orchestrators.set(id, { ...record, id });
      return id;
    },
    async getById(userId, id) {
      const o = orchestrators.get(id);
      return o && o.userId === userId ? { ...o } : null;
    },
    async listForUser(userId) {
      return [...orchestrators.values()].filter((o) => o.userId === userId);
    },
    async listActiveForLoop() {
      return [...orchestrators.values()].filter((o) => o.status === 'active');
    },
    async updatePhase(userId, id, patch) {
      const o = orchestrators.get(id);
      if (!o) return null;
      Object.assign(o, {
        phase: patch.phase ?? o.phase,
        lastError: patch.lastError !== undefined ? patch.lastError : o.lastError,
        nextEligibleAttemptAt: patch.nextEligibleAttemptAt ?? null,
        cooldownReason: patch.cooldownReason ?? null,
      });
      return id;
    },
    async updateActiveLp(userId, id, patch) {
      const o = orchestrators.get(id);
      if (!o) return null;
      Object.assign(o, {
        activePositionIdentifier: patch.activePositionIdentifier,
        activePoolAddress: patch.activePoolAddress,
        activeProtectedPoolId: patch.activeProtectedPoolId,
        phase: patch.phase ?? o.phase,
      });
      return id;
    },
    async updateStrategyState(userId, id, patch) {
      const o = orchestrators.get(id);
      if (!o) return null;
      if (patch.strategyState !== undefined) o.strategyState = patch.strategyState;
      if (patch.lastEvaluation !== undefined) o.lastEvaluation = patch.lastEvaluation;
      if (patch.lastEvaluationAt !== undefined) o.lastEvaluationAt = patch.lastEvaluationAt;
      if (patch.lastDecision !== undefined) o.lastDecision = patch.lastDecision;
      return id;
    },
    async updateAccounting(userId, id, acc) {
      const o = orchestrators.get(id);
      if (!o) return null;
      o.accounting = acc;
      return id;
    },
    async updateActiveSegment(userId, id, segmentId) {
      const o = orchestrators.get(id);
      if (!o) return null;
      o.activeSegmentId = segmentId;
      return id;
    },
    async markUrgentAlertSent(userId, id, { at }) {
      const o = orchestrators.get(id);
      if (o) o.lastUrgentAlertAt = at;
      return id;
    },
    async clearUrgentAlert(userId, id) {
      const o = orchestrators.get(id);
      if (o) o.lastUrgentAlertAt = null;
      return id;
    },
    async archive(userId, id) {
      const o = orchestrators.get(id);
      if (!o || o.activePositionIdentifier) return null;
      o.status = 'archived';
      return id;
    },
    async appendActionLog(entry) {
      log.push(entry);
      return log.length;
    },
    async findLastNotification(orchestratorId) {
      return [...log].reverse().find((e) => e.orchestratorId === orchestratorId && e.kind === 'notification') || null;
    },
    async listActionLog() { return [...log].reverse(); },
  };
  return repo;
}

function makeFakeNotifier() {
  const calls = [];
  return {
    calls,
    urgentOutOfRange: async (...args) => { calls.push({ kind: 'urgentOutOfRange', args }); },
    recommendRebalance: async (...args) => { calls.push({ kind: 'recommendRebalance', args }); },
    recommendCollectFees: async (...args) => { calls.push({ kind: 'recommendCollectFees', args }); },
    actionFinalized: async (...args) => { calls.push({ kind: 'actionFinalized', args }); },
    verificationFailed: async (...args) => { calls.push({ kind: 'verificationFailed', args }); },
    lpKilled: async (...args) => { calls.push({ kind: 'lpKilled', args }); },
    positionMissing: async (...args) => { calls.push({ kind: 'positionMissing', args }); },
    protectionMissing: async (...args) => { calls.push({ kind: 'protectionMissing', args }); },
  };
}

function makeFakeUniswapService(pool) {
  return {
    scanPoolsCreatedByWallet: async () => ({ pools: pool ? [pool] : [] }),
  };
}

function makeFakeProtectionService() {
  const calls = [];
  return {
    calls,
    deactivateProtectedPool: async (userId, protectionId) => {
      calls.push({ userId, protectionId });
      return { id: protectionId, userId, status: 'inactive' };
    },
  };
}

function basePool(overrides = {}) {
  return {
    identifier: '777',
    network: 'arbitrum',
    version: 'v3',
    rangeLowerPrice: 90,
    rangeUpperPrice: 110,
    priceCurrent: 100,
    currentValueUsd: 1000,
    unclaimedFeesUsd: 0,
    liquidity: '1000000',
    ...overrides,
  };
}

async function bootstrapOrchestrator(repo, overrides = {}) {
  const id = await repo.create({
    userId: 1,
    name: 'TEST',
    network: 'arbitrum',
    version: 'v3',
    walletAddress: '0xabc',
    token0Symbol: 'WETH',
    token1Symbol: 'USDC',
    token0Address: '0x1',
    token1Address: '0x2',
    activePositionIdentifier: '777',
    activePoolAddress: '0xpool',
    activeProtectedPoolId: null,
    phase: 'lp_active',
    status: 'active',
    initialTotalUsd: 1000,
    strategyConfig: {
      rangeWidthPct: 5,
      edgeMarginPct: 40,
      costToRewardThreshold: 0.3333,
      minNetLpEarningsForRebalanceUsd: 0,
      reinvestThresholdUsd: 0,
      urgentAlertRepeatMinutes: 30,
      maxSlippageBps: 100,
    },
    accounting: { ...accounting.DEFAULT_ACCOUNTING, lpFeesUsd: 100 },
    strategyState: {},
    lastEvaluation: null,
    lastUrgentAlertAt: null,
    ...overrides,
  });
  return id;
}

test('decisión hold cuando el precio está en banda central', async () => {
  const repo = makeFakeRepo();
  const id = await bootstrapOrchestrator(repo);
  const notifier = makeFakeNotifier();
  const service = new LpOrchestratorService({
    lpOrchestratorRepository: repo,
    uniswapService: makeFakeUniswapService(basePool()),
    costEstimator: { estimateModifyRangeCost: async () => ({ totalCostUsd: 0 }), invalidate: () => {} },
    notifier,
    logger: { warn: () => {}, info: () => {}, error: () => {} },
  });
  const result = await service.evaluateOne(1, id);
  assert.equal(result.decision, 'hold');
  assert.equal(notifier.calls.length, 0);
});

test('_evaluateOne se bloquea si la protección vinculada está inactiva', async () => {
  const repo = makeFakeRepo();
  const id = await bootstrapOrchestrator(repo, {
    protectionConfig: { enabled: true, accountId: 8 },
    activeProtectedPoolId: 20,
  });
  let poolScans = 0;
  const service = new LpOrchestratorService({
    lpOrchestratorRepository: repo,
    protectedPoolRepository: {
      getById: async () => ({
        id: 20,
        status: 'inactive',
        protectionMode: 'delta_neutral',
      }),
    },
    uniswapService: {
      scanPoolsCreatedByWallet: async () => {
        poolScans += 1;
        return { pools: [basePool()] };
      },
    },
    notifier: makeFakeNotifier(),
    logger: { warn() {}, info() {}, error() {} },
  });

  const result = await service.evaluateOne(1, id);
  const after = await repo.getById(1, id);

  assert.equal(result.skipped, 'protection_reconcile_required');
  assert.equal(after.phase, 'protection_reconcile_required');
  assert.match(after.lastError, /inactiva|inactive/i);
  assert.equal(poolScans, 0, 'no debe evaluar ni rebalancear el LP descubierto');
});

test('decisión urgent_adjust cuando el precio está fuera del rango y notifica', async () => {
  const repo = makeFakeRepo();
  const id = await bootstrapOrchestrator(repo);
  const notifier = makeFakeNotifier();
  const service = new LpOrchestratorService({
    lpOrchestratorRepository: repo,
    uniswapService: makeFakeUniswapService(basePool({ priceCurrent: 80 })),
    costEstimator: { estimateModifyRangeCost: async () => ({ totalCostUsd: 0 }), invalidate: () => {} },
    notifier,
    logger: { warn: () => {}, info: () => {}, error: () => {} },
  });
  const result = await service.evaluateOne(1, id);
  assert.equal(result.decision, 'urgent_adjust');
  const urgentCalls = notifier.calls.filter((c) => c.kind === 'urgentOutOfRange');
  assert.equal(urgentCalls.length, 1);
  // Llamar otra vez inmediatamente: NO debe re-notificar (dedup por tiempo)
  await service.evaluateOne(1, id);
  const urgentCalls2 = notifier.calls.filter((c) => c.kind === 'urgentOutOfRange');
  assert.equal(urgentCalls2.length, 1);
});

test('decisión recommend_rebalance cuando es rentable (cost < earnings/3)', async () => {
  const repo = makeFakeRepo();
  // El orquestador tiene $100 en fees acumuladas, cost será 5 → ratio 0.05 → recomendar
  const id = await bootstrapOrchestrator(repo);
  const notifier = makeFakeNotifier();
  const service = new LpOrchestratorService({
    lpOrchestratorRepository: repo,
    uniswapService: makeFakeUniswapService(basePool({ priceCurrent: 91 })),
    costEstimator: {
      estimateModifyRangeCost: async () => ({ totalCostUsd: 5, gasCostUsd: 4, slippageCostUsd: 1, txCount: 2 }),
      invalidate: () => {},
    },
    notifier,
    logger: { warn: () => {}, info: () => {}, error: () => {} },
  });
  const result = await service.evaluateOne(1, id);
  assert.equal(result.decision, 'recommend_rebalance');
  assert.ok(notifier.calls.some((c) => c.kind === 'recommendRebalance'));
});

test('en pérdida (netEarnings <= 0) NO se recomienda nada aunque esté en borde', async () => {
  const repo = makeFakeRepo();
  // accounting con gas > fees → en pérdida
  const id = await bootstrapOrchestrator(repo, {
    accounting: { ...accounting.DEFAULT_ACCOUNTING, lpFeesUsd: 1, gasSpentUsd: 10 },
  });
  let estimatorCalls = 0;
  const notifier = makeFakeNotifier();
  const service = new LpOrchestratorService({
    lpOrchestratorRepository: repo,
    uniswapService: makeFakeUniswapService(basePool({ priceCurrent: 91 })),
    costEstimator: {
      estimateModifyRangeCost: async () => { estimatorCalls += 1; return { totalCostUsd: 1 }; },
      invalidate: () => {},
    },
    notifier,
    logger: { warn: () => {}, info: () => {}, error: () => {} },
  });
  const result = await service.evaluateOne(1, id);
  assert.equal(result.decision, 'hold');
  assert.equal(result.reason, 'edge_warning_in_loss');
  assert.equal(estimatorCalls, 0, 'no debe llamar al estimator si está en pérdida');
});

test('recomendar collect-fees cuando supera el threshold', async () => {
  const repo = makeFakeRepo();
  const id = await bootstrapOrchestrator(repo, {
    strategyConfig: {
      rangeWidthPct: 5, edgeMarginPct: 40, costToRewardThreshold: 0.3333,
      minNetLpEarningsForRebalanceUsd: 0, reinvestThresholdUsd: 10,
      urgentAlertRepeatMinutes: 30, maxSlippageBps: 100,
    },
  });
  const notifier = makeFakeNotifier();
  const service = new LpOrchestratorService({
    lpOrchestratorRepository: repo,
    uniswapService: makeFakeUniswapService(basePool({ unclaimedFeesUsd: 25 })),
    costEstimator: { estimateModifyRangeCost: async () => ({ totalCostUsd: 0 }), invalidate: () => {} },
    notifier,
    logger: { warn: () => {}, info: () => {}, error: () => {} },
  });
  await service.evaluateOne(1, id);
  assert.ok(notifier.calls.some((c) => c.kind === 'recommendCollectFees'));
});

test('posición desaparece → primero queda pending y luego confirma failed + notifier.positionMissing', async () => {
  const repo = makeFakeRepo();
  const id = await bootstrapOrchestrator(repo);
  const notifier = makeFakeNotifier();
  const service = new LpOrchestratorService({
    lpOrchestratorRepository: repo,
    uniswapService: makeFakeUniswapService(null),
    costEstimator: { estimateModifyRangeCost: async () => ({ totalCostUsd: 0 }), invalidate: () => {} },
    notifier,
    logger: { warn: () => {}, info: () => {}, error: () => {} },
  });
  // El NFT ya no es de la wallet. Sin esto, se leería por el RPC real.
  service._inspectPositionOnChain = async () => null;

  const firstResult = await service.evaluateOne(1, id);
  assert.equal(firstResult.skipped, 'position_missing_pending');
  assert.equal(notifier.calls.some((c) => c.kind === 'positionMissing'), false);
  let o = await repo.getById(1, id);
  assert.equal(o.phase, 'lp_active');

  const result = await service.evaluateOne(1, id);
  assert.equal(result.decision, 'failed');
  assert.ok(notifier.calls.some((c) => c.kind === 'positionMissing'));
  o = await repo.getById(1, id);
  assert.equal(o.phase, 'failed');
});

test('kill+recreate: contabilidad persiste entre LPs', async () => {
  const repo = makeFakeRepo();
  const id = await bootstrapOrchestrator(repo, {
    accounting: { ...accounting.DEFAULT_ACCOUNTING, lpFeesUsd: 50, gasSpentUsd: 10, lpCount: 1 },
  });
  const notifier = makeFakeNotifier();
  const service = new LpOrchestratorService({
    lpOrchestratorRepository: repo,
    positionActionsService: {
      preparePositionAction: async () => ({ txPlan: [], estimatedCosts: {} }),
    },
    uniswapService: makeFakeUniswapService(basePool()),
    notifier,
    logger: { warn: () => {}, info: () => {}, error: () => {} },
    db: fakeDb,
  });

  // 1) Matar el LP
  const killResult = await service.killLp({ userId: 1, orchestratorId: id, mode: 'usdc' });
  assert.equal(killResult.action, 'close-to-usdc');

  // 2) Simular firma + finalización del cierre
  await service.recordTxFinalized({
    userId: 1,
    orchestratorId: id,
    action: 'close-to-usdc',
    finalizeResult: {
      txHashes: ['0xclose'],
      refreshedSnapshot: { liquidity: '0', currentValueUsd: 0 },
    },
    expected: { gasCostUsd: 2, slippageCostUsd: 1 },
  });

  const o1 = await repo.getById(1, id);
  assert.equal(o1.phase, 'idle');
  assert.equal(o1.activePositionIdentifier, null);
  // Contabilidad: 50 fees - 10 gas anteriores - 2 nuevos gas - 1 slippage = 37 net
  assert.equal(o1.accounting.lpFeesUsd, 50);
  assert.equal(o1.accounting.gasSpentUsd, 12);
  assert.equal(o1.accounting.swapSlippageUsd, 1);
  assert.equal(o1.accounting.lpCount, 1);

  // 3) Adjuntar un LP nuevo
  await service.attachLp({
    userId: 1,
    orchestratorId: id,
    finalizeResult: {
      txHashes: ['0xcreate'],
      positionChanges: { newPositionIdentifier: '999' },
      refreshedSnapshot: { identifier: '999', poolAddress: '0xpool2' },
    },
    protectionConfig: { enabled: false },
  });
  const o2 = await repo.getById(1, id);
  assert.equal(o2.phase, 'lp_active');
  assert.equal(o2.activePositionIdentifier, '999');
  // lpCount aumentó pero la contabilidad de fees/gas se conservó
  assert.equal(o2.accounting.lpCount, 2);
  assert.equal(o2.accounting.lpFeesUsd, 50);
  assert.equal(o2.accounting.gasSpentUsd, 12);
});

test('killLp alreadyClosed desactiva protección enlazada antes de limpiar el orquestador', async () => {
  const repo = makeFakeRepo();
  const id = await bootstrapOrchestrator(repo, { activeProtectedPoolId: 42 });
  const protectionService = makeFakeProtectionService();
  const service = new LpOrchestratorService({
    lpOrchestratorRepository: repo,
    uniswapProtectionService: protectionService,
    uniswapService: makeFakeUniswapService(null),
    notifier: makeFakeNotifier(),
    logger: { warn: () => {}, info: () => {}, error: () => {} },
  });
  service._inspectPositionOnChain = async () => null;

  const result = await service.killLp({ userId: 1, orchestratorId: id, mode: 'usdc' });
  assert.equal(result.alreadyClosed, true);
  assert.deepEqual(protectionService.calls, [{ userId: 1, protectionId: 42 }]);

  const orch = await repo.getById(1, id);
  assert.equal(orch.activePositionIdentifier, null);
  assert.equal(orch.activeProtectedPoolId, null);
  assert.equal(orch.phase, 'idle');
});

test('recordTxFinalized de cierre desactiva protección antes de desligarla', async () => {
  const repo = makeFakeRepo();
  const id = await bootstrapOrchestrator(repo, { activeProtectedPoolId: 42 });
  const protectionService = makeFakeProtectionService();
  const service = new LpOrchestratorService({
    lpOrchestratorRepository: repo,
    uniswapProtectionService: protectionService,
    protectedPoolRepository: {
      getById: async () => ({ id: 42, status: 'inactive', strategyState: {} }),
    },
    notifier: makeFakeNotifier(),
    logger: { warn: () => {}, info: () => {}, error: () => {} },
    db: fakeDb,
  });

  await service.recordTxFinalized({
    userId: 1,
    orchestratorId: id,
    action: 'close-to-usdc',
    finalizeResult: {
      txHashes: ['0xclose-protected'],
      refreshedSnapshot: { liquidity: '0', currentValueUsd: 0 },
    },
    expected: { gasCostUsd: 1, slippageCostUsd: 0 },
  });

  assert.deepEqual(protectionService.calls, [{ userId: 1, protectionId: 42 }]);
  const orch = await repo.getById(1, id);
  assert.equal(orch.activeProtectedPoolId, null);
  assert.equal(orch.phase, 'idle');
});

test('archive solo permitido si no hay LP activo', async () => {
  const repo = makeFakeRepo();
  const id = await bootstrapOrchestrator(repo);
  const service = new LpOrchestratorService({
    lpOrchestratorRepository: repo,
    notifier: makeFakeNotifier(),
    logger: { warn: () => {}, info: () => {}, error: () => {} },
  });
  await assert.rejects(
    () => service.archive({ userId: 1, orchestratorId: id }),
    /Cierra el LP activo/
  );
});

test('archive desactiva protección huérfana enlazada antes de archivar', async () => {
  const repo = makeFakeRepo();
  const id = await bootstrapOrchestrator(repo, {
    activePositionIdentifier: null,
    activePoolAddress: null,
    activeProtectedPoolId: 42,
    phase: 'idle',
  });
  const protectionService = makeFakeProtectionService();
  const service = new LpOrchestratorService({
    lpOrchestratorRepository: repo,
    uniswapProtectionService: protectionService,
    notifier: makeFakeNotifier(),
    logger: { warn: () => {}, info: () => {}, error: () => {} },
  });

  await service.archive({ userId: 1, orchestratorId: id });

  assert.deepEqual(protectionService.calls, [{ userId: 1, protectionId: 42 }]);
  const orch = await repo.getById(1, id);
  assert.equal(orch.status, 'archived');
  assert.equal(orch.activeProtectedPoolId, null);
});

test('recordTxFinalized con drift critical → phase failed', async () => {
  const repo = makeFakeRepo();
  const id = await bootstrapOrchestrator(repo);
  const notifier = makeFakeNotifier();
  const service = new LpOrchestratorService({
    lpOrchestratorRepository: repo,
    notifier,
    logger: { warn: () => {}, info: () => {}, error: () => {} },
  });
  await service.recordTxFinalized({
    userId: 1,
    orchestratorId: id,
    action: 'modify-range',
    finalizeResult: {
      txHashes: ['0x1'],
      refreshedSnapshot: { rangeLowerPrice: 50, rangeUpperPrice: 60, liquidity: '0' },
    },
    expected: { rangeLowerPrice: 90, rangeUpperPrice: 110, gasCostUsd: 1, slippageCostUsd: 0 },
  });
  const o = await repo.getById(1, id);
  assert.equal(o.phase, 'failed');
  assert.ok(o.lastError && o.lastError.includes('verification_failed'));
  assert.ok(notifier.calls.some((c) => c.kind === 'verificationFailed'));
});

test('recordTxFinalized éxito en modify-range con protección refresca el hedge', async () => {
  const repo = makeFakeRepo();
  const id = await bootstrapOrchestrator(repo, { activeProtectedPoolId: 42 });
  const refreshCalls = [];
  const service = new LpOrchestratorService({
    lpOrchestratorRepository: repo,
    protectedPoolRefreshService: {
      refreshProtection: async (userId, protectedPoolId) => {
        refreshCalls.push({ userId, protectedPoolId });
      },
    },
    notifier: makeFakeNotifier(),
    logger: { warn: () => {}, info: () => {}, error: () => {} },
  });
  await service.recordTxFinalized({
    userId: 1,
    orchestratorId: id,
    action: 'modify-range',
    finalizeResult: {
      txHashes: ['0x1'],
      refreshedSnapshot: { rangeLowerPrice: 92, rangeUpperPrice: 108, liquidity: '1000000' },
    },
    expected: { rangeLowerPrice: 92, rangeUpperPrice: 108, gasCostUsd: 1, slippageCostUsd: 0 },
  });
  assert.equal(refreshCalls.length, 1);
  assert.equal(refreshCalls[0].protectedPoolId, 42);
});

test('recordTxFinalized en cambios de rango fuerza el re-hedge contra el LP nuevo', async () => {
  // Sin el forzado, tras un re-range con la cobertura cerrada (la posicion
  // vieja quedo en liquidez 0) el precio cae en el centro del rango nuevo y
  // ningun gate legacy la reabre: el LP queda descubierto hasta el timer.
  for (const action of ['modify-range', 'rebalance']) {
    const repo = makeFakeRepo();
    const id = await bootstrapOrchestrator(repo, { activeProtectedPoolId: 42 });
    const evaluationCalls = [];
    const service = new LpOrchestratorService({
      lpOrchestratorRepository: repo,
      protectedPoolRefreshService: {
        refreshProtection: async (_userId, protectedPoolId) => ({ id: protectedPoolId, status: 'active' }),
      },
      protectedPoolDeltaNeutralService: {
        evaluateProtection: async (protection, options) => {
          evaluationCalls.push({ protection, options });
        },
      },
      notifier: makeFakeNotifier(),
      logger: { warn: () => {}, info: () => {}, error: () => {} },
    });

    await service.recordTxFinalized({
      userId: 1,
      orchestratorId: id,
      action,
      finalizeResult: {
        txHashes: [`0x-${action}`],
        refreshedSnapshot: { rangeLowerPrice: 92, rangeUpperPrice: 108, liquidity: '1000000' },
      },
      expected: { rangeLowerPrice: 92, rangeUpperPrice: 108, gasCostUsd: 1, slippageCostUsd: 0 },
    });

    assert.equal(evaluationCalls.length, 1, action);
    assert.equal(evaluationCalls[0].protection.id, 42);
    assert.deepEqual(evaluationCalls[0].options, {
      forceReason: 'lp_range_changed',
      forceRebalance: true,
    });
  }
});

test('recordTxFinalized en cambios de liquidez refresca y reevalúa la protección delta-neutral', async () => {
  for (const action of ['increase-liquidity', 'decrease-liquidity']) {
    const repo = makeFakeRepo();
    const id = await bootstrapOrchestrator(repo, {
      activeProtectedPoolId: 42,
      lastEvaluation: {
        poolSnapshot: { currentValueUsd: action === 'increase-liquidity' ? 1000 : 1200 },
      },
    });
    const refreshCalls = [];
    const evaluationCalls = [];
    const service = new LpOrchestratorService({
      lpOrchestratorRepository: repo,
      protectedPoolRefreshService: {
        refreshProtection: async (userId, protectedPoolId) => {
          refreshCalls.push({ userId, protectedPoolId });
          return { id: protectedPoolId, status: 'active' };
        },
      },
      protectedPoolDeltaNeutralService: {
        evaluateProtection: async (protection, options) => {
          evaluationCalls.push({ protection, options });
        },
      },
      notifier: makeFakeNotifier(),
      logger: { warn: () => {}, info: () => {}, error: () => {} },
    });

    await service.recordTxFinalized({
      userId: 1,
      orchestratorId: id,
      action,
      finalizeResult: {
        txHashes: [`0x-${action}`],
        refreshedSnapshot: {
          currentValueUsd: action === 'increase-liquidity' ? 1200 : 900,
          liquidity: action === 'increase-liquidity' ? '1200000' : '900000',
        },
      },
      expected: { gasCostUsd: 1, slippageCostUsd: 0 },
    });

    assert.deepEqual(refreshCalls, [{ userId: 1, protectedPoolId: 42 }]);
    assert.equal(evaluationCalls.length, 1);
    assert.equal(evaluationCalls[0].protection.id, 42);
    assert.deepEqual(evaluationCalls[0].options, {
      forceReason: 'lp_liquidity_changed',
      forceRebalance: true,
    });
  }
});

// ──────────────── Time-in-range tracking ────────────────

test('time-in-range: primer tick siembra el tracker sin acumular tiempo', async () => {
  const repo = makeFakeRepo();
  const id = await bootstrapOrchestrator(repo);
  const service = new LpOrchestratorService({
    lpOrchestratorRepository: repo,
    uniswapService: makeFakeUniswapService(basePool()),
    costEstimator: { estimateModifyRangeCost: async () => ({ totalCostUsd: 0 }), invalidate: () => {} },
    notifier: makeFakeNotifier(),
    logger: { warn: () => {}, info: () => {}, error: () => {} },
  });

  await service.evaluateOne(1, id);
  const orch = await repo.getById(1, id);
  const tracking = orch.strategyState.timeTracking;
  assert.ok(tracking, 'tracking debe existir tras primer tick');
  assert.equal(tracking.timeInRangeMs, 0, 'sin tiempo previo no acumula');
  assert.equal(tracking.timeTrackedMs, 0);
  assert.equal(tracking.lastInRange, true, 'usa el estado actual como semilla');
  assert.ok(tracking.lastSampleAt > 0);
});

test('time-in-range: segundo tick (en rango) acumula delta a timeInRangeMs', async () => {
  const repo = makeFakeRepo();
  const id = await bootstrapOrchestrator(repo);
  const service = new LpOrchestratorService({
    lpOrchestratorRepository: repo,
    uniswapService: makeFakeUniswapService(basePool()),
    costEstimator: { estimateModifyRangeCost: async () => ({ totalCostUsd: 0 }), invalidate: () => {} },
    notifier: makeFakeNotifier(),
    logger: { warn: () => {}, info: () => {}, error: () => {} },
  });

  // Primer tick: siembra el tracker
  await service.evaluateOne(1, id);
  // Manualmente retrocedo lastSampleAt 60s para simular tiempo transcurrido
  const orchAfter1 = await repo.getById(1, id);
  orchAfter1.strategyState.timeTracking.lastSampleAt = Date.now() - 60_000;
  // Re-asignamos al fake repo
  repo.orchestrators.get(id).strategyState = orchAfter1.strategyState;

  // Segundo tick: debería sumar ~60s a timeInRangeMs y a timeTrackedMs
  await service.evaluateOne(1, id);
  const orchAfter2 = await repo.getById(1, id);
  const t = orchAfter2.strategyState.timeTracking;
  assert.ok(t.timeInRangeMs >= 59_000 && t.timeInRangeMs <= 61_000, `timeInRangeMs debe ser ~60000, fue ${t.timeInRangeMs}`);
  assert.ok(t.timeTrackedMs >= 59_000 && t.timeTrackedMs <= 61_000);
  assert.equal(t.timeInRangePct, 100);
});

test('time-in-range: si el último estado fue out-of-range, el delta no suma a timeInRangeMs', async () => {
  const repo = makeFakeRepo();
  const id = await bootstrapOrchestrator(repo);
  const service = new LpOrchestratorService({
    lpOrchestratorRepository: repo,
    // 1er tick: precio fuera de rango (priceCurrent < rangeLowerPrice)
    uniswapService: makeFakeUniswapService(basePool({ priceCurrent: 80 })),
    costEstimator: { estimateModifyRangeCost: async () => ({ totalCostUsd: 0 }), invalidate: () => {} },
    notifier: makeFakeNotifier(),
    logger: { warn: () => {}, info: () => {}, error: () => {} },
  });

  await service.evaluateOne(1, id);
  // Retroceder 60s
  const orch1 = await repo.getById(1, id);
  orch1.strategyState.timeTracking.lastSampleAt = Date.now() - 60_000;
  repo.orchestrators.get(id).strategyState = orch1.strategyState;

  // Cambio a un escenario en rango para el 2o tick
  service.uniswapService = makeFakeUniswapService(basePool({ priceCurrent: 100 }));
  await service.evaluateOne(1, id);

  const t = (await repo.getById(1, id)).strategyState.timeTracking;
  assert.ok(t.timeTrackedMs >= 59_000, 'tiempo total siempre acumula');
  assert.equal(t.timeInRangeMs, 0, 'el delta del primer tick out-of-range NO acumula a timeInRangeMs');
  assert.equal(t.timeInRangePct, 0);
});

test('time-in-range: attachLp resetea el tracker', async () => {
  const repo = makeFakeRepo();
  const id = await bootstrapOrchestrator(repo, {
    strategyState: { timeTracking: { lastSampleAt: 1000, lastInRange: true, timeInRangeMs: 5000, timeTrackedMs: 10000, timeInRangePct: 50 } },
    activePositionIdentifier: null,
    phase: 'idle',
  });
  const service = new LpOrchestratorService({
    lpOrchestratorRepository: repo,
    notifier: makeFakeNotifier(),
    logger: { warn: () => {}, info: () => {}, error: () => {} },
    db: fakeDb,
  });
  await service.attachLp({
    userId: 1,
    orchestratorId: id,
    finalizeResult: {
      txHashes: ['0xnew'],
      positionChanges: { newPositionIdentifier: '888' },
      refreshedSnapshot: { identifier: '888' },
    },
    protectionConfig: { enabled: false },
  });
  const orch = await repo.getById(1, id);
  assert.equal(orch.strategyState.timeTracking, null, 'attachLp debe nullificar timeTracking');
});

test('recordTxFinalized usa gas real de receipts cuando el cliente no envía gasCostUsd', async () => {
  const repo = makeFakeRepo();
  const id = await bootstrapOrchestrator(repo, {
    accounting: { ...accounting.DEFAULT_ACCOUNTING, gasSpentUsd: 0 },
  });
  const gasCalls = [];
  const service = new LpOrchestratorService({
    lpOrchestratorRepository: repo,
    notifier: makeFakeNotifier(),
    positionActionsService: {
      preparePositionAction: async () => ({ txPlan: [], estimatedCosts: {} }),
      computeRealizedGasUsd: async ({ network, txHashes }) => {
        gasCalls.push({ network, txHashes });
        return 3.5; // gas realizado calculado desde los receipts
      },
    },
    logger: { warn: () => {}, info: () => {}, error: () => {} },
    db: fakeDb,
  });

  await service.recordTxFinalized({
    userId: 1,
    orchestratorId: id,
    action: 'reinvest-fees',
    finalizeResult: { txHashes: ['0xaaa', '0xbbb'] },
    expected: { slippageCostUsd: 0 }, // sin gasCostUsd → debe caer al cálculo real
  });

  assert.equal(gasCalls.length, 1, 'debe invocar computeRealizedGasUsd una vez');
  assert.deepEqual(gasCalls[0].txHashes, ['0xaaa', '0xbbb']);
  const o = await repo.getById(1, id);
  assert.equal(o.accounting.gasSpentUsd, 3.5, 'el gas real debe acumularse en accounting');
});

test('recordTxFinalized NO recalcula gas si el cliente ya envió gasCostUsd', async () => {
  const repo = makeFakeRepo();
  const id = await bootstrapOrchestrator(repo, {
    accounting: { ...accounting.DEFAULT_ACCOUNTING, gasSpentUsd: 0 },
  });
  let called = false;
  const service = new LpOrchestratorService({
    lpOrchestratorRepository: repo,
    notifier: makeFakeNotifier(),
    positionActionsService: {
      preparePositionAction: async () => ({ txPlan: [], estimatedCosts: {} }),
      computeRealizedGasUsd: async () => { called = true; return 99; },
    },
    logger: { warn: () => {}, info: () => {}, error: () => {} },
    db: fakeDb,
  });

  await service.recordTxFinalized({
    userId: 1,
    orchestratorId: id,
    action: 'reinvest-fees',
    finalizeResult: { txHashes: ['0xaaa'] },
    expected: { gasCostUsd: 1.25, slippageCostUsd: 0 },
  });

  assert.equal(called, false, 'no debe recalcular si ya vino gasCostUsd del cliente');
  const o = await repo.getById(1, id);
  assert.equal(o.accounting.gasSpentUsd, 1.25);
});

// Regresion del orquestador #57: tras reinvertir $20.6 de fees el P&L neto
// salto de +$19.68 a +$35.76. Las fees ya estaban en `lpFeesUsd` y, al pasar
// al principal, la siguiente evaluacion las contaba otra vez como deriva.
test('recordTxFinalized reinvest-fees mueve la baseline de deriva y no toca el P&L', async () => {
  const repo = makeFakeRepo();
  const id = await bootstrapOrchestrator(repo, {
    accounting: { ...accounting.DEFAULT_ACCOUNTING, lpFeesUsd: 20.6, priceDriftUsd: 0.75 },
    lastEvaluation: { poolSnapshot: { currentValueUsd: 215, unclaimedFeesUsd: 20.6 } },
  });
  const service = new LpOrchestratorService({
    lpOrchestratorRepository: repo,
    notifier: makeFakeNotifier(),
    logger: { warn: () => {}, info: () => {}, error: () => {} },
    db: fakeDb,
  });

  await service.recordTxFinalized({
    userId: 1,
    orchestratorId: id,
    action: 'reinvest-fees',
    finalizeResult: {
      txHashes: ['0xreinvest'],
      refreshedSnapshot: { currentValueUsd: 235.4, unclaimedFeesUsd: 0 },
    },
    expected: { gasCostUsd: 0.01, slippageCostUsd: 0 },
  });

  const o = await repo.getById(1, id);
  assert.equal(o.lastEvaluation.poolSnapshot.currentValueUsd, 235.4);
  assert.ok(Math.abs(o.accounting.capitalAdjustmentsUsd - 20.4) < 1e-9);
  assert.equal(o.accounting.lpFeesUsd, 20.6, 'las fees no se cuentan dos veces');

  // La siguiente evaluacion, sin movimiento de precio, no agrega deriva.
  const delta = accounting.computeAccountingDelta(
    o.lastEvaluation.poolSnapshot,
    { currentValueUsd: 235.4, unclaimedFeesUsd: 0 }
  );
  assert.equal(delta.priceDriftDelta, 0);
  assert.equal(delta.lpFeesDelta, 0);
});

// ─── Flujo del botón "Cerrar y archivar" (kill mode 'keep' + archive) ───────
// El botón encadena: killLp(mode:'keep') → firma en la wallet →
// recordTxFinalized → archive. Los tests cubren cada eslabón y los dos
// caminos de recuperación que se observaron en producción.

test('killLp mode keep: prepara close-keep-assets con el payload del orquestador', async () => {
  const repo = makeFakeRepo();
  const id = await bootstrapOrchestrator(repo);
  const prepareCalls = [];
  const service = new LpOrchestratorService({
    lpOrchestratorRepository: repo,
    positionActionsService: {
      preparePositionAction: async (args) => {
        prepareCalls.push(args);
        return { txPlan: [{ to: '0xnfpm', data: '0xdead' }], estimatedCosts: {} };
      },
    },
    uniswapService: makeFakeUniswapService(basePool()),
    notifier: makeFakeNotifier(),
    logger: { warn: () => {}, info: () => {}, error: () => {} },
    db: fakeDb,
  });

  const result = await service.killLp({ userId: 1, orchestratorId: id, mode: 'keep' });

  // 'keep' fuerza conservar token0/token1 aunque el par tenga un stable.
  assert.equal(result.action, 'close-keep-assets');
  assert.equal(result.alreadyClosed, undefined);
  assert.equal(prepareCalls.length, 1);
  assert.equal(prepareCalls[0].action, 'close-keep-assets');
  assert.deepEqual(prepareCalls[0].payload, {
    network: 'arbitrum',
    version: 'v3',
    walletAddress: '0xabc',
    positionIdentifier: '777',
  });
  // El plan debe llegar firmable: sin `to`/`data` la wallet lo rechaza con
  // "Missing or invalid parameters" y el usuario no sabe qué pasó.
  assert.ok(result.prepareResult.txPlan[0].to, 'el txPlan debe traer destino');
  assert.ok(result.prepareResult.txPlan[0].data, 'el txPlan debe traer calldata');
});

test('killLp pasa el slippage elegido al prepare del cierre', async () => {
  const repo = makeFakeRepo();
  const id = await bootstrapOrchestrator(repo);
  const prepareCalls = [];
  const service = new LpOrchestratorService({
    lpOrchestratorRepository: repo,
    positionActionsService: {
      preparePositionAction: async (args) => {
        prepareCalls.push(args);
        return { txPlan: [{ to: '0xnfpm', data: '0xdead' }], estimatedCosts: {} };
      },
    },
    uniswapService: makeFakeUniswapService(basePool()),
    notifier: makeFakeNotifier(),
    logger: { warn: () => {}, info: () => {}, error: () => {} },
    db: fakeDb,
  });

  await service.killLp({ userId: 1, orchestratorId: id, mode: 'keep', slippageBps: 300 });

  assert.equal(prepareCalls.length, 1);
  assert.equal(prepareCalls[0].action, 'close-keep-assets');
  assert.equal(prepareCalls[0].payload.slippageBps, 300);
});

test('cerrar y archivar: la cadena completa deja el orquestador archivado', async () => {
  const repo = makeFakeRepo();
  const id = await bootstrapOrchestrator(repo, { activeProtectedPoolId: 9 });
  const protectionService = makeFakeProtectionService();
  const service = new LpOrchestratorService({
    lpOrchestratorRepository: repo,
    positionActionsService: {
      preparePositionAction: async () => ({ txPlan: [{ to: '0xnfpm', data: '0xdead' }], estimatedCosts: {} }),
    },
    uniswapService: makeFakeUniswapService(basePool()),
    uniswapProtectionService: protectionService,
    protectedPoolRepository: { getById: async () => null },
    notifier: makeFakeNotifier(),
    logger: { warn: () => {}, info: () => {}, error: () => {} },
    db: fakeDb,
  });

  const kill = await service.killLp({ userId: 1, orchestratorId: id, mode: 'keep' });
  assert.equal(kill.action, 'close-keep-assets');

  await service.recordTxFinalized({
    userId: 1,
    orchestratorId: id,
    action: 'close-keep-assets',
    finalizeResult: { txHashes: ['0xclose'], refreshedSnapshot: { liquidity: '0', currentValueUsd: 0 } },
    expected: { gasCostUsd: 0.5, slippageCostUsd: 0 },
  });

  const closed = await repo.getById(1, id);
  assert.equal(closed.phase, 'idle');
  assert.equal(closed.activePositionIdentifier, null, 'el LP debe quedar desligado');
  assert.equal(closed.activeProtectedPoolId, null, 'la protección debe quedar desligada');
  // El hedge se cierra vía deactivate: sin esto queda un short huérfano.
  assert.equal(protectionService.calls.length, 1);
  assert.equal(protectionService.calls[0].protectionId, 9);

  // archive solo pasa con el LP ya desligado (lo valida el repo fake igual que pg).
  await service.archive({ userId: 1, orchestratorId: id });
  assert.equal((await repo.getById(1, id)).status, 'archived');
});

test('cerrar y archivar sobre un LP ya cerrado: no manda nada a firmar y cierra el hedge', async () => {
  const repo = makeFakeRepo();
  const id = await bootstrapOrchestrator(repo, { activeProtectedPoolId: 9 });
  const protectionService = makeFakeProtectionService();
  let prepareCalled = false;
  const service = new LpOrchestratorService({
    lpOrchestratorRepository: repo,
    positionActionsService: {
      preparePositionAction: async () => { prepareCalled = true; return { txPlan: [] }; },
    },
    // Sin pools vivas → el reconciliador declara el LP cerrado on-chain.
    uniswapService: makeFakeUniswapService(null),
    uniswapProtectionService: protectionService,
    notifier: makeFakeNotifier(),
    logger: { warn: () => {}, info: () => {}, error: () => {} },
    db: fakeDb,
  });
  // El NFT ya no es de la wallet. Sin esto, se leería por el RPC real.
  service._inspectPositionOnChain = async () => null;

  const result = await service.killLp({ userId: 1, orchestratorId: id, mode: 'keep' });

  assert.equal(result.alreadyClosed, true);
  assert.equal(result.prepareResult, null, 'no debe haber plan que firmar');
  assert.equal(prepareCalled, false, 'no debe prepararse una tx para una posición vacía');
  // Este es el caso que dejó shorts abiertos: el hedge tiene que cerrarse
  // igual aunque el LP ya no exista.
  assert.equal(protectionService.calls.length, 1);
  assert.equal(protectionService.calls[0].protectionId, 9);

  const orch = await repo.getById(1, id);
  assert.equal(orch.activePositionIdentifier, null);
  assert.equal(orch.activeProtectedPoolId, null);
  await service.archive({ userId: 1, orchestratorId: id });
  assert.equal((await repo.getById(1, id)).status, 'archived');
});

// ─── Compatibilidad v3 / v4 ────────────────────────────────────────────────
// En v4 la poolKey (currency0/1, fee, hooks) la lee `loadV4PositionContext`
// del tokenId on-chain; lo unico que el orquestador tiene que reenviar es un
// tickSpacing no estandar, porque el default se deriva del fee tier.

test('v3: las acciones NO llevan campos de identidad v4', async () => {
  const repo = makeFakeRepo();
  const id = await bootstrapOrchestrator(repo, {
    version: 'v3',
    strategyConfig: { rangeWidthPct: 5, edgeMarginPct: 40, v4TickSpacing: 60 },
  });
  const prepareCalls = [];
  const service = new LpOrchestratorService({
    lpOrchestratorRepository: repo,
    positionActionsService: {
      preparePositionAction: async (args) => { prepareCalls.push(args); return { txPlan: [{ to: '0xa', data: '0xb' }] }; },
    },
    uniswapService: makeFakeUniswapService(basePool()),
    notifier: makeFakeNotifier(),
    logger: { warn: () => {}, info: () => {}, error: () => {} },
    db: fakeDb,
  });

  await service.killLp({ userId: 1, orchestratorId: id, mode: 'keep' });
  // Aunque el config traiga v4TickSpacing, en v3 no debe filtrarse.
  assert.equal(prepareCalls[0].payload.tickSpacing, undefined);
  assert.equal(prepareCalls[0].payload.version, 'v3');
});

test('v4 estandar: tampoco manda tickSpacing (el backend lo deriva del fee)', async () => {
  const repo = makeFakeRepo();
  const id = await bootstrapOrchestrator(repo, {
    version: 'v4',
    strategyConfig: { rangeWidthPct: 5, edgeMarginPct: 40 },
  });
  const prepareCalls = [];
  const service = new LpOrchestratorService({
    lpOrchestratorRepository: repo,
    positionActionsService: {
      preparePositionAction: async (args) => { prepareCalls.push(args); return { txPlan: [{ to: '0xa', data: '0xb' }] }; },
    },
    uniswapService: makeFakeUniswapService(basePool({ version: 'v4' })),
    notifier: makeFakeNotifier(),
    logger: { warn: () => {}, info: () => {}, error: () => {} },
    db: fakeDb,
  });

  await service.killLp({ userId: 1, orchestratorId: id, mode: 'keep' });
  assert.equal(prepareCalls[0].payload.version, 'v4');
  assert.equal(prepareCalls[0].payload.tickSpacing, undefined);
});

test('v4 con tickSpacing no estandar: se propaga a la accion', async () => {
  const repo = makeFakeRepo();
  const id = await bootstrapOrchestrator(repo, {
    version: 'v4',
    strategyConfig: { rangeWidthPct: 5, edgeMarginPct: 40, v4TickSpacing: 200 },
  });
  const prepareCalls = [];
  const service = new LpOrchestratorService({
    lpOrchestratorRepository: repo,
    positionActionsService: {
      preparePositionAction: async (args) => { prepareCalls.push(args); return { txPlan: [{ to: '0xa', data: '0xb' }] }; },
    },
    uniswapService: makeFakeUniswapService(basePool({ version: 'v4' })),
    notifier: makeFakeNotifier(),
    logger: { warn: () => {}, info: () => {}, error: () => {} },
    db: fakeDb,
  });

  await service.killLp({ userId: 1, orchestratorId: id, mode: 'keep' });
  assert.equal(prepareCalls[0].payload.tickSpacing, 200);
});

test('v4: el escaneo de adopcion usa la version del orquestador', async () => {
  const repo = makeFakeRepo();
  const id = await bootstrapOrchestrator(repo, {
    version: 'v4',
    activePositionIdentifier: null,
  });
  const scanCalls = [];
  const service = new LpOrchestratorService({
    lpOrchestratorRepository: repo,
    positionActionsService: { preparePositionAction: async () => ({ txPlan: [] }) },
    uniswapService: {
      scanPoolsCreatedByWallet: async (args) => { scanCalls.push(args); return { pools: [] }; },
    },
    notifier: makeFakeNotifier(),
    logger: { warn: () => {}, info: () => {}, error: () => {} },
    db: fakeDb,
  });

  await service.discoverAdoptableLps(1, id);
  assert.equal(scanCalls.length, 1);
  assert.equal(scanCalls[0].version, 'v4', 'debe escanear posiciones v4, no v3');
});

// ── attachLp: modo de fallo de la protección ───────────────────────────────

function makeServiceWithFailingProtection(repo) {
  return new LpOrchestratorService({
    lpOrchestratorRepository: repo,
    db: fakeDb,
    uniswapService: makeFakeUniswapService(basePool()),
    uniswapProtectionService: {
      async createProtectedPool() {
        throw new Error('margen insuficiente');
      },
    },
    logger: { warn: () => {}, info: () => {}, error: () => {} },
  });
}

test('attachLp lenient: la protección que falla no aborta el vínculo del LP', async () => {
  const repo = makeFakeRepo();
  const id = await bootstrapOrchestrator(repo, {
    activePositionIdentifier: null,
    activePoolAddress: null,
    phase: 'idle',
  });
  const service = makeServiceWithFailingProtection(repo);

  await service.attachLp({
    userId: 1,
    orchestratorId: id,
    finalizeResult: {
      txHashes: ['0xcreate'],
      positionChanges: { newPositionIdentifier: '999' },
      refreshedSnapshot: { identifier: '999', poolAddress: '0xpool2' },
    },
    protectionConfig: { enabled: true, accountId: 2, leverage: 3 },
    protectionFailureMode: 'lenient',
  });

  const orch = await repo.getById(1, id);
  assert.equal(orch.phase, 'lp_active');
  assert.equal(orch.activeProtectedPoolId, null);
});

test('attachLp strict: la protección que falla propaga y no deja el LP vinculado', async () => {
  const repo = makeFakeRepo();
  const id = await bootstrapOrchestrator(repo, {
    activePositionIdentifier: null,
    activePoolAddress: null,
    phase: 'idle',
  });
  const service = makeServiceWithFailingProtection(repo);

  await assert.rejects(
    () => service.attachLp({
      userId: 1,
      orchestratorId: id,
      finalizeResult: {
        txHashes: ['0xcreate'],
        positionChanges: { newPositionIdentifier: '999' },
        refreshedSnapshot: { identifier: '999', poolAddress: '0xpool2' },
      },
      protectionConfig: { enabled: true, accountId: 2, leverage: 3 },
      protectionFailureMode: 'strict',
    }),
    (err) => {
      assert.equal(err.code, 'PROTECTION_CREATION_FAILED');
      assert.match(err.message, /margen insuficiente/);
      return true;
    }
  );

  // Lo importante: el orquestador NO quedó marcado como activo con un LP
  // que cree protegido. La saga lo borrará, pero aunque no lo hiciera el
  // estado sigue siendo consistente.
  const orch = await repo.getById(1, id);
  assert.equal(orch.phase, 'idle');
  assert.equal(orch.activePositionIdentifier, null);
});

function makeAttachDeps(overrides = {}) {
  const repo = makeFakeRepo();
  const created = [];
  // Sin esto, `_recoverMissingProtection` cae al `protectedPoolRepository`
  // real (Task 5 fix round 1, Q-1) y toca pg de verdad en los tests.
  // `findReusableByIdentity -> null` = no hay protección reutilizable, el
  // camino por defecto de estos tests. `getById` cubre otras rutas del
  // servicio (killLp, accounting) que también usan `protectedPoolRepo` y
  // que de lo contrario revientan con un TypeError poco útil si un test
  // basado en `makeAttachDeps` las toca (fix round 2).
  const defaultProtectedPoolRepository = {
    async findReusableByIdentity() { return null; },
    async getById() { return null; },
  };
  const deps = {
    lpOrchestratorRepository: repo,
    db: fakeDb,
    logger: { info() {}, warn() {}, error() {} },
    uniswapProtectionService: {
      async createProtectedPool(args) {
        created.push(args);
        return { id: 77 };
      },
      async deactivateProtectedPool() { return null; },
    },
    protectedPoolRefreshService: { async refreshProtection() { return null; } },
    ...overrides,
    // Merge dedicado: un override parcial de `protectedPoolRepository`
    // (p.ej. solo `findReusableByIdentity`) no debe perder `getById`.
    protectedPoolRepository: {
      ...defaultProtectedPoolRepository,
      ...(overrides.protectedPoolRepository || {}),
    },
  };
  return { repo, created, deps };
}

async function seedOrchestrator(repo) {
  const id = await repo.create({
    userId: 3,
    name: 'test',
    network: 'arbitrum',
    version: 'v4',
    walletAddress: '0xabc',
    token0Symbol: 'WETH',
    token1Symbol: 'USDC',
    phase: 'idle',
    status: 'active',
    accounting: {
      totalGasUsd: 0,
      totalSlippageUsd: 0,
      totalFeesCollectedUsd: 0,
      totalNetPnlUsd: 0,
      lpCount: 0,
    },
    strategyState: {},
  });
  return id;
}

const goodSnapshot = {
  mode: 'lp_position',
  version: 'v4',
  identifier: '191720',
  poolAddress: '0xpool',
  rangeLowerPrice: 2000,
  rangeUpperPrice: 2400,
  priceCurrent: 2200,
  currentValueUsd: 99.5,
  owner: '0xabc',
  token0: { symbol: 'WETH' },
  token1: { symbol: 'USDC' },
};

test('attachLp recarga el snapshot cuando finalize no lo trajo', async () => {
  let loaderCalls = 0;
  const { repo, created, deps } = makeAttachDeps({
    loadWalletPoolSnapshot: async () => {
      loaderCalls += 1;
      return goodSnapshot;
    },
  });
  const service = new LpOrchestratorService(deps);
  const id = await seedOrchestrator(repo);

  await service.attachLp({
    userId: 3,
    orchestratorId: id,
    finalizeResult: { positionChanges: { newPositionIdentifier: '191720' } },
    protectionConfig: { enabled: true, accountId: 8, configuredNotionalUsd: 50 },
    protectionFailureMode: 'lenient',
  });

  assert.equal(loaderCalls, 1);
  assert.equal(created.length, 1);
  assert.equal(created[0].pool.mode, 'lp_position');
  const orch = await repo.getById(3, id);
  assert.equal(orch.activeProtectedPoolId, 77);
  assert.equal(orch.activePoolAddress, goodSnapshot.poolAddress);
  assert.deepEqual(orch.lastEvaluation.poolSnapshot, goodSnapshot);
});

test('attachLp aborta por defecto si la proteccion falla', async () => {
  const { repo, deps } = makeAttachDeps({
    loadWalletPoolSnapshot: async () => goodSnapshot,
    uniswapProtectionService: {
      async createProtectedPool() { throw new Error('margen insuficiente'); },
      async deactivateProtectedPool() { return null; },
    },
  });
  const service = new LpOrchestratorService(deps);
  const id = await seedOrchestrator(repo);

  await assert.rejects(
    () => service.attachLp({
      userId: 3,
      orchestratorId: id,
      finalizeResult: { positionChanges: { newPositionIdentifier: '191720' } },
      protectionConfig: { enabled: true, accountId: 8, configuredNotionalUsd: 50 },
    }),
    (err) => {
      assert.equal(err.code, 'PROTECTION_CREATION_FAILED');
      return true;
    }
  );

  const orch = await repo.getById(3, id);
  assert.equal(orch.activePositionIdentifier, undefined, 'no debe quedar LP adjunto');
});

test('adoptLp linkea el LP aunque la protección falle (adopción manual asume el riesgo)', async () => {
  const { repo, deps } = makeAttachDeps({
    loadWalletPoolSnapshot: async () => goodSnapshot,
    uniswapProtectionService: {
      async createProtectedPool() { throw new Error('margen insuficiente'); },
      async deactivateProtectedPool() { return null; },
    },
  });
  const service = new LpOrchestratorService(deps);
  const id = await seedOrchestrator(repo);
  // Evita cualquier lectura on-chain real: adoptLp verifica la posición
  // vía _inspectPositionOnChain antes de adjuntarla. Simulamos un NFT con
  // liquidez que sí pertenece a la wallet del orquestador.
  service._inspectPositionOnChain = async () => ({
    tokenId: '191720',
    owner: '0xabc',
    liquidity: 1n,
    tokensOwed0: 0n,
    tokensOwed1: 0n,
    hasTokensOwed: false,
    hasLiquidity: true,
  });

  await service.adoptLp(3, id, {
    positionIdentifier: '191720',
    protectionConfig: { enabled: true, accountId: 8, configuredNotionalUsd: 50 },
  });

  const orch = await repo.getById(3, id);
  assert.equal(orch.activePositionIdentifier, '191720', 'la adopción debe dejar el LP vinculado pese al fallo de protección');
  assert.equal(orch.activeProtectedPoolId, null);
});

test('attachLp nunca pasa un stub sin mode a createProtectedPool', async () => {
  const { repo, created, deps } = makeAttachDeps({
    loadWalletPoolSnapshot: async () => {
      const err = new Error('no aparece');
      err.code = 'SNAPSHOT_NOT_FOUND';
      throw err;
    },
  });
  const service = new LpOrchestratorService(deps);
  const id = await seedOrchestrator(repo);

  await service.attachLp({
    userId: 3,
    orchestratorId: id,
    finalizeResult: { positionChanges: { newPositionIdentifier: '191720' } },
    protectionConfig: { enabled: true, accountId: 8, configuredNotionalUsd: 50 },
    protectionFailureMode: 'lenient',
  });

  assert.equal(created.length, 0, 'no debe intentarse crear la proteccion sin snapshot');
  const orch = await repo.getById(3, id);
  assert.equal(orch.activeProtectedPoolId, null);
});

test('_evaluateOne reintenta la cobertura ausente y la vincula', async () => {
  const { repo, created, deps } = makeAttachDeps({
    loadWalletPoolSnapshot: async () => goodSnapshot,
    notifier: {
      async protectionMissing() {},
      async urgentOutOfRange() {}, async recommendRebalance() {},
      async recommendCollectFees() {}, async actionFinalized() {},
      async verificationFailed() {}, async lpKilled() {}, async positionMissing() {},
    },
  });
  const service = new LpOrchestratorService(deps);
  const id = await seedOrchestrator(repo);
  await repo.updateActiveLp(3, id, {
    activePositionIdentifier: '191720',
    activePoolAddress: '0xpool',
    activeProtectedPoolId: null,
    phase: 'lp_active',
  });
  const orch = await repo.getById(3, id);
  orch.protectionConfig = { enabled: true, accountId: 8, configuredNotionalUsd: 50 };

  const result = await service._recoverMissingProtection(orch);

  assert.equal(result.recovered, true);
  assert.equal(created.length, 1);
  const after = await repo.getById(3, id);
  assert.equal(after.activeProtectedPoolId, 77);
});

test('_recoverMissingProtection persiste el backoff cuando vuelve a fallar', async () => {
  const notified = [];
  const { repo, deps } = makeAttachDeps({
    loadWalletPoolSnapshot: async () => goodSnapshot,
    uniswapProtectionService: {
      async createProtectedPool() { throw new Error('margen insuficiente'); },
      async deactivateProtectedPool() { return null; },
    },
    notifier: {
      async protectionMissing(orch, info) { notified.push(info); },
      async urgentOutOfRange() {}, async recommendRebalance() {},
      async recommendCollectFees() {}, async actionFinalized() {},
      async verificationFailed() {}, async lpKilled() {}, async positionMissing() {},
    },
  });
  const service = new LpOrchestratorService(deps);
  const id = await seedOrchestrator(repo);
  await repo.updateActiveLp(3, id, {
    activePositionIdentifier: '191720',
    activePoolAddress: '0xpool',
    activeProtectedPoolId: null,
    phase: 'lp_active',
  });
  const orch = await repo.getById(3, id);
  orch.protectionConfig = { enabled: true, accountId: 8, configuredNotionalUsd: 50 };

  const result = await service._recoverMissingProtection(orch);

  assert.equal(result.recovered, false);
  assert.equal(notified.length, 1);
  assert.equal(notified[0].attempts, 1);
  const after = await repo.getById(3, id);
  assert.equal(after.strategyState.protectionRetry.attempts, 1);
  assert.ok(after.strategyState.protectionRetry.nextAttemptAt > Date.now());
});

// ──────────────── Fix round 1 (code review) ────────────────

test('_recoverMissingProtection respeta el backoff persistido y no reintenta antes de tiempo', async () => {
  const { repo, created, deps } = makeAttachDeps({
    loadWalletPoolSnapshot: async () => goodSnapshot,
  });
  const service = new LpOrchestratorService(deps);
  const id = await seedOrchestrator(repo);
  await repo.updateActiveLp(3, id, {
    activePositionIdentifier: '191720',
    activePoolAddress: '0xpool',
    activeProtectedPoolId: null,
    phase: 'lp_active',
  });
  await repo.updateStrategyState(3, id, {
    strategyState: { protectionRetry: { attempts: 1, nextAttemptAt: Date.now() + 60_000 } },
  });
  const orch = await repo.getById(3, id);
  orch.protectionConfig = { enabled: true, accountId: 8, configuredNotionalUsd: 50 };

  const result = await service._recoverMissingProtection(orch);

  assert.deepEqual(result, { recovered: false, skipped: 'backoff' });
  assert.equal(created.length, 0, 'no debe intentar crear nada mientras esta en backoff');
});

test('_evaluateOne: el backoff de protectionRetry sobrevive el resto del tick (CRITICAL fix round 1)', async () => {
  const repo = makeFakeRepo();
  const id = await bootstrapOrchestrator(repo, {
    protectionConfig: { enabled: true, accountId: 8, configuredNotionalUsd: 50 },
    activeProtectedPoolId: null,
  });
  const service = new LpOrchestratorService({
    lpOrchestratorRepository: repo,
    uniswapService: makeFakeUniswapService(basePool()),
    costEstimator: { estimateModifyRangeCost: async () => ({ totalCostUsd: 0 }), invalidate: () => {} },
    loadWalletPoolSnapshot: async () => ({
      identifier: '777', network: 'arbitrum', version: 'v3', owner: '0xabc',
    }),
    protectedPoolRepository: { async findReusableByIdentity() { return null; } },
    uniswapProtectionService: {
      async createProtectedPool() { throw new Error('margen insuficiente'); },
      async deactivateProtectedPool() { return null; },
    },
    notifier: makeFakeNotifier(),
    logger: { warn: () => {}, info: () => {}, error: () => {} },
    db: fakeDb,
  });

  const orch = await repo.getById(1, id);
  await service._evaluateOne(orch);

  // Antes del fix, la escritura del camino normal de `_evaluateOne` (mas
  // abajo en el mismo tick) sobrescribia `strategy_state_json` entero con
  // el `orch.strategyState` que _recoverMissingProtection nunca actualizo
  // en memoria, borrando el `protectionRetry` recien persistido.
  const after = await repo.getById(1, id);
  assert.ok(after.strategyState.protectionRetry, 'protectionRetry debe sobrevivir al resto del tick');
  assert.equal(after.strategyState.protectionRetry.attempts, 1);
});

test('attachLp resetea protectionRetry: un LP nuevo no hereda el backoff agotado del anterior (Q-3 fix round 1)', async () => {
  const repo = makeFakeRepo();
  const id = await bootstrapOrchestrator(repo, {
    strategyState: { protectionRetry: { attempts: 8, nextAttemptAt: 0, exhausted: true } },
    activePositionIdentifier: null,
    phase: 'idle',
  });
  const service = new LpOrchestratorService({
    lpOrchestratorRepository: repo,
    notifier: makeFakeNotifier(),
    logger: { warn: () => {}, info: () => {}, error: () => {} },
    db: fakeDb,
  });
  await service.attachLp({
    userId: 1,
    orchestratorId: id,
    finalizeResult: {
      txHashes: ['0xnew'],
      positionChanges: { newPositionIdentifier: '888' },
      refreshedSnapshot: { identifier: '888' },
    },
    protectionConfig: { enabled: false },
  });
  const orch = await repo.getById(1, id);
  assert.equal(orch.strategyState.protectionRetry, null, 'attachLp debe limpiar protectionRetry heredado');
});

test('_recoverMissingProtection reutiliza una proteccion ya activa en vez de crear una segunda (Q-1 fix round 1)', async () => {
  const notified = [];
  // OJO: no se sobreescribe `uniswapProtectionService` — se deja el
  // default de `makeAttachDeps`, que empuja a `created` y devuelve
  // `{ id: 77 }`. Así `created.length === 0` es una señal real (fix
  // round 2, minor): si el guard de reutilización se rompiera y el
  // código cayera a `createProtectedPool`, `created` dejaría de estar
  // vacío y `activeProtectedPoolId` terminaría en 77 en vez de 99.
  const { repo, created, deps } = makeAttachDeps({
    loadWalletPoolSnapshot: async () => goodSnapshot,
    protectedPoolRepository: {
      async findReusableByIdentity() {
        return { id: 99, status: 'active', protectionMode: 'delta_neutral', accountId: 8 };
      },
    },
    notifier: {
      async protectionMissing(orch, info) { notified.push(info); },
      async urgentOutOfRange() {}, async recommendRebalance() {},
      async recommendCollectFees() {}, async actionFinalized() {},
      async verificationFailed() {}, async lpKilled() {}, async positionMissing() {},
    },
  });
  const service = new LpOrchestratorService(deps);
  const id = await seedOrchestrator(repo);
  await repo.updateActiveLp(3, id, {
    activePositionIdentifier: '191720',
    activePoolAddress: '0xpool',
    activeProtectedPoolId: null,
    phase: 'lp_active',
  });
  const orch = await repo.getById(3, id);
  orch.protectionConfig = { enabled: true, accountId: 8, configuredNotionalUsd: 50 };

  const result = await service._recoverMissingProtection(orch);

  assert.equal(result.recovered, true);
  assert.equal(created.length, 0, 'no debe llamar a createProtectedPool si ya existe una activa');
  assert.equal(notified.length, 0);
  const after = await repo.getById(3, id);
  assert.equal(after.activeProtectedPoolId, 99);
});

test('_recoverMissingProtection: si la transaccion de vinculacion falla, el protectedPoolId creado viaja en el error (Q-1 fix round 1)', async () => {
  const { repo, deps } = makeAttachDeps({
    loadWalletPoolSnapshot: async () => goodSnapshot,
    db: {
      transaction: async () => { throw new Error('conexion perdida'); },
    },
  });
  const service = new LpOrchestratorService(deps);
  const id = await seedOrchestrator(repo);
  await repo.updateActiveLp(3, id, {
    activePositionIdentifier: '191720',
    activePoolAddress: '0xpool',
    activeProtectedPoolId: null,
    phase: 'lp_active',
  });
  const orch = await repo.getById(3, id);
  orch.protectionConfig = { enabled: true, accountId: 8, configuredNotionalUsd: 50 };

  await assert.rejects(
    () => service._recoverMissingProtection(orch),
    (err) => {
      assert.equal(err.protectedPoolId, 77, 'el id de la proteccion creada debe viajar en el error para no perderse');
      return true;
    }
  );
});

// ──────────────── Fix round 2 (code review) ────────────────

test('_recoverMissingProtection NO reutiliza una proteccion activa en otro protectionMode (fix round 2)', async () => {
  const notified = [];
  const { repo, created, deps } = makeAttachDeps({
    loadWalletPoolSnapshot: async () => goodSnapshot,
    protectedPoolRepository: {
      async findReusableByIdentity() {
        // Misma posicion, pero el usuario la protegio a mano en modo
        // `dynamic` (no delta-neutral) — no es el motor que el
        // orquestador pidio, aunque coincida en identidad de posicion.
        return { id: 55, status: 'active', protectionMode: 'dynamic', accountId: 8 };
      },
    },
    uniswapProtectionService: {
      // Al no reutilizar, debe caer aqui — igual que en produccion, donde
      // `createProtectedPool` rechazaria la posicion con este mismo error.
      async createProtectedPool(args) {
        created.push(args);
        throw new Error('Este pool ya tiene una proteccion activa');
      },
      async deactivateProtectedPool() { return null; },
    },
    notifier: {
      async protectionMissing(orch, info) { notified.push(info); },
      async urgentOutOfRange() {}, async recommendRebalance() {},
      async recommendCollectFees() {}, async actionFinalized() {},
      async verificationFailed() {}, async lpKilled() {}, async positionMissing() {},
    },
  });
  const service = new LpOrchestratorService(deps);
  const id = await seedOrchestrator(repo);
  await repo.updateActiveLp(3, id, {
    activePositionIdentifier: '191720',
    activePoolAddress: '0xpool',
    activeProtectedPoolId: null,
    phase: 'lp_active',
  });
  const orch = await repo.getById(3, id);
  orch.protectionConfig = { enabled: true, accountId: 8, configuredNotionalUsd: 50 };

  const result = await service._recoverMissingProtection(orch);

  assert.equal(result.recovered, false, 'no debe reportarse cubierto por una proteccion que no es delta-neutral');
  assert.equal(created.length, 1, 'debe intentar crear en vez de vincular silenciosamente la proteccion ajena');
  assert.equal(notified.length, 1, 'debe alertar en lugar de reportar una cobertura falsa');
  const after = await repo.getById(3, id);
  assert.equal(after.activeProtectedPoolId, null, 'no debe vincular una proteccion que no es la que se pidio');
});

test('_recoverMissingProtection NO reutiliza una proteccion delta-neutral activa en otra cuenta de Hyperliquid (fix round 2)', async () => {
  const notified = [];
  const { repo, created, deps } = makeAttachDeps({
    loadWalletPoolSnapshot: async () => goodSnapshot,
    protectedPoolRepository: {
      async findReusableByIdentity() {
        // Misma posicion, modo correcto, pero en OTRA cuenta de
        // Hyperliquid que la que el orquestador configuro.
        return { id: 55, status: 'active', protectionMode: 'delta_neutral', accountId: 3 };
      },
    },
    uniswapProtectionService: {
      async createProtectedPool(args) {
        created.push(args);
        throw new Error('Este pool ya tiene una proteccion activa');
      },
      async deactivateProtectedPool() { return null; },
    },
    notifier: {
      async protectionMissing(orch, info) { notified.push(info); },
      async urgentOutOfRange() {}, async recommendRebalance() {},
      async recommendCollectFees() {}, async actionFinalized() {},
      async verificationFailed() {}, async lpKilled() {}, async positionMissing() {},
    },
  });
  const service = new LpOrchestratorService(deps);
  const id = await seedOrchestrator(repo);
  await repo.updateActiveLp(3, id, {
    activePositionIdentifier: '191720',
    activePoolAddress: '0xpool',
    activeProtectedPoolId: null,
    phase: 'lp_active',
  });
  const orch = await repo.getById(3, id);
  orch.protectionConfig = { enabled: true, accountId: 8, configuredNotionalUsd: 50 };

  const result = await service._recoverMissingProtection(orch);

  assert.equal(result.recovered, false);
  assert.equal(created.length, 1, 'debe intentar crear en vez de vincular la proteccion de otra cuenta');
  assert.equal(notified.length, 1);
  const after = await repo.getById(3, id);
  assert.equal(after.activeProtectedPoolId, null);
});

test('attachLp con existingProtectedPoolId vincula esa cobertura sin crear otra', async () => {
  const repo = makeFakeRepo();
  const id = await bootstrapOrchestrator(repo, {
    activePositionIdentifier: null,
    activePoolAddress: null,
    phase: 'idle',
  });
  // Si intentara crear una protección, este servicio lanzaría.
  const service = makeServiceWithFailingProtection(repo);

  await service.attachLp({
    userId: 1,
    orchestratorId: id,
    finalizeResult: {
      txHashes: [],
      positionChanges: { newPositionIdentifier: '999' },
      refreshedSnapshot: { identifier: '999', poolAddress: '0xpool2' },
    },
    protectionConfig: { enabled: true, accountId: 2, leverage: 3 },
    existingProtectedPoolId: 31,
    protectionFailureMode: 'strict',
  });

  const orch = await repo.getById(1, id);
  assert.equal(orch.phase, 'lp_active');
  assert.equal(orch.activeProtectedPoolId, 31);
});

test('killLp NO declara cerrado un LP que el scan omitió pero sigue con liquidez on-chain', async () => {
  // Caso real (#57, v4 Arbitrum): Alchemy devolvía 429, el scan descartó el
  // NFT en silencio y la inspección v4 suponía liquidez 0 → "ya cerrado",
  // cobertura apagada y el LP vivo quedaba huérfano.
  const repo = makeFakeRepo();
  const id = await bootstrapOrchestrator(repo, { activeProtectedPoolId: 9 });
  const protectionService = makeFakeProtectionService();
  let prepared = null;
  const service = new LpOrchestratorService({
    lpOrchestratorRepository: repo,
    positionActionsService: {
      preparePositionAction: async (args) => { prepared = args; return { txPlan: [{}] }; },
    },
    uniswapService: makeFakeUniswapService(null),
    uniswapProtectionService: protectionService,
    notifier: makeFakeNotifier(),
    logger: { warn: () => {}, info: () => {}, error: () => {} },
    db: fakeDb,
  });
  const orchBefore = await repo.getById(1, id);
  service._inspectPositionOnChain = async (_o, tokenId) => ({
    tokenId: String(tokenId), owner: orchBefore.walletAddress,
    liquidity: 123n, tokensOwed0: 0n, tokensOwed1: 0n,
    hasTokensOwed: false, hasLiquidity: true,
  });

  const result = await service.killLp({ userId: 1, orchestratorId: id, mode: 'keep', archiveAfter: true });

  assert.equal(result.alreadyClosed, undefined);
  assert.equal(result.action, 'close-keep-assets');
  assert.equal(prepared.payload.positionIdentifier, orchBefore.activePositionIdentifier);
  assert.equal(protectionService.calls.length, 0, 'el hedge no se toca hasta cerrar de verdad');
  const orch = await repo.getById(1, id);
  assert.equal(orch.activePositionIdentifier, orchBefore.activePositionIdentifier);
  assert.notEqual(orch.status, 'archived');
});

test('killLp con archiveAfter sobre un LP ya cerrado archiva en la misma petición', async () => {
  const repo = makeFakeRepo();
  const id = await bootstrapOrchestrator(repo, { activeProtectedPoolId: 9 });
  const service = new LpOrchestratorService({
    lpOrchestratorRepository: repo,
    uniswapService: makeFakeUniswapService(null),
    uniswapProtectionService: makeFakeProtectionService(),
    notifier: makeFakeNotifier(),
    logger: { warn: () => {}, info: () => {}, error: () => {} },
    db: fakeDb,
  });
  service._inspectPositionOnChain = async () => null;

  const result = await service.killLp({ userId: 1, orchestratorId: id, mode: 'keep', archiveAfter: true });

  assert.equal(result.alreadyClosed, true);
  assert.equal(result.archived, true);
  assert.equal((await repo.getById(1, id)).status, 'archived');
});

// ─── «Cerrar y archivar en USD» (mode 'usdc' + archiveAfter) ────────────────

function makeUsdCloseService(repo, prepareCalls, uniswapService) {
  return new LpOrchestratorService({
    lpOrchestratorRepository: repo,
    positionActionsService: {
      preparePositionAction: async (args) => { prepareCalls.push(args); return { txPlan: [{}] }; },
    },
    uniswapService,
    uniswapProtectionService: makeFakeProtectionService(),
    notifier: makeFakeNotifier(),
    logger: { warn: () => {}, info: () => {}, error: () => {} },
    db: fakeDb,
  });
}

test('killLp mode usdc: convierte aunque el par no tenga estable', async () => {
  const repo = makeFakeRepo();
  const id = await bootstrapOrchestrator(repo);
  const prepareCalls = [];
  const service = makeUsdCloseService(repo, prepareCalls, makeFakeUniswapService(basePool()));
  service._hasStableInPair = () => false;
  const result = await service.killLp({ userId: 1, orchestratorId: id, mode: 'usdc', archiveAfter: true });
  assert.equal(result.action, 'close-to-usdc');
  assert.equal(prepareCalls[0].action, 'close-to-usdc');
  assert.notEqual((await repo.getById(1, id)).status, 'archived', 'no se archiva hasta cerrar');
});

test('killLp mode usdc con fondos por cobrar: los cobra y convierte, no se queda en collect-fees', async () => {
  const repo = makeFakeRepo();
  const id = await bootstrapOrchestrator(repo);
  const prepareCalls = [];
  const service = makeUsdCloseService(repo, prepareCalls, makeFakeUniswapService(null));
  service._reconcileActivePosition = async () => ({
    pool: null, reconciled: false, needsCollect: { tokenId: '888', tokensOwed0: '10', tokensOwed1: '20' },
  });
  const result = await service.killLp({ userId: 1, orchestratorId: id, mode: 'usdc', archiveAfter: true });
  assert.equal(result.action, 'close-to-usdc');
  assert.equal(prepareCalls[0].payload.positionIdentifier, '888');

  const kept = await service.killLp({ userId: 1, orchestratorId: id, mode: 'keep' });
  assert.equal(kept.action, 'collect-fees', 'los otros cierres no cambian');
});

const test = require('node:test');
const assert = require('node:assert/strict');

const { LpOrchestratorService } = require('../src/services/lp-orchestrator.service');
const accounting = require('../src/services/lp-orchestrator/accounting');
const { makeSegmentFakeRepo } = require('./support/segment-fake-repo');

/**
 * Redespliegue v3 en dos fases visto desde el orquestador. Entre la fase 1
 * (retiro + swap) y la fase 2 (mint) el LP no existe y los fondos están en la
 * wallet: el orquestador no debe tomarlo por un LP perdido, la cobertura debe
 * enterarse, y si la persona no vuelve el redespliegue se cierra.
 */

const fakeDb = { transaction: async (fn) => fn(undefined) };
const silentLogger = { warn: () => {}, info: () => {}, error: () => {} };
const MIN = 60_000;

function lp(identifier, overrides = {}) {
  return {
    identifier,
    network: 'arbitrum',
    version: 'v3',
    poolAddress: '0xpool',
    token0: { symbol: 'WETH', address: '0x1', decimals: 18 },
    token1: { symbol: 'USDC', address: '0x2', decimals: 6 },
    tickLower: -198480,
    tickUpper: -197580,
    liquidity: '1000000000000000',
    rangeLowerPrice: 2401.9,
    rangeUpperPrice: 2628.1,
    priceCurrent: 2515,
    currentValueUsd: 1000,
    unclaimedFeesUsd: 0,
    ...overrides,
  };
}

function makeFakeRepo() {
  const orchestrators = new Map();
  const log = [];
  return {
    log,
    orchestrators,
    async create(record) {
      const id = orchestrators.size + 1;
      orchestrators.set(id, { ...record, id });
      return id;
    },
    async getById(userId, id) {
      const o = orchestrators.get(id);
      return o && o.userId === userId ? JSON.parse(JSON.stringify(o)) : null;
    },
    async listForUser(userId) {
      return [...orchestrators.values()]
        .filter((o) => o.userId === userId && o.status !== 'archived')
        .map((o) => JSON.parse(JSON.stringify(o)));
    },
    async listActiveForLoop() {
      return [...orchestrators.values()].filter((o) => o.status === 'active').map((o) => JSON.parse(JSON.stringify(o)));
    },
    async updatePhase(userId, id, patch) {
      const o = orchestrators.get(id);
      Object.assign(o, {
        phase: patch.phase ?? o.phase,
        lastError: patch.lastError !== undefined ? patch.lastError : o.lastError,
      });
      return id;
    },
    async updateActiveLp(userId, id, patch) {
      const o = orchestrators.get(id);
      Object.assign(o, {
        activePositionIdentifier: patch.activePositionIdentifier,
        activePoolAddress: patch.activePoolAddress,
        activeProtectedPoolId: patch.activeProtectedPoolId,
        phase: patch.phase ?? o.phase,
      });
      return id;
    },
    async updateActiveSegment(userId, id, segmentId) {
      orchestrators.get(id).activeSegmentId = segmentId;
      return id;
    },
    async updateStrategyState(userId, id, patch) {
      const o = orchestrators.get(id);
      if (patch.strategyState !== undefined) o.strategyState = patch.strategyState;
      if (patch.lastEvaluation !== undefined) o.lastEvaluation = patch.lastEvaluation;
      if (patch.lastEvaluationAt !== undefined) o.lastEvaluationAt = patch.lastEvaluationAt;
      if (patch.lastDecision !== undefined) o.lastDecision = patch.lastDecision;
      return id;
    },
    async updateAccounting(userId, id, acc) {
      orchestrators.get(id).accounting = acc;
      return id;
    },
    async clearUrgentAlert() { return null; },
    async markUrgentAlertSent() { return null; },
    async appendActionLog(entry) {
      log.push(entry);
      return log.length;
    },
    async findFinalizedByTxHash() { return null; },
    async findLastNotification() { return null; },
  };
}

function makeNotifier() {
  const calls = [];
  const record = (kind) => async (...args) => { calls.push({ kind, args }); };
  return {
    calls,
    urgentOutOfRange: record('urgentOutOfRange'),
    recommendRebalance: record('recommendRebalance'),
    recommendCollectFees: record('recommendCollectFees'),
    actionFinalized: record('actionFinalized'),
    verificationFailed: record('verificationFailed'),
    lpKilled: record('lpKilled'),
    positionMissing: record('positionMissing'),
    redeployReminder: record('redeployReminder'),
    protectionMissing: record('protectionMissing'),
    redeployPending: record('redeployPending'),
    redeployAbandoned: record('redeployAbandoned'),
  };
}

function makeHedge() {
  const calls = [];
  return {
    calls,
    async markRedeploying(protectedPoolId, payload) { calls.push({ kind: 'mark', protectedPoolId, payload }); },
    async clearRedeploying(protectedPoolId, payload) { calls.push({ kind: 'clear', protectedPoolId, payload }); },
  };
}

function redeployRow(overrides = {}) {
  return {
    id: 5,
    userId: 1,
    action: 'modify-range',
    network: 'arbitrum',
    version: 'v3',
    // Distinto en mayúsculas al de la fila del orquestador: la dirección se
    // compara sin distinguirlas.
    walletAddress: '0xABC',
    positionIdentifier: '777',
    tickLower: -198000,
    tickUpper: -197000,
    slippageBps: 50,
    withdrawTxHashes: ['0xw1'],
    released: { amount0Raw: '400000000000000000', amount1Raw: '1000000000' },
    phase: 'redeploying',
    abandonReason: null,
    newPositionIdentifier: null,
    createdAt: Date.now() - 40 * MIN,
    updatedAt: Date.now() - 40 * MIN,
    finishedAt: null,
    ...overrides,
  };
}

async function setup({ live = null, liveError = null, withProtection = true, abandonExpired } = {}) {
  const pools = { 777: lp('777') };
  const repo = makeFakeRepo();
  const segRepo = makeSegmentFakeRepo();
  const notifier = makeNotifier();
  const hedge = makeHedge();
  const deactivated = [];
  const liveLookups = [];
  const expiredCalls = [];
  const protection = { id: 42, userId: 1, status: 'active', protectionMode: 'delta_neutral', strategyState: {} };
  const id = await repo.create({
    userId: 1,
    name: 'RD',
    network: 'arbitrum',
    version: 'v3',
    walletAddress: '0xabc',
    token0Address: '0x1',
    token1Address: '0x2',
    token0Symbol: 'WETH',
    token1Symbol: 'USDC',
    activePositionIdentifier: null,
    activeProtectedPoolId: null,
    activeSegmentId: null,
    phase: 'idle',
    status: 'active',
    protectionConfig: withProtection ? { enabled: true, policyVersion: 'range_exit_v1' } : { enabled: false },
    strategyConfig: { rangeWidthPct: 5, edgeMarginPct: 40 },
    accounting: { ...accounting.DEFAULT_ACCOUNTING },
    strategyState: {},
    lastEvaluation: null,
  });

  const service = new LpOrchestratorService({
    lpOrchestratorRepository: repo,
    segmentRepository: segRepo,
    rebalanceRepository: { listByProtectedPoolId: async () => [] },
    protectedPoolRepository: { getById: async () => JSON.parse(JSON.stringify(protection)) },
    protectedPoolRefreshService: { refreshProtection: async (_u, pid) => ({ id: pid, status: 'active' }) },
    protectedPoolDeltaNeutralService: { evaluateProtection: async () => {} },
    uniswapProtectionService: {
      deactivateProtectedPool: async (userId, pid) => { deactivated.push({ userId, pid }); return { status: 'inactive' }; },
    },
    uniswapService: {
      inspectPositionByIdentifier: async ({ positionIdentifier }) => (pools[positionIdentifier] ? { ...pools[positionIdentifier] } : null),
      scanPoolsCreatedByWallet: async () => ({ pools: Object.values(pools) }),
    },
    positionActionsService: { computeRealizedGasUsd: async () => 0 },
    costEstimator: { estimateModifyRangeCost: async () => ({ totalCostUsd: 0 }), invalidate: () => {} },
    notifier,
    logger: silentLogger,
    db: fakeDb,
    redeployRepository: {
      async findLiveForPosition(query) {
        liveLookups.push(query);
        if (liveError) throw liveError;
        return live;
      },
    },
    redeployService: {
      async sweepIdle() {
        expiredCalls.push(Date.now());
        if (abandonExpired) return abandonExpired();
        return [];
      },
    },
    redeployHedgeAdapter: hedge,
  });

  await service.attachLp({
    userId: 1,
    orchestratorId: id,
    finalizeResult: {
      txHashes: ['0xmint-777'],
      positionChanges: { newPositionIdentifier: '777' },
      refreshedSnapshot: pools[777],
    },
    protectionConfig: withProtection ? { enabled: true } : { enabled: false },
    existingProtectedPoolId: withProtection ? 42 : null,
  });

  // Fase 1 firmada y minada: el tramo pasa a closing y el LP viejo queda vacío.
  const startPhase1 = async () => {
    await service.markActionStarted({ userId: 1, orchestratorId: id, action: 'modify-range' });
    pools[777] = lp('777', { liquidity: '0' });
  };

  const orch = () => repo.orchestrators.get(id);
  const ordered = () => [...segRepo.segments].sort((a, b) => a.seq - b.seq);
  return {
    service, repo, segRepo, id, orch, ordered, notifier, hedge, deactivated, liveLookups, expiredCalls, startPhase1,
  };
}

test('con un redespliegue vivo, el LP vacío no cuenta como perdido ni pasado el plazo de closing', async () => {
  const ctx = await setup({ live: redeployRow() });
  await ctx.startPhase1();
  ctx.segRepo.segments[0].closingStartedAt = Date.now() - 31 * MIN;

  for (let i = 0; i < 4; i++) {
    const res = await ctx.service.evaluateOne(1, ctx.id);
    assert.deepEqual(res, { skipped: 'redeploying', redeployId: 5 });
  }
  // Solo cuenta el redespliegue de la misma cuenta: otra no puede hacer que este orquestador espere.
  assert.deepEqual(ctx.liveLookups[0], { userId: 1, network: 'arbitrum', walletAddress: '0xabc', positionIdentifier: '777' });
  assert.notEqual(ctx.orch().phase, 'failed');
  assert.equal(ctx.orch().activePositionIdentifier, '777');
  assert.equal(ctx.repo.log.filter((e) => e.reason === 'position_not_found').length, 0);
  assert.equal(ctx.notifier.calls.filter((c) => c.kind === 'positionMissing').length, 0);
});

test('sin redespliegue vivo, pasado el plazo de closing vuelve el camino position_not_found', async () => {
  // Sin cobertura: con ella, la ausencia pasa antes por su reconciliación.
  const ctx = await setup({ live: null, withProtection: false });
  await ctx.startPhase1();
  ctx.segRepo.segments[0].closingStartedAt = Date.now() - 31 * MIN;

  for (let i = 0; i < 3; i++) await ctx.service.evaluateOne(1, ctx.id);
  assert.equal(ctx.orch().phase, 'failed');
  assert.equal(ctx.orch().lastError, 'position_not_found');
});

test('si la consulta del redespliegue falla, la evaluación sigue el camino de siempre', async () => {
  const ctx = await setup({ liveError: new Error('db caída'), withProtection: false });
  await ctx.startPhase1();

  const res = await ctx.service.evaluateOne(1, ctx.id);
  assert.deepEqual(res, { skipped: 'segment_closing' });
});

test('withdrawn: avisa a la persona y marca la cobertura como redesplegando', async () => {
  const ctx = await setup();
  await ctx.startPhase1();
  const row = redeployRow();

  const out = await ctx.service.handleRedeployEvent({ type: 'withdrawn', redeploy: row });
  assert.deepEqual(out, { orchestratorIds: [ctx.id] });

  assert.deepEqual(ctx.hedge.calls, [{
    kind: 'mark',
    protectedPoolId: 42,
    payload: { operationId: 5, released: row.released, since: row.createdAt },
  }]);
  assert.equal(ctx.notifier.calls.filter((c) => c.kind === 'redeployPending').length, 1);
  const logEntry = ctx.repo.log.find((e) => e.reason === 'redeploy_withdrawn');
  assert.ok(logEntry);
  assert.equal(logEntry.payload.redeployId, 5);
  // El LP sigue apuntado: la fase 2 lo reemplaza.
  assert.equal(ctx.orch().activePositionIdentifier, '777');
  assert.equal(ctx.orch().activeProtectedPoolId, 42);
  assert.equal(ctx.deactivated.length, 0);
});

test('abandoned: cierra el tramo, apaga la cobertura, pasa a idle y lo avisa', async () => {
  const ctx = await setup();
  await ctx.startPhase1();
  const row = redeployRow({ phase: 'abandoned', abandonReason: 'timeout', finishedAt: Date.now() });

  const out = await ctx.service.handleRedeployEvent({ type: 'abandoned', redeploy: row });
  assert.deepEqual(out, { orchestratorIds: [ctx.id] });

  assert.deepEqual(ctx.deactivated, [{ userId: 1, pid: 42 }]);
  const segs = ctx.ordered();
  assert.equal(segs.length, 1);
  assert.equal(segs[0].status, 'closed');
  assert.equal(segs[0].closeReason, 'redeploy_abandoned');
  assert.equal(ctx.orch().phase, 'idle');
  assert.equal(ctx.orch().activePositionIdentifier, null);
  assert.equal(ctx.orch().activeProtectedPoolId, null);
  const logEntry = ctx.repo.log.find((e) => e.reason === 'redeploy_abandoned');
  assert.ok(logEntry);
  assert.equal(logEntry.payload.abandonReason, 'timeout');
  assert.equal(ctx.notifier.calls.filter((c) => c.kind === 'redeployAbandoned').length, 1);
  assert.deepEqual(ctx.hedge.calls, [{
    kind: 'clear', protectedPoolId: 42, payload: { operationId: 5, outcome: 'abandoned' },
  }]);
});

test('abandoned sin cobertura vinculada: no toca protecciones y deja el orquestador en idle', async () => {
  const ctx = await setup({ withProtection: false });
  await ctx.startPhase1();

  await ctx.service.handleRedeployEvent({ type: 'abandoned', redeploy: redeployRow({ phase: 'abandoned', abandonReason: 'user' }) });
  assert.equal(ctx.deactivated.length, 0);
  assert.equal(ctx.hedge.calls.length, 0);
  assert.equal(ctx.orch().phase, 'idle');
});

test('done: libera la marca de la cobertura y no toca el orquestador', async () => {
  const ctx = await setup();
  await ctx.startPhase1();

  await ctx.service.handleRedeployEvent({
    type: 'done', redeploy: redeployRow({ phase: 'done', newPositionIdentifier: '888' }),
  });
  assert.deepEqual(ctx.hedge.calls, [{
    kind: 'clear', protectedPoolId: 42, payload: { operationId: 5, outcome: 'redeployed' },
  }]);
  assert.equal(ctx.orch().activePositionIdentifier, '777');
  assert.equal(ctx.deactivated.length, 0);
  assert.ok(ctx.repo.log.find((e) => e.reason === 'redeploy_done'));
});

test('un redespliegue de otra posición, red o persona no toca el orquestador', async () => {
  const ctx = await setup();
  await ctx.startPhase1();
  for (const other of [
    redeployRow({ positionIdentifier: '999' }),
    redeployRow({ network: 'base' }),
    redeployRow({ userId: 2 }),
    redeployRow({ walletAddress: '0xdef' }),
  ]) {
    const out = await ctx.service.handleRedeployEvent({ type: 'abandoned', redeploy: other });
    assert.deepEqual(out, { orchestratorIds: [] });
  }
  assert.equal(ctx.deactivated.length, 0);
  assert.equal(ctx.hedge.calls.length, 0);
  assert.equal(ctx.orch().activePositionIdentifier, '777');
});

test('evaluateAll recorre los redespliegues sin actividad y un fallo ahí no frena la evaluación', async () => {
  const ctx = await setup({ abandonExpired: async () => { throw new Error('db caída'); } });
  const res = await ctx.service.evaluateAll();
  assert.equal(ctx.expiredCalls.length, 1);
  assert.equal(res.evaluated, 1);
});

test('el servicio por defecto escucha los eventos del servicio de redespliegue por defecto', () => {
  const lpOrchestratorService = require('../src/services/lp-orchestrator.service');
  assert.equal(typeof lpOrchestratorService.handleRedeployEvent, 'function');
  assert.equal(lpOrchestratorService.redeployEventsAttached, true);
});

test('los avisos dicen sin rodeos que los fondos están en la wallet sin LP', async () => {
  const LpOrchestratorNotifier = require('../src/services/lp-orchestrator/notifier');
  const sent = [];
  const notifier = new LpOrchestratorNotifier({
    logger: silentLogger,
    telegramRegistry: { getOrCreate: async () => ({ enabled: true, send: async (text) => { sent.push(text); } }) },
  });
  const orch = { id: 3, userId: 1, name: 'RD', token0Symbol: 'WETH', token1Symbol: 'USDC', network: 'arbitrum', version: 'v3', activeProtectedPoolId: 9 };

  await notifier.redeployPending(orch, redeployRow());
  assert.match(sent[0], /#3 · RD/);
  assert.match(sent[0], /LP #777 están en tu wallet, sin posición/);
  assert.match(sent[0], /Continuá el redespliegue/);
  // Dónde seguir y qué pasa con la cobertura: sin plazo, el hedge sigue
  // abierto (decisión de la persona) hasta que continúe o deje los fondos.
  assert.match(sent[0], /Pools de Uniswap/);
  assert.doesNotMatch(sent[0], /24 h|se cierra el hedge|se da por abandonado/);
  assert.match(sent[0], /el hedge sigue abierto/);
  assert.match(sent[0], /paga funding y no se reajusta/);

  await notifier.redeployAbandoned(orch, redeployRow({ phase: 'abandoned', abandonReason: 'timeout' }));
  assert.match(sent[1], /Nadie lo retomó a tiempo/);
  assert.match(sent[1], /siguen en tu wallet/);
  assert.match(sent[1], /cobertura quedó apagada/);

  await notifier.redeployAbandoned(orch, redeployRow({ phase: 'abandoned', abandonReason: 'user' }));
  assert.match(sent[2], /Elegiste dejar los fondos en la wallet/);

  // Sin protección ligada no hay hedge del que hablar.
  await notifier.redeployPending({ ...orch, activeProtectedPoolId: null }, redeployRow());
  assert.doesNotMatch(sent[sent.length - 1], /hedge|24 h/);

  // Recordatorio a las 24 h sin actividad.
  await notifier.redeployReminder(orch, redeployRow());
  const reminder = sent[sent.length - 1];
  assert.match(reminder, /LP #777/);
  assert.match(reminder, /retirado/);
  assert.match(reminder, /fondos están en tu wallet/);
  assert.match(reminder, /hedge sigue abierto: paga funding y no se reajusta/);
  assert.match(reminder, /Pools de Uniswap/);
  assert.match(reminder, /continuar|Continuá/i);
  assert.match(reminder, /dejar los fondos en la wallet|dejá los fondos en la wallet/i);
  await notifier.redeployReminder({ ...orch, activeProtectedPoolId: null }, redeployRow());
  assert.doesNotMatch(sent[sent.length - 1], /hedge/);
});

test('reminder: avisa por Telegram y lo registra, sin tocar cobertura, tramo ni orquestador', async () => {
  const ctx = await setup();
  await ctx.startPhase1();
  const before = JSON.parse(JSON.stringify(ctx.orch()));
  const segmentsBefore = ctx.ordered().map((seg) => ({ id: seg.id, status: seg.status }));

  const out = await ctx.service.handleRedeployEvent({ type: 'reminder', redeploy: redeployRow() });
  assert.deepEqual(out, { orchestratorIds: [ctx.id] });
  assert.equal(ctx.notifier.calls.filter((c) => c.kind === 'redeployReminder').length, 1);
  assert.ok(ctx.repo.log.find((e) => e.reason === 'redeploy_reminder'));
  assert.equal(ctx.deactivated.length, 0);
  assert.equal(ctx.hedge.calls.length, 0);
  assert.equal(ctx.orch().phase, before.phase);
  assert.equal(ctx.orch().activeProtectedPoolId, 42);
  assert.deepEqual(ctx.ordered().map((seg) => ({ id: seg.id, status: seg.status })), segmentsBefore);
});

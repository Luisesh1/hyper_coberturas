const test = require('node:test');
const assert = require('node:assert/strict');

const walletPurpose = require('../src/services/wallet-purpose/wallet-purpose.service');
const walletPurposesRepository = require('../src/repositories/wallet-purposes.repository');
const {
  ProtectedPoolDeltaNeutralService,
  computeVolatilityStats,
  deriveBandSettings,
} = require('../src/services/protected-pool-delta-neutral.service');
const {
  buildCooldown,
  isCooldownActive,
  MAX_ADAPTIVE_REBALANCE_INTERVAL_SEC,
} = require('../src/services/protected-pool-delta-neutral.helpers');
const {
  parseArgs,
} = require('../src/scripts/debug-delta-neutral-position-gap');

function buildDeltaNeutralProtection(overrides = {}) {
  return {
    id: 55,
    userId: 1,
    accountId: 8,
    status: 'active',
    protectionMode: 'delta_neutral',
    inferredAsset: 'ETH',
    network: 'arbitrum',
    version: 'v3',
    positionIdentifier: '123',
    walletAddress: '0x00000000000000000000000000000000000000AA',
    poolAddress: '0x00000000000000000000000000000000000000BB',
    leverage: 7,
    rangeLowerPrice: 2000,
    rangeUpperPrice: 3000,
    priceCurrent: 2500,
    snapshotStatus: 'ready',
    snapshotFreshAt: Date.now(),
    poolSnapshot: {
      mode: 'lp_position',
      version: 'v3',
      network: 'arbitrum',
      identifier: '123',
      positionIdentifier: '123',
      owner: '0x00000000000000000000000000000000000000AA',
      creator: '0x00000000000000000000000000000000000000AA',
      poolAddress: '0x00000000000000000000000000000000000000BB',
      token0Address: '0x00000000000000000000000000000000000000CC',
      token1Address: '0x00000000000000000000000000000000000000DD',
      token0: { symbol: 'WETH', address: '0x00000000000000000000000000000000000000CC', decimals: 18 },
      token1: { symbol: 'USDC', address: '0x00000000000000000000000000000000000000DD', decimals: 6 },
      tickLower: 74000,
      tickUpper: 79000,
      liquidity: '2000000000000',
      rangeLowerPrice: 2000,
      rangeUpperPrice: 3000,
      priceCurrent: 2500,
      currentValueUsd: 2500,
      inRange: true,
      unclaimedFees0: 0.01,
      unclaimedFees1: 12,
      snapshotFreshAt: Date.now(),
    },
    strategyState: null,
    ...overrides,
  };
}

function makeHybridTestDeps() {
  return {
    hyperliquidStreamService: {
      trackProtection: () => {},
      start: () => {},
      stop: () => {},
      getMidPrice: async () => null,
      getBbo: async () => null,
      getActiveAssetCtx: async () => null,
      getClearinghouseState: async () => null,
      getDiagnostics: () => ({ enabled: false }),
    },
    rpcBudgetManager: {
      canSpend: () => ({ allowed: true, snapshot: null }),
      getSnapshot: () => null,
      record: () => {},
    },
  };
}

test('computeVolatilityStats devuelve RV de 4h y 24h', () => {
  const candles = Array.from({ length: 24 }, (_, index) => ({
    close: 100 + (index * 2),
  }));

  const stats = computeVolatilityStats(candles);

  assert.equal(Number.isFinite(stats.rv4hPct), true);
  assert.equal(Number.isFinite(stats.rv24hPct), true);
  assert.ok(stats.rv24hPct >= 0);
});

test('deriveBandSettings usa max(rv4h, rv24h) y estrecha la banda cerca del borde', () => {
  const settings = deriveBandSettings({
    bandMode: 'adaptive',
    rangeLowerPrice: 2400,
    rangeUpperPrice: 2600,
  }, {
    rv4hPct: 85,
    rv24hPct: 35,
  }, {
    normalizedGamma: 0.25,
  }, 2505);

  assert.equal(settings.rv4hPct, 85);
  assert.equal(settings.rv24hPct, 35);
  assert.equal(settings.baseBandPct, 1);
  assert.equal(settings.intervalSec, 1800);
  assert.equal(settings.effectiveBandPct, 0.5);
});

test('deriveBandSettings: el intervalo adaptativo nunca supera el techo de 30 min', () => {
  // El preset conservative pedia 12h. Como el temporizador gatea tambien el
  // brazo de drift, ese intervalo era el techo de obsolescencia del hedge.
  const calmo = deriveBandSettings(
    { bandMode: 'adaptive', rangeLowerPrice: 2000, rangeUpperPrice: 3000 },
    { rv4hPct: 10, rv24hPct: 12 }, // preset conservative: 5% / 43200s
    { normalizedGamma: 0.1 },
    2500,
  );
  assert.equal(calmo.baseBandPct, 5, 'la banda de precio sigue siendo la del preset');
  assert.equal(calmo.intervalSec, MAX_ADAPTIVE_REBALANCE_INTERVAL_SEC);
  assert.equal(calmo.intervalSec, 1800);
});

test('deriveBandSettings: factores de endurecimiento aceleran la cadencia (config-gated)', () => {
  const args = [
    { bandMode: 'adaptive', rangeLowerPrice: 2000, rangeUpperPrice: 3000 },
    { rv4hPct: 50, rv24hPct: 50 }, // preset balanced: 3% / 21600s
    { normalizedGamma: 0.1 },
    2500, // lejos del borde → sin tightening por proximidad
  ];
  const base = deriveBandSettings(...args);
  assert.equal(base.baseBandPct, 3);
  assert.equal(base.intervalSec, 1800, 'el preset (21600s) queda por encima del techo');

  // La banda se sigue endureciendo; el intervalo ya estaba en el techo.
  const tight = deriveBandSettings(...args, { intervalTightenFactor: 0.5, bandTightenFactor: 0.5 });
  assert.equal(tight.baseBandPct, 1.5);
  assert.equal(tight.intervalSec, 1800);

  // El factor sigue mordiendo cuando pide MENOS que el techo: 21600*0.05 = 1080.
  const muyTight = deriveBandSettings(...args, { intervalTightenFactor: 0.05 });
  assert.equal(muyTight.intervalSec, 1080);

  // Default (sin opts) → mismo techo.
  const def = deriveBandSettings(...args, {});
  assert.equal(def.baseBandPct, 3);
  assert.equal(def.intervalSec, 1800);
});

test('deriveBandSettings: el endurecimiento NO afecta el modo fixed', () => {
  const fixed = deriveBandSettings(
    { bandMode: 'fixed', baseRebalancePriceMovePct: 4, rebalanceIntervalSec: 7200, rangeLowerPrice: 2000, rangeUpperPrice: 3000 },
    { rv4hPct: 50, rv24hPct: 50 },
    { normalizedGamma: 0.1 },
    2500,
    { intervalTightenFactor: 0.25, bandTightenFactor: 0.25 },
  );
  assert.equal(fixed.baseBandPct, 4);
  assert.equal(fixed.intervalSec, 7200);
});

test('auto top-up usa un cap diario fijo basado en el notional inicial', async () => {
  let marginUpdates = 0;
  const service = new ProtectedPoolDeltaNeutralService();

  const blocked = await service._maybeTopUpMargin({
    protection: {
      inferredAsset: 'ETH',
      configuredHedgeNotionalUsd: 1_000,
      initialConfiguredHedgeNotionalUsd: 1_000,
    },
    hl: {
      getAssetMeta: async () => ({ index: 0 }),
      updateIsolatedMargin: async () => {
        marginUpdates += 1;
      },
    },
    currentPrice: 3_000,
    actualQty: 1,
    strategyState: {
      topUpCount24h: 2,
      topUpUsd24h: 240,
      topUpWindowStartedAt: Date.now(),
    },
  });

  assert.equal(blocked.allowed, false);
  assert.equal(blocked.success, false);
  assert.match(blocked.reason, /cap diario/i);
  assert.equal(marginUpdates, 0);
});

test('runTwap registra slices completados cuando queda parcial', async () => {
  const service = new ProtectedPoolDeltaNeutralService();
  let closeCalls = 0;

  const result = await service._runTwap({
    protection: {
      id: 77,
      inferredAsset: 'ETH',
      leverage: 5,
    },
    tradingService: {
      closePosition: async ({ size }) => {
        closeCalls += 1;
        if (closeCalls === 1) {
          return { closePrice: 2500 + size };
        }
        throw new Error('slice failed');
      },
    },
    hl: {},
    currentPrice: 2500,
    driftQty: -0.5,
  });

  assert.equal(result.partial, true);
  assert.equal(result.twapSlicesPlanned, 5);
  assert.equal(result.twapSlicesCompleted, 1);
  assert.ok(result.executedQty > 0);
});

test('_ensureIsolatedMarginBuffer fondea margen incluso al abrir desde posicion cero', async () => {
  const service = new ProtectedPoolDeltaNeutralService();
  let leverageUpdates = 0;
  let marginUpdates = 0;

  await service._ensureIsolatedMarginBuffer({
    inferredAsset: 'ETH',
    leverage: 5,
    id: 12,
  }, {
    getAssetMeta: async () => ({ index: 0 }),
    updateLeverage: async () => {
      leverageUpdates += 1;
    },
    updateIsolatedMargin: async () => {
      marginUpdates += 1;
    },
  }, 2500, 0.1, 0);

  assert.equal(leverageUpdates, 1);
  assert.equal(marginUpdates, 1);
});

test('evaluateProtection con decision hold nunca persiste rebalance_pending', async () => {
  const updates = [];
  const decisions = [];
  const protection = buildDeltaNeutralProtection();
  const repo = {
    getById: async () => protection,
    updateStrategyState: async (_userId, _id, payload) => {
      updates.push(payload);
      protection.strategyState = payload.strategyState;
      protection.lastDecision = payload.lastDecision;
      protection.lastDecisionReason = payload.lastDecisionReason;
      protection.nextEligibleAttemptAt = payload.nextEligibleAttemptAt;
      protection.cooldownReason = payload.cooldownReason;
    },
  };
  const service = new ProtectedPoolDeltaNeutralService({
    protectedPoolRepository: repo,
    protectionDecisionLogRepository: {
      create: async (payload) => decisions.push(payload),
    },
    hlRegistry: {
      getOrCreate: async () => ({
        // Target ~$25; este short deja un drift de ~$5, bajo el minimo de $11.
        getPosition: async () => ({
          coin: 'ETH',
          szi: '-0.008',
          leverage: { type: 'isolated', value: 7 },
        }),
        getClearinghouseState: async () => ({ withdrawable: '1000' }),
        getCandleSnapshot: async () => [],
      }),
    },
    getTradingService: async () => ({}),
    marketService: {
      getAssetContexts: async () => [],
    },
    logger: {
      warn: () => {},
      error: () => {},
    },
    ...makeHybridTestDeps(),
  });
  service._fetchSpot = async () => ({ priceCurrent: 2500 });

  const result = await service.evaluateProtection(protection);

  assert.ok(['healthy', 'tracking'].includes(result.status));
  assert.notEqual(result.status, 'rebalance_pending');
  assert.equal(result.lastDecision, 'hold');
  assert.equal(updates.at(-1).strategyState.status, result.status);
  assert.equal(decisions.at(-1).finalStrategyStatus, result.status);
});

test('_buildPreflight permite ejecutar con drift entre 11 y 25 USD', async () => {
  const service = new ProtectedPoolDeltaNeutralService();

  const preflight = await service._buildPreflight({
    protection: {
      leverage: 7,
      snapshotStatus: 'ready',
      minOrderNotionalUsd: null,
    },
    hl: {
      getClearinghouseState: async () => ({ withdrawable: '1000' }),
    },
    strategyState: {
      status: 'tracking',
      nextEligibleAttemptAt: null,
      cooldownReason: null,
    },
    currentPrice: 2500,
    tracking: {
      trackingErrorQty: 0.0048,
      trackingErrorUsd: 12,
    },
    bands: {
      estimatedCostUsd: 0.01,
    },
    decision: 'rebalance_full',
  });

  assert.equal(preflight.ok, true);
  assert.equal(preflight.status, 'rebalance_pending');
});

test('_buildPreflight sigue bloqueando drift por debajo de 11 USD', async () => {
  const service = new ProtectedPoolDeltaNeutralService();

  const preflight = await service._buildPreflight({
    protection: {
      leverage: 7,
      snapshotStatus: 'ready',
      minOrderNotionalUsd: null,
    },
    hl: {
      getClearinghouseState: async () => ({ withdrawable: '1000' }),
    },
    strategyState: {
      status: 'tracking',
      nextEligibleAttemptAt: null,
      cooldownReason: null,
    },
    currentPrice: 2500,
    tracking: {
      trackingErrorQty: 0.004,
      trackingErrorUsd: 10,
    },
    bands: {
      estimatedCostUsd: 0.01,
    },
    decision: 'rebalance_full',
  });

  assert.equal(preflight.ok, false);
  assert.equal(preflight.reason, 'below_min_order_notional');
});

test('_buildPreflight aplica floor de exchange aunque minOrderNotionalUsd sea menor a 10', async () => {
  const service = new ProtectedPoolDeltaNeutralService();

  const preflight = await service._buildPreflight({
    protection: {
      leverage: 7,
      snapshotStatus: 'ready',
      minOrderNotionalUsd: 5,
    },
    hl: {
      getClearinghouseState: async () => ({ withdrawable: '1000' }),
    },
    strategyState: {
      status: 'tracking',
      nextEligibleAttemptAt: null,
      cooldownReason: null,
    },
    currentPrice: 2500,
    tracking: {
      trackingErrorQty: 0.003,
      trackingErrorUsd: 7.5,
    },
    bands: {
      estimatedCostUsd: 0.01,
    },
    decision: 'rebalance_full',
  });

  assert.equal(preflight.ok, false);
  assert.equal(preflight.reason, 'below_min_order_notional');
});

test('_buildPreflight refresca withdrawable por HTTP si el estado cacheado llega en cero', async () => {
  const service = new ProtectedPoolDeltaNeutralService({
    logger: {
      info: () => {},
      warn: () => {},
      error: () => {},
    },
  });

  const preflight = await service._buildPreflight({
    protection: {
      leverage: 7,
      snapshotStatus: 'ready',
      minOrderNotionalUsd: null,
    },
    hl: {
      getClearinghouseState: async () => ({ withdrawable: '1000' }),
    },
    strategyState: {
      status: 'tracking',
      nextEligibleAttemptAt: null,
      cooldownReason: null,
    },
    accountState: {
      withdrawable: '0',
    },
    currentPrice: 2500,
    tracking: {
      trackingErrorQty: 0.0048,
      trackingErrorUsd: 12,
    },
    bands: {
      estimatedCostUsd: 0.01,
    },
    decision: 'rebalance_full',
  });

  assert.equal(preflight.ok, true);
  assert.equal(preflight.withdrawable, 1000);
});

test('_reconcileHedgeFills consulta fills usando la cuenta HL y no la wallet del LP', async () => {
  const service = new ProtectedPoolDeltaNeutralService({
    logger: {
      warn: () => {},
      error: () => {},
    },
  });

  const protection = buildDeltaNeutralProtection({
    walletAddress: '0x00000000000000000000000000000000000000AA',
    createdAt: 1_000,
  });

  let receivedAddress = 'unset';
  const hl = {
    address: '0x00000000000000000000000000000000000000FF',
    getUserFills: async (address) => {
      receivedAddress = address;
      return [{
        time: 2_000,
        coin: 'ETH',
        closedPnl: '1.25',
        fee: '0.07',
      }];
    },
  };

  const result = await service._reconcileHedgeFills(protection, hl, 0);

  assert.equal(receivedAddress, undefined);
  assert.equal(result.realizedDelta, 1.25);
  assert.equal(result.feeDelta, 0.07);
  assert.equal(result.lastFillTime, 2_000);
  assert.equal(result.fillsCount, 1);
});

test('isCooldownActive ignora strategyState heredado cuando protection ya define nextEligibleAttemptAt nulo', () => {
  const active = isCooldownActive(
    { nextEligibleAttemptAt: null },
    { nextEligibleAttemptAt: Date.now() + 60_000 },
  );

  assert.equal(active, false);
});

test('_buildPreflight usa cooldownReason persistido y no hereda uno obsoleto del strategyState', async () => {
  const service = new ProtectedPoolDeltaNeutralService();

  const preflight = await service._buildPreflight({
    protection: {
      leverage: 7,
      snapshotStatus: 'ready',
      nextEligibleAttemptAt: Date.now() + 60_000,
      cooldownReason: null,
    },
    hl: {
      getClearinghouseState: async () => ({ withdrawable: '1000' }),
    },
    strategyState: {
      status: 'tracking',
      nextEligibleAttemptAt: Date.now() + 120_000,
      cooldownReason: 'stale_margin_reason',
    },
    currentPrice: 2500,
    tracking: {
      trackingErrorQty: 0.0048,
      trackingErrorUsd: 12,
    },
    bands: {
      estimatedCostUsd: 0.01,
    },
    decision: 'rebalance_full',
  });

  assert.equal(preflight.ok, false);
  assert.equal(preflight.reason, 'cooldown_active');
  assert.equal(preflight.executionSkippedBecause, 'cooldown_active');
});

test('buildCooldown trata "insufficient margin" como cooldown de margen', () => {
  const cooldown = buildCooldown(new Error('Insufficient margin available for order'), {
    status: 'tracking',
  });

  assert.equal(cooldown.status, 'margin_pending');
  assert.match(String(cooldown.cooldownReason), /insufficient margin/i);
  assert.equal(Number.isFinite(cooldown.nextEligibleAttemptAt), true);
});

test('buildCooldown trata "minimum value" como cooldown de notional bajo', () => {
  const cooldown = buildCooldown(
    new Error('Order must have minimum value of $10. asset=1'),
    { status: 'tracking' },
  );

  assert.equal(cooldown.status, 'tracking');
  assert.equal(cooldown.cooldownReason, 'below_exchange_minimum_notional');
  assert.ok(cooldown.nextEligibleAttemptAt <= Date.now() + 30_000);
  assert.ok(cooldown.nextEligibleAttemptAt > Date.now());
});

test('script de debug parsea argumentos de replay', () => {
  const parsed = parseArgs([
    '--protectionId', '19',
    '--ticks', '8',
    '--simulate-missing-position-every', '2',
    '--dry-run',
  ]);

  assert.equal(parsed.protectionId, 19);
  assert.equal(parsed.ticks, 8);
  assert.equal(parsed.simulateMissingPositionEvery, 2);
  assert.equal(parsed.dryRun, true);
});

test('evaluateProtection entra en reconciling ante una sola lectura faltante con evidencia reciente', async () => {
  const decisions = [];
  let tradingCalls = 0;
  const protection = buildDeltaNeutralProtection({
    hedgeSize: 0.042,
    hedgeNotionalUsd: 105,
    strategyState: {
      status: 'tracking',
      lastActualQty: 0.042,
      lastExecutionOutcome: 'success',
      lastExecutionAttemptAt: Date.now() - 5_000,
      lastReconciledFillsAt: Date.now() - 30_000,
      positionMissingConsecutiveCount: 0,
    },
  });
  const repo = {
    getById: async () => protection,
    updateStrategyState: async (_userId, _id, payload) => {
      protection.strategyState = payload.strategyState;
      protection.hedgeSize = payload.hedgeSize ?? protection.hedgeSize;
      protection.hedgeNotionalUsd = payload.hedgeNotionalUsd ?? protection.hedgeNotionalUsd;
    },
  };
  const service = new ProtectedPoolDeltaNeutralService({
    protectedPoolRepository: repo,
    protectionDecisionLogRepository: {
      create: async (payload) => decisions.push(payload),
    },
    hlRegistry: {
      getOrCreate: async () => ({
        getPosition: async () => null,
        getClearinghouseState: async () => ({ withdrawable: '1000' }),
        getCandleSnapshot: async () => [],
        getUserFills: async () => [],
      }),
    },
    getTradingService: async () => ({
      openPosition: async () => {
        tradingCalls += 1;
      },
      closePosition: async () => {
        tradingCalls += 1;
      },
    }),
    marketService: {
      getAssetContexts: async () => [],
    },
    logger: {
      info: () => {},
      warn: () => {},
      error: () => {},
    },
    ...makeHybridTestDeps(),
  });
  service._fetchSpot = async () => ({ priceCurrent: 2500 });

  const result = await service.evaluateProtection(protection);

  assert.equal(result.status, 'reconciling');
  assert.equal(result.lastDecisionReason, 'position_unconfirmed');
  assert.equal(result.positionMissingConsecutiveCount, 1);
  assert.equal(result.lastPositionReadSource, 'missing_unconfirmed_after_retry');
  assert.equal(result.lastActualQty, 0.042);
  assert.equal(result.truthPending, true);
  assert.equal(decisions.at(-1).executionSkippedBecause, 'position_unconfirmed');
  assert.equal(tradingCalls, 0);
});

test('evaluateProtection confirma ausencia tras lecturas faltantes consecutivas y puede caer en insufficient_margin real', async () => {
  const decisions = [];
  const protection = buildDeltaNeutralProtection({
    hedgeSize: 0.042,
    hedgeNotionalUsd: 105,
    strategyState: {
      status: 'tracking',
      lastActualQty: 0.042,
      lastExecutionOutcome: 'success',
      lastExecutionAttemptAt: Date.now() - 5_000,
      lastReconciledFillsAt: Date.now() - 30_000,
      positionMissingConsecutiveCount: 1,
      positionMissingSince: Date.now() - 30_000,
    },
  });
  const repo = {
    getById: async () => protection,
    updateStrategyState: async (_userId, _id, payload) => {
      protection.strategyState = payload.strategyState;
      protection.hedgeSize = payload.hedgeSize ?? protection.hedgeSize;
      protection.hedgeNotionalUsd = payload.hedgeNotionalUsd ?? protection.hedgeNotionalUsd;
      protection.cooldownReason = payload.cooldownReason ?? protection.cooldownReason;
      protection.nextEligibleAttemptAt = payload.nextEligibleAttemptAt ?? protection.nextEligibleAttemptAt;
    },
  };
  const service = new ProtectedPoolDeltaNeutralService({
    protectedPoolRepository: repo,
    protectionDecisionLogRepository: {
      create: async (payload) => decisions.push(payload),
    },
    hlRegistry: {
      getOrCreate: async () => ({
        getPosition: async () => null,
        getClearinghouseState: async () => ({ withdrawable: '0' }),
        getCandleSnapshot: async () => [],
        getUserFills: async () => [],
      }),
    },
    getTradingService: async () => ({}),
    marketService: {
      getAssetContexts: async () => [],
    },
    logger: {
      info: () => {},
      warn: () => {},
      error: () => {},
    },
    ...makeHybridTestDeps(),
  });
  service._fetchSpot = async () => ({ priceCurrent: 2500 });

  const result = await service.evaluateProtection(protection);

  assert.notEqual(result.status, 'reconciling');
  assert.equal(result.positionMissingConsecutiveCount, 2);
  assert.equal(result.lastPositionReadSource, 'missing_confirmed_after_retry');
  assert.equal(decisions.at(-1).executionSkippedBecause, 'insufficient_margin');
});

test('_notifyBlock deduplica cooldown_active inmediato tras insufficient_margin', async () => {
  const sent = [];
  const service = new ProtectedPoolDeltaNeutralService({
    telegramRegistry: {
      getOrCreate: async () => ({
        enabled: true,
        notifyDeltaNeutralBlock: async (payload) => sent.push(payload),
      }),
    },
    logger: {
      info: () => {},
      warn: () => {},
      error: () => {},
    },
  });

  await service._notifyBlock(buildDeltaNeutralProtection(), {
    blockType: 'insufficient_margin',
    reason: 'insufficient_margin',
  });
  await service._notifyBlock(buildDeltaNeutralProtection(), {
    blockType: 'cooldown_active',
    reason: 'insufficient_margin',
  });

  assert.equal(sent.length, 1);
  assert.equal(sent[0].blockType, 'insufficient_margin');
});

test('evaluateProtection deja risk_paused cuando la distancia a liquidacion es demasiado baja', async () => {
  const decisions = [];
  let openCalls = 0;
  let closeCalls = 0;
  const protection = buildDeltaNeutralProtection({
    strategyState: {
      status: 'healthy',
    },
  });
  const repo = {
    getById: async () => protection,
    updateStrategyState: async (_userId, _id, payload) => {
      protection.strategyState = payload.strategyState;
    },
  };
  const service = new ProtectedPoolDeltaNeutralService({
    protectedPoolRepository: repo,
    protectionDecisionLogRepository: {
      create: async (payload) => decisions.push(payload),
    },
    hlRegistry: {
      getOrCreate: async () => ({
        getPosition: async () => ({
          asset: 'ETH',
          szi: '-0.001',
          liquidationPx: 2650,
          leverage: { type: 'isolated', value: 7 },
          unrealizedPnl: 0,
        }),
        getClearinghouseState: async () => ({ withdrawable: '1000' }),
        getCandleSnapshot: async () => [],
      }),
    },
    getTradingService: async () => ({
      openPosition: async () => {
        openCalls += 1;
        return { fillPrice: 2500 };
      },
      closePosition: async () => {
        closeCalls += 1;
        return { closePrice: 2500 };
      },
    }),
    marketService: {
      getAssetContexts: async () => [],
    },
    logger: {
      warn: () => {},
      error: () => {},
    },
    ...makeHybridTestDeps(),
  });
  service._fetchSpot = async () => ({ priceCurrent: 2500 });

  const result = await service.evaluateProtection(protection);

  assert.equal(result.status, 'risk_paused');
  assert.match(result.lastError, /distancia a liquidacion/i);
  assert.equal(result.lastDecision, 'hold');
  assert.equal(decisions.at(-1).finalStrategyStatus, 'risk_paused');
  assert.equal(decisions.at(-1).riskGateTriggered, true);
  assert.equal(openCalls, 0);
  assert.equal(closeCalls, 0);
});

test('evaluateProtection degrada a spot_stale si falla spot y el snapshot esta viejo', async () => {
  const now = Date.now();
  const decisions = [];
  const protection = buildDeltaNeutralProtection({
    snapshotFreshAt: now - (5 * 60_000),
    poolSnapshot: {
      ...buildDeltaNeutralProtection().poolSnapshot,
      snapshotFreshAt: now - (5 * 60_000),
      priceCurrent: 2500,
    },
  });
  const repo = {
    getById: async () => protection,
    updateStrategyState: async (_userId, _id, payload) => {
      protection.strategyState = payload.strategyState;
      protection.snapshotFreshAt = payload.snapshotFreshAt || protection.snapshotFreshAt;
    },
  };
  const service = new ProtectedPoolDeltaNeutralService({
    protectedPoolRepository: repo,
    protectionDecisionLogRepository: {
      create: async (payload) => decisions.push(payload),
    },
    uniswapService: {
      scanPoolsCreatedByWallet: async () => ({ pools: [] }),
    },
    hlRegistry: {
      getOrCreate: async () => ({
        getPosition: async () => null,
        getClearinghouseState: async () => ({ withdrawable: '1000' }),
        getCandleSnapshot: async () => [],
      }),
    },
    getTradingService: async () => ({}),
    marketService: {
      getAssetContexts: async () => [],
    },
    logger: {
      warn: () => {},
      error: () => {},
    },
    ...makeHybridTestDeps(),
  });
  service._fetchSpot = async () => null;

  const result = await service.evaluateProtection(protection);

  assert.equal(result, null);
  assert.equal(protection.strategyState.status, 'spot_stale');
  assert.match(protection.strategyState.lastError, /precio actual del pool/i);
  assert.equal(decisions.at(-1).finalStrategyStatus, 'spot_stale');
});

test('evaluateProtection serializa dos evaluaciones concurrentes de la misma protección', async () => {
  let evaluations = 0;
  let unblock;
  const gate = new Promise((resolve) => { unblock = resolve; });
  const service = new ProtectedPoolDeltaNeutralService();
  service._withProtectionEvaluationLock = async () => {
    evaluations += 1;
    await gate;
    return { status: 'healthy' };
  };

  const first = service.evaluateProtection({ id: 55 });
  const second = service.evaluateProtection({ id: 55 });
  await Promise.resolve();
  assert.equal(evaluations, 1);
  unblock();

  const [a, b] = await Promise.all([first, second]);
  assert.deepEqual(a, { status: 'healthy' });
  assert.deepEqual(b, { status: 'healthy' });
  assert.equal(evaluations, 1);
});

test('el lock distribuido omite la evaluación cuando otro proceso posee la protección', async () => {
  let unlockedCalls = 0;
  let releases = 0;
  const service = new ProtectedPoolDeltaNeutralService({
    db: {
      pool: {
        connect: async () => ({
          query: async () => ({ rows: [{ acquired: false }] }),
          release: () => { releases += 1; },
        }),
      },
    },
    useDistributedLocks: true,
    logger: { info() {}, warn() {}, error() {} },
  });
  service._evaluateProtectionUnlocked = async () => {
    unlockedCalls += 1;
  };

  const result = await service.evaluateProtection({ id: 55, userId: 1 });

  assert.equal(result, null);
  assert.equal(unlockedCalls, 0);
  assert.equal(releases, 1);
});

test('_runSingleAdjustment reutiliza el mismo cloid para el mismo executionId', async () => {
  const cloids = [];
  const service = new ProtectedPoolDeltaNeutralService();
  service._ensureIsolatedMarginBuffer = async () => {};
  const args = {
    protection: { id: 55, inferredAsset: 'ETH', leverage: 7 },
    tradingService: {
      openPosition: async (input) => {
        cloids.push(input.cloid);
        return { fillPrice: 2500, filledQty: input.size };
      },
    },
    hl: {},
    currentPrice: 2500,
    driftQty: 0.01,
    executionId: 'execution-abc',
  };

  await service._runSingleAdjustment(args);
  await service._runSingleAdjustment(args);

  assert.equal(cloids.length, 2);
  assert.equal(cloids[0], cloids[1]);
  assert.match(cloids[0], /^0x[0-9a-f]{32}$/);
});

test('_executeRebalance relee la posición y no duplica un hedge ya abierto', async () => {
  let orders = 0;
  const service = new ProtectedPoolDeltaNeutralService({
    logger: { info() {}, warn() {}, error() {} },
  });

  const result = await service._executeRebalance({
    protection: { id: 55, userId: 1, inferredAsset: 'ETH' },
    tradingService: {
      openPosition: async () => { orders += 1; },
      closePosition: async () => { orders += 1; },
    },
    hl: { getPosition: async () => ({ szi: '-0.02' }) },
    actualQty: 0,
    currentPrice: 2500,
    metrics: { targetQty: 0.02, deltaQty: 0.02, gamma: 0 },
    band: {},
    strategyState: { status: 'tracking' },
    reason: 'test',
  });

  assert.equal(result.status, 'tracking');
  assert.equal(orders, 0);
});

test('_executeRebalance se bloquea si pierde una posición existente antes de ordenar', async () => {
  let reads = 0;
  let orders = 0;
  const service = new ProtectedPoolDeltaNeutralService({
    logger: { info() {}, warn() {}, error() {} },
  });

  await assert.rejects(
    () => service._executeRebalance({
      protection: { id: 55, userId: 1, inferredAsset: 'ETH' },
      tradingService: {
        openPosition: async () => { orders += 1; },
        closePosition: async () => { orders += 1; },
      },
      hl: {
        getPosition: async () => {
          reads += 1;
          return null;
        },
      },
      actualQty: 0.02,
      currentPrice: 2500,
      metrics: { targetQty: 0.04, deltaQty: 0.04, gamma: 0 },
      band: {},
      strategyState: { status: 'tracking' },
      reason: 'test',
    }),
    (err) => err.code === 'POSITION_RECONCILIATION_REQUIRED'
  );

  assert.equal(reads, 2);
  assert.equal(orders, 0);
});

// ── Cierre forzado a mano ────────────────────────────────────────────────────

/** `purpose`: uso de la wallet, o un Error si no se puede leer. */
async function forceClose(t, { status, purpose }) {
  const address = `0x${'a'.repeat(40)}`;
  const { get } = walletPurposesRepository;
  t.after(() => { walletPurposesRepository.get = get; walletPurpose.forgetAll(); });
  walletPurpose.forgetAll();
  walletPurposesRepository.get = async () => {
    if (purpose instanceof Error) throw purpose;
    return purpose;
  };
  const closes = [];
  let szi = '-0.5';
  const service = new ProtectedPoolDeltaNeutralService({
    protectedPoolRepository: { updateStrategyState: async () => {}, deactivate: async () => {}, requestDeactivation: async () => null, getById: async () => null },
    hlRegistry: { getOrCreate: async () => ({ address, getPosition: async () => ({ szi }), getUserFills: async () => [] }) },
    getTradingService: async () => ({ closePosition: async (args) => { closes.push(args); szi = '0'; return { closePrice: 2500 }; } }),
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  });
  const result = await service.forceCloseHedge(buildDeltaNeutralProtection({ status })).catch((err) => err);
  return { result, closes };
}

test('forceCloseHedge no toca una wallet que ahora es de bots si la protección está inactiva', async (t) => {
  const { result, closes } = await forceClose(t, { status: 'inactive', purpose: 'bots' });
  assert.equal(result.status, 400);
  assert.match(result.message, /bots/);
  assert.deepEqual(closes, []);
});

for (const [name, options] of [
  ['una protección activa, diga lo que diga el uso', { status: 'active', purpose: 'bots' }],
  ['una inactiva si no se puede leer el uso', { status: 'inactive', purpose: new Error('base caída') }],
  ['una inactiva con la wallet de coberturas', { status: 'inactive', purpose: 'hedge' }],
]) {
  test(`forceCloseHedge cierra siempre ${name}`, async (t) => {
    const { closes } = await forceClose(t, options);
    assert.equal(closes.length, 1);
  });
}

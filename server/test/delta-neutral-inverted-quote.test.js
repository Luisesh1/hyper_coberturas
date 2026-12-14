const test = require('node:test');
const assert = require('node:assert/strict');

const { tickToPrice } = require('../src/services/uniswap/pool-math');
const { executionMethods } = require('../src/services/protected-pool-delta-neutral/execution');
const {
  computeInitialTerminalQty,
  evaluateTerminalRange,
} = require('../src/services/protected-pool-delta-neutral/terminal-range');
const { buildProtection, buildService } = require('./support/delta-neutral-harness');

const POOL_PRICE = 0.042661206032294535;
const HEDGE_PRICE = 1 / POOL_PRICE;
const LOWER = tickToPrice(244260, 6, 18);
const UPPER = tickToPrice(245340, 6, 18);

function buildInvertedProtection() {
  const base = buildProtection();
  const snapshot = {
    ...base.poolSnapshot,
    version: 'v4',
    poolId: `0x${'1'.repeat(64)}`,
    token0: { ...base.poolSnapshot.token0, symbol: 'USDC', decimals: 6 },
    token1: { ...base.poolSnapshot.token1, symbol: 'VVV', decimals: 18 },
    tickLower: 244260,
    tickUpper: 245340,
    liquidity: '1141635385441608',
    currentValueUsd: 294.31,
    unclaimedFees0: 0,
    unclaimedFees1: 0,
    rangeLowerPrice: LOWER,
    rangeUpperPrice: UPPER,
    priceCurrent: POOL_PRICE,
  };
  return buildProtection({
    version: 'v4',
    inferredAsset: 'VVV',
    policyVersion: 'range_exit_v1',
    rangeLowerPrice: LOWER,
    rangeUpperPrice: UPPER,
    priceCurrent: POOL_PRICE,
    poolSnapshot: snapshot,
    strategyState: { executionIntent: 'live' },
  });
}

for (const source of ['hl_ws_mid', 'snapshot', 'pool_spot']) {
  test(`USDC/VVV usa USD para evaluar la orden con precio de ${source}`, async () => {
    const protection = buildInvertedProtection();
    const service = buildService(protection, { actualQty: 0 });
    if (source === 'pool_spot') {
      protection.snapshotFreshAt = Date.now() - 180_000;
      protection.poolSnapshot.snapshotFreshAt = protection.snapshotFreshAt;
    }
    service._fetchSpot = async () => ({ priceCurrent: POOL_PRICE });
    const marketContext = source === 'hl_ws_mid' ? { hlPrice: HEDGE_PRICE, source } : null;
    const pricing = await service._resolvePricingContext(protection, protection, marketContext);
    assert.equal(pricing.spotSource, source);
    assert.equal(pricing.currentPrice, POOL_PRICE);
    assert.equal(pricing.twin.volatilePriceUsd, HEDGE_PRICE);

    let execution;
    service._executeRebalance = async (input) => { execution = input; return input.strategyState; };
    await service.evaluateProtection(protection, { marketContext });

    assert.equal(execution?.currentPrice, POOL_PRICE);
    assert.equal(execution?.hedgePriceUsd, HEDGE_PRICE);
    assert.ok(execution.metrics.targetQty > 6 && execution.metrics.targetQty < 6.1);

    // Si la orden anterior no se llenó, la política aún puede reintentar el mismo objetivo.
    execution = null;
    await service.evaluateProtection(protection, { marketContext });
    assert.ok(execution?.metrics.targetQty > 6);
  });
}

test('terminal valora ambos extremos del rango inverso en USD', () => {
  const { poolSnapshot } = buildInvertedProtection();
  const expectedQty = computeInitialTerminalQty(poolSnapshot, { volatilePriceUsd: HEDGE_PRICE });
  const result = evaluateTerminalRange({
    snapshot: poolSnapshot,
    metrics: {},
    actualQty: 0,
    currentPrice: POOL_PRICE,
    markPrice: HEDGE_PRICE,
    rangeLowerPrice: LOWER,
    rangeUpperPrice: UPPER,
  });

  assert.ok(expectedQty > 5 && expectedQty < 8);
  assert.equal(result.decision.decision, 'rebalance');
  assert.equal(result.executionMetrics.targetQty, expectedQty);
  assert.equal(result.executionTracking.trackingErrorUsd, expectedQty * HEDGE_PRICE);
});

test('la ejecución usa USD para el mínimo y conserva el precio del pool en el estado', async () => {
  const protection = buildInvertedProtection();
  const writes = [];
  let order;
  let observedQty = 0;
  let fillInput;
  const service = {
    ...executionMethods,
    repo: { updateStrategyState: async (_userId, _id, patch) => writes.push(patch) },
    deltaLogRepo: { create: async () => {} },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    _reconcileHedgeFills: async () => ({ realizedDelta: 0, feeDelta: 0 }),
    _invalidateUserFillsCache: () => {},
    _persistDecision: async () => {},
    _notifyBlock: async () => {},
    _ensureIsolatedMarginBuffer: async (_protection, _hl, price) => { fillInput = price; },
  };
  await service._executeRebalance({
    protection: { ...protection, executionMode: 'ioc' },
    tradingService: {
      openPosition: async (input) => {
        order = input;
        observedQty = input.size;
        return { fillPrice: HEDGE_PRICE, filledQty: input.size };
      },
    },
    hl: { getPosition: async () => observedQty ? { szi: -observedQty } : null },
    actualQty: 0,
    currentPrice: POOL_PRICE,
    hedgePriceUsd: HEDGE_PRICE,
    metrics: { targetQty: 6, deltaQty: 6 },
    band: {},
    strategyState: {},
    reason: 'initial_full_hedge',
  });

  assert.equal(order?.size, 6);
  assert.equal(fillInput, HEDGE_PRICE);
  const updated = writes.at(-1);
  assert.equal(updated.priceCurrent, POOL_PRICE);
  assert.equal(updated.strategyState.lastSnapshotPrice, POOL_PRICE);
  assert.equal(updated.hedgeNotionalUsd, 6 * HEDGE_PRICE);
  assert.equal(updated.strategyState.slippageUsd, 0);
});

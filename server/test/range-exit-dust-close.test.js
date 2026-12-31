const test = require('node:test');
const assert = require('node:assert/strict');

const {
  CROSS_CONFIRM_MS, DUST_TARGET_FRACTION, rangeKey, decideRangeExitV1,
} = require('../src/services/range-exit-policy.service');
const { executionMethods } = require('../src/services/protected-pool-delta-neutral/execution');
const { buildProtection, buildService } = require('./support/delta-neutral-harness');

/**
 * Polvo fuera del rango: con el LP todo en estable, un delta de centavos dejaba
 * un short mayor que el atascado bajo el minimo de orden; con cero exacto si se
 * cerraba. Se prueba en las dos orientaciones porque el lado "todo estable" es
 * el borde superior en WETH/USDC y el inferior en USDC/VVV.
 */
const MIN = 11;
const POOLS = [
  {
    name: 'WETH/USDC', usd: 1646, side: 'above',
    range: { rangeLowerPrice: 1294.713026, rangeUpperPrice: 1587.687999 },
    price: (usd) => usd, insideUsd: 1450,
  },
  {
    name: 'USDC/VVV', usd: 36.5855, side: 'below', // #82: VVV caro = precio del pool bajo
    range: { rangeLowerPrice: 0.040509, rangeUpperPrice: 0.045128 },
    price: (usd) => 1 / usd, insideUsd: 23.5,
  },
];

for (const pool of POOLS) {
  const key = rangeKey(pool.range.rangeLowerPrice, pool.range.rangeUpperPrice);
  const qty = (usdNotional) => usdNotional / pool.usd;
  const decide = ({ deltaQty, actualQty, zone = pool.side, usd = pool.usd, state = {}, now = 1 }) => decideRangeExitV1({
    ...pool.range, deltaQty, actualQty, currentPrice: pool.price(usd), hedgePriceUsd: usd, minOrderNotionalUsd: MIN, now,
    state: { rangeKey: key, zone, committedTargetQty: deltaQty, committedRule: 'delta', ...state },
  });

  test(`${pool.name}: objetivo exactamente cero cierra el residuo sub-minimo`, () => {
    const d = decide({ deltaQty: 0, actualQty: qty(7) });
    assert.equal(d.decision, 'rebalance');
    assert.equal(d.targetQty, 0);
  });

  test(`${pool.name}: objetivo de centavos cierra igual, una sola vez`, () => {
    const deltaQty = qty(0.01);
    const d = decide({ deltaQty, actualQty: qty(7) });
    assert.equal(d.decision, 'rebalance');
    assert.equal(d.gate, 'commit_incomplete');
    assert.equal(d.targetQty, 0, 'cero de verdad: es lo que habilita el cierre total sub-minimo');
    assert.equal(d.adjustQty, -qty(7));

    const after = decide({ deltaQty, actualQty: 0, state: d.nextState });
    assert.equal(after.decision, 'hold');
    assert.equal(after.gate, 'outside_range_hold', 'ni reabre el polvo ni reintenta');
  });

  test(`${pool.name}: el umbral se mide en USD y contra el minimo de orden`, () => {
    const limit = DUST_TARGET_FRACTION * MIN;
    assert.equal(decide({ deltaQty: qty(limit * 0.99), actualQty: qty(8) }).targetQty, 0);
    const above = decide({ deltaQty: qty(limit * 1.01), actualQty: qty(8) });
    assert.equal(above.decision, 'hold');
    assert.equal(above.gate, 'commit_below_min_notional');
  });

  test(`${pool.name}: exposicion economica no nula conserva su cobertura`, () => {
    // Las comisiones sin cobrar en el volatil son delta real aunque el LP este
    // todo en estable: $6.95 cubiertos con un short de $7.32.
    const d = decide({ deltaQty: qty(6.95), actualQty: qty(7.32) });
    assert.equal(d.decision, 'hold');
    assert.equal(d.gate, 'commit_below_min_notional');
    assert.equal(d.targetQty, qty(7.32));
  });

  test(`${pool.name}: si cerrar no mejora el descuadre no se toca`, () => {
    const d = decide({ deltaQty: qty(1), actualQty: qty(1.9) });
    assert.equal(d.decision, 'hold');
  });

  test(`${pool.name}: dentro del rango un delta de centavos no cierra nada`, () => {
    const d = decide({ deltaQty: qty(0.01), actualQty: qty(7), zone: 'inside', usd: pool.insideUsd });
    assert.equal(d.decision, 'hold');
    assert.equal(d.gate, 'commit_below_min_notional');
  });

  test(`${pool.name}: sobre el minimo sigue yendo a su objetivo cuando no es polvo`, () => {
    const d = decide({ deltaQty: qty(5), actualQty: qty(40) });
    assert.equal(d.decision, 'rebalance');
    assert.equal(d.targetQty, qty(5));
  });

  test(`${pool.name}: la salida sigue exigiendo su confirmacion aunque quede polvo`, () => {
    const args = { deltaQty: qty(0.01), actualQty: qty(200), zone: 'inside', state: { committedTargetQty: qty(200) } };
    const first = decide(args);
    assert.equal(first.gate, 'cross_confirming');
    const d = decide({ ...args, state: first.nextState, now: 1 + CROSS_CONFIRM_MS });
    assert.equal(d.gate, 'range_exit');
    assert.equal(d.targetQty, 0);
  });
}

test('sin precio en USD valido no se declara polvo', () => {
  const [weth] = POOLS;
  for (const hedgePriceUsd of [0, NaN, null]) {
    const d = decideRangeExitV1({
      ...weth.range, deltaQty: 0.0001, actualQty: 0.004, currentPrice: 1646, hedgePriceUsd, minOrderNotionalUsd: MIN, now: 1,
      state: { rangeKey: rangeKey(1294.713026, 1587.687999), zone: 'above', committedTargetQty: 0.0001 },
    });
    assert.equal(d.decision, 'hold');
  }
});

// --- Motor con la foto real de #82 -----------------------------------------

const VVV_USD = 36.5855;
function protection82(feesVvv) {
  const base = buildProtection();
  const pool = 1 / VVV_USD;
  const range = { rangeLowerPrice: 0.040509, rangeUpperPrice: 0.045128 };
  return buildProtection({
    version: 'v4', inferredAsset: 'VVV', policyVersion: 'range_exit_v1', leverage: 3, priceCurrent: pool, ...range,
    poolSnapshot: {
      ...base.poolSnapshot, version: 'v4', poolId: `0x${'1'.repeat(64)}`,
      token0: { ...base.poolSnapshot.token0, symbol: 'USDC', decimals: 6 },
      token1: { ...base.poolSnapshot.token1, symbol: 'VVV', decimals: 18 },
      tickLower: 244260, tickUpper: 245340, liquidity: '1141635385441608', currentValueUsd: 298.16,
      unclaimedFees0: 4.879327, unclaimedFees1: feesVvv, priceCurrent: pool, inRange: false, ...range,
    },
    strategyState: {
      policyVersion: 'range_exit_v1', executionIntent: 'live', modelConfidence: 'high', lastObservedBoundarySide: 'below',
      rangeExitPolicyState: {
        rangeKey: rangeKey(range.rangeLowerPrice, range.rangeUpperPrice), zone: 'below',
        committedTargetQty: feesVvv, committedRule: 'delta',
      },
    },
  });
}

async function runEngine(feesVvv, actualQty) {
  const protection = protection82(feesVvv);
  let order = null;
  const service = buildService(protection, { actualQty, onExecute: (_r, { metrics }) => { order = metrics; } });
  service._fetchSpot = async () => ({ priceCurrent: 1 / VVV_USD });
  service._notifyBlock = async () => {};
  await service.evaluateProtection(protection, { marketContext: { hlPrice: VVV_USD, source: 'hl_ws_mid' } });
  return { order, state: protection.strategyState };
}

test('motor #82: 0.19012 VVV de comisiones son exposicion real y el short de 0.2 se queda', async () => {
  const { order, state } = await runEngine(0.19012084, 0.2);
  assert.equal(order, null);
  assert.ok(Math.abs(state.lastDeltaQty - 0.19012084) < 1e-6);
  assert.equal(state.rangeExitPolicyGate, 'commit_below_min_notional');
});

test('motor: el mismo LP con comisiones de centavos cierra el residuo pasando el preflight', async () => {
  const { order } = await runEngine(0.0001, 0.2);
  assert.ok(order, 'el preflight admite el cierre total sub-minimo');
  assert.equal(order.targetQty, 0);
});

// --- Ejecucion: la guarda del minimo sigue en pie ---------------------------

async function runExecution(targetQty) {
  let closed = null;
  let blocked = null;
  let held = 0.2;
  await executionMethods._executeRebalance.call({
    ...executionMethods,
    repo: { updateStrategyState: async () => {} },
    deltaLogRepo: { create: async () => {} },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    _reconcileHedgeFills: async () => ({ realizedDelta: 0, feeDelta: 0 }),
    _invalidateUserFillsCache: () => {},
    _persistDecision: async () => {},
    _notifyBlock: async (_p, b) => { blocked = b.blockType; },
  }, {
    protection: { ...protection82(0.0001), executionMode: 'ioc' },
    tradingService: {
      closePosition: async (input) => { closed = input; held -= input.size; return { closePrice: VVV_USD, fillPrice: VVV_USD, filledQty: input.size }; },
      openPosition: async () => { throw new Error('no debe abrir'); },
    },
    hl: { getPosition: async () => (held > 1e-9 ? { szi: -held } : null) },
    actualQty: 0.2, currentPrice: 1 / VVV_USD, hedgePriceUsd: VVV_USD,
    metrics: { targetQty, deltaQty: 0.0001 }, band: {}, strategyState: {}, reason: 'boundary_watch',
  });
  return { closed, blocked };
}

test('ejecucion: cierra entero con objetivo cero y bloquea una reduccion parcial sub-minima', async () => {
  const full = await runExecution(0);
  assert.equal(full.closed?.size, 0.2);
  assert.equal(full.blocked, null);

  const partial = await runExecution(0.05);
  assert.equal(partial.closed, null);
  assert.equal(partial.blocked, 'below_min_order_notional');
});

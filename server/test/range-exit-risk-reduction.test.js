const test = require('node:test');
const assert = require('node:assert/strict');

const {
  CROSS_CONFIRM_MS,
  RISK_RESTORE_OFFSET_PCT,
  rangeKey,
  decideRangeExitV1,
  markRiskReduction,
  resolveRiskRestoreOffsetPct,
} = require('../src/services/range-exit-policy.service');
const { ProtectedPoolDeltaNeutralService } = require('../src/services/protected-pool-delta-neutral.service');
const { buildProtection, buildService } = require('./support/delta-neutral-harness');

/**
 * Recorte de la compuerta de riesgo dentro del rango (pp40, 2026-12-19 y 30).
 *
 * El short se corto a 0.0124 a 1594.6 porque la liquidacion quedaba al 7%. El
 * precio volvio al rango y bajo a 1550, pero la politica habia adoptado 0.0124
 * como SU objetivo y no volvio a cubrir en 9 horas.
 */
const LOWER = 1294.713026;
const UPPER = 1587.687999;
const BALANCED = 0.3368;
const T0 = 1_800_000_000_000;
const RANGE = { rangeLowerPrice: LOWER, rangeUpperPrice: UPPER, balancedQty: BALANCED };
const ANCHORED = {
  rangeKey: rangeKey(LOWER, UPPER), zone: 'inside', committedTargetQty: BALANCED, committedRule: 'balanced',
};
const cut = (state = ANCHORED, priceUsd = 1594.6) => markRiskReduction(state, { targetQty: 0.0124, priceUsd, now: T0 });
const decide = (state, currentPrice, now, extra = {}) => decideRangeExitV1({
  ...RANGE, deltaQty: 0.04, actualQty: 0.0124, currentPrice, state, now, ...extra,
});

test('tras el recorte no se pelea con la compuerta: cerca del corte no repone', () => {
  const d = decide(cut(), 1584, T0 + 60_000);
  assert.equal(d.decision, 'hold');
  assert.equal(d.gate, 'risk_reduced_hold');
});

test('al retroceder y sostenerse 5 min repone el short equilibrado, una sola vez', () => {
  const price = 1570;
  const first = decide(cut(), price, T0 + 60_000);
  assert.equal(first.gate, 'risk_restore_confirming');
  const early = decide(first.nextState, price, T0 + 60_000 + CROSS_CONFIRM_MS - 1);
  assert.equal(early.gate, 'risk_restore_confirming');

  const d = decide(early.nextState, price, T0 + 60_000 + CROSS_CONFIRM_MS);
  assert.equal(d.decision, 'rebalance');
  assert.equal(d.gate, 'risk_restore');
  assert.equal(d.targetQty, BALANCED);
  assert.equal(d.nextState.riskReduced, null);

  const after = decide(d.nextState, price, T0 + 600_000 + CROSS_CONFIRM_MS, { actualQty: BALANCED });
  assert.equal(after.gate, 'inside_range_hold');
});

test('una mecha que vuelve arriba reinicia la confirmacion', () => {
  const a = decide(cut(), 1570, T0);
  const b = decide(a.nextState, 1586, T0 + 200_000);
  assert.equal(b.gate, 'risk_reduced_hold');
  const c = decide(b.nextState, 1570, T0 + CROSS_CONFIRM_MS + 1);
  assert.equal(c.gate, 'risk_restore_confirming');
});

test('cada recorte seguido exige el doble de retroceso; un cruce de borde lo olvida', () => {
  assert.equal(resolveRiskRestoreOffsetPct(1), RISK_RESTORE_OFFSET_PCT);
  assert.equal(resolveRiskRestoreOffsetPct(3), 4 * RISK_RESTORE_OFFSET_PCT);

  const twice = cut(cut());
  assert.equal(twice.riskCutStreak, 2);
  assert.equal(decide(twice, 1575, T0).gate, 'risk_reduced_hold', '-1,2% no alcanza en el segundo recorte');
  assert.equal(decide(twice, 1565, T0).gate, 'risk_restore_confirming');

  const above = decide(twice, 1600, T0, { deltaQty: 0 });
  assert.equal(above.gate, 'cross_confirming');
  const exit = decide(above.nextState, 1600, T0 + CROSS_CONFIRM_MS, { deltaQty: 0 });
  assert.equal(exit.gate, 'range_exit');
  assert.equal(exit.nextState.riskCutStreak, 0);
  assert.equal(exit.nextState.riskReduced, null);
});

test('reponer nunca reduce el short', () => {
  const state = { ...cut(), committedTargetQty: 0.4 };
  const a = decide(state, 1500, T0, { actualQty: 0.4 });
  const b = decide(a.nextState, 1500, T0 + CROSS_CONFIRM_MS, { actualQty: 0.4 });
  assert.equal(b.decision, 'hold');
  assert.equal(b.nextState.riskReduced, null);
});

test('pool con la estable en token0: el retroceso se mide en USD, no en el precio del pool', () => {
  const range = { rangeLowerPrice: 1 / UPPER, rangeUpperPrice: 1 / LOWER };
  const state = markRiskReduction(
    { ...ANCHORED, rangeKey: rangeKey(range.rangeLowerPrice, range.rangeUpperPrice) },
    { targetQty: 0.0124, priceUsd: 1580, now: T0 },
  );
  const at = (usd, s, now) => decideRangeExitV1({
    ...RANGE, ...range, deltaQty: 0.04, actualQty: 0.0124, currentPrice: 1 / usd, hedgePriceUsd: usd, state: s, now,
  });
  assert.equal(at(1578, state, T0).gate, 'risk_reduced_hold');
  const a = at(1560, state, T0);
  assert.equal(a.gate, 'risk_restore_confirming', 'el precio del pool subio, el del volatil bajo');
  assert.equal(at(1560, a.nextState, T0 + CROSS_CONFIRM_MS).gate, 'risk_restore');
});

// --- Motor ------------------------------------------------------------------

function liveProtection(policyState) {
  const protection = buildProtection({
    policyVersion: 'range_exit_v1',
    strategyState: {
      policyVersion: 'range_exit_v1', executionIntent: 'live', modelConfidence: 'high', rangeExitPolicyState: policyState,
    },
  });
  Object.assign(protection.poolSnapshot, {
    tickLower: -200340, tickUpper: -196260, liquidity: '100000000000000', unclaimedFees0: 0, unclaimedFees1: 0,
  });
  return protection;
}
const ENGINE_STATE = { rangeKey: rangeKey(2000, 3000), zone: 'inside', committedTargetQty: 0.41, committedRule: 'balanced' };

test('motor: el recorte por liquidacion cercana llega a la ejecucion marcado como tal', async () => {
  const protection = liveProtection(ENGINE_STATE);
  const service = buildService(protection);
  service.hlRegistry.getOrCreate = async () => ({
    // Liquidacion al 4%: por debajo de la pausa, sin recarga posible.
    getPosition: async () => ({
      coin: 'ETH', szi: '-0.41', liquidationPx: '2600', leverage: { type: 'isolated', value: 7 },
    }),
    getClearinghouseState: async () => ({ withdrawable: '1000' }),
    getCandleSnapshot: async () => [],
  });
  // El recorte avisa: sin esto el test buscaria la base y Telegram de verdad.
  service._notifyBlock = async () => {};
  let call = null;
  service._executeRebalance = async (args) => { call = args; return args.strategyState; };
  await service.evaluateProtection(protection);
  assert.ok(call, 'reduce');
  assert.equal(call.riskReduction, true);
  assert.ok(Number(call.metrics.targetQty) < 0.41);
});

async function execute(extra) {
  let saved = null;
  const service = new ProtectedPoolDeltaNeutralService({
    protectedPoolRepository: { updateStrategyState: async (_u, _i, p) => { saved = p.strategyState; } },
    protectionDecisionLogRepository: { create: async () => {} },
    deltaRebalanceLogRepository: { create: async () => {} },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  });
  service._runSingleAdjustment = async () => ({ partial: false, slippageUsd: 0, slicesCompleted: 1 });
  service._reconcileHedgeFills = async () => ({ realizedDelta: 0, feeDelta: 0, lastFillTime: T0 });
  let size = 0.3368;
  const result = await service._executeRebalance({
    protection: buildProtection(),
    tradingService: {},
    hl: { getPosition: async () => { const szi = String(-size); size = 0.0124; return { szi }; } },
    actualQty: 0.3368, currentPrice: 1594.6, hedgePriceUsd: 1594.6,
    metrics: { targetQty: 0.0124, deltaQty: 0.0124, gamma: 0 },
    band: { effectiveBandPct: 1.5 },
    strategyState: { status: 'margin_pending', rangeExitPolicyState: ANCHORED },
    reason: 'boundary_watch',
    ...extra,
  });
  return (saved || result).rangeExitPolicyState;
}

test('ejecucion: solo el recorte de la compuerta de riesgo queda pendiente de reponer', async () => {
  const risk = await execute({ riskReduction: true });
  assert.equal(risk.committedTargetQty, 0.0124);
  assert.equal(risk.riskReduced.priceUsd, 1594.6);
  assert.equal(risk.riskCutStreak, 1);

  const other = await execute({});
  assert.equal(other.committedTargetQty, 0.0124);
  assert.equal(other.riskReduced, undefined);
});

// --- Recarga de margen ------------------------------------------------------

async function topUp({ withdrawableUsd, distanceToLiqPct = 6.5, minAutoTopUpFloorUsd = 1 }) {
  const sent = [];
  const result = await new ProtectedPoolDeltaNeutralService()._maybeTopUpMargin({
    protection: { inferredAsset: 'ETH', initialConfiguredHedgeNotionalUsd: 472 },
    hl: { getAssetMeta: async () => ({ index: 1 }), updateIsolatedMargin: async (_a, _b, usd) => { sent.push(usd); } },
    currentPrice: 1595, actualQty: 0.3368, strategyState: {}, distanceToLiqPct, withdrawableUsd,
    riskControls: { marginTopUpLiqDistancePct: 7, minAutoTopUpFloorUsd, maxAutoTopUpsPer24h: 3, minAutoTopUpCapUsd: 300 },
  });
  return { result, sent };
}

test('recarga: con margen de sobra pide el 10% del short, como siempre', async () => {
  const { result, sent } = await topUp({ withdrawableUsd: '200' });
  assert.equal(result.success, true);
  assert.ok(Math.abs(sent[0] - 53.72) < 0.01);
});

test('recarga: con menos del 10% pero suficiente para alejarse, usa lo que hay', async () => {
  const { result, sent } = await topUp({ withdrawableUsd: '20.129' });
  assert.equal(result.success, true);
  assert.deepEqual(sent, [20.12]);
  assert.equal(result.strategyState.topUpUsd24h, 20.12);
});

test('recarga: si lo libre no saca de la zona de riesgo no se envia y lo dice', async () => {
  const { result, sent } = await topUp({ withdrawableUsd: '0.817311' });
  assert.equal(result.allowed, true);
  assert.equal(result.success, false);
  assert.match(result.reason, /insuficiente.*0\.81/i);
  assert.deepEqual(sent, []);
});

test('recarga: sin saber el margen libre se comporta como antes', async () => {
  for (const withdrawableUsd of [undefined, null]) {
    const { sent } = await topUp({ withdrawableUsd });
    assert.equal(sent.length, 1);
  }
});

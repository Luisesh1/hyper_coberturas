const test = require('node:test');
const assert = require('node:assert/strict');

const {
  CROSS_CONFIRM_MS, DUST_CONFIRM_MS, DUST_TARGET_FRACTION, rangeKey, decideRangeExitV1,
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

  // Dos ticks separados por la confirmacion, con la misma lectura.
  const settle = (args) => {
    const first = decide(args);
    return { first, last: decide({ ...args, state: { ...args.state, ...first.nextState }, now: 1 + DUST_CONFIRM_MS }) };
  };

  // El ancla ya coincide con el short (sin orden pendiente): tras cobrar las
  // comisiones nada cruza un borde ni re-ancla, y el hold era para siempre.
  for (const [label, usdLeft] of [['cero exacto', 0], ['centavos', 0.004]]) {
    test(`${pool.name}: comisiones cobradas (${label}) con el ancla ya cumplida acaban cerrando`, () => {
      const args = { deltaQty: qty(usdLeft), actualQty: qty(7.3), state: { committedTargetQty: qty(7.3) } };
      const { first, last } = settle(args);
      assert.equal(first.decision, 'hold');
      assert.equal(first.gate, 'outside_dust_confirming');
      assert.equal(decide({ ...args, state: first.nextState, now: DUST_CONFIRM_MS }).decision, 'hold');
      assert.equal(last.decision, 'rebalance');
      assert.equal(last.gate, 'outside_dust_close');
      assert.equal(last.targetQty, 0);

      const flat = decide({ ...args, actualQty: 0, state: last.nextState });
      assert.equal(flat.gate, 'outside_range_hold', 'ni reabre el polvo ni reintenta');
      const missed = decide({ ...args, state: last.nextState });
      assert.equal(missed.gate, 'commit_incomplete', 'una orden de cierre incumplida se reintenta sin otra espera');
      assert.equal(missed.targetQty, 0);
    });
  }

  test(`${pool.name}: un cero pasajero no cierra y reinicia la espera`, () => {
    // En v3, sin lectura de ticks las comisiones caen a tokensOwed, casi siempre 0.
    const base = { actualQty: qty(7.3), state: { committedTargetQty: qty(7.3) } };
    const glitch = decide({ ...base, deltaQty: 0 });
    const back = decide({ ...base, deltaQty: qty(7.3), state: glitch.nextState, now: 60_000 });
    assert.equal(back.gate, 'outside_range_hold');
    const again = decide({ ...base, deltaQty: 0, state: back.nextState, now: 2 * DUST_CONFIRM_MS });
    assert.equal(again.gate, 'outside_dust_confirming');
  });

  test(`${pool.name}: un delta ilegible nunca cierra`, () => {
    for (const deltaQty of [NaN, null, undefined]) {
      const args = { deltaQty, actualQty: qty(7.3), state: { committedTargetQty: qty(7.3) } };
      const { first, last } = settle(args);
      assert.equal(first.decision, 'hold');
      assert.equal(last.decision, 'hold');
    }
  });

  test(`${pool.name}: el umbral se mide en USD y contra el minimo de orden`, () => {
    const limit = DUST_TARGET_FRACTION * MIN;
    assert.equal(settle({ deltaQty: qty(limit * 0.99), actualQty: qty(8) }).last.targetQty, 0);
    const { last } = settle({ deltaQty: qty(limit * 1.01), actualQty: qty(8) });
    assert.equal(last.decision, 'hold');
    assert.equal(last.gate, 'commit_below_min_notional');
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

/**
 * Corre el motor cada 5 min durante `minutes`. `fees(minuto)` son las comisiones
 * en VVV que devuelve cada lectura on-chain; se parte de 0.19012 ya cubiertas.
 */
async function runEngine(fees, { minutes = 30, committed = 0.19012084 } = {}) {
  const protection = protection82(committed);
  protection.strategyState.rangeExitPolicyState.committedTargetQty = committed;
  let actualQty = 0.2;
  const orders = [];
  const service = buildService(protection, { actualQty });
  service.hlRegistry.getOrCreate = async () => ({
    getPosition: async () => (actualQty > 0 ? { coin: 'VVV', szi: String(-actualQty), leverage: { type: 'isolated', value: 3 } } : null),
    getClearinghouseState: async () => ({ withdrawable: '1000' }),
    getCandleSnapshot: async () => [],
  });
  service._fetchSpot = async () => ({ priceCurrent: 1 / VVV_USD });
  service._notifyBlock = async () => {};
  // La lectura on-chain, sin RPC: solo cambian las comisiones.
  service._refreshProtectionTruth = async (current) => {
    reads += 1;
    current.poolSnapshot.unclaimedFees1 = fees(minuteNow);
    current.strategyState = { ...current.strategyState, lastTruthAt: Date.now() };
    return { protection: current, refreshed: true };
  };
  service._executeRebalance = async ({ strategyState, metrics }) => {
    orders.push(metrics.targetQty);
    actualQty = metrics.targetQty;
    return strategyState;
  };
  const realNow = Date.now;
  const start = realNow();
  // El arnes fecha la foto en el futuro: sin esto el motor nunca relee la cadena.
  protection.snapshotFreshAt = start;
  protection.poolSnapshot.snapshotFreshAt = start;
  protection.strategyState.lastTruthAt = start;
  const gates = [];
  let minuteNow = 0;
  let reads = 0;
  try {
    for (let minute = 0; minute <= minutes; minute += 5) {
      Date.now = () => start + minute * 60_000;
      minuteNow = minute;
      await service.evaluateProtection(protection, {
        forceReason: 'boundary_watch', marketContext: { hlPrice: VVV_USD, source: 'hl_ws_mid' },
      });
      gates.push(protection.strategyState.rangeExitPolicyGate);
    }
  } finally {
    Date.now = realNow;
  }
  return { orders, actualQty, gates, reads, state: protection.strategyState };
}

test('motor #82: 0.19012 VVV de comisiones son exposicion real y el short de 0.2 se queda', async () => {
  const { orders, gates, state } = await runEngine(() => 0.19012084);
  assert.deepEqual(orders, []);
  assert.ok(Math.abs(state.lastDeltaQty - 0.19012084) < 1e-6);
  assert.deepEqual([...new Set(gates)], ['commit_below_min_notional']);
});

for (const left of [0, 0.0001]) {
  for (const committed of [0.19012084, 0.2]) {
    test(`motor #82: cobrar las comisiones (quedan ${left}, ancla ${committed}) cierra el short una sola vez`, async () => {
      const { orders, actualQty, gates } = await runEngine((minute) => (minute < 5 ? 0.19012084 : left), { committed });
      assert.deepEqual(gates.slice(1, 5), [...Array(3).fill('outside_dust_confirming'), 'outside_dust_close']);
      assert.deepEqual(orders, [0], 'un unico cierre total, admitido por el preflight');
      assert.equal(actualQty, 0);
    });
  }
}

test('motor #82: una lectura fallida que da cero comisiones no quita la cobertura', async () => {
  const { orders, actualQty, gates, reads } = await runEngine((minute) => (minute === 10 ? 0 : 0.19012084));
  assert.ok(reads >= 5, 'el motor relee la cadena cada 5 min fuera del rango');
  assert.equal(gates[2], 'outside_dust_confirming');
  assert.deepEqual(orders, []);
  assert.equal(actualQty, 0.2);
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

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  bigintSqrt,
  decreaseMinimums,
  getAmount0Delta,
  getAmount1Delta,
  getAmountsForLiquidity,
  getLiquidityForAmounts,
  mintMinimums,
  normalizeSlippageBps,
  slippageBandSqrtPrices,
} = require('../../src/services/uniswap/liquidity-amounts');
const { getSqrtPriceX96AtTick } = require('../../src/services/uniswap/v4-tick-math');

// Regla: la tx revierte si y solo si el precio del pool sale de ±s alrededor
// del precio con el que se construyó. Estas pruebas la comprueban sobre la
// aritmética exacta; las de los planes (tx-plan-goldens) sobre lo que se firma.

const Q96 = 1n << 96n;
const E18 = 10n ** 18n;

// Vectores de v3-core (SqrtPriceMath.spec.ts): precio 1 → 1.21, liquidez 1e18.
const SQRT_1 = Q96;
const SQRT_1_21 = 87150978765690771352898345369n;

test('getAmount0Delta / getAmount1Delta dan los vectores de v3-core, redondeando como el contrato', () => {
  assert.equal(getAmount0Delta(SQRT_1, SQRT_1_21, E18, true), 90909090909090910n);
  assert.equal(getAmount0Delta(SQRT_1, SQRT_1_21, E18, false), 90909090909090909n);
  assert.equal(getAmount1Delta(SQRT_1, SQRT_1_21, E18, true), 100000000000000000n);
  assert.equal(getAmount1Delta(SQRT_1, SQRT_1_21, E18, false), 99999999999999999n);
  assert.equal(getAmount0Delta(SQRT_1, SQRT_1, E18), 0n);
  assert.equal(getAmount1Delta(SQRT_1, SQRT_1_21, 0n), 0n);
  // El orden de los precios no importa.
  assert.equal(getAmount0Delta(SQRT_1_21, SQRT_1, E18), 90909090909090909n);
});

test('bigintSqrt es la raíz entera de abajo, también para números enormes', () => {
  for (const n of [0n, 1n, 2n, 3n, 4n, 15n, 16n, 17n, (1n << 200n) + 12345n, (Q96 * Q96 * 3n)]) {
    const r = bigintSqrt(n);
    assert.ok(r * r <= n && (r + 1n) * (r + 1n) > n, `sqrt(${n})`);
  }
});

test('getLiquidityForAmounts y getAmountsForLiquidity son inversas (redondeo hacia abajo)', () => {
  const tickLower = -197000;
  const tickUpper = -195500;
  const sqrtPriceX96 = getSqrtPriceX96AtTick(-196256);
  const liquidity = getLiquidityForAmounts({ sqrtPriceX96, tickLower, tickUpper, amount0: 10n ** 18n, amount1: 3_000_000_000n });
  const used = getAmountsForLiquidity({ sqrtPriceX96, tickLower, tickUpper, liquidity, roundUp: true });
  // El lado que limita se usa casi entero; ninguno pasa de lo que hay.
  assert.ok(used.amount0 <= 10n ** 18n && used.amount1 <= 3_000_000_000n);
  assert.ok(used.amount0 * 10_000n >= 10n ** 18n * 9_999n || used.amount1 * 10_000n >= 3_000_000_000n * 9_999n);
});

test('normalizeSlippageBps: sin dato el de por defecto; 0 se respeta; se acota a 5000', () => {
  assert.equal(normalizeSlippageBps(undefined, 100), 100n);
  assert.equal(normalizeSlippageBps(null, 100), 100n);
  assert.equal(normalizeSlippageBps(0, 100), 0n);
  assert.equal(normalizeSlippageBps(37, 100), 37n);
  assert.equal(normalizeSlippageBps(9_999, 100), 5_000n);
  assert.equal(normalizeSlippageBps(-5, 100), 0n);
  assert.equal(normalizeSlippageBps('abc', 100), 100n);
});

test('la banda ±s es en precio: sus bordes al cuadrado son P·(1±s)', () => {
  const sqrtPriceX96 = getSqrtPriceX96AtTick(-196256);
  const { lower, upper } = slippageBandSqrtPrices(sqrtPriceX96, 100n);
  const p = sqrtPriceX96 * sqrtPriceX96;
  assert.ok(lower * lower <= (p * 9_900n) / 10_000n && (lower + 1n) * (lower + 1n) > (p * 9_900n) / 10_000n);
  assert.ok(upper * upper <= (p * 10_100n) / 10_000n && (upper + 1n) * (upper + 1n) > (p * 10_100n) / 10_000n);
  const zero = slippageBandSqrtPrices(sqrtPriceX96, 0n);
  assert.equal(zero.lower, sqrtPriceX96);
  assert.equal(zero.upper, sqrtPriceX96);
});

// --- Escenarios con decimales y orden de tokens distintos ---------------------
// Ticks reales aproximados. La aritmética va en unidades brutas, pero el tick
// (y por tanto la escala) depende de los decimales y de qué token es el token0.
const SCENARIOS = {
  'WETH(18)/USDC(6), token1 estable': { tick: -196256, tickLower: -197000, tickUpper: -195500, liquidity: 1_500_000_000_000_000n },
  'USDC(6)/WETH(18), token0 estable': { tick: 196256, tickLower: 195500, tickUpper: 197000, liquidity: 1_500_000_000_000_000n },
  'WBTC(8)/USDC(6), token1 estable': { tick: 69080, tickLower: 68000, tickUpper: 70000, liquidity: 2_000_000_000n },
  'WETH(18)/WBTC(8)': { tick: -262000, tickLower: -263000, tickUpper: -261000, liquidity: 9_000_000_000_000n },
};

const SLIPPAGE = 100n;

function amountsAtTick(tick, scenario, liquidity = scenario.liquidity) {
  return getAmountsForLiquidity({
    sqrtPriceX96: getSqrtPriceX96AtTick(tick), tickCurrent: tick, tickLower: scenario.tickLower, tickUpper: scenario.tickUpper, liquidity,
  });
}

// 1 % de precio son ~100 ticks (1.0001^100 = 1.01005).
const INSIDE_BAND_TICKS = 99;
const OUTSIDE_BAND_TICKS = 101;

for (const [name, scenario] of Object.entries(SCENARIOS)) {
  test(`decrease, ${name}: en rango, la tx pasa dentro de ±s y revierte fuera`, () => {
    const min = decreaseMinimums({ sqrtPriceX96: getSqrtPriceX96AtTick(scenario.tick), tickCurrent: scenario.tick, ...scenario, slippageBps: SLIPPAGE });
    assert.ok(min.expected0 > 0n && min.expected1 > 0n, 'el escenario está en rango');
    assert.ok(min.amount0Min > 0n && min.amount0Min <= min.expected0);
    assert.ok(min.amount1Min > 0n && min.amount1Min <= min.expected1);

    for (const delta of [-INSIDE_BAND_TICKS, -50, 0, 50, INSIDE_BAND_TICKS]) {
      const got = amountsAtTick(scenario.tick + delta, scenario);
      assert.ok(got.amount0 >= min.amount0Min && got.amount1 >= min.amount1Min, `pasa con ${delta} ticks`);
    }
    // Precio que sube por encima de +s: llega menos token0 del mínimo.
    assert.ok(amountsAtTick(scenario.tick + OUTSIDE_BAND_TICKS, scenario).amount0 < min.amount0Min, 'revierte por arriba');
    // Precio que baja por debajo de -s: llega menos token1 del mínimo.
    assert.ok(amountsAtTick(scenario.tick - OUTSIDE_BAND_TICKS, scenario).amount1 < min.amount1Min, 'revierte por abajo');
  });

  test(`decrease, ${name}: retirar el 100 % o la mitad escala los mínimos con la liquidez`, () => {
    const sqrtPriceX96 = getSqrtPriceX96AtTick(scenario.tick);
    const all = decreaseMinimums({ sqrtPriceX96, tickCurrent: scenario.tick, ...scenario, slippageBps: SLIPPAGE });
    const half = decreaseMinimums({ sqrtPriceX96, tickCurrent: scenario.tick, ...scenario, liquidity: scenario.liquidity / 2n, slippageBps: SLIPPAGE });
    for (const key of ['amount0Min', 'amount1Min']) {
      assert.ok(half[key] <= all[key] / 2n + 1n && half[key] + 1n >= all[key] / 2n, `${key}: ${half[key]} ≈ ${all[key]} / 2`);
    }
  });
}

test('decrease: slippage 0 deja los mínimos en lo esperado; el máximo (5000) en la banda ±50 %', () => {
  const scenario = SCENARIOS['WETH(18)/USDC(6), token1 estable'];
  const sqrtPriceX96 = getSqrtPriceX96AtTick(scenario.tick);
  const zero = decreaseMinimums({ sqrtPriceX96, tickCurrent: scenario.tick, ...scenario, slippageBps: 0n });
  assert.equal(zero.amount0Min, zero.expected0);
  assert.equal(zero.amount1Min, zero.expected1);

  // ±50 % cruza los dos bordes de un rango de ±7 %: no queda ningún mínimo.
  const max = decreaseMinimums({ sqrtPriceX96, tickCurrent: scenario.tick, ...scenario, slippageBps: 5_000n });
  assert.equal(max.amount0Min, 0n);
  assert.equal(max.amount1Min, 0n);
});

test('decrease: si la banda cruza el borde alto, el mínimo de token0 es 0 y el de token1 el valor exacto en el borde bajo', () => {
  // Precio a ~0.5 % del borde alto: +1 % lo saca del rango.
  const scenario = { tickLower: -197000, tickUpper: -195500, liquidity: 1_500_000_000_000_000n };
  const tick = -195550;
  const sqrtPriceX96 = getSqrtPriceX96AtTick(tick);
  const min = decreaseMinimums({ sqrtPriceX96, tickCurrent: tick, ...scenario, slippageBps: SLIPPAGE });
  const band = slippageBandSqrtPrices(sqrtPriceX96, SLIPPAGE);
  const atLower = getAmountsForLiquidity({ sqrtPriceX96: band.lower, ...scenario });
  assert.equal(min.amount0Min, 0n);
  assert.equal(min.amount1Min, atLower.amount1);
  assert.ok(min.amount1Min > 0n && min.amount1Min < min.expected1);
});

test('decrease: si la banda cruza el borde bajo, el mínimo de token1 es 0 y el de token0 el valor exacto en el borde alto', () => {
  const scenario = { tickLower: -197000, tickUpper: -195500, liquidity: 1_500_000_000_000_000n };
  const tick = -196950;
  const sqrtPriceX96 = getSqrtPriceX96AtTick(tick);
  const min = decreaseMinimums({ sqrtPriceX96, tickCurrent: tick, ...scenario, slippageBps: SLIPPAGE });
  const band = slippageBandSqrtPrices(sqrtPriceX96, SLIPPAGE);
  const atUpper = getAmountsForLiquidity({ sqrtPriceX96: band.upper, ...scenario });
  assert.equal(min.amount1Min, 0n);
  assert.equal(min.amount0Min, atUpper.amount0);
  assert.ok(min.amount0Min > 0n && min.amount0Min < min.expected0);
});

test('decrease: fuera de rango por debajo, el mínimo de token0 es el importe exacto y el de token1 es 0', () => {
  const scenario = { tickLower: -197000, tickUpper: -195500, liquidity: 1_500_000_000_000_000n };
  const tick = -199000; // ~20 % por debajo del rango: la banda ±1 % no lo alcanza
  const min = decreaseMinimums({ sqrtPriceX96: getSqrtPriceX96AtTick(tick), tickCurrent: tick, ...scenario, slippageBps: SLIPPAGE });
  const exact = getAmount0Delta(getSqrtPriceX96AtTick(scenario.tickLower), getSqrtPriceX96AtTick(scenario.tickUpper), scenario.liquidity);
  assert.equal(min.expected1, 0n);
  assert.equal(min.amount1Min, 0n);
  assert.equal(min.amount0Min, exact);
  assert.equal(min.amount0Min, min.expected0);
  // Moverse dentro del mismo lado no cambia lo que se recibe: sigue pasando.
  assert.equal(amountsAtTick(tick + 500, scenario).amount0, exact);
});

test('decrease: fuera de rango por encima, el mínimo de token1 es el importe exacto y el de token0 es 0', () => {
  const scenario = { tickLower: -197000, tickUpper: -195500, liquidity: 1_500_000_000_000_000n };
  const tick = -193000;
  const min = decreaseMinimums({ sqrtPriceX96: getSqrtPriceX96AtTick(tick), tickCurrent: tick, ...scenario, slippageBps: SLIPPAGE });
  const exact = getAmount1Delta(getSqrtPriceX96AtTick(scenario.tickLower), getSqrtPriceX96AtTick(scenario.tickUpper), scenario.liquidity);
  assert.equal(min.amount0Min, 0n);
  assert.equal(min.amount1Min, exact);
  assert.equal(amountsAtTick(tick - 500, scenario).amount1, exact);
});

// --- Mint --------------------------------------------------------------------

function mintedAt(tick, scenario, desired) {
  // Lo que el contrato usa al ejecutar en `tick`: la liquidez que dan los
  // deseados a ese precio y lo que esa liquidez pide (redondeo hacia arriba).
  const sqrtPriceX96 = getSqrtPriceX96AtTick(tick);
  const liquidity = getLiquidityForAmounts({ sqrtPriceX96, tickLower: scenario.tickLower, tickUpper: scenario.tickUpper, ...desired });
  return getAmountsForLiquidity({ sqrtPriceX96, tickCurrent: tick, tickLower: scenario.tickLower, tickUpper: scenario.tickUpper, liquidity, roundUp: true });
}

test('mint: con los deseados a la proporción del precio, pasa dentro de ±s y revierte fuera', () => {
  const scenario = { tickLower: -199000, tickUpper: -193500 };
  const tick = -196256;
  const sqrtPriceX96 = getSqrtPriceX96AtTick(tick);
  // Deseados en la proporción exacta del rango (como los deja el redespliegue).
  const exact = getAmountsForLiquidity({ sqrtPriceX96, tickCurrent: tick, ...scenario, liquidity: 10n ** 16n, roundUp: true });
  const desired = { amount0: exact.amount0, amount1: exact.amount1 };
  const min = mintMinimums({ sqrtPriceX96, ...scenario, amount0Desired: desired.amount0, amount1Desired: desired.amount1, slippageBps: SLIPPAGE });
  assert.ok(min.amount0Min > 0n && min.amount0Min <= desired.amount0);
  assert.ok(min.amount1Min > 0n && min.amount1Min <= desired.amount1);

  for (const delta of [-INSIDE_BAND_TICKS, -40, 0, 40, INSIDE_BAND_TICKS]) {
    const used = mintedAt(tick + delta, scenario, desired);
    assert.ok(used.amount0 >= min.amount0Min && used.amount1 >= min.amount1Min, `pasa con ${delta} ticks`);
  }
  const up = mintedAt(tick + OUTSIDE_BAND_TICKS, scenario, desired);
  const down = mintedAt(tick - OUTSIDE_BAND_TICKS, scenario, desired);
  assert.ok(up.amount0 < min.amount0Min || up.amount1 < min.amount1Min, 'revierte por arriba');
  assert.ok(down.amount0 < min.amount0Min || down.amount1 < min.amount1Min, 'revierte por abajo');
});

test('mint: un rango por encima del precio solo pide token0 y su mínimo no pasa del deseado', () => {
  const scenario = { tickLower: -190000, tickUpper: -189000 };
  const tick = -196256;
  const min = mintMinimums({ sqrtPriceX96: getSqrtPriceX96AtTick(tick), ...scenario, amount0Desired: 10n ** 18n, amount1Desired: 5_000_000n, slippageBps: SLIPPAGE });
  assert.equal(min.amount1Min, 0n);
  assert.ok(min.amount0Min > 0n && min.amount0Min <= 10n ** 18n);
});

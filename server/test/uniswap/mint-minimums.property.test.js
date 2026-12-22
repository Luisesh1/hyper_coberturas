const test = require('node:test');
const assert = require('node:assert/strict');

const { mintMinimums } = require('../../src/services/uniswap/liquidity-amounts');
const { getSqrtPriceX96AtTick: sqrtAt } = require('../../src/services/uniswap/v4-tick-math');

// Propiedad del mint v3: la tx revierte si y solo si el precio del pool sale de
// ±s alrededor del precio de referencia (salvo un margen de unos wei).
//
// El pool se simula aquí aparte, escrito desde el Solidity y sin usar las
// fórmulas del módulo: el NonfungiblePositionManager calcula la liquidez con
// LiquidityAmounts (hacia abajo) al precio de ejecución, el pool cobra
// SqrtPriceMath hacia arriba según el tramo del tick, y el mint revierte si
// algún importe usado queda bajo su mínimo. La revisión encontró precios dentro
// de la banda que revertían (I1) y mints fuera de proporción que pasaban muy
// lejos de la banda (I2).

const Q96 = 1n << 96n;
const ceilDiv = (a, b) => (a + b - 1n) / b;

function amount0Delta(a, b, liquidity, up) {
  const [lo, hi] = a < b ? [a, b] : [b, a];
  const n1 = liquidity << 96n;
  const n2 = hi - lo;
  return up ? ceilDiv(ceilDiv(n1 * n2, hi), lo) : (n1 * n2) / hi / lo;
}

function amount1Delta(a, b, liquidity, up) {
  const [lo, hi] = a < b ? [a, b] : [b, a];
  return up ? ceilDiv(liquidity * (hi - lo), Q96) : (liquidity * (hi - lo)) / Q96;
}

/** Lo que el NPM + el pool cobran al ejecutar el mint con el precio `q`. */
function poolMint(q, range, desired0, desired1) {
  const { sl, su } = range;
  const l0 = (x, y) => (desired0 * ((x * y) / Q96)) / (y - x);
  const l1 = (x, y) => (desired1 * Q96) / (y - x);
  let liquidity;
  if (q <= sl) liquidity = l0(sl, su);
  else if (q < su) liquidity = l0(q, su) < l1(sl, q) ? l0(q, su) : l1(sl, q);
  else liquidity = l1(sl, su);
  // El tramo del pool sale del tick: tick >= tl  <=>  sqrtAt(tl) <= q.
  if (q < sl) return [amount0Delta(sl, su, liquidity, true), 0n];
  if (q < su) return [amount0Delta(q, su, liquidity, true), amount1Delta(sl, q, liquidity, true)];
  return [0n, amount1Delta(sl, su, liquidity, true)];
}

function isqrt(n) {
  if (n < 2n) return n;
  let x = 1n << (BigInt(n.toString(2).length) / 2n + 1n);
  for (;;) {
    const y = (x + n / x) >> 1n;
    if (y >= x) return x;
    x = y;
  }
}

/** sqrtPrices enteros cuyo precio está en [P(1−s), P(1+s)]. */
function bandOf(S, s) {
  const S2 = S * S;
  let lo = isqrt((S2 * (10_000n - s)) / 10_000n);
  if (lo * lo * 10_000n < S2 * (10_000n - s)) lo += 1n;
  return { lo, hi: isqrt((S2 * (10_000n + s)) / 10_000n) };
}

function reverts(q, range, minimums) {
  const [used0, used1] = poolMint(q, range, minimums.amount0Desired, minimums.amount1Desired);
  return used0 < minimums.amount0Min || used1 < minimums.amount1Min;
}

function inBandReverts(S, s, range, minimums, samples) {
  const { lo, hi } = bandOf(S, s);
  let count = 0;
  for (let k = 0; k <= samples; k += 1) {
    const q = lo + ((hi - lo) * BigInt(k)) / BigInt(samples);
    if (reverts(q, range, minimums)) count += 1;
  }
  return count;
}

/** Movimiento de precio en bps desde S hasta el primer revert fuera de la banda, o null. */
function firstRevertBps(S, from, dir, range, minimums, maxBps = 3_000) {
  const bps = (q) => Number((q * q * 1_000_000n) / (S * S) - 1_000_000n) / 100;
  let prev = from;
  let step = 1n;
  for (let i = 0; i < 300; i += 1) {
    const q = dir > 0 ? from + step : from - step;
    if (Math.abs(bps(q)) > maxBps) return null;
    if (reverts(q, range, minimums)) {
      let a = prev;
      let b = q;
      while ((dir > 0 ? b - a : a - b) > 1n) {
        const m = (a + b) / 2n;
        if (reverts(m, range, minimums)) b = m;
        else a = m;
      }
      return bps(b);
    }
    prev = q;
    step *= 2n;
  }
  return null;
}

const PAIRS = [
  { name: 'WETH18/USDC6 (token1 estable)', tick: -196250, spacing: 10 },
  { name: 'USDC6/WETH18 (token0 estable)', tick: 196250, spacing: 10 },
  { name: 'WBTC8/USDC6', tick: 63970, spacing: 60 },
  { name: 'WETH18/WBTC8', tick: -260290, spacing: 60 },
];

function scenario(pair, liquidity) {
  const half = Math.round(700 / pair.spacing) * pair.spacing;
  const centre = Math.round(pair.tick / pair.spacing) * pair.spacing;
  const tl = centre - half;
  const tu = centre + half;
  const range = { tl, tu, sl: sqrtAt(tl), su: sqrtAt(tu) };
  const S = sqrtAt(centre) + 12_345n;
  // Lo que deja retirar `liquidity` a ese precio: deseados en proporción.
  const amounts = [amount0Delta(S, range.su, liquidity, false), amount1Delta(range.sl, S, liquidity, false)];
  return { range, S, amounts };
}

const VARIANTS = [
  ['en proporción', (a) => a],
  ['2× de token0', ([a0, a1]) => [a0 * 2n, a1]],
  ['2× de token1', ([a0, a1]) => [a0, a1 * 2n]],
];

// El caso exacto de la revisión: WETH/USDC con ~0.6 ETH (L = 1e15) a 50 bps.
test('mint WETH/USDC, L=1e15 (~0.6 ETH), 50 bps: 0 de 2001 precios dentro de la banda revierten', () => {
  const { range, S, amounts } = scenario(PAIRS[0], 10n ** 15n);
  for (const [label, shape] of VARIANTS) {
    const [d0, d1] = shape(amounts);
    const minimums = mintMinimums({ sqrtPriceX96: S, tickLower: range.tl, tickUpper: range.tu, amount0Desired: d0, amount1Desired: d1, slippageBps: 50n });
    assert.equal(inBandReverts(S, 50n, range, minimums, 2_000), 0, label);
  }
});

test('mint: barrido denso (2001 precios) sin reverts dentro de la banda en los cuatro pares', () => {
  for (const pair of PAIRS) {
    for (const liquidity of [10n ** 14n, 10n ** 15n, 10n ** 16n, 10n ** 17n]) {
      const { range, S, amounts } = scenario(pair, liquidity);
      for (const s of [50n, 100n]) {
        for (const [label, shape] of VARIANTS) {
          const [d0, d1] = shape(amounts);
          const minimums = mintMinimums({ sqrtPriceX96: S, tickLower: range.tl, tickUpper: range.tu, amount0Desired: d0, amount1Desired: d1, slippageBps: s });
          assert.equal(inBandReverts(S, s, range, minimums, 2_000), 0, `${pair.name} L=${liquidity} s=${s} ${label}`);
        }
      }
    }
  }
});

test('mint: rejilla de pares, tamaños y slippage (incluidos 1 y 5000 bps) sin reverts dentro de la banda', () => {
  for (const pair of PAIRS) {
    for (const liquidity of [10n ** 9n, 10n ** 13n, 10n ** 17n, 10n ** 21n]) {
      const { range, S, amounts } = scenario(pair, liquidity);
      for (const s of [1n, 10n, 100n, 500n, 5_000n]) {
        for (const [label, shape] of VARIANTS) {
          const [d0, d1] = shape(amounts);
          const minimums = mintMinimums({ sqrtPriceX96: S, tickLower: range.tl, tickUpper: range.tu, amount0Desired: d0, amount1Desired: d1, slippageBps: s });
          assert.ok(minimums.amount0Desired <= d0 && minimums.amount1Desired <= d1, 'los deseados solo se acotan');
          assert.equal(inBandReverts(S, s, range, minimums, 200), 0, `${pair.name} L=${liquidity} s=${s} ${label}`);
        }
      }
    }
  }
});

// I2: fuera de la banda tiene que revertir por los dos lados también cuando los
// deseados no están en proporción (antes pasaba hasta +232 bps con s = 100).
test('mint fuera de proporción: revierte en cuanto el precio sale de ±s, por arriba y por abajo', () => {
  for (const pair of PAIRS) {
    for (const liquidity of [10n ** 15n, 10n ** 17n]) {
      const { range, S, amounts } = scenario(pair, liquidity);
      for (const s of [50n, 100n]) {
        const { lo, hi } = bandOf(S, s);
        for (const [label, shape] of VARIANTS) {
          const [d0, d1] = shape(amounts);
          const minimums = mintMinimums({ sqrtPriceX96: S, tickLower: range.tl, tickUpper: range.tu, amount0Desired: d0, amount1Desired: d1, slippageBps: s });
          const up = firstRevertBps(S, hi, +1, range, minimums);
          const down = firstRevertBps(S, lo, -1, range, minimums);
          const where = `${pair.name} L=${liquidity} s=${s} ${label}`;
          // El margen de redondeo deja pasar como mucho 0.1 bps más allá del borde.
          assert.ok(up != null && up <= Number(s) + 0.1, `${where}: por arriba revierte a +${up} bps`);
          assert.ok(down != null && down >= -Number(s) - 0.1, `${where}: por abajo revierte a ${down} bps`);
        }
      }
    }
  }
});

test('mint: un rango por encima del precio solo pide token0; su mínimo no pasa del deseado', () => {
  const S = sqrtAt(-196256);
  const minimums = mintMinimums({ sqrtPriceX96: S, tickLower: -190000, tickUpper: -189000, amount0Desired: 10n ** 18n, amount1Desired: 5_000_000n, slippageBps: 100n });
  assert.equal(minimums.amount1Min, 0n);
  assert.ok(minimums.amount0Min > 0n && minimums.amount0Min <= minimums.amount0Desired);
});

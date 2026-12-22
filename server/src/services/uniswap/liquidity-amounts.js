/**
 * Importes exactos (BigInt) de una posición de liquidez concentrada y los
 * mínimos que se firman con ellos. Es la misma aritmética que Uniswap v3
 * (SqrtPriceMath / LiquidityAmounts) y v4, que comparten TickMath.
 *
 * Regla de los mínimos, igual que el SDK de Uniswap (burnAmountsWithSlippage /
 * mintAmountsWithSlippage): la tx revierte si y solo si el precio del pool sale
 * de ±s alrededor del precio con el que se construyó. Para eso cada mínimo es
 * el importe de ese token en el borde de la banda que menos le da: token0 en el
 * borde alto (más precio, menos token0) y token1 en el bajo. No es "lo esperado
 * menos s": en liquidez concentrada el reparto entre tokens cambia mucho más
 * rápido que el precio cerca de un borde del rango, y esa regla revertiría con
 * movimientos de precio muy por debajo de s.
 *
 * Todo se redondea hacia abajo, y ningún mínimo supera lo esperado al precio
 * actual.
 */
const { getSqrtPriceX96AtTick } = require('./v4-tick-math');

const Q96 = 1n << 96n;
const BPS = 10_000n;
const MAX_SLIPPAGE_BPS = 5_000;
// TickMath.MIN_SQRT_RATIO / MAX_SQRT_RATIO (este último excluido).
const MIN_SQRT_RATIO = 4295128739n;
const MAX_SQRT_RATIO = 1461446703485210103287273052203988822378723970342n;

function mulDiv(a, b, denominator) {
  return (a * b) / denominator;
}

function mulDivRoundingUp(a, b, denominator) {
  const product = a * b;
  return product / denominator + (product % denominator === 0n ? 0n : 1n);
}

function divRoundingUp(a, b) {
  return a / b + (a % b === 0n ? 0n : 1n);
}

function sorted(sqrtA, sqrtB) {
  return sqrtA > sqrtB ? [sqrtB, sqrtA] : [sqrtA, sqrtB];
}

/** SqrtPriceMath.getAmount0Delta. */
function getAmount0Delta(sqrtA, sqrtB, liquidity, roundUp = false) {
  const [lower, upper] = sorted(sqrtA, sqrtB);
  if (lower <= 0n) throw new RangeError('sqrtPrice debe ser positivo');
  const numerator1 = liquidity << 96n;
  const numerator2 = upper - lower;
  return roundUp
    ? divRoundingUp(mulDivRoundingUp(numerator1, numerator2, upper), lower)
    : mulDiv(numerator1, numerator2, upper) / lower;
}

/** SqrtPriceMath.getAmount1Delta. */
function getAmount1Delta(sqrtA, sqrtB, liquidity, roundUp = false) {
  const [lower, upper] = sorted(sqrtA, sqrtB);
  return roundUp
    ? mulDivRoundingUp(liquidity, upper - lower, Q96)
    : mulDiv(liquidity, upper - lower, Q96);
}

function rangeSqrtPrices(tickLower, tickUpper) {
  return [getSqrtPriceX96AtTick(Number(tickLower)), getSqrtPriceX96AtTick(Number(tickUpper))];
}

/**
 * Importes de `liquidity` en [tickLower, tickUpper] a `sqrtPriceX96`. Con
 * `tickCurrent` decide el tramo como el pool (por tick); sin él, por sqrtPrice
 * (como LiquidityAmounts). `roundUp`: true para lo que pide un mint, false para
 * lo que entrega un burn.
 */
function getAmountsForLiquidity({ sqrtPriceX96, tickCurrent = null, tickLower, tickUpper, liquidity, roundUp = false }) {
  const [sqrtLower, sqrtUpper] = rangeSqrtPrices(tickLower, tickUpper);
  const sqrtPrice = BigInt(sqrtPriceX96);
  const amountLiquidity = BigInt(liquidity);
  const below = tickCurrent != null ? Number(tickCurrent) < Number(tickLower) : sqrtPrice <= sqrtLower;
  const above = tickCurrent != null ? Number(tickCurrent) >= Number(tickUpper) : sqrtPrice >= sqrtUpper;
  if (below) {
    return { amount0: getAmount0Delta(sqrtLower, sqrtUpper, amountLiquidity, roundUp), amount1: 0n };
  }
  if (above) {
    return { amount0: 0n, amount1: getAmount1Delta(sqrtLower, sqrtUpper, amountLiquidity, roundUp) };
  }
  return {
    amount0: getAmount0Delta(sqrtPrice, sqrtUpper, amountLiquidity, roundUp),
    amount1: getAmount1Delta(sqrtLower, sqrtPrice, amountLiquidity, roundUp),
  };
}

/** LiquidityAmounts.getLiquidityForAmounts: la liquidez que dan unos importes a ese precio. */
function getLiquidityForAmounts({ sqrtPriceX96, tickLower, tickUpper, amount0, amount1 }) {
  const [sqrtLower, sqrtUpper] = rangeSqrtPrices(tickLower, tickUpper);
  const sqrtPrice = BigInt(sqrtPriceX96);
  const raw0 = BigInt(amount0);
  const raw1 = BigInt(amount1);
  const forAmount0 = (sqrtA, sqrtB) => mulDiv(raw0, mulDiv(sqrtA, sqrtB, Q96), sqrtB - sqrtA);
  const forAmount1 = (sqrtA, sqrtB) => mulDiv(raw1, Q96, sqrtB - sqrtA);
  if (sqrtPrice <= sqrtLower) return forAmount0(sqrtLower, sqrtUpper);
  if (sqrtPrice < sqrtUpper) {
    const liquidity0 = forAmount0(sqrtPrice, sqrtUpper);
    const liquidity1 = forAmount1(sqrtLower, sqrtPrice);
    return liquidity0 < liquidity1 ? liquidity0 : liquidity1;
  }
  return forAmount1(sqrtLower, sqrtUpper);
}

function bigintSqrt(value) {
  if (value < 0n) throw new RangeError('raíz de un negativo');
  if (value < 2n) return value;
  // Newton desde una cota por encima de la raíz: baja hasta el entero de abajo.
  let x = 1n << (BigInt(value.toString(2).length) / 2n + 1n);
  for (;;) {
    const y = (x + value / x) >> 1n;
    if (y >= x) return x;
    x = y;
  }
}

/** Slippage en bps como BigInt: sin dato, el de por defecto; acotado a [0, 5000]. */
function normalizeSlippageBps(slippageBps, defaultBps) {
  const numeric = slippageBps == null || slippageBps === '' ? Number(defaultBps) : Number(slippageBps);
  if (!Number.isFinite(numeric)) return BigInt(defaultBps);
  return BigInt(Math.max(0, Math.min(MAX_SLIPPAGE_BPS, Math.floor(numeric))));
}

/** sqrtPrice de los bordes de la banda ±s (en precio, no en sqrtPrice), redondeados hacia abajo. */
function slippageBandSqrtPrices(sqrtPriceX96, slippageBps) {
  const sqrtPrice = BigInt(sqrtPriceX96);
  const squared = sqrtPrice * sqrtPrice;
  const lower = bigintSqrt((squared * (BPS - slippageBps)) / BPS);
  const upper = bigintSqrt((squared * (BPS + slippageBps)) / BPS);
  return {
    lower: lower < MIN_SQRT_RATIO ? MIN_SQRT_RATIO : lower,
    upper: upper >= MAX_SQRT_RATIO ? MAX_SQRT_RATIO - 1n : upper,
  };
}

function minOf(...values) {
  return values.reduce((a, b) => (b < a ? b : a));
}

/**
 * Mínimos de un decrease (v3 decreaseLiquidity / v4 DECREASE_LIQUIDITY) al
 * retirar `liquidity`. Cubren solo el principal: las fees no entran (v3 las
 * deja en tokensOwed; v4 las descuenta antes de comprobar los mínimos).
 * Devuelve { expected0, expected1, amount0Min, amount1Min }.
 */
function decreaseMinimums({ sqrtPriceX96, tickCurrent, tickLower, tickUpper, liquidity, slippageBps }) {
  const expected = getAmountsForLiquidity({ sqrtPriceX96, tickCurrent, tickLower, tickUpper, liquidity, roundUp: false });
  const band = slippageBandSqrtPrices(sqrtPriceX96, slippageBps);
  const atLower = getAmountsForLiquidity({ sqrtPriceX96: band.lower, tickLower, tickUpper, liquidity, roundUp: false });
  const atUpper = getAmountsForLiquidity({ sqrtPriceX96: band.upper, tickLower, tickUpper, liquidity, roundUp: false });
  return {
    expected0: expected.amount0,
    expected1: expected.amount1,
    amount0Min: minOf(expected.amount0, atLower.amount0, atUpper.amount0),
    amount1Min: minOf(expected.amount1, atLower.amount1, atUpper.amount1),
  };
}

/**
 * Mínimos de un mint con `amount0Desired`/`amount1Desired`. En nuestro builder
 * lo fijo son los importes deseados: el contrato calcula la liquidez con ellos
 * al precio de ejecución y usa lo que esa liquidez pide. Lo que usa de token0
 * baja al subir el precio y lo de token1 sube, así que el mínimo de cada token
 * es lo que el contrato usaría en el borde de la banda que menos le pide
 * (token0 arriba, token1 abajo), con la liquidez que los deseados dan en ese
 * borde. El SDK de Uniswap deja fija la liquidez del precio actual; con los
 * deseados fijos eso revertiría un poco antes de salir de la banda.
 * Devuelve { liquidity, amount0Min, amount1Min }.
 */
function mintMinimums({ sqrtPriceX96, tickLower, tickUpper, amount0Desired, amount1Desired, slippageBps }) {
  const desired0 = BigInt(amount0Desired);
  const desired1 = BigInt(amount1Desired);
  const usedAt = (sqrtPrice) => getAmountsForLiquidity({
    sqrtPriceX96: sqrtPrice,
    tickLower,
    tickUpper,
    liquidity: getLiquidityForAmounts({ sqrtPriceX96: sqrtPrice, tickLower, tickUpper, amount0: desired0, amount1: desired1 }),
    roundUp: false,
  });
  const band = slippageBandSqrtPrices(sqrtPriceX96, slippageBps);
  const current = usedAt(BigInt(sqrtPriceX96));
  const atLower = usedAt(band.lower);
  const atUpper = usedAt(band.upper);
  return {
    liquidity: getLiquidityForAmounts({ sqrtPriceX96, tickLower, tickUpper, amount0: desired0, amount1: desired1 }),
    amount0Min: minOf(desired0, current.amount0, atLower.amount0, atUpper.amount0),
    amount1Min: minOf(desired1, current.amount1, atLower.amount1, atUpper.amount1),
  };
}

module.exports = {
  MAX_SLIPPAGE_BPS,
  bigintSqrt,
  decreaseMinimums,
  getAmount0Delta,
  getAmount1Delta,
  getAmountsForLiquidity,
  getLiquidityForAmounts,
  mintMinimums,
  normalizeSlippageBps,
  slippageBandSqrtPrices,
};

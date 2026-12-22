/**
 * Importes exactos (BigInt) de una posición de liquidez concentrada y los
 * mínimos que se firman con ellos. Es la misma aritmética que Uniswap v3
 * (SqrtPriceMath / LiquidityAmounts) y v4, que comparten TickMath.
 *
 * Regla de los mínimos (decrease como burnAmountsWithSlippage del SDK de
 * Uniswap; mint con la variante de mintMinimums): la tx revierte si y solo si el precio del pool sale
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
const { ValidationError } = require('../../errors/app-error');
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

/** LiquidityAmounts.getLiquidityForAmounts: la liquidez que dan unos importes a ese precio (hacia abajo). */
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

/**
 * Slippage en bps como BigInt. Sin dato (null, undefined, ''), el de por
 * defecto. 0 vale (mínimo = lo esperado). Lo que no sea un entero en
 * [0, MAX_SLIPPAGE_BPS] es un error del que llama: se rechaza en vez de
 * acotarlo en silencio.
 */
function normalizeSlippageBps(slippageBps, defaultBps) {
  if (slippageBps == null || slippageBps === '') return BigInt(defaultBps);
  const numeric = typeof slippageBps === 'number' || typeof slippageBps === 'string' ? Number(slippageBps) : NaN;
  if (!Number.isInteger(numeric) || numeric < 0 || numeric > MAX_SLIPPAGE_BPS) {
    throw new ValidationError(`slippageBps inválido: ${String(slippageBps)}. Debe ser un entero entre 0 y ${MAX_SLIPPAGE_BPS}.`);
  }
  return BigInt(numeric);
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

function maxOf(...values) {
  return values.reduce((a, b) => (b > a ? b : a));
}

function clampSqrt(value, lower, upper) {
  if (value < lower) return lower;
  if (value > upper) return upper;
  return value;
}

/**
 * Mínimos (y deseados acotados) de un mint v3 con `amount0Desired` y
 * `amount1Desired` fijos. El NonfungiblePositionManager calcula la liquidez con
 * los deseados al precio de ejecución (hacia abajo) y el pool cobra lo que esa
 * liquidez pide (hacia arriba). Lo que usa de token0 baja al subir el precio y
 * lo de token1 sube.
 *
 * Regla: la tx revierte si y solo si el precio sale de ±s alrededor de
 * `sqrtPriceX96`, salvo un margen de redondeo de unos wei.
 * - Mínimos: lo que el contrato usaría en los bordes de la banda (y al precio
 *   actual), menos un margen de redondeo: lo que vale, en ese token y donde
 *   más vale dentro de la banda, el error con el que el NPM redondea la
 *   liquidez. Ese redondeo hace que lo usado oscile entre precios vecinos; sin
 *   el margen, algunos precios dentro de la banda revertían (revisión, I1).
 * - Deseados: cada uno se acota a lo máximo que el contrato puede usar dentro
 *   de la banda (token0 en el borde bajo, token1 en el alto, más el mismo
 *   margen). Dentro de la banda no cambia nada; fuera, el lado que sobraba
 *   pasa a limitar y el otro cae bajo su mínimo, así que revierte. Sin esa
 *   cota, con deseados fuera de proporción el lado sobrante no protegía nada
 *   hasta mucho más allá de s (revisión, I2).
 * Devuelve { amount0Desired, amount1Desired, amount0Min, amount1Min, liquidity }.
 */
function mintMinimums({ sqrtPriceX96, tickLower, tickUpper, amount0Desired, amount1Desired, slippageBps }) {
  const [sqrtLower, sqrtUpper] = rangeSqrtPrices(tickLower, tickUpper);
  const sqrtPrice = BigInt(sqrtPriceX96);
  const band = slippageBandSqrtPrices(sqrtPrice, slippageBps);
  const usedAt = (sqrt, desired0, desired1, roundUp) => getAmountsForLiquidity({
    sqrtPriceX96: sqrt,
    tickLower,
    tickUpper,
    liquidity: getLiquidityForAmounts({ sqrtPriceX96: sqrt, tickLower, tickUpper, amount0: desired0, amount1: desired1 }),
    roundUp,
  });

  const desired0 = BigInt(amount0Desired);
  const desired1 = BigInt(amount1Desired);
  const samples = [band.lower, sqrtPrice, band.upper];

  // Margen de redondeo, en unidades de liquidez. El NPM pierde hasta 1 al
  // redondear la liquidez, y en el lado token0 además el error de
  // floor(sqrtA·sqrtB/Q96): relativo Q96/(sqrtA·sqrtB), que con precios
  // brutos chicos (WETH/WBTC) y mucha liquidez son miles de unidades. Se acota
  // con la liquidez más alta posible en la banda (token0 da más liquidez arriba
  // y token1 abajo) y el sqrtPrice más bajo dentro del rango.
  const lowest = clampSqrt(band.lower, sqrtLower, sqrtUpper);
  const highest = clampSqrt(band.upper, sqrtLower, sqrtUpper);
  const liquidityBound = minOf(
    highest < sqrtUpper ? mulDiv(desired0, mulDiv(highest, sqrtUpper, Q96), sqrtUpper - highest) : desired0 * Q96,
    lowest > sqrtLower ? mulDiv(desired1, Q96, lowest - sqrtLower) : desired1 * Q96,
  ) + 1n;
  const slackLiquidity = mulDiv(liquidityBound, Q96, mulDiv(lowest, sqrtUpper, 1n)) + 2n;
  // Ese margen en cada token, donde más vale dentro de la banda: token0 crece
  // al bajar el precio, token1 al subir.
  const margin0 = (lowest < sqrtUpper ? getAmount0Delta(lowest, sqrtUpper, slackLiquidity, true) : 0n) + 1n;
  const margin1 = (highest > sqrtLower ? getAmount1Delta(sqrtLower, highest, slackLiquidity, true) : 0n) + 1n;

  const most = samples.map((sqrt) => usedAt(sqrt, desired0, desired1, true));
  const capped0 = minOf(desired0, maxOf(...most.map((u) => u.amount0)) + margin0);
  const capped1 = minOf(desired1, maxOf(...most.map((u) => u.amount1)) + margin1);

  const least = samples.map((sqrt) => usedAt(sqrt, capped0, capped1, false));
  const floorAt = (value, margin) => (value > margin ? value - margin : 0n);
  return {
    amount0Desired: capped0,
    amount1Desired: capped1,
    amount0Min: floorAt(minOf(...least.map((u) => u.amount0)), margin0),
    amount1Min: floorAt(minOf(...least.map((u) => u.amount1)), margin1),
    liquidity: getLiquidityForAmounts({ sqrtPriceX96: sqrtPrice, tickLower, tickUpper, amount0: capped0, amount1: capped1 }),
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

// Caracterizacion de la matematica de liquidez del LP (unidad 3 del refactor).
//
// Hay dos `liquidityToTokenAmounts`: la exportada por `uniswap/pool-math` (la
// usan el escaneo de posiciones y las acciones de Uniswap) y una privada de
// `delta-neutral-math.service` (la usa `calculatePoolValueAtPrice`, que
// dimensiona coberturas). El codigo es el mismo, pero cada una redondea con su
// propio `compactNumber(x, 8)`: `Number(x.toFixed(8))` en pool-math y
// `Math.round(x * 1e8) / 1e8` en delta-neutral. Esos dos redondeos no siempre
// coinciden en el ultimo decimal (ver el ultimo test), asi que las dos copias
// NO se han unificado: cambiar cualquiera mueve el tamano de una cobertura.
// Este archivo fija lo que devuelve cada una hoy sobre una rejilla de entradas.
//
// Regenerar las referencias (solo sobre el codigo anterior a un cambio que se
// quiera probar neutral): WRITE_LIQUIDITY_GOLDEN=1 node --test <este archivo>
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const poolMath = require('../src/services/uniswap/pool-math');
const dnMath = require('../src/services/delta-neutral-math.service');

const GOLDEN = path.join(__dirname, 'fixtures', 'liquidity-math-golden.json');
const WRITE = !!process.env.WRITE_LIQUIDITY_GOLDEN;

// Math.pow puede cambiar el ultimo bit entre versiones de V8 (Node 22 en CI,
// Node 24 en local difieren en algun caso de la rejilla). Por eso se admite
// una diferencia de pocos ulps (la unidad del ultimo bit del double). Es
// mucho menos que el 1e-8 en que difieren los dos redondeos a 8 decimales
// para cualquier cantidad por debajo de ~1e7, asi que cambiar el redondeo de
// cualquiera de las dos copias si rompe esta rejilla. null y 0 se exigen
// exactos porque son ramas, no aritmetica.
const MAX_ULPS = 4;

function ulp(value) {
  return 2 ** (Math.floor(Math.log2(Math.abs(value))) - 52);
}

function assertSameNumber(actual, expected, label) {
  if (expected === null || actual === null || expected === 0 || actual === 0) {
    assert.equal(actual, expected, label);
    return;
  }
  assert.ok(
    Math.abs(actual - expected) <= MAX_ULPS * ulp(expected),
    `${label}: ${actual} != ${expected}`,
  );
}

function assertSameShape(actual, expected, label) {
  assert.deepEqual(Object.keys(actual ?? {}).sort(), Object.keys(expected ?? {}).sort(), label);
  if (expected === null) {
    assert.equal(actual, null, label);
    return;
  }
  for (const key of Object.keys(expected)) {
    assertSameNumber(actual[key], expected[key], `${label}.${key}`);
  }
}

// --- rejilla de liquidityToTokenAmounts (pool-math) ---

const TICKS = [-887272, -200967, -60, 0, 60, 195000, 887272];
const VALID_LIQUIDITIES = [1, '158615787626032', '3402823669209384634633746074317682'];
const DECIMALS = [[18, 6], [6, 18], [8, 6], [18, 18]];

function poolMathGrid() {
  const cases = [];
  for (const [token0Decimals, token1Decimals] of DECIMALS) {
    for (const liquidity of VALID_LIQUIDITIES) {
      for (let i = 0; i < TICKS.length; i += 1) {
        for (let j = i + 1; j < TICKS.length; j += 1) {
          const tickLower = TICKS[i];
          const tickUpper = TICKS[j];
          const mid = Math.round((tickLower + tickUpper) / 2);
          // Debajo, en el borde inferior, dentro, en el borde superior, encima.
          for (const tickCurrent of [tickLower - 1, tickLower, mid, tickUpper, tickUpper + 1]) {
            cases.push({ liquidity, tickCurrent, tickLower, tickUpper, token0Decimals, token1Decimals });
          }
          // sqrtPriceX96 manda sobre tickCurrent cuando viene.
          cases.push({
            liquidity,
            sqrtPriceX96: String(Math.pow(1.0001, (mid + 0.37) / 2) * 2 ** 96),
            tickCurrent: tickLower - 1,
            tickLower,
            tickUpper,
            token0Decimals,
            token1Decimals,
          });
        }
      }
    }
  }
  // Rango invertido: se ordena solo.
  cases.push({ liquidity: '158615787626032', tickCurrent: 0, tickLower: 60, tickUpper: -60, token0Decimals: 18, token1Decimals: 6 });
  // Rango de ancho cero.
  cases.push({ liquidity: '158615787626032', tickCurrent: 0, tickLower: 60, tickUpper: 60, token0Decimals: 18, token1Decimals: 6 });
  // Guardas: cada una devuelve { amount0: null, amount1: null }.
  const base = { tickCurrent: 0, tickLower: -60, tickUpper: 60, token0Decimals: 18, token1Decimals: 6 };
  for (const liquidity of [0, -5, '0', 'abc', null, undefined, NaN, Infinity]) {
    cases.push({ ...base, liquidity });
  }
  for (const sqrtPriceX96 of ['0', '-1', 'x', Infinity]) {
    cases.push({ ...base, liquidity: '158615787626032', sqrtPriceX96 });
  }
  cases.push({ ...base, liquidity: '158615787626032', tickCurrent: null });
  cases.push({ ...base, liquidity: '158615787626032', tickCurrent: undefined });
  cases.push({ ...base, liquidity: '158615787626032', tickLower: 'x' });
  cases.push({ ...base, liquidity: '158615787626032', tickUpper: undefined });
  // Ticks fuera del rango representable: el sqrt se va a 0 o a Infinity.
  cases.push({ ...base, liquidity: '158615787626032', tickLower: -1e9 });
  cases.push({ ...base, liquidity: '158615787626032', tickUpper: 1e9 });
  cases.push({ ...base, liquidity: '158615787626032', tickUpper: -1e9 });
  return cases;
}

// --- rejilla de calculatePoolValueAtPrice (copia de delta-neutral) ---

const USDC = { symbol: 'USDC', decimals: 6 };
const WETH = { symbol: 'WETH', decimals: 18 };
const WBTC = { symbol: 'WBTC', decimals: 8 };

function tickForUsdPrice(usdPrice, token0, token1, stableIsToken0) {
  // Precio del pool: token1 por token0, en unidades crudas.
  const poolPrice = stableIsToken0 ? 1 / usdPrice : usdPrice;
  return Math.round(Math.log(poolPrice * 10 ** (token1.decimals - token0.decimals)) / Math.log(1.0001));
}

function dnGrid() {
  const cases = [];
  const pools = [
    { token0: WETH, token1: USDC, center: 3000 },
    { token0: USDC, token1: WETH, center: 3000 },
    { token0: WBTC, token1: USDC, center: 95000 },
    { token0: USDC, token1: WBTC, center: 95000 },
  ];
  for (const pool of pools) {
    const stableIsToken0 = pool.token0 === USDC;
    const orientation = dnMath.resolveDeltaNeutralOrientation({ token0: pool.token0, token1: pool.token1 });
    for (const widthPct of [0.001, 0.05, 0.3]) {
      const lowUsd = pool.center * (1 - widthPct);
      const highUsd = pool.center * (1 + widthPct);
      const a = tickForUsdPrice(lowUsd, pool.token0, pool.token1, stableIsToken0);
      const b = tickForUsdPrice(highUsd, pool.token0, pool.token1, stableIsToken0);
      for (const liquidity of ['1', '158615787626032', '3402823669209384634633746074317682']) {
        for (const fees of [null, { unclaimedFees0: '0.0123', unclaimedFees1: '45.67' }]) {
          const snapshot = {
            token0: pool.token0,
            token1: pool.token1,
            liquidity,
            tickLower: Math.min(a, b),
            tickUpper: Math.max(a, b),
            ...(fees || {}),
          };
          for (const priceFactor of [0.5, 1 - widthPct, 1 - widthPct / 2, 1, 1 + widthPct / 3, 1 + widthPct, 2]) {
            cases.push({ snapshot, orientation, volatilePriceUsd: pool.center * priceFactor });
          }
        }
      }
    }
  }
  const orientation = dnMath.resolveDeltaNeutralOrientation({ token0: WETH, token1: USDC });
  const snapshot = { token0: WETH, token1: USDC, liquidity: '158615787626032', tickLower: -200000, tickUpper: -190000 };
  for (const volatilePriceUsd of [0, -1, NaN, 'x']) {
    cases.push({ snapshot, orientation, volatilePriceUsd });
  }
  cases.push({ snapshot: { ...snapshot, liquidity: '0' }, orientation, volatilePriceUsd: 3000 });
  // Casos donde Math.round(x * 1e8) / 1e8 y toFixed(8) dan distinto ultimo
  // decimal: fijan el redondeo propio de la copia de delta-neutral.
  for (const [token0, token1, liquidity, tickLower, tickUpper, volatilePriceUsd] of [
    [WETH, USDC, '706427647626406500', -199853, -193616, 3165.86],
    [USDC, WETH, '262320830683426800', 195083, 197586, 3341.38],
    [WBTC, USDC, '29966099062001764', 65182, 71093, 108163.28],
    [USDC, WBTC, '880946203954693', -68855, -68273, 94977.64],
  ]) {
    cases.push({
      snapshot: { token0, token1, liquidity, tickLower, tickUpper },
      orientation: dnMath.resolveDeltaNeutralOrientation({ token0, token1 }),
      volatilePriceUsd,
    });
  }
  // Rango guardado al reves: se ordena solo.
  cases.push({ snapshot: { ...snapshot, tickLower: -190000, tickUpper: -200000 }, orientation, volatilePriceUsd: 3000 });
  // Sin decimales en el snapshot: se asume 18 para ambos tokens.
  cases.push({ snapshot: { ...snapshot, token0: { symbol: 'WETH' }, token1: { symbol: 'USDC' } }, orientation, volatilePriceUsd: 3000 });
  return cases;
}

function loadGolden() {
  return fs.existsSync(GOLDEN) ? JSON.parse(fs.readFileSync(GOLDEN, 'utf8')) : {};
}

function writeGolden(key, value) {
  const all = loadGolden();
  all[key] = value;
  fs.writeFileSync(GOLDEN, `${JSON.stringify(all)}\n`);
}

test('pool-math liquidityToTokenAmounts: rejilla de rangos, ticks, liquidez y decimales', () => {
  const cases = poolMathGrid();
  const outputs = cases.map((input) => poolMath.liquidityToTokenAmounts(input));
  if (WRITE) writeGolden('poolMathLiquidityToTokenAmounts', outputs);
  const golden = loadGolden().poolMathLiquidityToTokenAmounts;
  assert.equal(outputs.length, golden.length);
  outputs.forEach((out, i) => assertSameShape(out, golden[i], `caso ${i} ${JSON.stringify(cases[i])}`));
  // La rejilla cubre las tres ramas y las guardas.
  assert.ok(golden.some((g) => g.amount0 > 0 && g.amount1 === 0), 'falta la rama debajo del rango');
  assert.ok(golden.some((g) => g.amount0 > 0 && g.amount1 > 0), 'falta la rama dentro del rango');
  assert.ok(golden.some((g) => g.amount0 === 0 && g.amount1 > 0), 'falta la rama encima del rango');
  assert.ok(golden.some((g) => g.amount0 === null && g.amount1 === null), 'faltan las guardas');
});

test('pool-math liquidityToTokenAmounts: valores concretos de un ETH/USDC real', () => {
  // Pool ETH/USDC 0.30% (tick -200967) de uniswap-position-math.test.js.
  const out = poolMath.liquidityToTokenAmounts({
    liquidity: '157734408893455',
    sqrtPriceX96: '3429045923241452434882560',
    tickLower: -201120,
    tickUpper: -200820,
    token0Decimals: 18,
    token1Decimals: 6,
  });
  // Es la liquidez que se estima para 0.0275956 ETH + 52.312 USDC: el USDC
  // vuelve exacto y el ETH que sobraba no entra en la posicion.
  assertSameNumber(out.amount0, 0.02653317, 'amount0');
  assertSameNumber(out.amount1, 52.312, 'amount1');
  // En el borde inferior todo es token0; en el superior todo token1.
  const atLower = poolMath.liquidityToTokenAmounts({
    liquidity: '157734408893455', tickCurrent: -201120, tickLower: -201120, tickUpper: -200820, token0Decimals: 18, token1Decimals: 6,
  });
  assert.equal(atLower.amount1, 0);
  assert.ok(atLower.amount0 > 0);
  const atUpper = poolMath.liquidityToTokenAmounts({
    liquidity: '157734408893455', tickCurrent: -200820, tickLower: -201120, tickUpper: -200820, token0Decimals: 18, token1Decimals: 6,
  });
  assert.equal(atUpper.amount0, 0);
  assert.ok(atUpper.amount1 > 0);
});

test('delta-neutral calculatePoolValueAtPrice: rejilla de pools, rangos y precios', () => {
  const cases = dnGrid();
  const outputs = cases.map(({ snapshot, orientation, volatilePriceUsd }) => (
    dnMath.calculatePoolValueAtPrice(snapshot, orientation, volatilePriceUsd)
  ));
  if (WRITE) writeGolden('deltaNeutralCalculatePoolValueAtPrice', outputs);
  const golden = loadGolden().deltaNeutralCalculatePoolValueAtPrice;
  assert.equal(outputs.length, golden.length);
  outputs.forEach((out, i) => assertSameShape(out, golden[i], `caso ${i}`));
  assert.ok(golden.some((g) => g === null), 'faltan los casos sin precio valido');
  assert.ok(golden.some((g) => g && g.stableAmount === 0), 'falta un caso todo volatil');
  assert.ok(golden.some((g) => g && g.volatileAmount === 0), 'falta un caso todo estable');
});

test('delta-neutral calculatePoolValueAtPrice: sin liquidez valida el pool vale solo sus fees', () => {
  // liquidityToTokenAmounts devuelve { amount0: null, amount1: null } en sus
  // guardas, y calculatePoolValueAtPrice hace Number(null) === 0: el chequeo
  // de finitud que deberia devolver null no salta nunca por esas guardas.
  const orientation = dnMath.resolveDeltaNeutralOrientation({ token0: WETH, token1: USDC });
  const base = {
    token0: WETH, token1: USDC, tickLower: -200000, tickUpper: -190000, unclaimedFees0: '0.5', unclaimedFees1: '10',
  };
  for (const liquidity of [undefined, null, '0', 'abc', '-5']) {
    assert.deepEqual(
      dnMath.calculatePoolValueAtPrice({ ...base, liquidity }, orientation, 3000),
      { stableAmount: 10, volatileAmount: 0.5, poolValueUsd: 1510 },
      `liquidity ${String(liquidity)}`,
    );
  }
  assert.deepEqual(
    dnMath.calculatePoolValueAtPrice({ ...base, liquidity: '158615787626032', tickUpper: 'x' }, orientation, 3000),
    { stableAmount: 10, volatileAmount: 0.5, poolValueUsd: 1510 },
    'tick no numerico',
  );
});

test.todo('delta-neutral calculatePoolValueAtPrice: con liquidez o ticks invalidos deberia devolver null, no el valor de las fees');

test('tickToRawSqrtRatio y sqrtPriceX96ToFloat: valores y guardas', () => {
  assert.equal(poolMath.tickToRawSqrtRatio(0), 1);
  assertSameNumber(poolMath.tickToRawSqrtRatio(60), Math.sqrt(1.0001 ** 60), 'tick 60');
  assertSameNumber(poolMath.tickToRawSqrtRatio('-200967'), Math.pow(1.0001, -200967 / 2), 'tick como string');
  assert.ok(Number.isNaN(poolMath.tickToRawSqrtRatio('x')));
  assert.ok(Number.isNaN(poolMath.tickToRawSqrtRatio(undefined)));
  assert.equal(poolMath.tickToRawSqrtRatio(null), 1, 'null cuenta como tick 0');

  assert.equal(poolMath.sqrtPriceX96ToFloat(String(2 ** 96)), 1);
  assert.equal(poolMath.sqrtPriceX96ToFloat('79228162514264337593543950336'), 1);
  assertSameNumber(poolMath.sqrtPriceX96ToFloat('3429045923241452434882560'), 3429045923241452434882560 / 2 ** 96, 'eth/usdc');
  for (const bad of ['0', '-1', 'x', null, undefined, Infinity, NaN]) {
    assert.equal(poolMath.sqrtPriceX96ToFloat(bad), null, `entrada ${String(bad)}`);
  }
});

test('los dos redondeos a 8 decimales no coinciden siempre (por eso no se unifican)', () => {
  // Valor crudo de amount0 de un caso real de la rejilla de comparacion:
  // pool-math redondea con toFixed (sobre el binario exacto) y delta-neutral
  // con Math.round(x * 1e8) / 1e8 (el producto ya redondea). Mismo pool, misma
  // liquidez y precio: 91154.51754527 contra 91154.51754528.
  const raw = 91154.517545275;
  assert.equal(poolMath.compactNumber(raw, 8), Number(raw.toFixed(8)));
  assert.notEqual(Number(raw.toFixed(8)), Math.round(raw * 1e8) / 1e8);
});

/**
 * Revision 2, m-13: una sola lista de estables en el servidor. Las copias
 * (calculo delta-neutral, precios de Uniswap, tiempo en rango) se separaban, y
 * la negativa "sin par estable/volatil" rechazaba p. ej. WETH/USDS.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const dnMath = require('../src/services/delta-neutral-math.service');
const pricing = require('../src/services/uniswap/pricing');
const timeInRange = require('../src/services/time-in-range.service');

const REQUIRED = ['USDC', 'USDT', 'DAI', 'USDe', 'USDS', 'PYUSD', 'GHO'];

test('las estables pedidas estan en la lista', () => {
  for (const symbol of REQUIRED) {
    assert.equal(dnMath.isStableSymbol(symbol), true, symbol);
    assert.equal(pricing.isStableSymbol(symbol), true, symbol);
  }
});

test('precios de Uniswap y calculo delta-neutral usan la misma lista', () => {
  assert.equal(pricing.STABLE_SYMBOLS, dnMath.STABLE_SYMBOLS);
});

test('tiempo en rango sigue el activo volatil frente a cualquier estable de la lista', () => {
  for (const symbol of REQUIRED) {
    assert.equal(timeInRange.resolveTrackableAsset({ token0: { symbol: 'WETH' }, token1: { symbol } }), 'ETH', symbol);
    assert.equal(timeInRange.shouldInvertPrice({ token0: { symbol }, token1: { symbol: 'WETH' } }, 'ETH'), true, symbol);
  }
});

test('WETH/USDS es un par estable/volatil para las protecciones', () => {
  const orientation = dnMath.resolveDeltaNeutralOrientation({ token0: { symbol: 'WETH' }, token1: { symbol: 'USDS' } });
  assert.equal(orientation.eligible, true);
  assert.equal(orientation.stableTokenIndex, 1);
});

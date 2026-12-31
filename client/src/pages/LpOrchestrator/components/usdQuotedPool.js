// Mismo listado que `STABLE_SYMBOLS` en server/src/services/delta-neutral-math.service.js.
const STABLE_SYMBOLS = new Set([
  'USDC', 'USDC.E', 'USDBC', 'USDT', 'USDT0', 'USD₮0', 'DAI', 'LUSD', 'FDUSD', 'USDE', 'USDG',
  'USDS', 'PYUSD', 'GHO',
]);

function isStable(symbol) {
  return STABLE_SYMBOLS.has(String(symbol || '').trim().toUpperCase());
}

/** Estable al que se cierra un par: el del par o, si no tiene, el de la red. */
export function closeTargetStable({ token0Symbol, token1Symbol, network } = {}) {
  return [token0Symbol, token1Symbol].find(isStable) || (network === 'robinhood' ? 'USDG' : 'USDC');
}

function invert(value) {
  if (value == null) return value;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? 1 / n : value;
}

const FLIPPED_SIDE = { below: 'above', above: 'below' };

/**
 * El pool cotiza token1 por token0. Cuando el estable es token0 (USDC/VVV en
 * Base: la direccion de USDC es menor), el precio sale como "VVV por USDC",
 * ~0.043, y la barra pintaba un rango que nadie reconoce frente a los $23 del
 * activo. Aqui se da la vuelta para que todo se lea en estable por volatil;
 * al invertir, los bordes se cruzan y el lado por el que se sale tambien.
 * Los pools que ya cotizan en estable salen tal cual.
 */
export function toUsdQuotedPool(pool) {
  if (!pool) return pool;
  if (!isStable(pool.priceBaseSymbol) || isStable(pool.priceQuoteSymbol)) return pool;
  return {
    ...pool,
    priceBaseSymbol: pool.priceQuoteSymbol,
    priceQuoteSymbol: pool.priceBaseSymbol,
    rangeLowerPrice: invert(pool.rangeUpperPrice),
    rangeUpperPrice: invert(pool.rangeLowerPrice),
    priceAtOpen: invert(pool.priceAtOpen),
    priceCurrent: invert(pool.priceCurrent),
    currentOutOfRangeSide: FLIPPED_SIDE[pool.currentOutOfRangeSide] ?? pool.currentOutOfRangeSide,
  };
}

/**
 * Modelo puro del formulario de /trade: a partir de lo que la persona escribió
 * y del precio actual, el tamaño en el activo, el nocional y el margen.
 */

export function tradeSizing({ size, denomination, currentPrice, leverage, withdrawable }) {
  const sizeInAsset = size && currentPrice
    ? denomination === 'USDC' ? parseFloat(size) / currentPrice : parseFloat(size)
    : null;
  const notional              = sizeInAsset && currentPrice ? sizeInAsset * currentPrice : null;
  const requiredMargin        = notional ? notional / leverage : null;
  const availableMargin       = parseFloat(withdrawable || 0);
  const hasInsufficientMargin = requiredMargin !== null && requiredMargin > availableMargin;
  return { sizeInAsset, notional, requiredMargin, availableMargin, hasInsufficientMargin };
}

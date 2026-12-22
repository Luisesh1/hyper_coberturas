/**
 * Modelo puro del formulario de /coberturas: tamaño, nocional, margen,
 * validación de entrada/salida y los textos de ayuda que dependen de ellos.
 */

/** Salida automática a ±pct % de la entrada (abajo si es long), o null sin entrada válida. */
export function autoExitPrice({ entryPrice, isLong, pct }) {
  const entry = parseFloat(entryPrice);
  if (!entry || entry <= 0) return null;
  const factor = pct / 100;
  return isLong
    ? (entry * (1 - factor)).toFixed(2)
    : (entry * (1 + factor)).toFixed(2);
}

/** El porcentaje que se puede guardar (0 < n ≤ 100), o null. */
export function parseAutoExitPct(input) {
  const n = parseFloat(input);
  if (!Number.isFinite(n) || n <= 0 || n > 100) return null;
  return n;
}

export function hedgeSizing({ entryPrice, exitPrice, size, denomination, currentPrice, leverage, isLong }) {
  const entryNum    = parseFloat(entryPrice);
  const exitNum     = parseFloat(exitPrice);
  const refPrice    = entryNum > 0 ? entryNum : currentPrice;
  const sizeInAsset = size && refPrice
    ? denomination === 'USDC' ? parseFloat(size) / refPrice : parseFloat(size)
    : null;
  const notional   = sizeInAsset && entryNum ? sizeInAsset * entryNum : null;
  const margin     = notional ? notional / leverage : null;
  const priceValid = entryNum > 0 && exitNum > 0;

  // SHORT: exit > entry (SL arriba); LONG: exit < entry (SL abajo)
  const logicValid = isLong
    ? priceValid && exitNum < entryNum
    : priceValid && exitNum > entryNum;

  return { entryNum, exitNum, sizeInAsset, notional, margin, priceValid, logicValid };
}

/** Cuánto se separa la entrada del precio actual, o si activaría ya. */
export function entryHint({ isLong, entryNum, currentPrice }) {
  if (isLong) {
    return entryNum > currentPrice
      ? `+${((entryNum / currentPrice - 1) * 100).toFixed(2)}% del precio actual`
      : '⚡ Activaria inmediatamente';
  }
  return entryNum < currentPrice
    ? `-${((1 - entryNum / currentPrice) * 100).toFixed(2)}% del precio actual`
    : '⚡ Activaria inmediatamente';
}

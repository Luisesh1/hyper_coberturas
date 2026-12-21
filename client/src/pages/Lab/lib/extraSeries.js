// Las temporalidades de data.extra (contract/params.js TIMEFRAMES), de menor a mayor.
const ORDER = ['1m', '5m', '15m', '1h', '4h', '1d', '1w', '1M'];

/**
 * Aviso si el código lee velas de una temporalidad que no es mayor que la de la
 * estrategia, del mismo activo: no da una visión más amplia. No es un error (no ve
 * el futuro), solo deja de tener sentido. null si no hay nada que decir.
 */
/** `assets`: los activos de la estrategia; una serie que nombra uno de ellos es del mismo activo. */
export function describeExtraSeriesProblem(definition, timeframe, assets = []) {
  const own = ORDER.indexOf(timeframe);
  if (own === -1) return null;
  const mine = new Set(assets.map((asset) => String(asset).trim().toUpperCase()));
  const isMine = (asset) => !asset || mine.has(asset.toUpperCase());
  const same = (definition?.data?.extra ?? []).find((series) => isMine(series.asset) && ORDER.indexOf(series.timeframe) <= own);
  if (!same) return null;
  const shorter = ORDER[ORDER.indexOf(same.timeframe) - 1];
  return `El código lee velas de ${same.timeframe} y la estrategia es de ${timeframe}: esas velas no son más largas, así que no marcan una tendencia más amplia. `
    + (shorter ? `Elige una temporalidad menor que ${same.timeframe}, como ${shorter}.` : 'Cambia la serie extra por una mayor.');
}

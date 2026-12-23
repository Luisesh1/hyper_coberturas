// Mapping functions moved to repositories/hedge.mapper.js
// Re-exported here for backward compatibility
const { normalizeStatus, rowToHedge } = require('../repositories/hedge.mapper');

function getTrackedPositionSize(hedge) {
  return hedge.positionSize && hedge.positionSize > 0
    ? hedge.positionSize
    : hedge.size;
}

/**
 * Clave de un activo para compararlo: los hedges lo guardan en mayusculas y
 * Hyperliquid no siempre (`kPEPE`, `kSHIB`, `kBONK`). La unica normalizacion.
 */
function assetKey(asset) {
  return String(asset ?? '').toUpperCase();
}

/** Mid de `asset` en un mapa de allMids: la clave exacta y, si no, por assetKey. */
function midForAsset(mids, asset) {
  if (!mids) return undefined;
  if (mids[asset] !== undefined) return mids[asset];
  const key = assetKey(asset);
  const found = Object.keys(mids).find((coin) => assetKey(coin) === key);
  return found === undefined ? undefined : mids[found];
}

module.exports = {
  assetKey,
  midForAsset,
  normalizeStatus,
  rowToHedge,
  getTrackedPositionSize,
};

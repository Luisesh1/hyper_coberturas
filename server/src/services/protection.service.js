const { formatPrice, formatSize } = require('../utils/format');
const { formatSteps } = require('../utils/size-steps');

async function placePositionProtection({
  hl,
  asset,
  side,
  size,
  slPrice,
  tpPrice,
  slCloid = null,
  tpCloid = null,
  exactSteps = false,
}) {
  const assetName = asset.toUpperCase();
  const requestedSize = size != null ? Math.abs(parseFloat(size)) : null;

  if (!slPrice && !tpPrice) {
    throw new Error('Debes indicar al menos slPrice o tpPrice');
  }

  const [assetMeta, pos] = await Promise.all([
    hl.getAssetMeta(assetName),
    hl.getPosition(assetName),
  ]);

  if (!pos || parseFloat(pos.szi) === 0) {
    throw new Error(`No existe posicion abierta en ${assetName}`);
  }

  const positionSize = Math.abs(parseFloat(pos.szi));
  if (!Number.isFinite(positionSize) || positionSize <= 0) {
    throw new Error(`Tamaño de posicion invalido en ${assetName}`);
  }

  const positionSide = parseFloat(pos.szi) > 0 ? 'long' : 'short';
  if (side && side !== positionSide) {
    throw new Error(
      `La posicion abierta en ${assetName} es ${positionSide}, no ${side}`
    );
  }

  const sizeToProtect = requestedSize
    ? Math.min(requestedSize, positionSize)
    : positionSize;

  if (!Number.isFinite(sizeToProtect) || sizeToProtect <= 0) {
    throw new Error(`Tamaño a proteger invalido en ${assetName}`);
  }

  // `exactSteps`: la cantidad ya va en pasos del activo (bots `parity`). Las coberturas, formatSize.
  const wireSize = exactSteps ? formatSteps(sizeToProtect, assetMeta.szDecimals) : formatSize(sizeToProtect, assetMeta.szDecimals);
  const isLong = positionSide === 'long';
  const results = {
    asset: assetName,
    positionSide,
    positionSize,
    protectedSize: sizeToProtect,
  };

  if (slPrice) {
    results.slOid = await hl.placeSL({
      assetIndex: assetMeta.index,
      isBuy: !isLong,
      size: wireSize,
      triggerPx: formatPrice(parseFloat(slPrice)),
      isMarket: true,
      ...(slCloid && { cloid: slCloid }),
    });
  }

  if (tpPrice) {
    results.tpOid = await hl.placeTP({
      assetIndex: assetMeta.index,
      isBuy: !isLong,
      size: wireSize,
      triggerPx: formatPrice(parseFloat(tpPrice)),
      ...(tpCloid && { cloid: tpCloid }),
    });
  }

  return results;
}

module.exports = { placePositionProtection };

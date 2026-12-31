/**
 * Retomar un cierre a estable cortado a la mitad.
 *
 * El retiro va primero: si algo falla después, el LP ya está vacío y los
 * tokens en la wallet. «Reintentar» solo convierte lo que falta: el servidor lo
 * calcula con los recibos de las txs enviadas, así que se le mandan todas,
 * incluida una que no se llegó a confirmar.
 */
const NEVER_MOVED_FUNDS = new Set(['tx_reverted', 'tx_cancelled']);

// La posición es la del plan firmado, no la del formulario: el servidor pudo
// haberla corregido al prepararlo.
export function positionOfPlan({ network, version, walletAddress, positionIdentifier }) {
  return { network, version, walletAddress, positionIdentifier };
}

export function buildCloseResume({ prepareData, completed, txHashes = [], errorCode = null, previous = null }) {
  const prior = previous?.withdrawTxHashes || [];
  const sent = txHashes.filter(Boolean);
  if (prior.length === 0) {
    const withdrawIndex = prepareData?.conversionAfterTx;
    if (!Number.isInteger(withdrawIndex)) return null;
    const withdrawn = completed > withdrawIndex;
    const unconfirmed = sent.length > withdrawIndex && !NEVER_MOVED_FUNDS.has(errorCode);
    if (!withdrawn && !unconfirmed) return null;
  }
  return { position: positionOfPlan(prepareData), withdrawTxHashes: [...new Set([...prior, ...sent])] };
}

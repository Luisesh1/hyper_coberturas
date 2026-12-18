/**
 * Activos que cotizan en Hyperliquid, sin pedirlos: los nombres del aviso de precios
 * que el servidor ya recibe por WebSocket para las coberturas.
 */
const hlWsClient = require('../../websocket/hyperliquidWs');
const { ValidationError } = require('../../errors/app-error');

// Los avisos llegan cada pocos segundos. Una lista más vieja puede no tener lo recién listado.
const MAX_AGE_MS = 10 * 60_000;

let mids = {};
let receivedAt = 0;

hlWsClient.addSubscriber((message) => {
  if (message?.channel !== 'allMids' || !message.data?.mids) return;
  mids = message.data.mids;
  receivedAt = Date.now();
});

/**
 * ValidationError si el activo no está en la lista. Sin lista reciente no se sabe, y
 * se admite; tampoco se comprueban los de otros mercados («mercado:ACTIVO»), que no salen en ella.
 */
function assertListed(asset) {
  if (Date.now() - receivedAt > MAX_AGE_MS || asset.includes(':') || Object.hasOwn(mids, asset)) return;
  const similar = Object.keys(mids).find((name) => name.toLowerCase() === asset.toLowerCase());
  throw new ValidationError(`${asset} no está en Hyperliquid.${similar ? ` ¿Querías decir ${similar}?` : ''}`);
}

module.exports = { assertListed };

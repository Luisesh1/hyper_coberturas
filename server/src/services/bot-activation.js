/**
 * Interruptor BOTS_LIVE_ACTIVATION_ENABLED: si un usuario puede activar bots con
 * dinero real. Solo se consulta al activar. Cargar al arrancar los que ya estaban
 * activos, pausar, proteger y cerrar no pasan por aquí.
 */
const config = require('../config');
const { AppError } = require('../errors/app-error');

const BLOCK = {
  code: 'BOT_LIVE_ACTIVATION_DISABLED',
  message: 'Activar bots con dinero real está desactivado por ahora en este servidor.',
};

/** Por qué no se puede activar ningún bot, o null. La red es la misma para todas las cuentas. */
function getActivationBlock() {
  return config.hyperliquid.isTestnet || config.bots.liveActivationEnabled ? null : BLOCK;
}

function assertActivationAllowed() {
  const block = getActivationBlock();
  if (block) throw new AppError(block.message, { status: 403, code: block.code });
}

module.exports = { assertActivationAllowed, getActivationBlock };

/**
 * Interruptores BOTS_LIVE_ACTIVATION_ENABLED (si un usuario puede activar bots con
 * dinero real) y BOTS_PARITY_ENABLED (si puede activar uno con la ejecución nueva).
 * Solo se consultan al activar. Cargar al arrancar los que ya estaban activos,
 * pausar, proteger y cerrar no pasan por aquí.
 */
const config = require('../config');
const { AppError } = require('../errors/app-error');

const BLOCK = {
  code: 'BOT_LIVE_ACTIVATION_DISABLED',
  message: 'Activar bots con dinero real está desactivado por ahora en este servidor.',
};

const PARITY_BLOCK = {
  code: 'BOT_PARITY_DISABLED',
  message: 'Este bot usa la ejecución nueva, que aún no está activada en este servidor: no se puede activar todavía.',
};

/**
 * Por qué no se puede activar `bot` (o ningún bot, sin él), o null. La red es la
 * misma para todas las cuentas; la ejecución nueva necesita además su interruptor.
 */
function getActivationBlock(bot = null) {
  if (bot?.executionProfile === 'parity' && !config.bots.parityEnabled) return PARITY_BLOCK;
  return config.hyperliquid.isTestnet || config.bots.liveActivationEnabled ? null : BLOCK;
}

function assertActivationAllowed(bot = null) {
  const block = getActivationBlock(bot);
  if (block) throw new AppError(block.message, { status: 403, code: block.code });
}

module.exports = { assertActivationAllowed, getActivationBlock };

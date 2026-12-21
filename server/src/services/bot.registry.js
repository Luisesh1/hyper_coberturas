/**
 * bot.registry.js
 *
 * Mantiene una instancia de BotRuntime por usuario y bot.
 * Gestiona el ciclo de vida (activate, pause, stop) de cada bot.
 */

const botsRepository = require('../repositories/bots.repository');
const { BotRuntime } = require('./bot.service');
const botFills = require('./lab/bot-fills.service');
const { assertActivationAllowed } = require('./bot-activation');
const liveGates = require('./lab/live-gates');
const logger = require('./logger.service');
const tgRegistry = require('./telegram.registry');
const { AppError, NotFoundError, ValidationError } = require('../errors/app-error');
const { createRegistry } = require('./registry.factory');

const registry = createRegistry({
  name: 'BotRegistry',
  keyFn: (userId, botId) => `${userId}:${botId}`,
  async buildFn(userId, botId) {
    const [row, tg] = await Promise.all([
      botsRepository.getById(userId, botId),
      tgRegistry.getOrCreate(userId),
    ]);
    // Una sombra nunca tiene runtime de bot real: la corre lab/shadow-runtime.js, sin exchange.
    if (!row || (row.mode ?? 'live') !== 'live') throw new NotFoundError('Bot no encontrado');
    const runtime = new BotRuntime(userId, row, { tg, fills: botFills });
    if (runtime.bot.status === 'active') runtime.startLoop();
    return runtime;
  },
  destroyFn(runtime) {
    runtime.destroy();
  },
});

/**
 * Hay ejecuciones nuevas de un bot. Si su runtime está cargado, solo él cambia la
 * posición registrada. Si no (en pausa al reiniciar el servidor), lo hace uno de paso,
 * que no arranca nada ni queda cargado: si no, se seguiría viendo una posición ya
 * cerrada. Uno activo sin cargar no se toca: la revisa al evaluar.
 */
async function applyStoredFills(userId, botId) {
  const loaded = registry.get(userId, botId);
  if (loaded) {
    await loaded.applyFills();
    return;
  }
  const row = await botsRepository.getById(userId, botId);
  if (!row?.managed_position_json || row.status === 'active') return;
  await new BotRuntime(userId, row, { fills: botFills })._applyFillsToRecord();
}

botFills.onStored(({ userId, botId }) => {
  applyStoredFills(userId, botId)
    .catch((err) => logger.warn('bot apply fills failed', { botId, error: err.message }));
});

async function getOrCreateActiveForUser(userId) {
  const rows = await botsRepository.listActiveByUser(userId);
  return Promise.all(rows.map((row) => registry.getOrCreate(userId, row.id)));
}

/**
 * La activación que pide un usuario. `updatedAt` (opcional): el del bot que vio. Si
 * cambió desde entonces, o cambian sus ajustes mientras se activa, se rechaza.
 * Exige los requisitos para operar en real (live-gates.js) con los datos de ahora; sin
 * cumplirlos, `waiverReason` los exceptúa (salvo el de cuenta) y queda la decisión.
 */
async function activate(userId, botId, { updatedAt = null, waiverReason = null } = {}) {
  const row = await botsRepository.getById(userId, botId);
  if (!row) throw new NotFoundError('Bot no encontrado');
  assertActivationAllowed();
  // `updated_at` es un BIGINT en milisegundos: cabe exacto en un número.
  if (updatedAt != null && Number(row.updated_at) !== Number(updatedAt)) {
    throw new AppError('El bot cambió después de mostrarte sus ajustes. Vuelve a activarlo para ver los de ahora.', {
      status: 409, code: 'BOT_CHANGED',
    });
  }
  const collisionCount = await botsRepository.countOtherActiveByAsset(
    userId, row.hyperliquid_account_id, row.asset, botId,
  );
  if (collisionCount > 0) {
    throw new ValidationError(botsRepository.ASSET_TAKEN);
  }
  const checked = await liveGates.checkLiveGates(userId, {
    versionId: row.strategy_version_id, asset: row.asset, timeframe: row.timeframe,
    accountId: row.hyperliquid_account_id, botId: row.id, waiverReason,
  });
  if (checked.decision === 'excepcion') {
    await liveGates.recordWaiver({ userId, botId: row.id, versionId: row.strategy_version_id, waiverReason: checked.waiverReason, gates: checked.gates });
  }
  const runtime = await registry.getOrCreate(userId, botId);
  return runtime.activate({ settings: updatedAt == null ? null : row });
}

async function pause(userId, botId) {
  const runtime = await registry.getOrCreate(userId, botId);
  return runtime.pause();
}

async function stop(userId, botId) {
  const runtime = await registry.getOrCreate(userId, botId);
  return runtime.stop();
}

/** Parada pedida que aún no consta en la base ('paused' o 'stopped'), o null. */
function getPendingStop(userId, botId) {
  return registry.get(userId, botId)?.pendingStop ?? null;
}

/** Apagado ordenado: un último intento de guardar las paradas pendientes, todas a la vez. Nunca lanza. */
async function flushPendingStops(limitMs) {
  await Promise.allSettled(registry.getAll().map((runtime) => runtime.flushStop(limitMs)));
}

module.exports = {
  activate,
  destroy: registry.destroy,
  destroyAll: registry.destroyAll,
  flushPendingStops,
  get: registry.get,
  getOrCreate: registry.getOrCreate,
  getOrCreateActiveForUser,
  getPendingStop,
  onCreate: registry.onCreate,
  pause,
  stop,
};

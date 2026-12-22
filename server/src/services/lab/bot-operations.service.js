/**
 * Las operaciones de un bot para la gráfica: las de un bot real salen de sus fills
 * (precio y hora de cada ejecución, no de la vela) y las de una sombra, de su estado
 * guardado. Solo del dueño: un bot de otro da 404, igual que uno que no existe.
 *
 * Nunca devuelve todo: un bot que lleva meses operando daría megas. Se leen como
 * mucho MAX_FILLS fills, los más recientes, y se devuelven las `limit` operaciones
 * más recientes anteriores al cursor (`before`, y `beforeId` para las que empiezan a
 * esa misma hora). `nextBefore` y `nextBeforeId` piden la página anterior. Con
 * `isCapped`, las páginas solo recorren lo leído: lo anterior a esos fills no se alcanza.
 *
 * Cada operación lleva su `asset` y su versión (`versionId`, `versionNumber`): un bot
 * puede cambiar de activo y de versión sin posición abierta, y sus operaciones de antes
 * no son de lo que ejecuta ahora. Las órdenes anteriores a guardar la versión (074) la
 * tienen a null.
 *
 * Respuesta: { botId, mode, strategyId, versionId, number, name, asset, timeframe, status,
 *   operations, nextBefore, nextBeforeId, omitted, dropped, isCapped }
 * - omitted: operaciones más antiguas que no van en esta página.
 * - dropped: las cerradas que la sombra ya no guarda (solo se cuentan).
 * - isCapped: había más fills de los que se leen; las más antiguas no se ven.
 *
 * `onChanged(listener)`: avisa (`{ userId, botId }`) cuando cambian las operaciones de un
 * bot sin fills nuevos, al editarlo o cambiarle la versión (bots.service).
 */
const { EventEmitter } = require('node:events');
const botsRepository = require('../../repositories/bots.repository');
const shadowRepository = require('../../repositories/shadow-bots.repository');
const fillsRepository = require('../../repositories/bot-fills.repository');
const { operationsFromFills, operationsFromShadow } = require('./operations');
const { NotFoundError, ValidationError } = require('../../errors/app-error');

const logger = require('../logger.service');

const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 500;
const MAX_FILLS = 5_000;

/** `{ limit, before }` de la consulta, comprobados. */
function parsePage(query = {}) {
  const read = (name, { min, max }) => {
    const raw = query[name];
    if (raw == null || raw === '') return null;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < min || value > max) {
      throw new ValidationError(`«${name}» tiene que ser un número entero entre ${min} y ${max}`, { fields: [{ field: name, message: `Entre ${min} y ${max}` }] });
    }
    return value;
  };
  const beforeId = query.beforeId == null || query.beforeId === '' ? null : String(query.beforeId);
  if (beforeId != null && !/^[\w:.-]{1,64}$/.test(beforeId)) {
    throw new ValidationError('«beforeId» no es válido', { fields: [{ field: 'beforeId', message: 'No es un id de operación' }] });
  }
  const before = read('before', { min: 1, max: 8_640_000_000_000_000 });
  if (beforeId != null && before == null) {
    throw new ValidationError('«beforeId» va con «before»', { fields: [{ field: 'beforeId', message: 'Falta «before»' }] });
  }
  return { limit: read('limit', { min: 1, max: MAX_LIMIT }) ?? DEFAULT_LIMIT, before, beforeId };
}

function droppedCount(value) {
  if (value && typeof value === 'object') return Number(value.count) || 0;
  return Number(value) || 0;
}

/**
 * Las anteriores al cursor, las `limit` más recientes. Las que empiezan a la misma hora
 * que la del cursor van antes que ella si están antes en la lista (que va por hora y,
 * a igual hora, siempre en el mismo orden): ninguna se salta entre páginas.
 */
function page(operations, { limit, before, beforeId = null }) {
  let eligible = operations;
  if (before != null) {
    const at = beforeId == null ? -1 : operations.findIndex(({ id, entry }) => id === beforeId && entry.time === before);
    eligible = operations.filter(({ entry }, index) => entry.time < before || (at >= 0 && entry.time === before && index < at));
  }
  const shown = eligible.slice(-limit);
  const omitted = eligible.length - shown.length;
  return {
    operations: shown, omitted, nextBefore: omitted > 0 ? shown[0].entry.time : null, nextBeforeId: omitted > 0 ? shown[0].id : null,
  };
}

const describe = (row, mode) => ({
  botId: Number(row.id),
  mode,
  strategyId: Number(row.strategy_id),
  versionId: row.strategy_version_id == null ? null : Number(row.strategy_version_id),
  number: row.strategy_version_number == null ? null : Number(row.strategy_version_number),
  name: row.strategy_name ?? null,
  asset: row.asset,
  timeframe: row.timeframe,
  status: row.status,
});

async function listBotOperations(userId, botId, query) {
  const options = parsePage(query);
  const live = await botsRepository.getById(userId, botId);
  if (live) {
    const fills = await fillsRepository.listRecentByBot(userId, botId, MAX_FILLS + 1);
    const isCapped = fills.length > MAX_FILLS;
    // Se lee uno de más. Si sobra, la orden del más antiguo puede tener fills fuera
    // de lo leído: se quita entera para no pintar una entrada a medias.
    const kept = isCapped ? fills.slice(1).filter(({ oid }) => oid !== fills[0].oid) : fills;
    const shown = page(operationsFromFills(kept), options);
    // El id de una operación real es el oid de su entrada.
    const assets = new Map(kept.map(({ oid, asset }) => [String(oid), asset]));
    const versions = await fillsRepository.listOrderVersions(userId, live.id, [...new Set(shown.operations.map(({ id }) => Number(id)))]);
    const operations = shown.operations.map((operation) => {
      const version = versions.get(Number(operation.id));
      return { ...operation, asset: assets.get(operation.id) ?? null, versionId: version?.versionId ?? null, versionNumber: version?.versionNumber ?? null };
    });
    return { ...describe(live, 'live'), ...shown, operations, dropped: 0, isCapped };
  }
  const shadow = await shadowRepository.getForStep(userId, botId);
  if (!shadow) throw new NotFoundError('Bot no encontrado');
  const { trades, dropped } = await shadowRepository.getTrades(userId, botId);
  const state = typeof shadow.shadow_state_json === 'string' ? JSON.parse(shadow.shadow_state_json) : shadow.shadow_state_json;
  const about = describe(shadow, 'shadow');
  // Una sombra no cambia de activo ni de versión: todas son de las suyas.
  const operations = operationsFromShadow({ shadowState: state ? { ...state, trades } : null })
    .map((operation) => ({ ...operation, asset: about.asset, versionId: about.versionId, versionNumber: about.number }));
  return { ...about, ...page(operations, options), dropped: droppedCount(dropped), isCapped: false };
}

const changes = new EventEmitter();

function onChanged(listener) {
  changes.on('changed', listener);
  return () => changes.off('changed', listener);
}

/** Nunca lanza: un aviso perdido no puede deshacer un cambio ya guardado. */
function notifyChanged(userId, botId) {
  try {
    changes.emit('changed', { userId, botId: Number(botId) });
  } catch (err) {
    logger.warn('bot_operations_notify_failed', { botId, error: err.message });
  }
}

module.exports = { DEFAULT_LIMIT, MAX_FILLS, MAX_LIMIT, listBotOperations, notifyChanged, onChanged, page, parsePage };

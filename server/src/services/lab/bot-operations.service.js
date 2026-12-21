/**
 * Las operaciones de un bot para la gráfica: las de un bot real salen de sus fills
 * (precio y hora de cada ejecución, no de la vela) y las de una sombra, de su estado
 * guardado. Solo del dueño: un bot de otro da 404, igual que uno que no existe.
 *
 * Nunca devuelve todo: un bot que lleva meses operando daría megas. Se leen como
 * mucho MAX_FILLS fills, los más recientes, y se devuelven las `limit` operaciones
 * más recientes que empiecen antes de `before`. `nextBefore` pide la página anterior.
 *
 * Respuesta: { botId, mode, strategyId, versionId, number, name, asset, timeframe, status,
 *   operations, nextBefore, omitted, dropped, isCapped }
 * - omitted: operaciones más antiguas que no van en esta página.
 * - dropped: las cerradas que la sombra ya no guarda (solo se cuentan).
 * - isCapped: había más fills de los que se leen; las más antiguas no se ven.
 */
const botsRepository = require('../../repositories/bots.repository');
const shadowRepository = require('../../repositories/shadow-bots.repository');
const fillsRepository = require('../../repositories/bot-fills.repository');
const { operationsFromFills, operationsFromShadow } = require('./operations');
const { NotFoundError, ValidationError } = require('../../errors/app-error');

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
  return { limit: read('limit', { min: 1, max: MAX_LIMIT }) ?? DEFAULT_LIMIT, before: read('before', { min: 1, max: 8_640_000_000_000_000 }) };
}

function droppedCount(value) {
  if (value && typeof value === 'object') return Number(value.count) || 0;
  return Number(value) || 0;
}

/** Las de `before` hacia atrás, las `limit` más recientes. */
function page(operations, { limit, before }) {
  const eligible = before == null ? operations : operations.filter(({ entry }) => entry.time < before);
  const shown = eligible.slice(-limit);
  const omitted = eligible.length - shown.length;
  return { operations: shown, omitted, nextBefore: omitted > 0 ? shown[0].entry.time : null };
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
    return { ...describe(live, 'live'), ...page(operationsFromFills(kept), options), dropped: 0, isCapped };
  }
  const shadow = await shadowRepository.getForStep(userId, botId);
  if (!shadow) throw new NotFoundError('Bot no encontrado');
  const { trades, dropped } = await shadowRepository.getTrades(userId, botId);
  const state = typeof shadow.shadow_state_json === 'string' ? JSON.parse(shadow.shadow_state_json) : shadow.shadow_state_json;
  const operations = operationsFromShadow({ shadowState: state ? { ...state, trades } : null });
  return { ...describe(shadow, 'shadow'), ...page(operations, options), dropped: droppedCount(dropped), isCapped: false };
}

module.exports = { DEFAULT_LIMIT, MAX_FILLS, MAX_LIMIT, listBotOperations, parsePage };

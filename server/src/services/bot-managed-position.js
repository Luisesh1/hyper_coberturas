/**
 * bot-managed-position.js
 *
 * La posición que abrió el propio bot, para no tomar como suya una ajena.
 * Vive en `bot_instances.managed_position_json`:
 *   { side, size, openedAt, entryPrice }   confirmada
 *   { side, size, openedAt, pending: true, requestedSize, referencePrice, midPrice,
 *     orderMidPrice, settleFrom, previous }   entrada que se envía o es dudosa
 *
 * La segunda se guarda ANTES de enviar la orden. Si el proceso cae entre la orden
 * y su registro, la siguiente lectura de la cuenta (al evaluar o al activar) la
 * convierte en confirmada si la posición pudo salir de esa orden, o la borra.
 * Se mezcla en BotRuntime.prototype via Object.assign.
 */

const { isDeepStrictEqual } = require('node:util');
const botsRepository = require('../repositories/bots.repository');
const balanceCacheService = require('./balance-cache.service');
const logger = require('./logger.service');
const { couldBeEntry, ENTRY_PRICE_TOLERANCE, ENTRY_SETTLE_MS } = require('./bot-protection.mixin');
const { AppError, ValidationError } = require('../errors/app-error');

const MAX_SIZE_RATIO = 1.01;
const DUST = 1e-9;

const sizeOf = (position) => Math.abs(Number(position.size));

/** Lo que se enseña fuera: solo una posición confirmada. */
function publicManagedPosition(record) {
  if (!record || record.pending) return null;
  return { side: record.side, size: record.size, openedAt: record.openedAt };
}

function findPosition(snapshot, asset) {
  return snapshot.positions.find((item) => String(item.asset).toUpperCase() === String(asset).toUpperCase()) || null;
}

/** Posición actual en el exchange, o null. Si no se puede leer, lanza: no saberlo no es que no haya. */
async function readPosition(userId, accountId, asset) {
  try {
    return findPosition(await balanceCacheService.getSnapshot(userId, accountId, { force: true }), asset);
  } catch (error) {
    logger.warn('bot position check failed', { accountId, asset, error: error.message });
    throw new AppError(`No se pudo comprobar en Hyperliquid si hay una posición abierta en ${asset}. Vuelve a intentarlo.`, {
      status: 409, code: 'POSITION_UNKNOWN', cause: error,
    });
  }
}

/** Una posición confirmada frente a la que se ve. La reduce o la borra; nunca la amplía. */
function matchConfirmed(record, position) {
  if (!position || position.side !== record.side) return null;
  const entryPrice = Number(position.entryPrice) || null;
  if (record.entryPrice && entryPrice
    && Math.abs(entryPrice - record.entryPrice) > record.entryPrice * ENTRY_PRICE_TOLERANCE) return null;
  const size = sizeOf(position);
  const known = record.entryPrice || (size <= record.size * MAX_SIZE_RATIO ? entryPrice : null);
  return { ...record, size: size < record.size ? size : record.size, entryPrice: known };
}

/**
 * Registro que corresponde tras leer la cuenta. Recién enviada una orden, la
 * lectura puede ser anterior a ella: lo que no cuadre se deja para la siguiente.
 */
function matchManagedPosition(record, position, now) {
  if (!record) return null;
  const isRecent = now - (record.settleFrom || record.openedAt) < ENTRY_SETTLE_MS;
  if (!record.pending) return matchConfirmed(record, position) || (isRecent ? record : null);
  if (position?.side === record.side && couldBeEntry(record, Number(position.entryPrice), sizeOf(position))) {
    return { side: record.side, size: sizeOf(position), openedAt: record.openedAt, entryPrice: Number(position.entryPrice) };
  }
  if (isRecent) return record;
  return record.previous ? matchConfirmed(record.previous, position) : null;
}

/** Al activar: si hay posición en el activo, ha de ser la que el bot dejó registrada. */
function assertOwnPosition(record, position, asset) {
  if (!position) return;
  const own = record?.pending ? record.previous : record;
  if (own && own.side === position.side && sizeOf(position) <= own.size * MAX_SIZE_RATIO) return;
  throw new ValidationError(`Hay una posición ${position.side === 'long' ? 'LONG' : 'SHORT'} abierta en ${asset} que no abrió este bot, o que ya no coincide con la que abrió. Ciérrala antes de activarlo.`);
}

/** Lo que dejó sin cerrar un cierre; NaN si la respuesta no permite saberlo. */
function unclosedSize(closeResult) {
  const remainder = Number(closeResult?.requestedSize) - Number(closeResult?.closedSize);
  if (Number.isFinite(remainder)) return remainder > DUST ? remainder : 0;
  return closeResult?.partial ? NaN : 0;
}

const managedPositionMethods = {
  _applyManaged(record) {
    this.managed = record;
    this.bot.managedPosition = publicManagedPosition(record);
  },

  /** Nunca lanza: si no se puede guardar, manda la de memoria y se reintenta al evaluar. */
  async _setManagedPosition(record) {
    this._applyManaged(record);
    try {
      await botsRepository.updateManagedPosition(this.userId, this.bot.id, record, Date.now());
      this._unsavedManaged = null;
    } catch (err) {
      this._unsavedManaged = { record };
      logger.error('bot managedPosition persist failed', { botId: this.bot?.id, error: err.message });
    }
  },

  /** Con una lectura fresca de la cuenta, nunca con un respaldo. */
  async _reconcileManaged(position) {
    const next = matchManagedPosition(this.managed, position, Date.now());
    if (!isDeepStrictEqual(next, this.managed)) await this._setManagedPosition(next);
  },

  /**
   * Guarda la intención antes de enviar la entrada. Lanza si no se puede (no debe
   * enviarse) y devuelve null si el bot ya no está activo.
   */
  async _beginManagedEntry({ side, size, referencePrice, midPrice, since }) {
    const before = this.managed;
    const previous = before?.pending ? before.previous : before;
    const entry = {
      side, size, openedAt: since, pending: true, requestedSize: size, referencePrice, midPrice, previous: previous || null,
    };
    let row;
    try {
      row = await botsRepository.updateManagedPosition(this.userId, this.bot.id, entry, Date.now(), { onlyIfActive: true });
    } catch (err) {
      // La escritura pudo llegar a hacerse: la próxima evaluación la deshace.
      this._unsavedManaged = { record: before };
      throw err;
    }
    if (!row) return null;
    this._unsavedManaged = null;
    this._applyManaged(entry);
    return entry;
  },

  async _recordClose(closeResult) {
    const record = this.managed;
    const remainder = unclosedSize(closeResult);
    if (!record || Number.isNaN(remainder)) return;
    const isOwn = !closeResult?.closedSide || closeResult.closedSide === record.side;
    if (!remainder || !isOwn) {
      await this._setManagedPosition(null);
      return;
    }
    await this._setManagedPosition({
      ...record, size: Math.min(record.size, remainder), ...(record.pending && { requestedSize: Math.min(record.requestedSize, remainder) }),
    });
  },

  /** Lo ejecutado, no lo pedido; sobre un cierre a medias de la contraria, lo que queda neto. */
  _recordOpen(entry, openResult, unclosed) {
    const filled = openResult?.filledQty == null ? NaN : Number(openResult.filledQty);
    const opened = Number.isFinite(filled) ? filled : entry.requestedSize;
    const net = opened - (unclosed || 0);
    let record = null;
    if (net > DUST) {
      record = { side: entry.side, size: net, openedAt: Date.now(), entryPrice: Number(openResult?.result?.avgPx) || null };
    } else if (net < -DUST && entry.previous) {
      record = { ...entry.previous, size: -net };
    }
    return this._setManagedPosition(record);
  },
};

module.exports = {
  assertOwnPosition,
  findPosition,
  managedPositionMethods,
  matchManagedPosition,
  publicManagedPosition,
  readPosition,
  unclosedSize,
};

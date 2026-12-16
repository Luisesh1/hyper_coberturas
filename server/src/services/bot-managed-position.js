/**
 * bot-managed-position.js
 *
 * La posición que abrió el propio bot, para no tomar como suya una ajena.
 * Vive en `bot_instances.managed_position_json`:
 *   { side, size, openedAt, entryPrice }   confirmada. `entryPrice` es el que da el
 *     exchange la primera vez que se ve: solo informa, no decide de quién es
 *   closingFrom, closingAt   además, si se envió el cierre de solo su parte: cuánto
 *     medía entonces la posición entera, para saber luego si llegó a cerrarse
 *   { side, size, openedAt, pending: true, requestedSize, referencePrice, midPrice,
 *     orderMidPrice, settleFrom, previous }   entrada que se envía o es dudosa
 *
 * La segunda se guarda ANTES de enviar la orden. Si el proceso cae entre la orden
 * y su registro, la siguiente lectura de la cuenta (al evaluar o al activar) la
 * convierte en confirmada si la posición pudo salir de esa orden. Solo se borra un
 * registro al ver que no hay posición o que es del lado contrario.
 * Se mezcla en BotRuntime.prototype via Object.assign.
 */

const { isDeepStrictEqual } = require('node:util');
const botsRepository = require('../repositories/bots.repository');
const balanceCacheService = require('./balance-cache.service');
const logger = require('./logger.service');
const { couldBeEntry, ENTRY_SETTLE_MS } = require('./bot-protection.mixin');
const { AppError, ValidationError } = require('../errors/app-error');

const MAX_SIZE_RATIO = 1.01;
const DUST = 1e-9;

const sizeOf = (position) => Math.abs(Number(position.size));
/** Quita el ruido de restar decimales: el exchange usa como mucho 8. */
const cleanSize = (size) => Number(size.toFixed(8));
const isRecent = (record, now) => now - (record.settleFrom || record.openedAt) < ENTRY_SETTLE_MS;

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

/** La registrada frente a una del mismo lado: la reduce, o null si ya cerró su parte; nunca la amplía. */
function matchSameSide(record, position, now) {
  const { closingFrom, closingAt, ...own } = record;
  const seen = sizeOf(position);
  const left = own.size - (closingFrom ? Math.max(0, closingFrom - seen) : 0);
  if (left <= DUST) return null;
  return {
    ...own,
    size: cleanSize(Math.min(left, seen)),
    entryPrice: own.entryPrice || Number(position.entryPrice) || null,
    // El cierre puede tardar en verse: se sigue descontando desde lo que hay ahora.
    ...(closingFrom && now - closingAt < ENTRY_SETTLE_MS && { closingFrom: seen, closingAt }),
  };
}

/**
 * Registro que corresponde tras leer la cuenta. Recién enviada una orden, la
 * lectura puede ser anterior a ella: lo que no cuadre se deja para la siguiente.
 */
function matchManagedPosition(record, position, now) {
  if (!record) return null;
  const isSameSide = position?.side === record.side;
  if (!record.pending) {
    if (isSameSide) return matchSameSide(record, position, now);
    return isRecent(record, now) ? record : null;
  }
  if (isSameSide) {
    const size = Math.min(sizeOf(position), record.requestedSize);
    const entryPrice = Number(position.entryPrice);
    const fits = sizeOf(position) <= record.requestedSize * MAX_SIZE_RATIO && couldBeEntry(record, entryPrice, size);
    // Si no encaja puede ser suya o no: sigue en duda mientras esa posición exista.
    return fits ? { side: record.side, size, openedAt: record.openedAt, entryPrice } : record;
  }
  if (isRecent(record, now)) return record;
  return position && record.previous?.side === position.side ? matchSameSide(record.previous, position, now) : null;
}

/**
 * De quién es la posición, con el registro ya reconciliado:
 *   none       no hay
 *   own        la del bot
 *   larger     la del bot, ampliada por fuera: solo le pertenece lo registrado
 *   foreign    no la abrió el bot
 *   uncertain  puede ser la de una entrada que nunca se confirmó
 *   wait       aún no se sabe: orden reciente que no se ve, o lectura de respaldo en
 *              la que no sale la suya (puede haber otra que no se ve)
 */
function classifyPosition(record, position, { isFresh, lastClose, now }) {
  if (!record) {
    if (!position) return isFresh ? 'none' : 'wait';
    const isLate = lastClose?.side === position.side && now - lastClose.at < ENTRY_SETTLE_MS;
    return isFresh && !isLate && position.size != null ? 'foreign' : 'wait';
  }
  if (record.pending) return isFresh && position && !isRecent(record, now) ? 'uncertain' : 'wait';
  if (position?.side !== record.side) return 'wait';
  // Se envió el cierre de su parte y no se sabe si llegó: un respaldo puede ser anterior a él.
  if (record.closingFrom && !isFresh) return 'wait';
  return sizeOf(position) > record.size * MAX_SIZE_RATIO ? 'larger' : 'own';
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
    if (isDeepStrictEqual(next, this.managed)) return;
    const entry = this.managed;
    await this._setManagedPosition(next);
    // Una entrada en duda resulta ser suya y ya no consta su SL/TP: se comprueba y se coloca.
    if (entry.pending && next?.side === entry.side && this._hasProtectionConfig() && !this._pendingProtection()) {
      await this._setPendingProtection({
        asset: this.bot.asset,
        accountId: this.bot.accountId,
        side: entry.side,
        referencePrice: entry.referencePrice,
        midPrice: entry.midPrice,
        requestedSize: entry.requestedSize,
        since: entry.openedAt,
        filled: true,
        confirmed: false,
        attempts: 1,
        missing: this._configuredKinds(),
      });
    }
  },

  /** El registro confirmado de ese lado, o null. */
  _confirmedRecord(side) {
    return this.managed && !this.managed.pending && this.managed.side === side ? this.managed : null;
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

  _classifyPosition(position, isFresh) {
    return classifyPosition(this.managed, position, { isFresh, lastClose: this._lastClose, now: Date.now() });
  },

  /** Aviso de una posición que el bot no puede tratar como suya, o null. */
  _ownershipNotice(kind, position) {
    if (!['foreign', 'uncertain', 'larger'].includes(kind)) return null;
    const label = `${position.side === 'long' ? 'LONG' : 'SHORT'} en ${this.bot.asset}`;
    return {
      kind,
      side: position.side,
      message: {
        foreign: `Hay una posición ${label} que no abrió este bot: no la tocará ni abrirá otra mientras siga abierta`,
        uncertain: `Hay una posición ${label} que no se puede confirmar como la de la última entrada del bot: no la tocará, no le pondrá SL/TP ni abrirá otra mientras siga así. Revísala en Hyperliquid`,
        larger: `La posición ${label} es mayor que la que abrió este bot: solo cerrará su parte (${this.managed?.size}) y no abrirá la contraria. Sus SL/TP siguen puestos: revísalos en Hyperliquid cuando la cierre`,
      }[kind],
    };
  },

  /**
   * Cierra lo que es del bot y nada más: toda la posición vista, o solo lo
   * registrado si alguien la amplió. Lanza lo que lance el exchange.
   */
  async _closeOwnPosition(trading, position, kind) {
    const seen = position.size == null ? undefined : sizeOf(position);
    const size = kind === 'larger' || !seen ? this.managed?.size : seen;
    if (kind === 'larger') await this._setManagedPosition({ ...this.managed, closingFrom: seen, closingAt: Date.now() });
    let closeResult = await trading.closePosition({
      accountId: this.bot.accountId, asset: this.bot.asset, side: position.side, size,
    });
    // Había más de lo que se vio (respaldo viejo, o ampliada entretanto): el resto no es suyo.
    const leavesForeign = kind === 'larger' || closeResult?.positionSize > size * MAX_SIZE_RATIO;
    closeResult = { ...closeResult, leavesForeign };
    await this._recordClose(closeResult);
    if (!closeResult.partial) {
      if (!leavesForeign) this._lastClose = { side: position.side, at: Date.now() };
      await this._setPendingProtection(null);
    }
    return closeResult;
  },

  async _recordClose(closeResult) {
    const { closingFrom: _from, closingAt: _at, ...record } = this.managed || {};
    const remainder = unclosedSize(closeResult);
    if (!record.side || Number.isNaN(remainder)) return;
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
      // El precio medio de la orden no tiene por qué ser el de entrada de la posición.
      record = { side: entry.side, size: cleanSize(net), openedAt: Date.now(), entryPrice: null };
    } else if (net < -DUST && entry.previous) {
      record = { ...entry.previous, size: cleanSize(-net) };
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

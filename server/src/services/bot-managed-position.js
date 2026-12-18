/**
 * bot-managed-position.js
 *
 * La posición que abrió el propio bot, para no tomar como suya una ajena.
 * Vive en `bot_instances.managed_position_json`:
 *   { side, size, openedAt, entryPrice }   confirmada. `entryPrice` es el que da el
 *     exchange la primera vez que se ve: solo informa, no decide de quién es
 *   entryId, openedSize   además, para cruzarla con sus ejecuciones (bot_fills): el
 *     `cloid` de la orden que la abrió y cuánto abrió
 *   closingFrom, closingAt   además, si se envió el cierre de solo su parte: cuánto
 *     medía entonces la posición entera, para saber luego si llegó a cerrarse
 *   { side, size, openedAt, pending: true, requestedSize, referencePrice, midPrice,
 *     orderMidPrice, settleFrom, previous }   entrada que se envía o es dudosa
 *
 * La segunda se guarda ANTES de enviar la orden. Si el proceso cae entre la orden
 * y su registro, la siguiente lectura de la cuenta (al evaluar o al activar) la
 * convierte en confirmada si la posición pudo salir de esa orden. Solo se borra un
 * registro al ver que no hay posición o que es del lado contrario.
 *
 * El tamaño no dice de quién es lo que se cerró de una posición ampliada por
 * fuera; las ejecuciones sí. Tras cada lectura, y al llegar ejecuciones nuevas, el
 * registro baja a lo que ellas dejan al bot. Nunca lo amplían ni reviven.
 *
 * Si la posición cabe en lo registrado, se cierra sin esperar a las ejecuciones. Si
 * es mayor, solo cuando están al día y explican la posición que se ve: sin saber de
 * quién es lo que queda, el cierre se aplaza, se avisa y se reintenta.
 * Se mezcla en BotRuntime.prototype via Object.assign.
 */

const { randomBytes } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const botsRepository = require('../repositories/bots.repository');
const balanceCacheService = require('./balance-cache.service');
const logger = require('./logger.service');
const { couldBeEntry, ENTRY_SETTLE_MS } = require('./bot-protection.mixin');
const { AppError, ValidationError } = require('../errors/app-error');

const MAX_SIZE_RATIO = 1.01;
const DUST = 1e-9;

const sizeOf = (position) => Math.abs(Number(position.size));
/** Hay más de lo registrado. */
const isLarger = (record, position) => Boolean(record && position) && sizeOf(position) > record.size * MAX_SIZE_RATIO;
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
    if (!fits) return record;
    return {
      side: record.side,
      size,
      openedAt: record.openedAt,
      // Solo lo lleva el de un bot de paridad (live-operator.js).
      ...(record.entryCandle != null && { entryCandle: record.entryCandle }),
      entryPrice,
      ...(record.entryId && { entryId: record.entryId, openedSize: size }),
    };
  }
  if (isRecent(record, now)) return record;
  return position && record.previous?.side === position.side ? matchSameSide(record.previous, position, now) : null;
}

/**
 * De quién es la posición, con el registro ya reconciliado:
 *   none       no hay
 *   own        la del bot
 *   larger     la del bot, ampliada por fuera: solo le pertenece lo registrado
 *   unconfirmed  como `larger`, pero no consta que lo registrado siga siendo suyo:
 *              pudo cerrarse por SL, TP o a mano
 *   foreign    no la abrió el bot
 *   uncertain  puede ser la de una entrada que nunca se confirmó
 *   wait       aún no se sabe: orden reciente que no se ve, o lectura de respaldo en
 *              la que no sale la suya (puede haber otra que no se ve)
 */
function classifyPosition(record, position, { isFresh, lastClose, now, hasClearOwnership }) {
  if (!record) {
    if (!position) return isFresh ? 'none' : 'wait';
    const isLate = lastClose?.side === position.side && now - lastClose.at < ENTRY_SETTLE_MS;
    return isFresh && !isLate && position.size != null ? 'foreign' : 'wait';
  }
  if (record.pending) return isFresh && position && !isRecent(record, now) ? 'uncertain' : 'wait';
  if (position?.side !== record.side) return 'wait';
  // Se envió el cierre de su parte y no se sabe si llegó: un respaldo puede ser anterior a él.
  if (record.closingFrom && !isFresh) return 'wait';
  if (!isLarger(record, position)) return 'own';
  return hasClearOwnership ? 'larger' : 'unconfirmed';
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

  /**
   * Con una lectura fresca de la cuenta, nunca con un respaldo. Devuelve true si
   * las ejecuciones dicen que el bot ya no tiene nada, aunque haya una posición.
   */
  async _reconcileManaged(position, { canSync = true } = {}) {
    const entry = this.managed;
    this._hasClearOwnership = !this.fills; // sin registro de ejecuciones (tests) manda el tamaño
    if (!entry) return false;
    let seen = matchManagedPosition(entry, position, Date.now());
    let next = await this._limitByFills(seen);
    const isKnownOver = Boolean(seen) && !next;
    if (canSync && !entry.pending && !isKnownOver && (next?.size !== entry.size || isLarger(next, position))) {
      // Cambió, o hay más de lo suyo: las ejecuciones aclaran qué se cerró.
      const isSynced = await this._waitForFillSync();
      seen = matchManagedPosition(entry, position, Date.now());
      next = await this._limitByFills(seen);
      if (isSynced && isLarger(next, position)) this._hasClearOwnership = !this.fills || await this._checkOwnership(next, position);
    }
    const isOver = Boolean(seen) && !next;
    // Si cabe en lo suyo, la lectura puede ser anterior a esas ejecuciones.
    if (isOver && position && sizeOf(position) <= entry.size * MAX_SIZE_RATIO) this._lastClose = { side: entry.side, at: Date.now() };
    if (isDeepStrictEqual(next, this.managed)) return isOver;
    await this._setManagedPosition(next);
    if (!next) this._requestFillSync(); // su última salida pudo no haberse publicado aún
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
    return isOver;
  },

  // ── Órdenes y ejecuciones ──────────────────────────────────────────────────
  // Sin `fills` (tests) no se registra nada y manda la lectura de la cuenta.

  /** Identificador propio de una orden: permite saber qué fue de ella si se pierde la respuesta. */
  _newOrderId() {
    return `0x${randomBytes(16).toString('hex')}`;
  },

  /** Apunta una orden, antes de enviarla y otra vez con su `oid`. No se espera ni falla. */
  _trackOrder(role, cloid, { oid = null, candleTime = null } = {}) {
    this.fills?.recordOrder({
      userId: this.userId, botId: this.bot.id, accountId: this.bot.accountId, asset: this.bot.asset, role, cloid, oid: Number(oid) || null, candleTime,
    });
    if (oid) this._requestFillSync();
  },

  /** La orden falló: si seguro que no entró se olvida; si no, el repaso averiguará qué fue de ella. */
  _trackFailure(cloid, error) {
    if (!error.orderNotSent && !error.exchangeRejected) this._requestFillSync();
    else this.fills?.forgetOrder({ userId: this.userId, botId: this.bot.id, accountId: this.bot.accountId, cloid });
  },

  _requestFillSync() {
    this.fills?.requestSync({ userId: this.userId, accountId: this.bot.accountId });
  },

  /** Repasa las ejecuciones, con un límite de espera. Devuelve si están al día. */
  async _waitForFillSync() {
    return Boolean(await this.fills?.syncWithin({ userId: this.userId, accountId: this.bot.accountId }));
  },

  /** Si las ejecuciones explican la posición ampliada que se ve y, por tanto, qué parte es del bot. */
  async _checkOwnership(record, position) {
    try {
      return await this.fills.isOwnershipClear({ userId: this.userId, botId: this.bot.id, record, position });
    } catch (err) {
      logger.warn('bot ownership check failed', { botId: this.bot?.id, error: err.message });
      return false;
    }
  },

  /** El registro, reducido a lo que las ejecuciones dejan al bot; null si ya cerró lo suyo. */
  async _limitByFills(record) {
    if (!this.fills || !record || record.pending || !record.entryId) return record;
    try {
      const own = await this.fills.getOwnSize({ userId: this.userId, botId: this.bot.id, record });
      if (own === null || own >= record.size) return record;
      return own > DUST ? { ...record, size: cleanSize(own) } : null;
    } catch (err) {
      logger.warn('bot fills check failed', { botId: this.bot?.id, error: err.message });
      return record;
    }
  },

  /**
   * Hay ejecuciones nuevas de este bot. Durante una evaluación espera a que acabe:
   * ella ya las mira tras leer la cuenta, y su registro no debe cambiar a mitad de
   * una orden. Fuera, usa el turno de activar y pausar, y la próxima evaluación espera.
   */
  async applyFills() {
    if (this.destroyed) return;
    if (this.isEvaluating) {
      this._hasNewFills = true;
      return;
    }
    const previous = this._applyingFills;
    const run = (async () => {
      await previous;
      await this._inTurn(() => this._applyFillsToRecord()).run;
    })().catch((err) => logger.warn('bot apply fills failed', { botId: this.bot?.id, error: err.message }));
    this._applyingFills = run;
    await run;
    if (this._applyingFills === run) this._applyingFills = null;
  },

  async _applyFillsToRecord() {
    const record = this.managed;
    const next = await this._limitByFills(record);
    if (next === record) return;
    // Solo si en la base sigue el mismo registro: nunca pisa uno más nuevo.
    const row = await botsRepository.updateManagedPosition(this.userId, this.bot.id, next, Date.now(), { expected: record });
    if (!row || !isDeepStrictEqual(this.managed, record)) return;
    this._applyManaged(next);
    if (!next) this._lastClose = { side: record.side, at: Date.now() };
    if (!next && this._pendingProtection()) await this._setPendingProtection(null, { isFillsCorrection: true }); // era de esa posición
    this.emit('status', this.bot);
  },

  /** El registro confirmado de ese lado, o null. */
  _confirmedRecord(side) {
    return this.managed && !this.managed.pending && this.managed.side === side ? this.managed : null;
  },

  /**
   * Guarda la intención antes de enviar la entrada. Lanza si no se puede (no debe
   * enviarse) y devuelve null si el bot ya no está activo.
   */
  async _beginManagedEntry({ side, size, referencePrice, midPrice, since, entryId }) {
    const before = this.managed;
    const previous = before?.pending ? before.previous : before;
    const entry = {
      side, size, openedAt: since, pending: true, requestedSize: size, referencePrice, midPrice, entryId, previous: previous || null,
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
    return classifyPosition(this.managed, position, {
      isFresh, lastClose: this._lastClose, now: Date.now(), hasClearOwnership: !this.fills || (isFresh && this._hasClearOwnership),
    });
  },

  /**
   * Un cierre aplazado sigue pendiente aunque la vela siguiente ya no lo pida, hasta
   * que se aplique, la estrategia pida el mismo lado o la posición sea otra.
   */
  _withDeferredClose(signal) {
    const notice = this._runtime().context.unownedPosition;
    const isPending = notice?.kind === 'unconfirmed' && this.managed && notice.openedAt === this.managed.openedAt;
    return isPending && signal.type === 'hold' ? { ...signal, type: 'close' } : signal;
  },

  /** Aviso de una posición que el bot no puede tratar como suya, o null. */
  _ownershipNotice(kind, position) {
    if (!['foreign', 'uncertain', 'larger', 'unconfirmed'].includes(kind)) return null;
    const label = `${position.side === 'long' ? 'LONG' : 'SHORT'} en ${this.bot.asset}`;
    return {
      kind,
      side: position.side,
      ...(kind === 'unconfirmed' && { openedAt: this.managed.openedAt }),
      message: {
        foreign: `Hay una posición ${label} que no abrió este bot: no la tocará ni abrirá otra mientras siga abierta`,
        uncertain: `Hay una posición ${label} que no se puede confirmar como la de la última entrada del bot: no la tocará, no le pondrá SL/TP ni abrirá otra mientras siga así. Revísala en Hyperliquid`,
        larger: `La posición ${label} es mayor que la que abrió este bot: solo cerrará su parte (${this.managed?.size}) y no abrirá la contraria. Sus SL/TP siguen puestos: revísalos en Hyperliquid cuando la cierre`,
        unconfirmed: `La estrategia pide cerrar la posición ${label}, pero es mayor que la que abrió este bot y las ejecuciones de Hyperliquid aún no confirman que su parte (${this.managed?.size}) siga abierta. Para no cerrar contratos tuyos no envía el cierre, y lo reintentará solo en cuanto se confirme. Si no se resuelve, entra en Hyperliquid y cierra la posición entera, o redúcela hasta ${this.managed?.size}: el bot cerrará lo que quede`,
      }[kind],
    };
  },

  /**
   * Cierra lo que es del bot y nada más: toda la posición vista, o solo lo
   * registrado si alguien la amplió. Lanza lo que lance el exchange.
   */
  async _closeOwnPosition(trading, position, kind, candleTime = null) {
    const seen = position.size == null ? undefined : sizeOf(position);
    const size = kind === 'larger' || !seen ? this.managed?.size : seen;
    if (kind === 'larger') await this._setManagedPosition({ ...this.managed, closingFrom: seen, closingAt: Date.now() });
    const cloid = this._newOrderId();
    this._trackOrder('exit', cloid, { candleTime });
    let closeResult;
    try {
      closeResult = await trading.closePosition({
        accountId: this.bot.accountId, asset: this.bot.asset, side: position.side, size, cloid,
      });
    } catch (error) {
      this._trackFailure(cloid, error);
      throw error;
    }
    this._trackOrder('exit', cloid, { oid: closeResult?.result?.oid, candleTime });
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
      record = {
        side: entry.side, size: cleanSize(net), openedAt: Date.now(), entryPrice: null,
        ...(entry.entryId && { entryId: entry.entryId }),
        ...(entry.entryId && Number.isFinite(filled) && { openedSize: cleanSize(net) }),
      };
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

/**
 * bot-protection.mixin.js
 *
 * Marca de "entrada sin SL/TP confirmado" de un bot y sus reintentos.
 * Se mezcla en BotRuntime.prototype via Object.assign.
 *
 * La marca vive en `runtime.context.pendingProtection` y se guarda ANTES de
 * enviar la entrada, así que sobrevive a una caída del proceso:
 *   asset, accountId, side, referencePrice, candleTime
 *   requestedSize, midPrice, orderMidPrice   para reconocer la posición que abra
 *   since          cuándo se empezó la entrada
 *   settleFrom     cuándo terminó (dudosa) la llamada que la enviaba
 *   filled         el exchange confirmó la entrada
 *   confirmed      además se ha visto la posición
 *   entryPrice / entrySize   los de la posición del bot, para reconocerla
 *   slOid / tpOid, slPlacedAt / tpPlacedAt   órdenes que ya aceptó el exchange
 *   missing        ['sl', 'tp'] que faltan
 *   lastRetryError, beyondWarned, attempts, absentAt
 *   previous       marca de la posición contraria que se cerró solo en parte
 *   levels         solo en bots `parity`: { sl, tp }, los precios que pidió la
 *                  estrategia, calculados desde el precio medio de ejecución
 *   levelSpec      solo en bots `parity`, antes de conocerlo: { stop, takeProfit }
 *                  como en las acciones de reducer.js; se resuelven desde `entryPrice`
 */

const botsRepository = require('../repositories/bots.repository');
const balanceCacheService = require('./balance-cache.service');
const tradingFactory = require('./trading.factory');
const config = require('../config');
const logger = require('./logger.service');
const { formatPrice } = require('../utils/format');
const { resolveLevel } = require('../strategy-runner/contract/reducer');

// Desfase tolerado entre nuestro reloj y el del exchange.
const EXCHANGE_CLOCK_SKEW_MS = 60_000;
// Una orden recién aceptada puede tardar en salir en la lista de órdenes.
const ORDER_LIST_LAG_MS = 10_000;
// Una entrada dudosa solo se da por no abierta pasado este tiempo y con dos
// lecturas seguidas sin la posición, separadas lo bastante para que la segunda
// no pueda ser la misma petición que la primera.
const ENTRY_SETTLE_MS = 120_000;
const ABSENCE_GAP_MS = 10_000;
// El exchange y el snapshot redondean distinto el precio de entrada.
const ENTRY_PRICE_TOLERANCE = 1e-4;
const SIZE_TOLERANCE = 1e-6;
// Cuánto mejor que el mid puede ser el llenado para seguir dándolo por nuestro.
const FAVORABLE_FILL_RANGE = 0.03;
// El mid previo a la entrada solo sirve para reconocerla: no debe retenerla.
const MID_PRICE_TIMEOUT_MS = 2_000;

const KINDS = ['sl', 'tp'];
const ORDER_ROLE = { sl: 'stop', tp: 'take_profit' };
const KIND_LABEL = { sl: 'stop (SL)', tp: 'take-profit (TP)' };

/**
 * ¿Pudo abrir esta posición la entrada que envió el bot? No puede ser mayor de
 * lo pedido (un llenado parcial sí es menor). Una IOC solo tiene un límite, el
 * mid con su deslizamiento en contra: un largo no se llena más caro ni un corto
 * más barato. A favor puede llenarse a cualquier precio, y con el mercado
 * moviéndose pasa; ahí solo se descarta lo que se aleja demasiado. Si no se
 * conoce el mid exacto (caída del proceso) se usa el leído justo antes, con el
 * doble de margen en el lado del límite.
 */
function couldBeEntry(marker, entryPrice, size) {
  if (size > marker.requestedSize * (1 + SIZE_TOLERANCE)) return false;
  const slippage = config.trading.marketOrderSlippage;
  const [mid, limit] = marker.orderMidPrice
    ? [marker.orderMidPrice, slippage]
    : [marker.midPrice || marker.referencePrice, slippage * 2];
  const against = (marker.side === 'long' ? entryPrice - mid : mid - entryPrice) / mid;
  return against <= limit + ENTRY_PRICE_TOLERANCE && against >= -(FAVORABLE_FILL_RANGE + ENTRY_PRICE_TOLERANCE);
}

/** Los SL/TP que pide una marca de un bot `parity`, o null si es de las de siempre. */
function markerKinds(marker) {
  if (marker?.levels) return KINDS.filter((kind) => marker.levels[kind] != null);
  if (marker?.levelSpec) return KINDS.filter((kind) => marker.levelSpec[kind === 'sl' ? 'stop' : 'takeProfit'] != null);
  return null;
}

const protectionMethods = {
  /** La marca guardada, o null. Una sin lado, activo o precio no sirve y cuenta como inválida. */
  _pendingProtection() {
    const marker = this.bot.runtime?.context?.pendingProtection;
    const valid = ['long', 'short'].includes(marker?.side)
      && typeof marker.asset === 'string' && marker.asset !== ''
      && marker.referencePrice > 0;
    return valid ? marker : null;
  },

  /** Quita una marca ilegible: no dice qué proteger, así que solo queda avisar. */
  async _discardInvalidMarker() {
    if (!this.bot.runtime?.context?.pendingProtection || this._pendingProtection()) return;
    await this._setPendingProtection(null);
    const message = `El control de SL/TP guardado para ${this.bot.asset} no es válido y se descarta: puede haber una posición abierta sin SL/TP`;
    logger.error('bot invalid pendingProtection discarded', { botId: this.bot?.id });
    // Vuelve a healthy sin `runtime_recovered`: nada se ha recuperado.
    await this._persistHealthyAfterProtection('protection_dropped');
    await this.appendRun('warning', 'protection_not_needed', null, null, { stage: 'protection', message })
      .catch((err) => logger.warn('bot appendRun failed', { botId: this.bot?.id, error: err.message }));
    this._emitRuntimeEvent('runtime_warning', {
      stage: 'protection',
      message,
      actionTaken: 'Revisa la posición en el exchange',
    });
  },

  _hasProtectionConfig() {
    return Boolean(this.bot.stopLossPct || this.bot.takeProfitPct) || markerKinds(this._pendingProtection()) !== null;
  },

  _configuredKinds() {
    return markerKinds(this._pendingProtection())
      ?? KINDS.filter((kind) => (kind === 'sl' ? this.bot.stopLossPct : this.bot.takeProfitPct));
  },

  /** Cambia la marca en memoria: una pausa o activación simultánea ya la arrastra. */
  _applyMarker(marker, operatedCandle = null) {
    const runtime = this._runtime();
    const { pendingProtection: _old, ...context } = runtime.context;
    this.bot.runtime = { ...runtime, context: marker ? { ...context, pendingProtection: marker } : context };
    if (operatedCandle) this.bot.lastCandleAt = Math.max(this.bot.lastCandleAt || 0, operatedCandle);
  },

  /**
   * Guarda (o borra, con null) la marca, sin tocar el estado del bot. Si la
   * entrada se llenó, su vela queda como operada: cerrar la posición a mano no
   * debe hacer que el bot vuelva a entrar con la misma señal. `isFillsCorrection`: las
   * ejecuciones dicen que la posición ya se cerró; no cuenta como un cambio del bot.
   */
  async _setPendingProtection(marker, { operatedCandle = null, isFillsCorrection = false } = {}) {
    if (!marker && !operatedCandle && !this.bot.runtime?.context?.pendingProtection && !this._unsavedMarker) return;
    const candle = operatedCandle || (marker?.filled || marker?.confirmed ? marker.candleTime : null);
    this._applyMarker(marker, candle);
    try {
      await botsRepository.updatePendingProtection(this.userId, this.bot.id, marker, isFillsCorrection ? null : Date.now(), candle);
      this._unsavedMarker = null;
    } catch (err) {
      // Se reintenta en la próxima evaluación; mientras, manda la de memoria.
      this._unsavedMarker = { marker, candle };
      logger.error('bot pendingProtection persist failed', { botId: this.bot?.id, error: err.message });
    }
  },

  /**
   * Guarda la marca antes de enviar la entrada. Lanza si no se puede guardar
   * (no debe enviarse) y devuelve null si el bot ya no está activo. Tras el
   * envío hay que usar la marca devuelta: la de memoria la puede pisar una pausa.
   */
  async _beginProtectedEntry(entry) {
    const { previous: _nested, ...previous } = this._pendingProtection() || {};
    const restored = previous.side ? previous : null;
    const marker = {
      asset: this.bot.asset,
      accountId: this.bot.accountId,
      ...entry,
      filled: false,
      confirmed: false,
      attempts: 1,
      missing: markerKinds(entry) ?? this._configuredKinds(),
      ...(restored && { previous: restored }),
    };
    this._applyMarker(marker);
    let row;
    try {
      row = await botsRepository.updatePendingProtection(this.userId, this.bot.id, marker, Date.now(), null);
      if (!row) throw new Error(`Bot ${this.bot.id} no encontrado`);
    } catch (err) {
      this._applyMarker(restored);
      // La escritura pudo llegar a hacerse: la próxima evaluación la deshace.
      this._unsavedMarker = { marker: restored, candle: null };
      throw err;
    }
    this._unsavedMarker = null;
    if (row.status === 'active') return marker;
    this._loadRow(row);
    await this._setPendingProtection(restored);
    await this._syncInactiveError();
    return null;
  },

  /** La entrada no se envió o el exchange la rechazó: vuelve a lo que había, sin avisos. */
  async _cancelProtectedEntry(marker) {
    await this._setPendingProtection(marker.previous || null);
    await this._syncInactiveError();
  },

  /**
   * Con el bot pausado o parado por el usuario, deja en `last_error` solo lo que
   * sigue siendo cierto de la marca. No toca el estado ni un bot activo.
   */
  async _syncInactiveError() {
    const row = await botsRepository.updateLastError(
      this.userId, this.bot.id, this._lingeringText(), Date.now(), { onlyIfInactive: true },
    ).catch((err) => { logger.warn('bot updateLastError failed', { botId: this.bot?.id, error: err.message }); return null; });
    if (row) this._loadRow(row);
  },

  /** Aviso de una entrada que no se pudo confirmar, o null: sigue siendo cierto con el bot parado. */
  _unconfirmedNotice() {
    const notice = this._runtime().context.unownedPosition;
    return notice?.kind === 'uncertain' ? notice : null;
  },

  /** Lo que hay que seguir diciendo con el bot parado, o null. */
  _lingeringText() {
    return [this._unprotectedText(), this._unconfirmedNotice()?.message].filter(Boolean).join('. ') || null;
  },

  _missingLabel(marker) {
    const missing = marker.missing?.length ? marker.missing : KINDS;
    return missing.length === 2 ? 'SL/TP' : KIND_LABEL[missing[0]];
  },

  _unprotectedText(verb = 'está', { omitError = null } = {}) {
    const marker = this._pendingProtection();
    if (!marker) return '';
    const position = `posición ${marker.side.toUpperCase()} de ${marker.asset}`;
    const text = marker.confirmed
      ? `La ${position} ${verb} abierta sin ${this._missingLabel(marker)}`
      : `Puede haber una ${position} abierta sin ${this._missingLabel(marker)}`;
    return marker.lastRetryError && !omitError?.includes(marker.lastRetryError)
      ? `${text} (último error: ${marker.lastRetryError})`
      : text;
  },

  /** Añade a un mensaje de error el aviso de la posición sin SL/TP, si la hay. */
  _withUnprotected(message, verb) {
    const text = this._unprotectedText(verb, { omitError: message });
    return text ? `${message}. ${text}` : message;
  },

  /**
   * La posición real, si se ve. Si no, con una marcada que ya se había visto, un
   * snapshot sin ella es un respaldo viejo: se toma la marcada para no abrir otra
   * encima ni perder un cierre.
   */
  _positionForSignal(snapshot) {
    const position = this._findPosition(snapshot);
    const marker = this._pendingProtection();
    if (position || !marker?.confirmed) return position;
    return { asset: marker.asset, side: marker.side, size: null, entryPrice: marker.entryPrice };
  },

  /** Con `marker`, los niveles que trae (bots `parity`); sin ellos, los % del bot. */
  _buildProtectionPrices(signalType, referencePrice, marker = null) {
    if (marker?.levels) {
      return { slPrice: marker.levels.sl ?? undefined, tpPrice: marker.levels.tp ?? undefined };
    }
    if (marker?.levelSpec) {
      const from = marker.entryPrice || referencePrice;
      return {
        slPrice: resolveLevel('stop', marker.levelSpec.stop, signalType, from) ?? undefined,
        tpPrice: resolveLevel('takeProfit', marker.levelSpec.takeProfit, signalType, from) ?? undefined,
      };
    }
    const direction = signalType === 'long' ? 1 : -1;
    const { stopLossPct, takeProfitPct } = this.bot;
    return {
      slPrice: stopLossPct ? referencePrice * (1 - (direction * (stopLossPct / 100))) : undefined,
      tpPrice: takeProfitPct ? referencePrice * (1 + (direction * (takeProfitPct / 100))) : undefined,
    };
  },

  /**
   * Envía por separado el SL y el TP pedidos en `sizes`: si uno falla se intenta
   * el otro. No envía un trigger que el precio ya superó, porque se ejecutaría
   * al momento y esa decisión es del usuario.
   * Devuelve { missing, errors, beyond, ambiguous, placed } sin lanzar.
   */
  async _sendProtection(trading, marker, sizes, { price, recheckStatus }) {
    const prices = this._buildProtectionPrices(marker.side, marker.referencePrice, marker);
    const outcome = { missing: [], errors: [], beyond: [], ambiguous: false, placed: {} };
    for (const kind of KINDS) {
      if (!sizes[kind]) continue;
      const trigger = prices[`${kind}Price`];
      const firesBelow = (kind === 'sl') === (marker.side === 'long');
      if (price > 0 && (firesBelow ? price <= trigger : price >= trigger)) {
        outcome.missing.push(kind);
        outcome.beyond.push(kind);
        outcome.errors.push(`el precio ya superó el ${KIND_LABEL[kind]} (${formatPrice(trigger)}) y no se envía porque se ejecutaría al momento`);
        continue;
      }
      const cloid = this._newOrderId();
      try {
        if (recheckStatus) {
          const current = await botsRepository.getById(this.userId, this.bot.id);
          if (current?.status !== 'active') {
            if (current) this._loadRow(current);
            outcome.missing.push(kind);
            continue;
          }
        }
        this._trackOrder(ORDER_ROLE[kind], cloid, { candleTime: marker.candleTime });
        const response = await trading.setSLTP({
          asset: marker.asset, side: marker.side, size: sizes[kind], [`${kind}Price`]: trigger, [`${kind}Cloid`]: cloid,
        });
        const oid = Number(response?.result?.[`${kind}Oid`]);
        this._trackOrder(ORDER_ROLE[kind], cloid, { oid, candleTime: marker.candleTime });
        if (oid) Object.assign(outcome.placed, { [`${kind}Oid`]: oid, [`${kind}PlacedAt`]: Date.now() });
      } catch (error) {
        outcome.missing.push(kind);
        outcome.errors.push(error.message);
        this._trackFailure(cloid, error);
        if (!error.exchangeRejected && !error.orderNotSent) outcome.ambiguous = true;
      }
    }
    return outcome;
  },

  _markerAfter(marker, outcome) {
    return {
      ...marker,
      ...outcome.placed,
      missing: outcome.missing,
      lastRetryError: outcome.errors.join('; ') || marker.lastRetryError || null,
      beyondWarned: [...new Set([...(marker.beyondWarned || []), ...outcome.beyond])],
    };
  },

  /** Tamaño de la posición que aún no cubre ninguna orden de ese tipo. */
  _uncoveredSize(kind, trigger, marker, orders, size) {
    if (!trigger) return 0;
    const oid = marker[`${kind}Oid`];
    const listed = oid && orders.some((order) => order.oid === oid);
    // Aceptada hace un momento y aún sin listar: ya está puesta.
    if (oid && !listed && Date.now() - marker[`${kind}PlacedAt`] < ORDER_LIST_LAG_MS) return 0;
    const ownPrice = Number(formatPrice(trigger));
    // La salida parcial de un bot `parity` es un TP, pero no cubre la posición.
    const partialPrice = kind === 'tp' && marker.partialPrice ? Number(formatPrice(marker.partialPrice)) : null;
    const covered = orders
      .filter((order) => order.kind === kind)
      .filter((order) => partialPrice == null || (oid && order.oid === oid) || Math.abs(order.triggerPx - partialPrice) > partialPrice * 1e-6)
      // Un SL/TP anterior a la entrada es de otra posición, salvo que su precio sea el nuestro.
      .filter((order) => (oid && order.oid === oid)
        || order.timestamp >= marker.since - EXCHANGE_CLOCK_SKEW_MS
        || Math.abs(order.triggerPx - ownPrice) <= ownPrice * 1e-6)
      .reduce((sum, order) => sum + (order.coversPosition ? size : order.size), 0);
    const missing = size - covered;
    return missing > size * 1e-6 ? missing : 0;
  },

  /**
   * Coloca lo que le falta a una posición ya reconocida. Sin poder leer las
   * órdenes o el precio no envía nada. Deja la marca al día y devuelve
   * `done` (protegida) y `newBeyond` (precio recién pasado de un trigger).
   */
  async _protectPosition(marker, position) {
    let outcome;
    try {
      const trading = await tradingFactory.getTradingService(this.userId, this.bot.accountId, { origin: 'bot' });
      const orders = await trading.getProtectionOrders({ asset: marker.asset, side: marker.side });
      // Lo que alguien añadiera a mano no es cosa del bot.
      const size = Math.min(Math.abs(Number(position.size)), this._confirmedRecord(marker.side)?.size ?? Infinity);
      const prices = this._buildProtectionPrices(marker.side, marker.referencePrice, marker);
      const sizes = Object.fromEntries(KINDS.map((kind) => [
        kind, this._uncoveredSize(kind, prices[`${kind}Price`], marker, orders, size),
      ]));
      if (!sizes.sl && !sizes.tp) return { done: true, newBeyond: false };
      const price = await trading.getMarkPrice({ asset: marker.asset });
      outcome = await this._sendProtection(trading, marker, sizes, { price, recheckStatus: true });
    } catch (error) {
      outcome = { missing: marker.missing, errors: [error.message], beyond: [], placed: {} };
    }
    if (!outcome.missing.length) return { done: true, newBeyond: false };
    logger.warn('bot protection incomplete', { botId: this.bot?.id, missing: outcome.missing, errors: outcome.errors });
    const newBeyond = outcome.beyond.some((kind) => !marker.beyondWarned?.includes(kind));
    await this._setPendingProtection(this._markerAfter(marker, outcome));
    return { done: false, newBeyond };
  },

  /** Mid justo antes de la entrada, o null si no llega a tiempo. */
  async _readEntryMidPrice(trading) {
    let timer;
    const timeout = new Promise((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('tiempo de espera agotado')), MID_PRICE_TIMEOUT_MS);
    });
    try {
      return await Promise.race([trading.getMidPrice({ asset: this.bot.asset }), timeout]);
    } catch (err) {
      logger.warn('bot mid price unavailable', { botId: this.bot?.id, error: err.message });
      return null;
    } finally {
      clearTimeout(timer);
    }
  },

  /**
   * Comprueba que la posición vista es la que abrió el bot y la apunta en la
   * marca. Manda el registro confirmado; el precio de entrada, que cambia con
   * cualquier añadido, solo cuenta si no lo hay. Devuelve null si no es la del bot.
   */
  _recognizePosition(marker, position) {
    const entryPrice = Number(position.entryPrice);
    const isRecorded = Boolean(this._confirmedRecord(marker.side));
    if (!isRecorded && !(entryPrice > 0)) throw new Error('No se pudo leer el precio de entrada de la posición');
    if (isRecorded) {
      // Es la suya.
    } else if (marker.entryPrice) {
      if (Math.abs(entryPrice - marker.entryPrice) > marker.entryPrice * ENTRY_PRICE_TOLERANCE) return null;
    } else if (!couldBeEntry(marker, entryPrice, Math.abs(Number(position.size)))) {
      return null;
    }
    const { previous: _closed, absentAt: _absent, ...rest } = marker;
    return {
      ...rest,
      confirmed: true,
      entryPrice: marker.entryPrice || entryPrice,
      entrySize: marker.entrySize || Math.abs(Number(position.size)),
    };
  },

  async _dropMarker(marker, message, replacement = null) {
    await this._setPendingProtection(replacement);
    await this.appendRun('warning', 'protection_not_needed', null, null, {
      stage: 'protection',
      message,
      side: marker.side,
      asset: marker.asset,
      referencePrice: marker.referencePrice,
    }).catch((err) => logger.warn('bot appendRun failed', { botId: this.bot?.id, error: err.message }));
  },

  /**
   * El bot deja de ocuparse de una posición que puede seguir abierta sin SL/TP.
   * Vuelve a healthy sin `runtime_recovered`: nada se ha recuperado.
   */
  async _abandonPosition(marker, message, { warn = true } = {}) {
    await this._dropMarker(marker, message);
    await this._persistHealthyAfterProtection('protection_dropped');
    if (!warn) return;
    this._emitRuntimeEvent('runtime_warning', {
      stage: 'protection',
      message,
      actionTaken: 'Revisa esa posición en el exchange',
    });
  },

  /** El aviso queda puesto mientras la posición siga ahí: puede ser suya y no tener SL/TP. */
  _abandonForeignPosition(marker) {
    const reason = marker.entryPrice
      ? 'ya no es la que abrió el bot (otro precio de entrada)'
      : 'no coincide con la entrada que envió el bot (tamaño o precio distintos)';
    const message = `La posición ${marker.side.toUpperCase()} de ${marker.asset} ${reason}: el bot no le pondrá SL/TP`;
    const runtime = this._runtime();
    const unownedPosition = { kind: this.managed?.pending ? 'uncertain' : 'foreign', side: marker.side, message };
    this.bot.runtime = { ...runtime, context: { ...runtime.context, unownedPosition } };
    return this._abandonPosition(marker, message);
  },

  /** Con el ejecutor caído el bot sigue degradado: esa incidencia es otra. */
  async _persistHealthyAfterProtection(action) {
    if (this._runtime().context.runnerOutage) return;
    const unownedPosition = this._runtime().context.unownedPosition; // es otro aviso: sigue
    await this._persistEvaluation({
      lastError: unownedPosition?.message || null,
      runtime: { ...this._cleanRuntime(action), ...(unownedPosition && { state: 'degraded', context: { unownedPosition } }) },
    })
      .catch((err) => logger.warn('bot persistRuntime failed', { botId: this.bot?.id, error: err.message }));
  },

  /** Lectura sin la posición marcada: decide si basta para borrar la marca. */
  async _handleAbsentPosition(marker) {
    if (marker.confirmed) {
      await this._dropMarker(marker, 'La posición sin SL/TP ya no está abierta');
      return;
    }
    const now = Date.now();
    if (now - (marker.settleFrom || marker.since) < ENTRY_SETTLE_MS) return;
    if (!marker.absentAt) {
      await this._setPendingProtection({ ...marker, absentAt: now });
      return;
    }
    if (now - marker.absentAt < ABSENCE_GAP_MS) return;
    await this._dropMarker(marker, 'La entrada dudosa no llegó a abrir posición', marker.previous || null);
  },

  /** Entrada dudosa sin posición a la vista: no se sabe sobre qué aplicar una señal. */
  _isEntryUnresolved(position) {
    return !position && this._pendingProtection()?.confirmed === false;
  },

  /**
   * Primer paso de cada evaluación con la marca puesta: comprueba si la posición
   * sigue abierta y reintenta protegerla. Si no lo consigue, la marca queda y la
   * evaluación continúa, para que la estrategia aún pueda cerrarla.
   * Devuelve true si no se sabe qué hay abierto y no debe evaluarse ninguna señal.
   */
  async _retryPendingProtection() {
    const marker = this._pendingProtection();
    if (!marker) return false;

    if (marker.asset !== this.bot.asset || marker.accountId !== this.bot.accountId) {
      await this._abandonPosition(marker, `${this._unprotectedText()} y el bot ya no la gestiona porque se cambió su activo o su cuenta`);
      return false;
    }
    if (!this._hasProtectionConfig()) {
      await this._abandonPosition(marker, 'El bot ya no tiene SL/TP configurado', { warn: false });
      return false;
    }

    let recognized;
    let position;
    try {
      const snapshot = await this._withInlineRetries('balance_snapshot', () => balanceCacheService.getSnapshot(
        this.userId, this.bot.accountId, { force: true },
      ));
      position = this._findPosition(snapshot);
      if (await this._reconcileManaged(position)) {
        // Lo suyo ya se cerró; lo que quede en el activo es de otro.
        await this._dropMarker(marker, 'La posición sin SL/TP ya no está abierta');
        return false;
      }
      if (position?.side === marker.side) recognized = this._recognizePosition(marker, position);
    } catch (error) {
      // No poder leer la cuenta no significa que no haya posición.
      logger.warn('bot protection snapshot failed', { botId: this.bot?.id, error: error.message });
      await this._setPendingProtection({ ...marker, lastRetryError: error.message });
      return this._isEntryUnresolved(null);
    }
    if (position?.side !== marker.side) {
      // Recién abierta, la lectura puede ir atrasada: el registro decide cuándo ya no está.
      if (marker.confirmed && this._confirmedRecord(marker.side)) return true;
      await this._handleAbsentPosition(marker);
      return this._isEntryUnresolved(position);
    }
    if (!recognized) {
      await this._abandonForeignPosition(marker);
      return false;
    }

    // Vista por primera vez: hasta ahora solo se sospechaba que existía.
    if (!marker.confirmed) await this._setPendingProtection(recognized);
    const { done, newBeyond } = await this._protectPosition(recognized, position);
    if (done) {
      await this._confirmProtection(recognized);
      return false;
    }
    await this._syncInactiveError();
    if (this.bot.status === 'active' && (!marker.confirmed || newBeyond)) {
      this._emitRuntimeEvent('runtime_warning', {
        stage: 'protection',
        message: this._unprotectedText(),
        actionTaken: 'El bot seguirá intentando colocarlo',
      });
    }
    return false;
  },

  async _confirmProtection(marker) {
    await this._setPendingProtection(null);
    await this._persistHealthyAfterProtection('protection_confirmed');
    // Si el usuario pausó entre medias, su fila aún decía "sin SL/TP".
    await this._syncInactiveError();
    const details = {
      stage: 'protection',
      message: `La posición ${marker.side.toUpperCase()} de ${marker.asset} ya tiene su ${this._configuredKinds().length === 2 ? 'SL/TP' : KIND_LABEL[this._configuredKinds()[0]]}`,
      actionTaken: 'protection_confirmed',
    };
    await this.appendRun('recovered', 'protection_confirmed', null, null, {
      ...details,
      side: marker.side,
      referencePrice: marker.referencePrice,
      unprotectedSince: marker.since,
    }).catch((err) => logger.warn('bot appendRun failed', { botId: this.bot?.id, error: err.message }));
    this._emitRuntimeEvent('runtime_recovered', details);
  },
};

module.exports = { couldBeEntry, ENTRY_PRICE_TOLERANCE, ENTRY_SETTLE_MS, protectionMethods };

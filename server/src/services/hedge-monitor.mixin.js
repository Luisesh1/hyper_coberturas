/**
 * hedge-monitor.mixin.js
 *
 * Contiene la lógica del monitor periódico de posiciones.
 * Se mezcla en HedgeService.prototype via Object.assign.
 *
 * Todos los métodos usan `this` referenciando la instancia de HedgeService.
 */

const logger = require('./logger.service');
const config = require('../config');
const { fundingReceivedUsd } = require('../utils/hl-funding');
const { midForAsset } = require('./hedge.state');

const MONITOR_INTERVAL_MS = config.intervals.hedgeMonitorMs;
const CLOSING_TIMEOUT_MS = config.intervals.hedgeClosingTimeoutMs;
// Intentos de colocar la entrada desde `waiting` antes de pasar a `error`. El
// mismo tope que el SL: absorbe fallos transitorios (red, 429, margen que se
// libera) sin reintentar para siempre un rechazo permanente.
const MAX_ENTRY_RETRIES = 8;
// Margen tras colocar un SL fuera del monitor: las órdenes abiertas leídas justo
// después pueden no mostrarlo aún, y el monitor lo repondría.
const SL_SETTLE_MS = 5_000;
// Lo mismo para una entrada que no aparece: reponerla antes podría duplicarla.
const ENTRY_VISIBLE_MS = 15_000;
// Y para una posición que falta justo después de confirmar la entrada.
const POSITION_VISIBLE_MS = 10_000;
// Una vuelta del monitor que dura mas que esto se da por colgada: se reporta y
// deja de bloquear las siguientes (las llamadas a Hyperliquid cortan a los 10 s;
// lo que queda es un mutex que no se suelta).
const MONITOR_RUN_STUCK_MS = 5 * MONITOR_INTERVAL_MS;

const monitorMethods = {
  _startMonitor() {
    this._monitorInterval = setInterval(() => {
      // Una vuelta a la vez: una que arranca encima de otra lenta trabaja con
      // ordenes leidas antes de lo que la otra acaba de colocar. Salvo si esa
      // otra lleva colgada mas de MONITOR_RUN_STUCK_MS: el SL y los rescates
      // de cierre no pueden quedarse parados en silencio.
      if (this._monitorRun) {
        const runningMs = Date.now() - this._monitorRunStartedAt;
        if (runningMs <= MONITOR_RUN_STUCK_MS) return;
        logger.error('hedge_monitor_run_stuck', { userId: this.userId, runningMs });
      }
      const run = this._monitorPositions().catch((err) => {
        logger.error('hedge_monitor_error', { userId: this.userId, error: err.message });
      }).finally(() => { if (this._monitorRun === run) this._monitorRun = null; });
      this._monitorRun = run;
      this._monitorRunStartedAt = Date.now();
    }, MONITOR_INTERVAL_MS);
  },

  stopMonitor() {
    this._stopped = true;
    this._entryTimers.forEach((timer) => clearTimeout(timer));
    this._entryTimers.clear();
    if (this._monitorInterval) {
      clearInterval(this._monitorInterval);
      this._monitorInterval = null;
    }
  },

  async _readOpenOrders() {
    try {
      const openOrders = await this.hl.getOpenOrders();
      return { openOrders, openOidSet: new Set((openOrders || []).map((order) => Number(order.oid))), openOrdersAvailable: true };
    } catch (err) {
      logger.warn('hedge_open_orders_unavailable', { userId: this.userId, error: err.message });
      return { openOrders: [], openOidSet: new Set(), openOrdersAvailable: false };
    }
  },

  async _monitorPositions() {
    const activeHedges = [...this.hedges.values()].filter((hedge) =>
      [
        'waiting',
        'entry_pending',
        'entry_filled_pending_sl',
        'open_protected',
        'open',
        'closing',
        'cancel_pending',
      ].includes(hedge.status)
    );
    if (activeHedges.length === 0) return;

    const readAt = Date.now();
    const orders = await this._readOpenOrders();

    for (const hedge of activeHedges) {
      await this._hedgeMutex.runExclusive(hedge.id, async () => {
        const changedAt = hedge._ordersChangedAt || 0;
        if (hedge.status === 'open_protected' && hedge.slOid && readAt - changedAt < SL_SETTLE_MS) return;
        try {
          // Lo demás no espera: se repara ya, con órdenes leídas después del cambio.
          const { openOrders, openOidSet, openOrdersAvailable } = readAt > changedAt ? orders : await this._readOpenOrders();
          hedge.lastReconciledAt = Date.now();

          if (hedge.status === 'cancel_pending') {
            await this._reconcileCancelPending(hedge);
            return;
          }

          if (hedge.status === 'waiting') {
            await this._monitorWaiting(hedge, { openOrders, openOrdersAvailable });
            return;
          }

          if (hedge.status === 'entry_pending') {
            await this._monitorEntryPending(hedge, { openOrders, openOidSet, openOrdersAvailable });
            return;
          }

          if (hedge.status === 'entry_filled_pending_sl') {
            await this._monitorPendingSl(hedge, { openOrders, openOidSet, openOrdersAvailable });
            return;
          }

          if (hedge.status === 'closing') {
            await this._monitorClosing(hedge);
            return;
          }

          if (hedge.status === 'open') {
            hedge.status = hedge.slOid ? 'open_protected' : 'entry_filled_pending_sl';
          }

          if (hedge.status === 'open_protected') {
            await this._monitorOpenProtected(hedge, { openOrders, openOidSet, openOrdersAvailable });
          }
        } catch (err) {
          if (err.code === 'INVALID_TRIGGER_PRICE') {
            await this._noteTriggerRejected(hedge);
            return;
          }
          logger.error('hedge_monitor_item_error', { hedgeId: hedge.id, error: err.message });
        }
      });
    }
  },

  /**
   * Hyperliquid no admite la entrada con el precio ya al otro lado de su nivel. No
   * es un fallo: se espera a que el precio vuelva (ver `_triggerRetryBlockedBy`).
   * Se avisa una vez, hasta que haya entrada o posición.
   */
  async _noteTriggerRejected(hedge) {
    const rejection = hedge._triggerRejection;
    const price = hedge.entryPrice;
    hedge.error = rejection.retryAt
      ? `Sin cobertura: Hyperliquid no admite la entrada en ${price} aunque el precio no parece haberla cruzado. Se reintenta cada minuto.`
      : `Sin cobertura: el precio ya cruzó el nivel de entrada (${price}) y Hyperliquid no admite la orden. Se pondrá cuando vuelva.`;
    await this._emitUpdated(hedge);
    if (rejection.notified) return;
    rejection.notified = true;
    logger.warn('hedge_entry_trigger_rejected', { hedgeId: hedge.id, entryPrice: price });
    this.notifier.error(hedge, new Error(hedge.error));
  },

  /**
   * `waiting` es transitorio: se asigna justo antes de colocar la entrada. Si
   * esa colocacion falla (al cerrar un ciclo, al re-apuntar la entrada) o el
   * proceso se reinicia en medio, el hedge queda aqui y nadie mas lo mueve.
   * `_placeEntryOrder` ya adopta una posicion abierta o una entrada existente
   * antes de colocar otra, asi que reintentarla no duplica exposicion.
   */
  async _monitorWaiting(hedge, { openOrders, openOrdersAvailable }) {
    if (this._isEntryTransitionInProgress(hedge) || !openOrdersAvailable) {
      await this._save(hedge).catch((err) => logger.error('hedge_save_failed', { hedgeId: hedge.id, error: err.message }));
      return;
    }

    try {
      const result = await this._placeEntryOrder(hedge, { openOrders, openOrdersAvailable });
      // Sin precio no se sabe si el problema anterior sigue: la cuenta no cambia.
      if (result?.reason !== 'price_unavailable') hedge.entryRetryCount = 0;
      if (result?.reason === 'price_past_entry') await this._noteTriggerRejected(hedge);
    } catch (err) {
      if (err.code === 'INVALID_TRIGGER_PRICE') {
        hedge.entryRetryCount = 0; // se arregla cuando vuelve el precio
        throw err;
      }
      hedge.entryRetryCount = (hedge.entryRetryCount || 0) + 1;
      logger.warn('hedge_waiting_entry_failed', { hedgeId: hedge.id, attempt: hedge.entryRetryCount, error: err.message });
      if (hedge.entryRetryCount >= MAX_ENTRY_RETRIES) {
        await this._setError(
          hedge,
          new Error(`La entrada fallo ${MAX_ENTRY_RETRIES} veces seguidas: ${err.message}. Intervencion manual requerida.`)
        );
        return;
      }
      hedge.error = `Entrada pendiente (intento ${hedge.entryRetryCount}/${MAX_ENTRY_RETRIES}): ${err.message}`;
      await this._emitUpdated(hedge);
    }
  },

  async _monitorEntryPending(hedge, { openOrders, openOidSet, openOrdersAvailable }) {
    if (this._isEntryTransitionInProgress(hedge)) {
      await this._save(hedge).catch((err) => logger.error('hedge_save_failed', { hedgeId: hedge.id, error: err.message }));
      return;
    }

    if (openOrdersAvailable) {
      const keepEntry = await this._cancelDuplicateEntryOrders(hedge, openOrders, hedge.entryOid);
      if (keepEntry?.oid) {
        hedge.entryOid = Number(keepEntry.oid);
      }
    }

    if (!hedge.entryOid) {
      if (!openOrdersAvailable) {
        await this._save(hedge).catch((err) => logger.error('hedge_save_failed', { hedgeId: hedge.id, error: err.message }));
        return;
      }
      await this._placeEntryOrder(hedge, { openOrders, openOrdersAvailable });
      return;
    }

    if (openOrdersAvailable && !openOidSet.has(Number(hedge.entryOid))) {
      const recovered = await this._recoverEntryFromExchange(hedge);
      if (!recovered) {
        if (Date.now() - hedge._stopPlacedAt < ENTRY_VISIBLE_MS) return;
        logger.warn('hedge_entry_vanished', { hedgeId: hedge.id });
        hedge.entryOid = null;
        await this._placeEntryOrder(hedge, { openOrders, openOrdersAvailable });
      }
    } else if (openOrdersAvailable) {
      const midsEntry = await this.hl.getAllMids().catch((err) => { logger.warn('getAllMids failed', { hedgeId: hedge?.id, asset: hedge?.asset, error: err.message }); return null; });
      const midEntry = midsEntry ? parseFloat(midForAsset(midsEntry, hedge.asset)) : null;
      if (this._isEntryConditionMet(hedge, midEntry)) {
        logger.warn('hedge_entry_condition_met', { hedgeId: hedge.id, price: midEntry, entryPrice: hedge.entryPrice });
        await this._reconcileTriggeredEntry(hedge, {
          currentPrice: midEntry,
          openOrders,
          openOrdersAvailable,
          source: 'monitor',
        });
      }
    }
  },

  async _monitorPendingSl(hedge, { openOrders, openOidSet, openOrdersAvailable }) {
    const { ok, pos } = await this._readPosition(hedge);
    if (!ok) {
      // Un fallo de lectura no es una posicion cerrada: se espera al tick
      // siguiente en vez de cerrar el ciclo y re-entrar con la posicion viva.
      await this._save(hedge).catch((err) => logger.error('hedge_save_failed', { hedgeId: hedge.id, error: err.message }));
      return;
    }
    if (!pos || parseFloat(pos.szi) === 0) {
      const recovered = await this._recoverExitFromExchange(hedge, { flat: true });
      if (!recovered) {
        if (Date.now() - hedge._openConfirmedAt < POSITION_VISIBLE_MS) return;
        await this._completeCycleWithoutExitFill(hedge);
      }
      return;
    }
    hedge.positionSize = Math.abs(parseFloat(pos.szi));
    if (await this._handleUnexpectedPositionSize(hedge, hedge.positionSize, 'entry_filled_pending_sl')) {
      return;
    }

    if (openOrdersAvailable) {
      await this._cancelDuplicateEntryOrders(hedge, openOrders, null);
    }

    if (openOrdersAvailable && hedge.slOid && openOidSet.has(Number(hedge.slOid))) {
      hedge.status = 'open_protected';
      await this._emitUpdated(hedge);
      this.notifier.opened(hedge);
      return;
    }

    const mids = await this.hl.getAllMids().catch((err) => { logger.warn('getAllMids failed', { hedgeId: hedge?.id, asset: hedge?.asset, error: err.message }); return null; });
    const currentPrice = mids ? parseFloat(midForAsset(mids, hedge.asset)) : null;
    const exitBreached = currentPrice && (
      hedge.direction === 'short'
        ? currentPrice >= hedge.exitPrice
        : currentPrice <= hedge.exitPrice
    );
    if (exitBreached) {
      logger.warn('hedge_price_crossed_sl', { hedgeId: hedge.id, currentPrice, exitPrice: hedge.exitPrice });
      hedge.status = 'closing';
      hedge.closingStartedAt = Date.now();
      await this._emitUpdated(hedge);
      await this._closePositionReduceOnly(hedge, pos).catch((err) => {
        logger.warn('hedge_forced_close_failed', { hedgeId: hedge.id, error: err.message });
      });
      return;
    }

    if (!openOrdersAvailable && hedge.slOid) {
      await this._save(hedge).catch((err) => logger.error('hedge_save_failed', { hedgeId: hedge.id, error: err.message }));
      return;
    }

    const SL_GRACE_MS = 30_000;
    if (hedge.slOid && hedge.slPlacedAt && (Date.now() - hedge.slPlacedAt) < SL_GRACE_MS) {
      logger.info('hedge_sl_grace_wait', { hedgeId: hedge.id, slOid: hedge.slOid, ageSec: Math.round((Date.now() - hedge.slPlacedAt) / 1000) });
      return;
    }

    const MAX_SL_RETRIES = 8;
    hedge.slRetryCount = (hedge.slRetryCount || 0) + 1;
    if (hedge.slRetryCount > MAX_SL_RETRIES) {
      hedge.status = 'error';
      hedge.error = `SL falló ${MAX_SL_RETRIES} veces seguidas. Posición desprotegida — intervención manual requerida.`;
      await this._emitUpdated(hedge);
      this.notifier.protectionMissing(hedge);
      logger.error('hedge_sl_max_retries', { hedgeId: hedge.id, retries: MAX_SL_RETRIES });
      return;
    }

    try {
      const { transitioned } = await this._ensureStopLoss(hedge);
      if (transitioned) {
        hedge.slRetryCount = 0;
        this.notifier.opened(hedge);
      }
    } catch (err) {
      hedge.error = `SL pendiente (intento ${hedge.slRetryCount}/${MAX_SL_RETRIES}): ${err.message}`;
      await this._emitUpdated(hedge);
      this.notifier.protectionMissing(hedge);
    }
  },

  async _monitorClosing(hedge) {
    const { ok, pos } = await this._readPosition(hedge);
    if (!ok) {
      // Un fallo de lectura no es una posicion cerrada: se espera al tick
      // siguiente en vez de cerrar el ciclo y re-entrar con la posicion viva.
      await this._save(hedge).catch((err) => logger.error('hedge_save_failed', { hedgeId: hedge.id, error: err.message }));
      return;
    }
    if (!pos || parseFloat(pos.szi) === 0) {
      const recovered = await this._recoverExitFromExchange(hedge, { flat: true });
      if (!recovered) {
        await this._completeCycleWithoutExitFill(hedge);
      }
      return;
    }
    hedge.positionSize = Math.abs(parseFloat(pos.szi));

    if (hedge.closingStartedAt && Date.now() - hedge.closingStartedAt > CLOSING_TIMEOUT_MS) {
      await this._closePositionReduceOnly(hedge, pos).catch((err) => {
        logger.warn('hedge_close_rescue_failed', { hedgeId: hedge.id, error: err.message });
      });
    }
    await this._save(hedge).catch((err) => logger.error('hedge_save_failed', { hedgeId: hedge.id, error: err.message }));
  },

  async _monitorOpenProtected(hedge, { openOrders, openOidSet, openOrdersAvailable }) {
    const { ok, pos } = await this._readPosition(hedge);
    if (!ok) {
      // Un fallo de lectura no es una posicion cerrada: se espera al tick
      // siguiente en vez de cerrar el ciclo y re-entrar con la posicion viva.
      await this._save(hedge).catch((err) => logger.error('hedge_save_failed', { hedgeId: hedge.id, error: err.message }));
      return;
    }
    if (!pos || parseFloat(pos.szi) === 0) {
      const recovered = await this._recoverExitFromExchange(hedge, { flat: true });
      if (!recovered) {
        if (Date.now() - hedge._openConfirmedAt < POSITION_VISIBLE_MS) return;
        await this._completeCycleWithoutExitFill(hedge);
      }
      return;
    }
    hedge.positionSize = Math.abs(parseFloat(pos.szi));
    if (await this._handleUnexpectedPositionSize(hedge, hedge.positionSize, 'open_protected')) {
      return;
    }

    if (openOrdersAvailable) {
      await this._cancelDuplicateEntryOrders(hedge, openOrders, null);
    }

    const prevPnl = hedge.unrealizedPnl;
    hedge.unrealizedPnl = parseFloat(pos.unrealizedPnl || 0);
    // Con signo recibido: `cumFunding` de Hyperliquid es positivo al PAGAR.
    const fundingUsd = fundingReceivedUsd(pos);
    if (fundingUsd != null) {
      hedge.fundingAccum = fundingUsd;
    }

    if (prevPnl !== hedge.unrealizedPnl) {
      await this._emitUpdated(hedge);
    } else {
      await this._save(hedge).catch((err) => logger.error('hedge_save_failed', { hedgeId: hedge.id, error: err.message }));
    }

    // Validación en tiempo real: ¿ya cruzó el precio de salida?
    const midsRT = await this.hl.getAllMids().catch((err) => { logger.warn('getAllMids failed', { hedgeId: hedge?.id, asset: hedge?.asset, error: err.message }); return null; });
    const currentPriceRT = midsRT ? parseFloat(midForAsset(midsRT, hedge.asset)) : null;
    if (currentPriceRT && hedge.exitPrice) {
      const exitBreachedRT = hedge.direction === 'short'
        ? currentPriceRT >= parseFloat(hedge.exitPrice)
        : currentPriceRT <= parseFloat(hedge.exitPrice);

      if (exitBreachedRT) {
        logger.warn('hedge_exit_breached_rt', { hedgeId: hedge.id, currentPrice: currentPriceRT, exitPrice: hedge.exitPrice });

        if (openOrdersAvailable && hedge.slOid && openOidSet.has(Number(hedge.slOid))) {
          logger.info('hedge_cancel_sl_before_close', { hedgeId: hedge.id, slOid: hedge.slOid });
          await this.hl.cancelOrder(hedge.assetIndex, hedge.slOid).catch((e) =>
            logger.warn('hedge_cancel_sl_failed', { hedgeId: hedge.id, error: e.message })
          );
          hedge.slOid = null;
        }

        hedge.status = 'closing';
        hedge.closingStartedAt = Date.now();
        await this._emitUpdated(hedge);
        await this._closePositionReduceOnly(hedge, pos).catch((e) =>
          logger.error('hedge_market_close_failed', { hedgeId: hedge.id, error: e.message })
        );
        return;
      }
    }

    if (!openOrdersAvailable) {
      await this._save(hedge).catch((err) => logger.error('hedge_save_failed', { hedgeId: hedge.id, error: err.message }));
      return;
    }

    if (!hedge.slOid || !openOidSet.has(Number(hedge.slOid))) {
      const recovered = await this._recoverExitFromExchange(hedge);
      if (!recovered) {
        logger.warn('hedge_sl_vanished', { hedgeId: hedge.id });
        hedge.slOid = null;
        try {
          await this._ensureStopLoss(hedge);
        } catch (err) {
          hedge.status = 'entry_filled_pending_sl';
          hedge.error = `SL pendiente: ${err.message}`;
          await this._emitUpdated(hedge);
          this.notifier.protectionMissing(hedge);
        }
      }
    }
  },
};

module.exports = { monitorMethods };

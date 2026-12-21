/**
 * bot-parity.mixin.js
 *
 * Bots con `execution_profile = 'parity'`: la estrategia da intenciones (las de
 * una v2, o las de una legacy pasadas por legacy-adapter.js), reducer.js las
 * convierte en acciones y lab/live-operator.js las ejecuta en Hyperliquid, como
 * el simulador las aplica en un backtest. Los bots `legacy` siguen con
 * applySignal (bot.service.js) y no pasan por aquí.
 *
 * Lo de siempre se conserva: de quién es la posición (bot-managed-position.js),
 * la marca de SL/TP pendiente y sus reintentos (bot-protection.mixin.js), y el
 * registro de órdenes y ejecuciones. El operador guarda su estado en
 * `strategy_state_json.operator`; el `state` de una v2 va en `.strategy` y solo se
 * da por bueno cuando la vela termina: al reiniciar a mitad, la estrategia vuelve a
 * empezar desde el anterior y el operador usa las acciones ya guardadas.
 *
 * Se mezcla en BotRuntime.prototype via Object.assign.
 */

const botsRepository = require('../repositories/bots.repository');
const balanceCacheService = require('./balance-cache.service');
const marketDataService = require('./market-data.service');
const strategyEngine = require('./strategy-engine.service');
const tradingFactory = require('./trading.factory');
const logger = require('./logger.service');
const liveOperator = require('./lab/live-operator');
const { reduceIntents } = require('../strategy-runner/contract/reducer');
const { legacyToIntents } = require('../strategy-runner/contract/legacy-adapter');
const { findPosition } = require('./bot-managed-position');

const UNCONFIRMED_NOTICE = 'orders_unconfirmed';
// Las ejecuciones que conoce esta versión. Un bot con otra no se evalúa ni se edita:
// tras volver a una versión anterior no se operaría como legacy (runbook bots-parity-rollback).
const KNOWN_EXECUTION_PROFILES = Object.freeze(['legacy', 'parity']);
// Las velas que ve el bot como mínimo, igual que hoy.
const BASE_CANDLES = 300;
// Velas que se piden como mucho de una serie extra: lo que admite data.warmup, atado al
// tope de market-data (resolvePeriod no da más de 1000). Legacy no tiene series extra.
const { MAX_WARMUP: MAX_EXTRA_LIMIT } = require('../strategy-runner/contract/params');

/** La posición del bot para el operador: { side, qty, entryPrice } o null. */
function toOperatorPosition(position, record) {
  if (!position) return null;
  const seen = position.size == null ? null : Math.abs(Number(position.size));
  const qty = seen ?? record?.size ?? null;
  if (!(qty > 0)) return null;
  return { side: position.side, qty, entryPrice: Number(position.entryPrice) || record?.entryPrice || null };
}

/** Vela de la entrada (su cierre), como la cuenta el histórico; sin ella, cuándo se abrió. */
function entryTimeOf(managed) {
  if (!managed || managed.pending) return null;
  return managed.entryCandle ?? managed.openedAt ?? null;
}

/**
 * La posición que ve la estrategia, con los mismos campos que le da el histórico
 * (strategy-engine.core.js): en `v2`, { side, qty, entryPrice, entryTime, stop,
 * takeProfit }; en legacy, la de la cuenta con `qty`, `entryTime` y `entryBarsAgo`.
 * `protection`: los niveles que puso el operador. Devuelve { position, barsSinceEntry }.
 *
 * Las velas desde la entrada se cuentan por tiempo (`interval`, ms por vela): el bot
 * solo carga las últimas, y contarlas tope en su número no dejaría pasar de ahí a
 * una salida por tiempo. Son las velas cerradas después de la de entrada.
 */
function strategyPosition({
  contract, position, managed, protection = null, closedCandles, interval,
}) {
  const own = toOperatorPosition(position, managed);
  if (!own) return { position: null, barsSinceEntry: null };
  const entryTime = entryTimeOf(managed);
  const lastClose = closedCandles.at(-1)?.closeTime;
  let barsSinceEntry = null;
  if (entryTime != null && lastClose != null) {
    barsSinceEntry = interval > 0
      ? Math.max(0, Math.ceil(((lastClose - entryTime) / interval) - 1e-9))
      : closedCandles.filter((item) => item.closeTime > entryTime).length;
  }
  if (contract !== 'v2') {
    return {
      position: {
        ...position, side: own.side, qty: own.qty, entryPrice: own.entryPrice, entryTime, ...(barsSinceEntry != null && { entryBarsAgo: barsSinceEntry }),
      },
      barsSinceEntry,
    };
  }
  const levels = protection?.side === own.side ? protection : {};
  return {
    position: {
      side: own.side, qty: own.qty, entryPrice: own.entryPrice, entryTime, stop: levels.stop ?? null, takeProfit: levels.takeProfit ?? null,
    },
    barsSinceEntry,
  };
}

/** Lo que el reductor necesita del bot para una vela: tamaño, SL/TP y límites del mercado. */
function liveSizing(bot, { contract, price, equity, market }) {
  return {
    contract,
    price,
    equity,
    sizingMode: bot.sizingMode,
    sizeUsd: bot.sizeUsd,
    pctEquity: bot.pctEquity,
    stopLossPct: bot.stopLossPct,
    takeProfitPct: bot.takeProfitPct,
    ...market,
  };
}

const parityMethods = {
  _isParity() {
    return this.bot.executionProfile === 'parity';
  },

  _strategyState() {
    const value = this.bot.strategyState;
    return value && typeof value === 'object' ? value : {};
  },

  /** Lanza si no se puede guardar: el operador no envía una orden sin su registro. */
  async _saveStrategyState(next) {
    const row = await botsRepository.updateStrategyState(this.userId, this.bot.id, next, Date.now());
    if (!row) throw new Error('El bot ya no está activo');
    this.bot.strategyState = next;
  },

  _operatorTrading() {
    return tradingFactory.getTradingService(this.userId, this.bot.accountId, { origin: 'bot' });
  },

  /**
   * `strategy`: el `state` nuevo de una v2 en esta vela. Se guarda con el diario del
   * operador desde su primera escritura, antes de enviar nada, junto al de partida
   * (`strategyBefore`) por si la vela se repite tras un reinicio.
   */
  _operatorHooks(candle, strategy = null) {
    const withStrategy = strategy ? {
      strategy: strategy.state, strategyBefore: strategy.before, strategyCandle: candle.closeTime,
    } : {};
    return {
      save: (state) => this._saveStrategyState({ ...this._strategyState(), ...withStrategy, operator: state }),
      setManaged: (record) => this._setManagedPosition(record),
      setProtectionMarker: (marker) => this._setPendingProtection(marker),
      track: (role, cloid, info = {}) => this._trackOrder(role, cloid, info),
      trackFailure: (cloid, error) => this._trackFailure(cloid, error),
      isHalted: () => this._isEvaluationHalted(),
      readPosition: async () => {
        const snapshot = await balanceCacheService.getSnapshot(this.userId, this.bot.accountId, { force: true });
        const position = findPosition(snapshot, this.bot.asset);
        return toOperatorPosition(position, null);
      },
      beginEntry: ({ record, levelSpec, candleTime }) => this._beginParityEntry(record, levelSpec, candleTime),
      endEntry: (outcome) => this._endParityEntry(outcome, candle),
    };
  },

  /**
   * Antes de enviar una apertura: su registro y, si lleva SL/TP, la marca que
   * permite ponerlos tras una caída. Devuelve false si el bot ya no está activo.
   */
  async _beginParityEntry(record, levelSpec, candleTime) {
    this._parityMarker = null;
    const entry = await this._beginManagedEntry({
      side: record.side,
      size: record.size,
      referencePrice: record.referencePrice,
      midPrice: record.midPrice,
      since: record.openedAt,
      entryId: record.entryId,
    });
    if (!entry) return false;
    if (!levelSpec || !Object.keys(levelSpec).length) return true;
    let marker;
    try {
      marker = await this._beginProtectedEntry({
        side: record.side,
        referencePrice: record.referencePrice,
        requestedSize: record.size,
        midPrice: record.midPrice,
        since: record.openedAt,
        candleTime,
        levelSpec,
      });
    } catch (error) {
      await this._setManagedPosition(entry.previous);
      throw error;
    }
    if (!marker) {
      await this._setManagedPosition(entry.previous);
      return false;
    }
    this._parityMarker = marker;
    return true;
  },

  async _endParityEntry({ outcome, protection = null, missing = [], qty, entryPrice }, candle) {
    const marker = this._parityMarker;
    this._parityMarker = null;
    if (!marker) return;
    if (outcome === 'rejected') {
      await this._cancelProtectedEntry(marker);
      return;
    }
    if (outcome === 'unconfirmed') {
      await this._setPendingProtection({ ...marker, settleFrom: Date.now() });
      return;
    }
    const stillMissing = missing.filter((kind) => kind === 'sl' || kind === 'tp');
    if (!protection || !stillMissing.length) {
      // Puesta, o cerrada al momento por un nivel ya alcanzado.
      await this._setPendingProtection(null, { operatedCandle: candle.closeTime });
      return;
    }
    await this._setPendingProtection({
      ...marker,
      filled: true,
      settleFrom: Date.now(),
      entryPrice,
      requestedSize: qty,
      levels: { sl: protection.stop ?? null, tp: protection.takeProfit ?? null },
      ...(protection.partial && { partialPrice: protection.partial.price }),
      missing: stillMissing,
      lastRetryError: 'No se pudo poner en Hyperliquid tras la entrada',
    });
  },

  /**
   * Órdenes de las que no se supo si llegaron: se consultan antes de leer la
   * cuenta. Devuelve cuántas siguen sin saberse.
   */
  async _settleParityOrders(candle) {
    const state = this._strategyState().operator;
    if (!state?.orders || !Object.values(state.orders).some((order) => order.status === 'sent')) return 0;
    const trading = await this._operatorTrading();
    const { unresolved } = await liveOperator.settleOrders({
      state, trading, candleTime: candle?.closeTime ?? null, hooks: this._operatorHooks(candle),
    });
    return unresolved.length;
  },

  /**
   * Entre velas: lo que el operador dejó pendiente (liveOperator.pendingWork). Si
   * solo hay que vigilar la salida parcial, basta con consultar su orden; con algo
   * que hacer se lee la cuenta y se hace. No lanza: lo pendiente sigue para la próxima.
   */
  async _runParityPending(candle) {
    const state = this._strategyState().operator;
    const work = liveOperator.pendingWork(state);
    if (work === 'none') return null;
    try {
      const trading = await this._operatorTrading();
      if (work === 'watch' && !(await liveOperator.partialChanged(state, trading))) return null;
      const snapshot = await this._getSnapshot(true);
      if (snapshot.isFallback) return null;
      const position = this._positionForSignal(snapshot);
      const ownership = this._classifyPosition(position, true);
      if (!['none', 'own', 'larger'].includes(ownership)) return null;
      const market = await trading.getMarketLimits({ asset: this.bot.asset });
      const result = await liveOperator.executeActions({
        bot: this.bot,
        actions: [],
        candle,
        trading,
        position: toOperatorPosition(position, this.managed),
        market,
        equity: Number(snapshot.accountValue),
        ownSize: ownership === 'larger' ? this.managed?.size ?? null : null,
        managed: this.managed,
        state,
        hooks: this._operatorHooks(candle),
        pendingOnly: true,
      });
      if (result.results.length) {
        const closed = result.results.find((item) => item.kind === 'close' && item.status === 'done');
        const partial = result.results.find((item) => item.kind === 'partial' && item.status === 'done');
        let action = 'protection_resized';
        if (closed) action = 'close';
        else if (partial) action = 'partial_filled';
        await this.appendRun('success', action, null, candle, {
          executionProfile: 'parity',
          pending: true,
          results: result.results,
          ...(result.missingProtection.length && { missingProtection: result.missingProtection }),
        }).catch((error) => logger.warn('bot appendRun failed', { botId: this.bot?.id, error: error.message }));
      }
      this._warnAbandonedPartial(result.results);
      return result;
    } catch (error) {
      logger.warn('bot parity pending failed', { botId: this.bot?.id, error: error.message });
      return null;
    }
  },

  /** Una salida parcial que ya no se reintenta se avisa en el bot. */
  _warnAbandonedPartial(results) {
    const abandoned = results.find((item) => item.code === 'partial_abandoned');
    if (!abandoned) return;
    logger.warn('bot parity partial abandoned', { botId: this.bot?.id, error: abandoned.error });
    this._emitRuntimeEvent('runtime_warning', {
      stage: 'protection',
      message: abandoned.message,
      actionTaken: abandoned.error ? `Último rechazo: ${abandoned.error}` : 'Sin más reintentos',
    });
  },

  /** Series extra de una v2, ya cerradas. */
  async _loadExtraSeries(definition) {
    const extra = [];
    for (const series of definition.data.extra) {
      const candles = await marketDataService.getCandles(series.asset ?? this.bot.asset, series.timeframe, {
        limit: Math.min(definition.data.warmup, MAX_EXTRA_LIMIT),
      });
      extra.push({ ...series, candles: candles.filter((item) => item.closeTime < Date.now()) });
    }
    return extra;
  },

  /** Lo que declara la versión fijada; no cambia, así que se lee una vez. */
  async _loadDefinition(version) {
    if (this._definition?.versionId !== version.id) {
      const described = await strategyEngine.describeStrategy({
        source: version.scriptSource, customIndicators: version.indicators, lane: 'live',
      });
      this._definition = { versionId: version.id, ...described };
    }
    return this._definition;
  },

  /** Velas que pide el bot: las de siempre, o el calentamiento que declare una v2. */
  async _parityCandleLimit(version) {
    if (version.contract !== 'v2') return BASE_CANDLES;
    const definition = await this._loadDefinition(version);
    return Math.max(BASE_CANDLES, definition.data.warmup);
  },

  /**
   * La decisión de la vela: { intents, state, contract }. En legacy, la señal de
   * siempre pasada a intenciones.
   */
  async _evaluateIntents(version, closedCandles, position, snapshot) {
    const seen = strategyPosition({
      contract: version.contract,
      position,
      managed: this.managed,
      protection: this._strategyState().operator?.protection,
      closedCandles,
      interval: marketDataService.TIMEFRAME_TO_MS[this.bot.timeframe],
    });
    if (version.contract !== 'v2') {
      const { signal } = await this._evaluateStrategy(version, closedCandles, seen.position);
      return { contract: 'legacy', signal, intents: legacyToIntents(signal, position && { side: position.side }) };
    }
    const definition = await this._loadDefinition(version);
    // La misma vela otra vez (reinicio): se parte del `state` de antes de ella.
    const saved = this._strategyState();
    const candleTime = closedCandles.at(-1)?.closeTime ?? null;
    const before = (saved.strategyCandle === candleTime ? saved.strategyBefore : saved.strategy) ?? {};
    const context = {
      market: { candles: closedCandles },
      position: seen.position,
      equity: Number(snapshot.accountValue) || null,
      barsSinceEntry: seen.barsSinceEntry,
      params: version.params,
      state: before,
      extraSeries: await this._loadExtraSeries(definition),
    };
    const result = await this._evaluateStrategy(version, closedCandles, position, { contract: 'v2', context });
    return { contract: 'v2', intents: result.intents, state: result.state, stateBefore: before };
  },

  /**
   * Ejecuta las intenciones de la vela. Devuelve lo mismo que applySignal, con
   * `notice` si quedó alguna orden sin confirmar.
   */
  async _applyIntents(evaluation, candle, position, ownership, snapshot) {
    if (['foreign', 'uncertain'].includes(ownership)) {
      return { action: 'skip_not_owned', details: { reason: 'position_not_owned', side: position.side } };
    }
    const trading = await this._operatorTrading();
    const market = await trading.getMarketLimits({ asset: this.bot.asset });
    const equity = Number(snapshot.accountValue);
    const { actions, rejected } = reduceIntents(position && { side: position.side }, evaluation.intents, liveSizing(this.bot, {
      contract: evaluation.contract, price: Number(candle.close), equity, market,
    }));
    const exits = actions.some(({ type }) => type === 'close' || type === 'reduce');
    // Mayor que la suya y sin confirmar que lo suyo siga: como en legacy, se espera.
    if (ownership === 'unconfirmed' && exits) {
      return {
        action: 'close_deferred',
        details: { reason: 'ownership_unconfirmed', side: position.side },
        repeatsCandle: true,
        isRepeated: this._runtime().context.unownedPosition?.kind === 'unconfirmed',
      };
    }

    const result = await liveOperator.executeActions({
      bot: this.bot,
      actions,
      candle,
      trading,
      position: toOperatorPosition(position, this.managed),
      isConfirmed: !snapshot.isFallback && ['none', 'own'].includes(ownership),
      market,
      equity,
      ownSize: ownership === 'larger' ? this.managed?.size ?? null : null,
      managed: this.managed,
      state: this._strategyState().operator ?? null,
      hooks: this._operatorHooks(candle, evaluation.contract === 'v2' ? { state: evaluation.state, before: evaluation.stateBefore } : null),
    });
    this._warnAbandonedPartial(result.results);
    const opened = result.results.find((item) => item.kind === 'open' && item.status === 'done');
    const closed = result.results.find((item) => item.kind === 'close' && item.status === 'done');
    let action = 'hold';
    if (opened) action = closed ? 'reverse' : `open_${opened.side}`;
    else if (closed) action = 'close';
    else if (result.results.some((item) => item.status === 'done')) action = result.results.find((item) => item.status === 'done').kind;
    else if (rejected.length || result.failed.length) action = 'rejected';
    return {
      action,
      details: {
        executionProfile: 'parity',
        actions,
        rejected,
        failed: result.failed,
        results: result.results,
        ...(result.missingProtection.length && { missingProtection: result.missingProtection }),
      },
      ...(result.unconfirmed && {
        notice: {
          kind: UNCONFIRMED_NOTICE,
          side: position?.side ?? null,
          message: 'No se pudo confirmar si una orden llegó a Hyperliquid: el bot no abrirá nada hasta saberlo, pero puede cerrar. Se vuelve a consultar en un minuto',
        },
      }),
    };
  },
};

module.exports = {
  KNOWN_EXECUTION_PROFILES, UNCONFIRMED_NOTICE, liveSizing, parityMethods, strategyPosition, toOperatorPosition,
};

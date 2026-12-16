const { EventEmitter } = require('events');
const { createHash } = require('crypto');
const botsRepository = require('../repositories/bots.repository');
const strategiesRepository = require('../repositories/strategies.repository');
const strategyIndicatorsRepository = require('../repositories/strategy-indicators.repository');
const marketDataService = require('./market-data.service');
const strategyEngine = require('./strategy-engine.service');
const balanceCacheService = require('./balance-cache.service');
const tradingFactory = require('./trading.factory');
const config = require('../config');
const logger = require('./logger.service');
const { formatPrice } = require('../utils/format');

const INLINE_READ_RETRIES = 2;
const STRATEGY_RETRIES = 1;
const INLINE_RETRY_DELAY_MS = 250;
// Desfase tolerado entre nuestro reloj y el del exchange.
const EXCHANGE_CLOCK_SKEW_MS = 60_000;

function parseJson(value, fallback) {
  if (value == null || value === '') return fallback;
  if (typeof value === 'object') return value;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function defaultRuntime() {
  return {
    state: 'healthy',
    consecutiveFailures: 0,
    nextRetryAt: null,
    lastRecoveryAt: null,
    lastRecoveryAction: null,
    systemPauseReason: null,
    context: {},
  };
}

function normalizeRuntime(row = {}) {
  return {
    state: row.runtime_state || 'healthy',
    consecutiveFailures: Number(row.consecutive_failures || 0),
    nextRetryAt: row.next_retry_at ? Number(row.next_retry_at) : null,
    lastRecoveryAt: row.last_recovery_at ? Number(row.last_recovery_at) : null,
    lastRecoveryAction: row.last_recovery_action || null,
    systemPauseReason: row.system_pause_reason || null,
    context: parseJson(row.runtime_context_json, {}),
  };
}

function mapBotRow(row) {
  const sizeUsd = Number(row.size);
  return {
    id: row.id,
    userId: row.user_id,
    strategyId: row.strategy_id,
    accountId: row.hyperliquid_account_id,
    asset: row.asset,
    timeframe: row.timeframe,
    params: parseJson(row.params_json, {}),
    leverage: Number(row.leverage),
    marginMode: row.margin_mode,
    size: sizeUsd,
    sizeUsd,
    stopLossPct: row.stop_loss_pct != null ? Number(row.stop_loss_pct) : null,
    takeProfitPct: row.take_profit_pct != null ? Number(row.take_profit_pct) : null,
    status: row.status,
    lastCandleAt: row.last_candle_at ? Number(row.last_candle_at) : null,
    lastSignalHash: row.last_signal_hash || null,
    lastError: row.last_error || null,
    lastEvaluatedAt: row.last_evaluated_at ? Number(row.last_evaluated_at) : null,
    lastSignal: parseJson(row.last_signal_json, null),
    runtime: normalizeRuntime(row),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function mapIndicatorRow(row) {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    scriptSource: row.script_source,
    parameterSchema: parseJson(row.parameter_schema_json, {}),
  };
}

function normalizeSignal(signal) {
  if (!signal || typeof signal !== 'object') return { type: 'hold' };
  if (!['hold', 'long', 'short', 'close'].includes(signal.type)) {
    return { type: 'hold' };
  }
  return {
    type: signal.type,
    sizeMultiplier: signal.sizeMultiplier != null ? Number(signal.sizeMultiplier) : 1,
    meta: signal.meta && typeof signal.meta === 'object' ? signal.meta : {},
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildRetrySchedule() {
  const base = Math.max(1_000, Number(config.bots.retryBaseMs) || 15_000);
  const max = Math.max(base, Number(config.bots.retryMaxMs) || 300_000);
  return [base, base * 2, base * 4, base * 8, base * 20].map((value) => Math.min(value, max));
}

function getRetryDelay(failureCount) {
  const schedule = buildRetrySchedule();
  return schedule[Math.min(Math.max(0, failureCount - 1), schedule.length - 1)];
}

/** El ejecutor no responde: no es un fallo de la estrategia. 'killed' sí lo es. */
function isRunnerDown(error) {
  return error?.code === 'RUNNER_UNAVAILABLE' && error.reason !== 'killed';
}

function normalizeErrorMessage(error) {
  if (!error) return 'Error desconocido';
  return error.message || String(error);
}

class RuntimeStageError extends Error {
  constructor(stage, message, options = {}) {
    super(message);
    this.name = 'RuntimeStageError';
    this.stage = stage;
    this.action = options.action || null;
    this.code = options.code || null;
    this.cause = options.cause || null;
    this.signal = options.signal || null;
    this.candle = options.candle || null;
    this.referencePrice = options.referencePrice ?? null;
    this.position = options.position || null;
    this.desiredSide = options.desiredSide || null;
    this.executionSize = options.executionSize ?? null;
    this.nextState = options.nextState || null;
    this.entryStartedAt = options.entryStartedAt ?? null;
    this.closedTrade = options.closedTrade || null;
  }
}

class BotRuntime extends EventEmitter {
  constructor(userId, botRow, deps = {}) {
    super();
    this.userId = userId;
    this.bot = mapBotRow(botRow);
    this.timer = null;
    this.isEvaluating = false;
    this.tg = deps.tg || null;
  }

  _runtime() {
    const current = this.bot.runtime || defaultRuntime();
    return {
      ...defaultRuntime(),
      ...current,
      context: { ...(current.context || {}) },
    };
  }

  /** Marca de posición abierta sin SL/TP confirmado, o null. */
  _pendingProtection() {
    return this.bot.runtime?.context?.pendingProtection || null;
  }

  /**
   * Guarda (o borra, con null) la marca. Primero en memoria, para que una pausa
   * o activación simultánea ya la arrastre, y aparte del estado del bot, para
   * que se guarde aunque el usuario lo acabe de pausar.
   */
  async _setPendingProtection(marker) {
    if (!marker && !this._pendingProtection()) return;
    const runtime = this._runtime();
    const { pendingProtection: _old, ...context } = runtime.context;
    this.bot.runtime = { ...runtime, context: marker ? { ...context, pendingProtection: marker } : context };
    await botsRepository.updatePendingProtection(this.userId, this.bot.id, marker, Date.now())
      .catch((err) => logger.error('bot pendingProtection persist failed', { botId: this.bot?.id, error: err.message }));
  }

  _unprotectedText(verb = 'está') {
    const marker = this._pendingProtection();
    if (!marker) return '';
    const position = `posición ${marker.side.toUpperCase()} de ${marker.asset}`;
    return marker.confirmed
      ? `La ${position} ${verb} abierta sin SL/TP`
      : `Puede haber una ${position} abierta sin SL/TP`;
  }

  /** Añade a un mensaje de error el aviso de la posición sin SL/TP, si la hay. */
  _withUnprotected(message, verb) {
    const text = this._unprotectedText(verb);
    return text ? `${message}. ${text}` : message;
  }

  /** Runtime tras una acción manual: empieza de cero salvo la marca de posición sin SL/TP. */
  _manualReset(action) {
    const now = Date.now();
    const marker = this._pendingProtection();
    return {
      lastError: marker ? this._unprotectedText() : null,
      runtime: {
        ...defaultRuntime(),
        lastRecoveryAt: now,
        lastRecoveryAction: action,
        ...(marker && {
          state: 'degraded',
          context: { pendingProtection: marker, degradedStartedAt: now, stage: 'protection' },
        }),
      },
    };
  }

  async refresh() {
    const row = await botsRepository.getById(this.userId, this.bot.id);
    if (!row) throw new Error(`Bot ${this.bot.id} no encontrado`);
    this.bot = {
      ...this.bot,
      ...mapBotRow(row),
    };
    return this.bot;
  }

  startLoop() {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.evaluateLatest().catch((err) => logger.warn('bot evaluateLatest loop error', { botId: this.bot?.id, error: err.message }));
    }, config.intervals.botEvalMs);
    this.timer.unref?.();
  }

  stopLoop() {
    clearInterval(this.timer);
    this.timer = null;
  }

  async activate() {
    this.startLoop();
    await this.persistRuntime({
      status: 'active',
      ...this._manualReset('manual_activate'),
    });
    this.emit('status', this.bot);
    return this.bot;
  }

  async pause() {
    this.stopLoop();
    await this.persistRuntime({
      status: 'paused',
      ...this._manualReset('manual_pause'),
    });
    this.emit('status', this.bot);
    return this.bot;
  }

  async stop() {
    this.stopLoop();
    await this.persistRuntime({
      status: 'stopped',
      lastSignalHash: null,
      ...this._manualReset('manual_stop'),
    });
    this.emit('status', this.bot);
    return this.bot;
  }

  /**
   * Escritura desde una evaluación: no pisa un estado que el usuario cambió
   * mientras tanto (pausa, parada). Si la fila ya no está activa, no escribe y
   * recarga lo que hay.
   */
  _persistEvaluation(overrides) {
    return this.persistRuntime(overrides, { onlyIfActive: true });
  }

  /**
   * `overrides.runtime.context` sustituye al contexto anterior: quien quiera
   * conservarlo lo copia, y quien lo reinicia (defaultRuntime) lo limpia.
   */
  async persistRuntime(overrides = {}, { onlyIfActive = false } = {}) {
    const now = Date.now();
    const has = (key) => Object.prototype.hasOwnProperty.call(overrides, key);
    const runtime = {
      ...this._runtime(),
      ...(overrides.runtime || {}),
    };
    const updatedRow = await botsRepository.updateRuntime(this.userId, this.bot.id, {
      status: overrides.status ?? this.bot.status,
      lastCandleAt: has('lastCandleAt') ? overrides.lastCandleAt : (this.bot.lastCandleAt ?? null),
      lastSignalHash: has('lastSignalHash') ? overrides.lastSignalHash : (this.bot.lastSignalHash ?? null),
      lastError: has('lastError') ? overrides.lastError : (this.bot.lastError ?? null),
      lastEvaluatedAt: has('lastEvaluatedAt') ? overrides.lastEvaluatedAt : (this.bot.lastEvaluatedAt ?? now),
      lastSignalJson: JSON.stringify(has('lastSignal') ? overrides.lastSignal : (this.bot.lastSignal ?? null)),
      runtimeState: runtime.state,
      consecutiveFailures: runtime.consecutiveFailures,
      nextRetryAt: runtime.nextRetryAt,
      lastRecoveryAt: runtime.lastRecoveryAt,
      lastRecoveryAction: runtime.lastRecoveryAction,
      systemPauseReason: runtime.systemPauseReason,
      runtimeContextJson: JSON.stringify(runtime.context || {}),
      updatedAt: now,
      onlyIfActive,
    });
    if (!updatedRow) {
      await this.refresh();
      return this.bot;
    }
    this.bot = {
      ...this.bot,
      ...mapBotRow(updatedRow),
      lastSignal: parseJson(updatedRow.last_signal_json, null),
    };
    return this.bot;
  }

  async appendRun(status, action, signal, candle, details = {}) {
    const row = await botsRepository.appendRun(this.userId, this.bot.id, {
      status,
      action,
      signalJson: JSON.stringify(signal || null),
      candleTime: candle?.closeTime || null,
      price: candle?.close ?? null,
      detailsJson: JSON.stringify(details || {}),
      createdAt: Date.now(),
    });
    const payload = {
      id: row.id,
      botId: this.bot.id,
      status: row.status,
      action: row.action,
      signal,
      candleTime: row.candle_time ? Number(row.candle_time) : null,
      price: row.price != null ? Number(row.price) : null,
      details: parseJson(row.details_json, {}),
      createdAt: Number(row.created_at),
    };
    this.emit('run', this.bot, payload);
    return payload;
  }

  _emitRuntimeEvent(event, payload = {}) {
    const fullPayload = {
      timestamp: Date.now(),
      ...payload,
    };
    this.emit(event, this.bot, fullPayload);
    this.tg?.notifyBotRuntimeEvent?.(event, this.bot, fullPayload);
  }

  _buildFailureAction(error) {
    if (error.action) return error.action;
    switch (error.stage) {
      case 'market_data': return 'market_data_failed';
      case 'balance_snapshot': return 'balance_snapshot_failed';
      case 'strategy': return /timeout|excedi[oó]/i.test(error.message) ? 'strategy_timeout' : 'strategy_failed';
      case 'execution': return 'execution_failed';
      case 'protection': return 'protection_failed';
      default: return 'runtime_failed';
    }
  }

  async _withInlineRetries(stage, operation, retries = INLINE_READ_RETRIES) {
    let lastError = null;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      try {
        return await operation();
      } catch (error) {
        lastError = error;
        if (attempt >= retries) break;
        await sleep(INLINE_RETRY_DELAY_MS * (attempt + 1));
      }
    }
    throw new RuntimeStageError(stage, normalizeErrorMessage(lastError), {
      cause: lastError,
    });
  }

  _buildClosedTradeDetails(closeResult, extras = {}) {
    if (!closeResult || closeResult.action !== 'close') return null;
    return {
      asset: closeResult.asset || this.bot.asset,
      side: closeResult.closedSide || extras.side || null,
      size: closeResult.closedSize ?? null,
      entryPrice: closeResult.openPrice ?? null,
      closePrice: closeResult.closePrice ?? null,
      pnl: closeResult.pnl ?? null,
      ...extras,
    };
  }

  async _markFallback(stage, message, candle, details = {}) {
    const runtime = this._runtime();
    // En plena caída del ejecutor ya se avisó; los respaldos no repiten el aviso
    // ni cuentan como degradación.
    // Con una posición sin SL/TP tampoco: no deben tapar ese error.
    if (runtime.context?.runnerOutage || runtime.context?.pendingProtection) return;
    const now = Date.now();
    const nextContext = {
      ...runtime.context,
      degradedStartedAt: runtime.context?.degradedStartedAt || now,
      lastFailureAt: now,
      stage,
      message,
    };
    await this._persistEvaluation({
      lastError: message,
      runtime: {
        ...runtime,
        state: 'degraded',
        lastRecoveryAt: now,
        lastRecoveryAction: details.action || 'fallback_cache_used',
        context: nextContext,
      },
    }).catch((err) => logger.warn('bot persistRuntime failed', { botId: this.bot?.id, error: err.message }));
    await this.appendRun('warning', details.action || 'fallback_cache_used', null, candle, {
      stage,
      message,
      actionTaken: details.actionTaken || 'Usando respaldo en cache',
      recoveryResult: details.recoveryResult || 'fallback_applied',
      ...details,
    }).catch((err) => logger.warn('bot appendRun failed', { botId: this.bot?.id, error: err.message }));
    this._emitRuntimeEvent('runtime_fallback_applied', {
      stage,
      message,
      actionTaken: details.actionTaken || 'Usando respaldo en cache',
      nextRetryAt: runtime.nextRetryAt,
    });
  }

  async _getCandles(force) {
    try {
      return await this._withInlineRetries('market_data', () => marketDataService.getCandles(this.bot.asset, this.bot.timeframe, {
        limit: 300,
        force,
      }));
    } catch (error) {
      const cached = marketDataService.getCachedCandles(this.bot.asset, this.bot.timeframe, {
        maxAgeMs: config.bots.maxStaleCandleMs,
      });
      if (cached?.length) {
        await this._markFallback('market_data', error.message, null, {
          action: 'fallback_cache_used',
          actionTaken: 'Usando velas cacheadas mientras se recupera market-data',
        });
        return cached;
      }
      throw new RuntimeStageError('market_data', error.message, {
        action: 'market_data_failed',
        cause: error,
      });
    }
  }

  async _getSnapshot(force) {
    try {
      return await this._withInlineRetries('balance_snapshot', () => balanceCacheService.getSnapshot(this.userId, this.bot.accountId, {
        force,
      }));
    } catch (error) {
      const cached = balanceCacheService.getCachedSnapshot(this.userId, this.bot.accountId, {
        maxAgeMs: config.bots.maxStaleBalanceMs,
      });
      if (cached) {
        await this._markFallback('balance_snapshot', error.message, null, {
          action: 'fallback_cache_used',
          actionTaken: 'Usando snapshot de cuenta cacheado mientras se recupera balance-cache',
        });
        return cached;
      }
      throw new RuntimeStageError('balance_snapshot', error.message, {
        action: 'balance_snapshot_failed',
        cause: error,
      });
    }
  }

  async _evaluateStrategy(strategyRow, indicatorRows, closedCandles, position) {
    let lastError = null;
    for (let attempt = 0; attempt <= STRATEGY_RETRIES; attempt += 1) {
      try {
        return await strategyEngine.validateStrategy({
          lane: 'live',
          source: strategyRow.script_source,
          context: {
            market: { candles: closedCandles },
            account: { position },
            params: {
              ...parseJson(strategyRow.default_params_json, {}),
              ...this.bot.params,
            },
          },
          customIndicators: indicatorRows.map(mapIndicatorRow),
        });
      } catch (error) {
        lastError = error;
        // Reintentar contra un ejecutor caído solo multiplica la espera: lo
        // reintenta el bucle del bot con su propio backoff.
        if (isRunnerDown(error)) {
          throw new RuntimeStageError('runner', normalizeErrorMessage(error), {
            action: 'runner_unavailable',
            cause: error,
          });
        }
        if (attempt >= STRATEGY_RETRIES) break;
        await sleep(INLINE_RETRY_DELAY_MS * (attempt + 1));
      }
    }
    // Un fallo del script también prueba que el ejecutor ha vuelto.
    await this._endRunnerOutage();
    throw new RuntimeStageError('strategy', normalizeErrorMessage(lastError), {
      action: /timeout|excedi[oó]/i.test(normalizeErrorMessage(lastError)) ? 'strategy_timeout' : 'strategy_failed',
      cause: lastError,
    });
  }

  _findPosition(snapshot) {
    return snapshot.positions.find((item) => String(item.asset).toUpperCase() === this.bot.asset) || null;
  }

  /**
   * Con la marca puesta, un snapshot sin la posición puede ser un respaldo
   * viejo: se toma la marcada para no abrir otra encima ni perder un cierre.
   */
  _positionForSignal(snapshot) {
    const position = this._findPosition(snapshot);
    const marker = this._pendingProtection();
    if (!marker || position?.side === marker.side) return position;
    return { asset: marker.asset, side: marker.side, size: null, entryPrice: marker.referencePrice };
  }

  _buildProtectionPrices(signalType, referencePrice) {
    const slPrice = this.bot.stopLossPct
      ? signalType === 'long'
        ? referencePrice * (1 - (this.bot.stopLossPct / 100))
        : referencePrice * (1 + (this.bot.stopLossPct / 100))
      : undefined;
    const tpPrice = this.bot.takeProfitPct
      ? signalType === 'long'
        ? referencePrice * (1 + (this.bot.takeProfitPct / 100))
        : referencePrice * (1 - (this.bot.takeProfitPct / 100))
      : undefined;
    return { slPrice, tpPrice };
  }

  /**
   * Coloca solo el SL/TP que falta, según las órdenes que hay en el exchange.
   * Devuelve true si la posición queda protegida y false si el usuario pausó o
   * paró el bot (no se envía nada). Lanza si no puede leer las órdenes.
   */
  async _placeMissingProtection(marker, position) {
    const trading = await tradingFactory.getTradingService(this.userId, this.bot.accountId);
    const prices = this._buildProtectionPrices(marker.side, marker.referencePrice);
    const orders = await trading.getProtectionOrders({ asset: this.bot.asset, side: marker.side });
    const size = Math.abs(Number(position.size));

    const missingSize = (kind, price) => {
      if (!price) return 0;
      const ownPrice = Number(formatPrice(price));
      const covered = orders
        .filter((order) => order.kind === kind)
        // Un SL/TP anterior a la entrada es de otra posición, salvo que su precio sea el nuestro.
        .filter((order) => order.timestamp >= marker.since - EXCHANGE_CLOCK_SKEW_MS
          || Math.abs(order.triggerPx - ownPrice) <= ownPrice * 1e-6)
        .reduce((sum, order) => sum + (order.coversPosition ? size : order.size), 0);
      const missing = size - covered;
      return missing > size * 1e-6 ? missing : 0;
    };
    const slSize = missingSize('sl', prices.slPrice);
    const tpSize = missingSize('tp', prices.tpPrice);
    if (!slSize && !tpSize) return true;

    const current = await botsRepository.getById(this.userId, this.bot.id);
    if (!current || current.status !== 'active') {
      if (current) this.bot = { ...this.bot, ...mapBotRow(current) };
      return false;
    }
    const place = (orderSize, slPrice, tpPrice) => trading.setSLTP({
      asset: this.bot.asset, side: marker.side, size: orderSize, slPrice, tpPrice,
    });
    if (slSize === tpSize) {
      await place(slSize, prices.slPrice, prices.tpPrice);
    } else {
      if (slSize) await place(slSize, prices.slPrice, undefined);
      if (tpSize) await place(tpSize, undefined, prices.tpPrice);
    }
    return true;
  }

  async _clearUnneededProtection(marker, message) {
    await this._setPendingProtection(null);
    await this.appendRun('warning', 'protection_not_needed', null, null, {
      stage: 'protection',
      message,
      side: marker.side,
      asset: marker.asset,
      referencePrice: marker.referencePrice,
    }).catch((err) => logger.warn('bot appendRun failed', { botId: this.bot?.id, error: err.message }));
  }

  /**
   * Primer paso de cada evaluación con una posición sin SL/TP: comprueba si
   * sigue abierta y reintenta protegerla. Si no lo consigue, la marca queda
   * puesta y la evaluación continúa, para que la estrategia aún pueda cerrarla.
   */
  async _retryPendingProtection() {
    let marker = this._pendingProtection();
    if (!marker) return;

    if (marker.asset !== this.bot.asset || marker.accountId !== this.bot.accountId) {
      const message = `${this._unprotectedText()} y el bot ya no la gestiona porque se cambió su activo o su cuenta`;
      await this._clearUnneededProtection(marker, message);
      this._emitRuntimeEvent('runtime_warning', {
        stage: 'protection',
        message,
        actionTaken: 'Revisa esa posición en el exchange',
      });
      return;
    }
    if (!this.bot.stopLossPct && !this.bot.takeProfitPct) {
      await this._clearUnneededProtection(marker, 'El bot ya no tiene SL/TP configurado');
      return;
    }

    let position;
    try {
      const snapshot = await this._withInlineRetries('balance_snapshot', () => balanceCacheService.getSnapshot(
        this.userId, this.bot.accountId, { force: true },
      ));
      position = this._findPosition(snapshot);
    } catch (error) {
      // No poder leer la cuenta no significa que no haya posición.
      logger.warn('bot protection snapshot failed', { botId: this.bot?.id, error: error.message });
      return;
    }
    if (position?.side !== marker.side) {
      await this._clearUnneededProtection(marker, 'La posición sin SL/TP ya no está abierta');
      return;
    }

    const firstSighting = !marker.confirmed;
    if (firstSighting) {
      marker = { ...marker, confirmed: true };
      await this._setPendingProtection(marker);
    }
    try {
      if (!await this._placeMissingProtection(marker, position)) return;
    } catch (error) {
      logger.warn('bot protection retry failed', { botId: this.bot?.id, error: error.message });
      // Hasta ahora solo se sospechaba que la posición existía: este es el aviso.
      if (firstSighting) {
        this._emitRuntimeEvent('runtime_warning', {
          stage: 'protection',
          message: this._withUnprotected(error.message),
          actionTaken: 'El bot seguirá intentando colocarlo',
        });
      }
      return;
    }
    await this._confirmProtection(marker);
  }

  async _confirmProtection(marker) {
    await this._setPendingProtection(null);
    const message = `La posición ${marker.side.toUpperCase()} de ${marker.asset} ya tiene su SL/TP`;
    const runtime = this._runtime();
    // Con el ejecutor caído el bot sigue degradado: esa incidencia es otra.
    if (!runtime.context.runnerOutage) {
      await this._persistEvaluation({
        lastError: null,
        runtime: {
          ...defaultRuntime(),
          lastRecoveryAt: Date.now(),
          lastRecoveryAction: 'protection_confirmed',
        },
      }).catch((err) => logger.warn('bot persistRuntime failed', { botId: this.bot?.id, error: err.message }));
    }
    const details = { stage: 'protection', message, actionTaken: 'protection_confirmed' };
    await this.appendRun('recovered', 'protection_confirmed', null, null, {
      ...details,
      side: marker.side,
      referencePrice: marker.referencePrice,
      unprotectedSince: marker.since,
    }).catch((err) => logger.warn('bot appendRun failed', { botId: this.bot?.id, error: err.message }));
    this._emitRuntimeEvent('runtime_recovered', details);
  }

  /**
   * Cierre de una evaluación correcta con la posición aún sin SL/TP: avanza la
   * vela, pero el bot sigue degradado. En silencio, porque ya se avisó.
   */
  async _markUnprotected({ signal, signalHash, latestCandle }) {
    const runtime = this._runtime();
    const now = Date.now();
    const previous = this._pendingProtection();
    const marker = { ...previous, attempts: (previous.attempts || 1) + 1 };
    const degradedStartedAt = runtime.context.degradedStartedAt || now;
    const message = this._unprotectedText('sigue');

    if ((now - degradedStartedAt) >= config.bots.maxDegradedMs) {
      await this._pauseBySystem({
        stage: 'protection', message, signal, candle: latestCandle, degradedStartedAt, failures: runtime.consecutiveFailures,
      });
      return;
    }
    await this._persistEvaluation({
      status: 'active',
      lastCandleAt: latestCandle?.closeTime ?? this.bot.lastCandleAt,
      lastSignalHash: signalHash ?? this.bot.lastSignalHash,
      lastError: message,
      lastEvaluatedAt: now,
      lastSignal: signal ?? this.bot.lastSignal,
      runtime: {
        ...runtime,
        state: 'degraded',
        consecutiveFailures: 0,
        nextRetryAt: now + getRetryDelay(marker.attempts),
        lastRecoveryAt: now,
        lastRecoveryAction: 'protection_pending',
        systemPauseReason: null,
        context: {
          ...runtime.context,
          degradedStartedAt,
          lastFailureAt: now,
          stage: 'protection',
          message,
          pendingProtection: marker,
        },
      },
    });
  }

  async _attemptExecutionRecovery(error) {
    if (!['execution', 'protection'].includes(error.stage) || !error.signal) return null;

    const snapshot = await balanceCacheService.getSnapshot(this.userId, this.bot.accountId, { force: true }).catch((err) => { logger.warn('bot getSnapshot failed', { botId: this.bot?.id, error: err.message }); return null; });
    // Solo hay marca posible si se llegó a enviar la entrada y el bot lleva SL/TP.
    const marker = error.entryStartedAt && (this.bot.stopLossPct || this.bot.takeProfitPct)
      ? {
        asset: this.bot.asset,
        accountId: this.bot.accountId,
        side: error.signal.type,
        referencePrice: error.referencePrice,
        since: error.entryStartedAt,
        // false: la entrada pudo llenarse, pero no se ha visto la posición.
        confirmed: true,
        attempts: 1,
      }
      : null;
    if (!snapshot) {
      // Sin lectura no se sabe si hay posición: se marca y decide la siguiente.
      if (marker && (error.stage === 'protection' || !this._pendingProtection())) {
        await this._setPendingProtection({ ...marker, confirmed: error.stage === 'protection' });
      }
      return null;
    }

    const position = this._findPosition(snapshot);
    const details = {
      stage: error.stage,
      message: error.message,
      actionTaken: 'execution_reconciled',
      recoveryResult: null,
    };

    if (error.signal.type === 'close') {
      if (!position) {
        details.recoveryResult = 'position_already_closed';
        await this._setPendingProtection(null);
        await this.appendRun('warning', 'execution_reconciled', error.signal, error.candle, details).catch((err) => logger.warn('bot appendRun failed', { botId: this.bot?.id, error: err.message }));
        this._emitRuntimeEvent('runtime_fallback_applied', details);
        return {
          action: 'close_recovered',
          details: { reconciled: true, reason: 'position_already_closed' },
        };
      }
      return null;
    }

    if (!position || position.side !== error.signal.type) {
      // La entrada se aceptó pero la posición no aparece: puede ser una lectura
      // atrasada. La siguiente evaluación lo confirma o borra la marca.
      if (marker && !position && error.stage === 'protection') {
        await this._setPendingProtection({ ...marker, confirmed: false });
      }
      return null;
    }

    if (marker) {
      const isProtected = await this._placeMissingProtection(marker, position)
        .catch((err) => { logger.warn('bot setSLTP recovery failed', { botId: this.bot?.id, error: err.message }); return false; });
      if (!isProtected) {
        await this._setPendingProtection(marker);
        return null;
      }
      await this._setPendingProtection(null);
    }

    details.recoveryResult = error.stage === 'protection'
      ? 'position_detected_and_protected'
      : 'position_detected_on_exchange';
    await this.appendRun('warning', 'execution_reconciled', error.signal, error.candle, details).catch((err) => logger.warn('bot appendRun failed', { botId: this.bot?.id, error: err.message }));
    this._emitRuntimeEvent('runtime_fallback_applied', details);
    return {
      action: error.signal.type === 'long' ? 'open_long' : 'open_short',
      details: {
        reconciled: true,
        side: position.side,
        exchangeSize: Math.abs(Number(position.size)),
      },
    };
  }

  /**
   * Ejecutor caído: el bot sigue activo y reintenta con backoff, sin contar
   * fallos ni pausar (no es culpa de la estrategia). Avisa una vez al empezar
   * la caída; los reintentos siguientes no dejan rastro hasta que vuelva.
   */
  async _handleRunnerOutage(error, { candle, signal }) {
    const runtime = this._runtime();
    const now = Date.now();
    const previous = runtime.context?.runnerOutage;
    const attempts = (previous?.attempts || 0) + 1;
    const nextRetryAt = now + getRetryDelay(attempts);
    const message = this._withUnprotected('El ejecutor de estrategias no responde; el bot reintentará solo cuando vuelva');

    await this._persistEvaluation({
      status: 'active',
      lastError: message,
      lastEvaluatedAt: now,
      runtime: {
        ...runtime,
        state: 'degraded',
        nextRetryAt,
        lastRecoveryAt: now,
        lastRecoveryAction: 'runner_unavailable',
        systemPauseReason: null,
        context: {
          ...runtime.context,
          lastFailureAt: now,
          stage: 'runner',
          message,
          runnerOutage: { startedAt: previous?.startedAt || now, attempts },
        },
      },
    }).catch((err) => logger.warn('bot persistRuntime failed', { botId: this.bot?.id, error: err.message }));
    if (previous) return;

    await this.appendRun('warning', 'runner_unavailable', signal, candle, {
      stage: 'runner',
      message,
      actionTaken: 'Reintentando hasta que el ejecutor vuelva',
      nextRetryAt,
    }).catch((err) => logger.warn('bot appendRun failed', { botId: this.bot?.id, error: err.message }));
    this._emitRuntimeEvent('runtime_warning', {
      stage: 'runner',
      message,
      actionTaken: 'Entrando en modo degradado',
      nextRetryAt,
    });
  }

  /**
   * El ejecutor volvió a responder. El tiempo caído no cuenta como degradado:
   * si ya había una degradación previa, su inicio se desplaza esa duración.
   */
  async _endRunnerOutage() {
    const runtime = this._runtime();
    const outage = runtime.context?.runnerOutage;
    if (!outage) return;
    const { runnerOutage: _gone, ...context } = runtime.context;
    if (context.degradedStartedAt) context.degradedStartedAt += Math.max(0, Date.now() - outage.startedAt);
    await this._persistEvaluation({
      runtime: { ...runtime, context },
    }).catch((err) => logger.warn('bot persistRuntime failed', { botId: this.bot?.id, error: err.message }));
  }

  /** Fallo de orden con el bot ya pausado o parado por el usuario: solo se deja constancia. */
  async _recordInactiveFailure(error, { candle, signal }) {
    const action = this._buildFailureAction(error);
    const pending = this._pendingProtection();
    const message = pending?.confirmed ? this._withUnprotected(error.message) : error.message;
    const row = await botsRepository.updateLastError(this.userId, this.bot.id, message, Date.now())
      .catch((err) => { logger.warn('bot updateLastError failed', { botId: this.bot?.id, error: err.message }); return null; });
    if (row) this.bot = { ...this.bot, ...mapBotRow(row) };
    await this.appendRun('error', action, signal, candle, {
      stage: error.stage,
      message,
      actionTaken: 'Bot pausado por el usuario: sin reintento, revisa la posición en el exchange',
      ...(error.closedTrade && { closedTrade: error.closedTrade }),
    }).catch((err) => logger.warn('bot appendRun failed', { botId: this.bot?.id, error: err.message }));
    this._emitRuntimeEvent('runtime_warning', {
      stage: error.stage,
      message: pending ? this._withUnprotected(error.message) : message,
      actionTaken: 'Fallo al enviar la orden con el bot pausado: revisa la posición en el exchange',
    });
  }

  async _pauseBySystem({ stage, message, signal, candle, degradedStartedAt, failures }) {
    const runtime = this._runtime();
    const now = Date.now();
    this.stopLoop();
    await this._persistEvaluation({
      status: 'paused',
      lastError: message,
      runtime: {
        ...runtime,
        state: 'paused_by_system',
        consecutiveFailures: failures,
        nextRetryAt: null,
        lastRecoveryAt: now,
        lastRecoveryAction: 'system_paused',
        systemPauseReason: message,
        context: { ...runtime.context, degradedStartedAt, lastFailureAt: now, stage, message },
      },
    }).catch((err) => logger.warn('bot persistRuntime failed', { botId: this.bot?.id, error: err.message }));
    const actionTaken = 'Bot pausado automaticamente por seguridad';
    await this.appendRun('paused', 'system_paused', signal, candle, {
      stage, message, actionTaken, consecutiveFailures: failures,
    }).catch((err) => logger.warn('bot appendRun failed', { botId: this.bot?.id, error: err.message }));
    this.emit('status', this.bot);
    this._emitRuntimeEvent('runtime_paused', { stage, message, actionTaken });
  }

  async _handleRuntimeFailure(error, { candle = null, signal = null } = {}) {
    if (error.stage === 'runner') return this._handleRunnerOutage(error, { candle, signal });
    const runtime = this._runtime();
    const now = Date.now();
    const nextFailureCount = runtime.consecutiveFailures + 1;
    const action = this._buildFailureAction(error);
    const message = this._withUnprotected(error.message);
    const desiredState = error.nextState || (['execution', 'protection'].includes(error.stage) ? 'degraded' : 'retrying');
    const degradedStartedAt = runtime.context?.degradedStartedAt || now;
    const nextRetryAt = desiredState === 'paused_by_system' ? null : (now + getRetryDelay(nextFailureCount));
    const shouldPause = nextFailureCount >= config.bots.maxConsecutiveFailures
      || (desiredState === 'degraded' && ((now - degradedStartedAt) >= config.bots.maxDegradedMs));

    await this.appendRun('error', action, signal, candle, {
      stage: error.stage || 'runtime',
      message,
      actionTaken: shouldPause ? 'system_paused' : 'retry_pending',
      consecutiveFailures: nextFailureCount,
      ...(error.closedTrade && { closedTrade: error.closedTrade }),
    }).catch((err) => logger.warn('bot appendRun failed', { botId: this.bot?.id, error: err.message }));
    this.emit('runtime_error', this.bot, error);

    if (shouldPause) {
      await this._pauseBySystem({
        stage: error.stage || 'runtime',
        message: this._withUnprotected(error.message, 'sigue'),
        signal,
        candle,
        degradedStartedAt,
        failures: nextFailureCount,
      });
      return;
    }

    await this._persistEvaluation({
      status: 'active',
      // Entrada llena: su vela ya está operada. Si el usuario cierra la posición
      // a mano, el reintento no debe volver a entrar con la misma señal.
      lastCandleAt: error.entryStartedAt && runtime.context.pendingProtection?.confirmed
        ? candle.closeTime
        : this.bot.lastCandleAt,
      lastError: message,
      lastEvaluatedAt: now,
      runtime: {
        ...runtime,
        state: desiredState,
        consecutiveFailures: nextFailureCount,
        nextRetryAt,
        lastRecoveryAt: now,
        lastRecoveryAction: action,
        systemPauseReason: null,
        context: {
          ...runtime.context,
          degradedStartedAt: desiredState === 'degraded' ? degradedStartedAt : runtime.context?.degradedStartedAt || null,
          lastFailureAt: now,
          stage: error.stage || 'runtime',
          message,
        },
      },
    }).catch((err) => logger.warn('bot persistRuntime failed', { botId: this.bot?.id, error: err.message }));
    this._emitRuntimeEvent('runtime_warning', {
      stage: error.stage || 'runtime',
      message,
      actionTaken: desiredState === 'degraded' ? 'Entrando en modo degradado' : 'Programando reintento',
      nextRetryAt,
    });
    await this.appendRun('warning', 'retry_scheduled', signal, candle, {
      stage: error.stage || 'runtime',
      message,
      actionTaken: 'Reintento programado',
      nextRetryAt,
      consecutiveFailures: nextFailureCount,
    }).catch((err) => logger.warn('bot appendRun failed', { botId: this.bot?.id, error: err.message }));
    this._emitRuntimeEvent('runtime_retry_scheduled', {
      stage: error.stage || 'runtime',
      message,
      actionTaken: 'Reintento programado',
      nextRetryAt,
    });
  }

  async _markHealthy({ signal, signalHash, latestCandle }) {
    if (this._pendingProtection()) {
      await this._markUnprotected({ signal, signalHash, latestCandle });
      return;
    }
    const runtime = this._runtime();
    const hadIncident = runtime.state !== 'healthy'
      || runtime.consecutiveFailures > 0
      || !!this.bot.lastError;
    const recoveryAction = runtime.lastRecoveryAction;

    await this._persistEvaluation({
      status: 'active',
      lastCandleAt: latestCandle?.closeTime ?? this.bot.lastCandleAt,
      lastSignalHash: signalHash ?? this.bot.lastSignalHash,
      lastError: null,
      lastEvaluatedAt: Date.now(),
      lastSignal: signal ?? this.bot.lastSignal,
      runtime: {
        ...defaultRuntime(),
        lastRecoveryAt: hadIncident ? Date.now() : runtime.lastRecoveryAt,
        lastRecoveryAction: hadIncident ? 'runtime_recovered' : recoveryAction,
      },
    });

    if (hadIncident) {
      await this.appendRun('recovered', 'runtime_recovered', signal, latestCandle, {
        stage: 'runtime',
        message: 'Bot recuperado y de vuelta en healthy',
        actionTaken: recoveryAction || 'runtime_recovered',
        recoveryResult: 'healthy',
      }).catch((err) => logger.warn('bot appendRun failed', { botId: this.bot?.id, error: err.message }));
      this._emitRuntimeEvent('runtime_recovered', {
        stage: 'runtime',
        message: 'Bot recuperado y de vuelta en healthy',
        actionTaken: recoveryAction || 'runtime_recovered',
      });
    }
  }

  async evaluateLatest({ force = false } = {}) {
    if (this.isEvaluating || this.bot.status !== 'active') return null;

    const runtime = this._runtime();
    if (!force && runtime.nextRetryAt && runtime.nextRetryAt > Date.now()) {
      return null;
    }

    this.isEvaluating = true;
    let latestCandle = null;
    let signal = null;
    let signalHash = null;

    try {
      const [botRow, strategyRow, indicatorRows] = await Promise.all([
        botsRepository.getById(this.userId, this.bot.id),
        strategiesRepository.getById(this.userId, this.bot.strategyId),
        strategyIndicatorsRepository.listByUser(this.userId),
      ]);

      if (!botRow || !strategyRow) return null;
      this.bot = { ...this.bot, ...mapBotRow(botRow) };
      if (this.bot.status !== 'active') return null;

      const hadPendingProtection = Boolean(this._pendingProtection());
      await this._retryPendingProtection();
      if (this.bot.status !== 'active') return null;

      const candles = await this._getCandles(force);
      const closedCandles = candles.filter((item) => item.closeTime < Date.now());
      latestCandle = closedCandles[closedCandles.length - 1];
      if (!latestCandle) {
        throw new RuntimeStageError('market_data', 'No hay velas cerradas disponibles', {
          action: 'market_data_failed',
        });
      }
      if (!force && this.bot.lastCandleAt && latestCandle.closeTime <= this.bot.lastCandleAt) {
        // Vela ya evaluada: solo queda cerrar el reintento de la protección.
        if (hadPendingProtection) await this._markHealthy({ latestCandle });
        return null;
      }

      const snapshot = await this._getSnapshot(true);
      const position = this._positionForSignal(snapshot);
      const signalResult = await this._evaluateStrategy(strategyRow, indicatorRows, closedCandles, position);
      await this._endRunnerOutage();
      // El usuario pudo pausar o parar el bot mientras corría el script.
      const current = await botsRepository.getById(this.userId, this.bot.id);
      if (!current || current.status !== 'active') {
        if (current) this.bot = { ...this.bot, ...mapBotRow(current) };
        return null;
      }
      signal = normalizeSignal(signalResult.signal);
      signalHash = createHash('sha1')
        .update(JSON.stringify({ signal, candle: latestCandle.closeTime }))
        .digest('hex');

      const execution = await this.applySignal(signal, latestCandle, position);
      await this._markHealthy({ signal, signalHash, latestCandle });
      await this.appendRun('success', execution.action, signal, latestCandle, execution.details);
      this.emit('evaluated', this.bot, {
        candle: latestCandle,
        signal,
        execution,
      });
      return { signal, execution };
    } catch (rawError) {
      const error = rawError instanceof RuntimeStageError
        ? rawError
        : new RuntimeStageError('runtime', normalizeErrorMessage(rawError), { cause: rawError });

      const recoveredExecution = await this._attemptExecutionRecovery({
        ...error,
        message: error.message,
        signal: error.signal || signal,
        candle: error.candle || latestCandle,
      }).catch((err) => { logger.warn('bot execution recovery failed', { botId: this.bot?.id, error: err.message }); return null; });

      if (recoveredExecution) {
        await this._markHealthy({ signal, signalHash, latestCandle });
        await this.appendRun('success', recoveredExecution.action, signal, latestCandle, {
          ...recoveredExecution.details,
          ...(error.closedTrade && { closedTrade: error.closedTrade }),
          recoveredFromError: error.message,
        }).catch((err) => logger.warn('bot appendRun failed', { botId: this.bot?.id, error: err.message }));
        this.emit('evaluated', this.bot, {
          candle: latestCandle,
          signal,
          execution: recoveredExecution,
        });
        return { signal, execution: recoveredExecution };
      }

      // Si el usuario pausó o paró el bot mientras tanto, su decisión manda.
      const current = await botsRepository.getById(this.userId, this.bot.id).catch(() => null);
      if (current && current.status !== 'active') {
        this.bot = { ...this.bot, ...mapBotRow(current) };
        // Sin reintento ni cambio de estado, pero un fallo de orden queda registrado.
        if (['execution', 'protection'].includes(error.stage)) {
          await this._recordInactiveFailure(error, { candle: latestCandle, signal });
        }
        return null;
      }
      await this._handleRuntimeFailure(error, { candle: latestCandle, signal });
      return null;
    } finally {
      this.isEvaluating = false;
    }
  }

  async applySignal(signal, candle, position) {
    const normalizedAsset = this.bot.asset;

    if (signal.type === 'hold') {
      return { action: 'hold', details: { reason: 'signal_hold' } };
    }

    const trading = await tradingFactory.getTradingService(this.userId, this.bot.accountId);

    if (signal.type === 'close') {
      if (!position) {
        return { action: 'close_skip', details: { reason: 'no_position' } };
      }
      let closeResult;
      try {
        closeResult = await trading.closePosition({ accountId: this.bot.accountId, asset: normalizedAsset });
      } catch (error) {
        throw new RuntimeStageError('execution', error.message, {
          signal,
          candle,
          position,
          action: 'execution_failed',
          desiredSide: null,
          cause: error,
        });
      }
      if (!closeResult?.partial) await this._setPendingProtection(null);
      return {
        action: 'close',
        details: {
          side: position.side,
          closedTrade: this._buildClosedTradeDetails(closeResult, { reason: 'signal_close' }),
        },
      };
    }

    if (position && position.side === signal.type) {
      return { action: 'skip_same_side', details: { side: position.side } };
    }

    let closedTrade = null;
    if (position && position.side !== signal.type) {
      let closeResult;
      try {
        closeResult = await trading.closePosition({ accountId: this.bot.accountId, asset: normalizedAsset });
      } catch (error) {
        throw new RuntimeStageError('execution', error.message, {
          signal,
          candle,
          position,
          action: 'execution_failed',
          desiredSide: signal.type,
          cause: error,
        });
      }
      closedTrade = this._buildClosedTradeDetails(closeResult, { reason: 'signal_reverse' });
      if (!closeResult?.partial) await this._setPendingProtection(null);
      // El usuario pudo pausar o parar durante el cierre: no se abre la contraria.
      const current = await botsRepository.getById(this.userId, this.bot.id).catch((error) => {
        throw new RuntimeStageError('runtime', error.message, { closedTrade, cause: error });
      });
      if (!current || current.status !== 'active') {
        if (current) this.bot = { ...this.bot, ...mapBotRow(current) };
        return {
          action: 'close',
          details: { side: position.side, closedTrade, reason: 'paused_before_reverse_open' },
        };
      }
    }

    const referencePrice = Number(candle.close);
    if (!Number.isFinite(referencePrice) || referencePrice <= 0) {
      throw new RuntimeStageError('execution', `Precio invalido para ${normalizedAsset}`, {
        signal,
        candle,
        action: 'execution_failed',
        desiredSide: signal.type,
        closedTrade,
      });
    }

    const sizeUsd = Number(this.bot.sizeUsd ?? this.bot.size) * (
      Number.isFinite(signal.sizeMultiplier) && signal.sizeMultiplier > 0
        ? signal.sizeMultiplier
        : 1
    );
    const size = sizeUsd / referencePrice;
    const entryStartedAt = Date.now();

    try {
      await trading.openPosition({
        accountId: this.bot.accountId,
        asset: normalizedAsset,
        side: signal.type,
        size,
        leverage: this.bot.leverage,
        marginMode: this.bot.marginMode,
      });
    } catch (error) {
      throw new RuntimeStageError('execution', error.message, {
        signal,
        candle,
        referencePrice,
        action: 'execution_failed',
        desiredSide: signal.type,
        executionSize: size,
        entryStartedAt,
        closedTrade,
        cause: error,
      });
    }

    if (this.bot.stopLossPct || this.bot.takeProfitPct) {
      const { slPrice, tpPrice } = this._buildProtectionPrices(signal.type, referencePrice);
      try {
        await trading.setSLTP({
          asset: normalizedAsset,
          side: signal.type,
          size,
          slPrice,
          tpPrice,
        });
      } catch (error) {
        throw new RuntimeStageError('protection', error.message, {
          signal,
          candle,
          referencePrice,
          action: 'execution_failed',
          desiredSide: signal.type,
          executionSize: size,
          entryStartedAt,
          closedTrade,
          cause: error,
        });
      }
    }

    await this._setPendingProtection(null);
    return {
      action: signal.type === 'long' ? 'open_long' : 'open_short',
      details: {
        sizeUsd,
        size,
        assetSize: size,
        referencePrice,
        leverage: this.bot.leverage,
        closedTrade,
        reversedFrom: closedTrade?.side || null,
      },
    };
  }
}

module.exports = {
  BotRuntime,
};

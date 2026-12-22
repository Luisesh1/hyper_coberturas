const { EventEmitter } = require('events');
const { createHash } = require('crypto');
const botsRepository = require('../repositories/bots.repository');
const walletPurpose = require('./wallet-purpose/wallet-purpose.service');
const versionsRepository = require('../repositories/strategy-versions.repository');
const marketDataService = require('./market-data.service');
const strategyEngine = require('./strategy-engine.service');
const balanceCacheService = require('./balance-cache.service');
const tradingFactory = require('./trading.factory');
const config = require('../config');
const logger = require('./logger.service');
const { AppError, NotFoundError, ValidationError } = require('../errors/app-error');
const { protectionMethods } = require('./bot-protection.mixin');
const { KNOWN_EXECUTION_PROFILES, UNCONFIRMED_NOTICE, parityMethods } = require('./bot-parity.mixin');
const {
  assertOwnPosition, findPosition, managedPositionMethods, readPosition, unclosedSize,
} = require('./bot-managed-position');

const INLINE_READ_RETRIES = 2;
const STRATEGY_RETRIES = 1;
const INLINE_RETRY_DELAY_MS = 250;
// Una entrada dudosa bloquea nuevas entradas: se comprueba al menos cada minuto.
const UNCONFIRMED_RETRY_MAX_MS = 60_000;
// Lo que una pausa espera a la escritura anterior. Activar agota antes sus plazos en la base (2 s).
const TURN_LIMIT_MS = 3_000;
// Reintentos de una parada que no se pudo guardar: 1 s, 2 s, 4 s... hasta 1 min.
const STOP_RETRY_MS = 1_000;
const STOP_RETRY_MAX_MS = 60_000;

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
  const state = row.runtime_state || 'healthy';
  const context = { ...parseJson(row.runtime_context_json, {}) };
  // La versión anterior no la borraba al recuperarse: en un bot sano es de un
  // incidente ya cerrado y haría que el siguiente fallo lo pausara de golpe.
  if (state === 'healthy') delete context.degradedStartedAt;
  return {
    state,
    consecutiveFailures: Number(row.consecutive_failures || 0),
    nextRetryAt: row.next_retry_at ? Number(row.next_retry_at) : null,
    lastRecoveryAt: row.last_recovery_at ? Number(row.last_recovery_at) : null,
    lastRecoveryAction: row.last_recovery_action || null,
    systemPauseReason: row.system_pause_reason || null,
    context,
  };
}

function mapBotRow(row) {
  const sizeUsd = Number(row.size);
  return {
    id: row.id,
    userId: row.user_id,
    strategyId: row.strategy_id,
    strategyVersionId: row.strategy_version_id ?? null,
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
    // 'legacy': applySignal, como siempre. 'parity': las acciones de la estrategia (bot-parity.mixin.js).
    // Uno que esta versión no conoce se conserva tal cual: el bot no se evalúa (KNOWN_EXECUTION_PROFILES).
    executionProfile: row.execution_profile ?? 'legacy',
    sizingMode: row.sizing_mode === 'pct_equity' ? 'pct_equity' : 'usd',
    pctEquity: row.pct_equity != null ? Number(row.pct_equity) : null,
    // Límites del paso a real (lab/risk-limits.js); null: sin límite.
    maxSizeUsd: row.max_size_usd != null ? Number(row.max_size_usd) : null,
    maxLeverage: row.max_leverage != null ? Number(row.max_leverage) : null,
    maxDailyLossUsd: row.max_daily_loss_usd != null ? Number(row.max_daily_loss_usd) : null,
    dayStartEquity: row.day_start_equity != null ? Number(row.day_start_equity) : null,
    dayStartAt: row.day_start_at != null ? Number(row.day_start_at) : null,
    strategyState: parseJson(row.strategy_state_json, null),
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
    this.entryRejected = options.entryRejected === true;
    this.placementAmbiguous = options.placementAmbiguous === true;
  }
}

const UNCONFIRMED_CLOSE_RETRY_MS = 30_000;
/** Un cierre aplazado se avisa aunque ya se hubiera avisado de que la posición es mayor. */
const isNewNotice = (notice, known) => Boolean(notice) && (!known || (notice.kind === 'unconfirmed' && known.kind !== 'unconfirmed'));

class BotRuntime extends EventEmitter {
  constructor(userId, botRow, deps = {}) {
    super();
    this.userId = userId;
    this.bot = mapBotRow(botRow);
    this._applyManaged(parseJson(botRow.managed_position_json, null));
    this._unsavedManaged = null;
    this._lastClose = null; // último cierre completo: una lectura puede ir atrasada
    this.version = null; // la fijada, ya leída: es inmutable
    this.timer = null;
    this.destroyed = false;
    this.turnLimitMs = deps.turnLimitMs || TURN_LIMIT_MS;
    this._turn = null;
    this._stopRequest = null; // última pausa o parada pedida, si no se activó después
    this.stopRequests = 0;
    // De la última parada ya se avisó (409) sin saber si se guardaba: se insiste hasta que conste.
    this._stopOwed = false;
    this._stopRetry = { timer: null, attempts: 0 };
    this.stopRetryMs = STOP_RETRY_MS;
    this._evaluationStops = 0; // stopRequests al empezar la evaluación en curso
    this.isEvaluating = false;
    this.tg = deps.tg || null;
    this.fills = deps.fills || null; // registro de órdenes y ejecuciones (lab/bot-fills.service.js)
    this._hasNewFills = false;
    this._applyingFills = null;
    this._hasClearOwnership = false;
    this._unsavedMarker = null;
  }

  _runtime() {
    const current = this.bot.runtime || defaultRuntime();
    return {
      ...defaultRuntime(),
      ...current,
      context: { ...(current.context || {}) },
    };
  }

  /** Carga una fila de la base sin perder una marca de protección o una posición que no se pudieron guardar. */
  _loadRow(row) {
    this.bot = { ...this.bot, ...mapBotRow(row) };
    this._applyManaged(this._unsavedManaged ? this._unsavedManaged.record : parseJson(row.managed_position_json, null));
    if (this._unsavedMarker) this._applyMarker(this._unsavedMarker.marker, this._unsavedMarker.candle);
  }

  _saveUnsavedMarker() {
    const { marker, candle } = this._unsavedMarker;
    return this._setPendingProtection(marker, { operatedCandle: candle });
  }

  _cleanRuntime(action) {
    return { ...defaultRuntime(), lastRecoveryAt: Date.now(), lastRecoveryAction: action };
  }

  /**
   * Runtime tras una acción manual: empieza de cero salvo la marca de posición sin
   * SL/TP y, al parar, el aviso de una entrada sin confirmar (activar ya la comprueba).
   */
  _manualReset(action) {
    const now = Date.now();
    const marker = this._pendingProtection();
    const notice = action === 'manual_activate' ? null : this._unconfirmedNotice();
    return {
      lastError: notice ? this._lingeringText() : this._unprotectedText() || null,
      runtime: {
        ...this._cleanRuntime(action),
        ...((marker || notice) && {
          state: 'degraded',
          context: {
            ...(notice && { unownedPosition: notice, stage: 'position' }),
            ...(marker && { pendingProtection: marker, degradedStartedAt: now, stage: 'protection' }),
          },
        }),
      },
    };
  }

  async refresh() {
    const row = await botsRepository.getById(this.userId, this.bot.id);
    if (!row) throw new NotFoundError('Bot no encontrado');
    this._loadRow(row);
    return this.bot;
  }

  /**
   * Se editó la fila por fuera de este runtime. Sin esto, la próxima pausa volvería
   * a escribir lo que tenía en memoria. `withoutPosition`: se comprobó que no hay
   * posición, así que ni la marca ni el registro sin guardar valen ya.
   */
  async reloadAfterEdit({ withoutPosition }) {
    if (withoutPosition) {
      this._unsavedMarker = null;
      this._unsavedManaged = null;
      this._applyMarker(null);
      this._applyManaged(null);
    }
    await this._inTurn(() => this.refresh()).run
      .catch((err) => logger.warn('bot reload after edit failed', { botId: this.bot?.id, error: err.message }));
  }

  startLoop() {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this._tick().catch((err) => logger.warn('bot evaluateLatest loop error', { botId: this.bot?.id, error: err.message }));
    }, config.intervals.botEvalMs);
    this.timer.unref?.();
  }

  stopLoop() {
    clearInterval(this.timer);
    this.timer = null;
  }

  async _tick() {
    // Una lectura atrasada puede haber dejado en memoria un estado que ya no es.
    if (this.bot.status !== 'active') await this._inTurn(() => this.refresh()).run;
    return this.evaluateLatest();
  }

  /** Deja de usarse este runtime. No cambia el estado guardado del bot. */
  destroy() {
    this.destroyed = true;
    this.emit('destroyed');
    this.stopLoop();
    clearTimeout(this._stopRetry.timer);
  }

  /** Corre si y solo si el bot está activo, nadie ha pedido pararlo y el runtime sigue en uso. */
  _syncLoop() {
    if (this.bot.status === 'active' && !this._stopRequest && !this.destroyed) this.startLoop();
    else this.stopLoop();
  }

  /**
   * Activar, pausar, parar y la pausa del sistema escriben en el orden en que se
   * piden, y tras cada una el bucle queda según el estado final. Quien tarda más
   * de `turnLimitMs` pierde el turno (`overtaken`) y, cuando acaba, se relee la
   * base. `released` resuelve al acabar (true) o al perderlo (false).
   */
  _inTurn(action) {
    const previous = this._turn;
    const turn = { overtaken: false };
    let release;
    turn.released = new Promise((resolve) => { release = resolve; });
    this._turn = turn;
    const run = (async () => {
      if (previous && !(await previous.released)) previous.overtaken = true;
      const timer = setTimeout(release, this.turnLimitMs, false);
      try {
        return await action(turn);
      } finally {
        clearTimeout(timer);
        release(true);
        if (turn.overtaken) this._reconcile();
        else this._syncLoop();
      }
    })();
    return { run, released: turn.released };
  }

  /** Una escritura que perdió su turno pudo llegar después de otras: manda la última parada pedida. */
  _reconcile() {
    this._inTurn(async () => {
      await this.refresh();
      if (this.bot.status === 'active' && this._stopRequest) await this._writeStop(this._stopRequest);
      this.emit('status', this.bot);
    }).run.catch((err) => {
      logger.error('bot reconcile failed', { botId: this.bot?.id, error: err.message });
      this._retryStop();
    });
  }

  /** Vuelve a guardar más tarde la última parada pedida, salvo que se active o se destruya antes. */
  _retryStop() {
    const request = this._stopRequest;
    clearTimeout(this._stopRetry.timer);
    if (!request || this.destroyed) return;
    this._stopOwed = true;
    const delay = Math.min(this.stopRetryMs * (2 ** Math.min(this._stopRetry.attempts, 10)), STOP_RETRY_MAX_MS);
    this._stopRetry.attempts += 1;
    const isOwed = () => this._stopOwed && this._stopRequest === request && !this.destroyed;
    this._stopRetry.timer = setTimeout(() => {
      if (!isOwed()) return;
      this._inTurn(async () => {
        if (!isOwed()) return;
        await this._writeStop(request);
        this.emit('status', this.bot);
      }).run.catch((err) => {
        logger.error('bot stop retry failed', { botId: this.bot?.id, error: err.message });
        if (isOwed()) this._retryStop();
      });
    }, delay);
    this._stopRetry.timer.unref?.();
  }

  /** Estado pedido ('paused' o 'stopped') del que se avisó que tardaba y sigue sin guardarse, o null. */
  get pendingStop() {
    return this._stopOwed && this._stopRequest ? this._stopRequest.status : null;
  }

  /** Al apagar: un último intento de guardar la parada pendiente, sin esperar turno ni más de `limitMs`. */
  async flushStop(limitMs = this.turnLimitMs) {
    if (!this.pendingStop) return;
    clearTimeout(this._stopRetry.timer);
    let timer;
    const limit = new Promise((resolve) => { timer = setTimeout(resolve, limitMs, false); });
    const saved = await Promise.race([limit, this._writeStop(this._stopRequest).then(() => true, (err) => {
      logger.error('bot stop flush failed', { botId: this.bot?.id, error: err.message });
      return false;
    })]);
    clearTimeout(timer);
    if (!saved) logger.error('bot stop not saved before shutdown', { botId: this.bot?.id });
  }

  _settleStop() {
    this._stopOwed = false;
    clearTimeout(this._stopRetry.timer);
    this._stopRetry.attempts = 0;
  }

  /** Se pidió parar durante la evaluación en curso, esté guardado o no: no debe abrir nada. */
  _isEvaluationHalted() {
    return this.destroyed || this.stopRequests !== this._evaluationStops;
  }

  /**
   * `settings`: fila con los ajustes que vio el usuario; si ya no son esos al guardar, se rechaza.
   * `gated`: { strategyVersionId, accountId, asset, timeframe } que se comprobaron contra
   * los requisitos para operar en real; si ya no son esos, tampoco. `onActivated(client)`:
   * en la transacción de la activación, solo si se activa.
   */
  async activate({ settings = null, gated = null, onActivated = null } = {}) {
    const stops = this.stopRequests;
    if (this.managed) await this._waitForFillSync();
    await this._inTurn(async (turn) => {
      // Si después se pide parar o pierde el turno, la base deshace la activación.
      const isCurrent = () => this.stopRequests === stops && !turn.overtaken;
      if (!isCurrent()) return;
      const expected = { ...await this._checkActivation(), settings, gated, onActivated };
      if (!isCurrent()) return;
      const [request, isOwed] = [this._stopRequest, this._stopOwed];
      this._stopRequest = null;
      this._settleStop();
      try {
        await this.persistRuntime({
          status: 'active',
          ...this._manualReset('manual_activate'),
        }, { requireUsableStrategy: true, isCurrent, expected });
      } catch (error) {
        // No se activó: la parada que hubiera pedida sigue en pie.
        if (this.stopRequests === stops) this._stopRequest = request;
        if (this.stopRequests === stops && isOwed) this._retryStop();
        throw error;
      }
    }).run;
    this.emit('status', this.bot);
    return this.bot;
  }

  /**
   * Antes de activar: versión asignada, cuenta que se pueda usar para bots y, en
   * su activo, ninguna posición que no sea la que dejó registrada. Devuelve lo que se comprobó, para que la base
   * rechace la activación si entretanto cambió.
   */
  async _checkActivation() {
    await this.refresh();
    const { accountId, asset, strategyVersionId } = this.bot;
    if (strategyVersionId == null) throw new ValidationError(botsRepository.NO_VERSION);
    const emptyWallet = await walletPurpose.prepareClaim({ userId: this.userId, accountId, purpose: 'bots' });
    const position = await readPosition(this.userId, accountId, asset);
    await this._reconcileManaged(position, { canSync: false }); // ya se repasaron, sin ocupar el turno
    assertOwnPosition(this.managed, position, asset);
    return { accountId, asset, strategyVersionId, emptyWallet };
  }

  pause() {
    return this._halt({ status: 'paused', action: 'manual_pause' });
  }

  stop() {
    return this._halt({ status: 'stopped', action: 'manual_stop', lastSignalHash: null });
  }

  async _writeStop(request) {
    const { action, ...overrides } = request;
    await this.persistRuntime({ ...overrides, ...this._manualReset(action) });
    if (this._stopRequest === request) this._settleStop();
  }

  /** Para el bucle y las aperturas al momento; después lo guarda, sin esperar más de dos turnos. */
  async _halt(request) {
    this._stopRequest = request;
    this.stopRequests += 1;
    this.stopLoop();
    const { run, released } = this._inTurn(() => this._writeStop(request).catch((error) => {
      // No se guardó: el bot sigue activo y quien lo pidió recibe el error. Si ya
      // se le había avisado de que tardaba, la parada sigue en pie y se reintenta.
      if (this._stopRequest === request && !this._stopOwed) this._stopRequest = null;
      throw error;
    }));
    run.catch(() => { if (this._stopRequest === request && this._stopOwed) this._retryStop(); });
    // Con varias escrituras colgadas delante, tampoco espera a todas.
    const limit = new Promise((resolve) => { setTimeout(resolve, 2 * this.turnLimitMs, false).unref(); });
    if (!(await Promise.race([released, limit]))) {
      if (this._stopRequest === request) this._stopOwed = true;
      throw new AppError(
        `La ${request.status === 'paused' ? 'pausa' : 'parada'} está tardando en guardarse. El bot no abrirá nada mientras tanto y se seguirá intentando; comprueba su estado en un momento.`,
        { status: 409, code: 'BOT_BUSY' },
      );
    }
    await run;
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
  async persistRuntime(overrides = {}, { onlyIfActive = false, requireUsableStrategy = false, isCurrent, expected } = {}) {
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
      requireUsableStrategy,
      isCurrent,
      expected,
    });
    if (!updatedRow) {
      await this.refresh();
      return this.bot;
    }
    this._loadRow(updatedRow);
    // Esta escritura no toca la marca ni la posición: si estaban sin guardar, se reintenta.
    if (this._unsavedMarker) await this._saveUnsavedMarker();
    if (this._unsavedManaged) await this._setManagedPosition(this._unsavedManaged.record);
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
    // La misma caída, sin ninguna evaluación completa entre medias.
    if (runtime.state === 'degraded' && runtime.context?.stage === stage
      && runtime.lastRecoveryAction === (details.action || 'fallback_cache_used')) return;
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

  async _getCandles(force, limit = 300) {
    try {
      return await this._withInlineRetries('market_data', () => marketDataService.getCandles(this.bot.asset, this.bot.timeframe, {
        limit,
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
    let snapshot;
    try {
      snapshot = await this._withInlineRetries('balance_snapshot', () => balanceCacheService.getSnapshot(this.userId, this.bot.accountId, {
        force,
      }));
    } catch (error) {
      const cached = balanceCacheService.getCachedSnapshot(this.userId, this.bot.accountId, {
        maxAgeMs: config.bots.maxStaleBalanceMs,
      });
      if (cached) {
        await this._markFallback('balance_snapshot', error.message, null, {
          action: 'fallback_cache_used',
          actionTaken: 'No se puede leer la cuenta: el bot no abrirá nada hasta que vuelva',
        });
        return { ...cached, isFallback: true };
      }
      throw new RuntimeStageError('balance_snapshot', error.message, {
        action: 'balance_snapshot_failed',
        cause: error,
      });
    }
    await this._reconcileManaged(this._findPosition(snapshot));
    return snapshot;
  }

  /** La versión fijada del bot, o null si no tiene. Se lee una vez: no cambia. */
  async _loadVersion() {
    const { strategyVersionId } = this.bot;
    if (strategyVersionId == null) return null;
    if (this.version?.id !== strategyVersionId) {
      this.version = await versionsRepository.getById(this.userId, strategyVersionId);
    }
    return this.version;
  }

  /**
   * Un perfil de ejecución que este servidor no conoce (de una versión posterior,
   * tras volver atrás): operarlo como legacy cambiaría lo que hace. No se evalúa,
   * no se toca su posición y queda en error hasta que lo revise una persona.
   */
  async _haltUnknownProfile() {
    const message = `Este bot usa una ejecución que esta versión del servidor no conoce (${this.bot.executionProfile}): no se evalúa ni se tocan sus órdenes. Vuelve a la versión que lo creó o revísalo en Hyperliquid`;
    const now = Date.now();
    logger.error('bot unknown execution profile', { botId: this.bot?.id, executionProfile: this.bot.executionProfile });
    await this._inTurn(() => this._persistEvaluation({
      status: 'error',
      lastError: message,
      lastEvaluatedAt: now,
      runtime: {
        ...this._runtime(),
        state: 'paused_by_system',
        nextRetryAt: null,
        lastRecoveryAt: now,
        lastRecoveryAction: 'execution_profile_unknown',
        systemPauseReason: message,
      },
    })).run;
    if (this.bot.status !== 'error') return;
    const actionTaken = 'El bot deja de evaluar en esta versión del servidor';
    await this.appendRun('error', 'execution_profile_unknown', null, null, { stage: 'execution_profile', message, actionTaken })
      .catch((err) => logger.warn('bot appendRun failed', { botId: this.bot?.id, error: err.message }));
    this.emit('status', this.bot);
    this._emitRuntimeEvent('runtime_paused', { stage: 'execution_profile', message, actionTaken });
  }

  /** Sin versión no se sabe qué ejecutar: deja de evaluar hasta que se le asigne una. */
  async _haltWithoutVersion() {
    const message = botsRepository.NO_VERSION;
    const now = Date.now();
    await this._inTurn(() => this._persistEvaluation({
      status: 'error',
      lastError: message,
      lastEvaluatedAt: now,
      runtime: {
        ...this._runtime(),
        state: 'paused_by_system',
        nextRetryAt: null,
        lastRecoveryAt: now,
        lastRecoveryAction: 'version_missing',
        systemPauseReason: message,
      },
    })).run;
    if (this.bot.status !== 'error') return;
    const actionTaken = 'El bot deja de evaluar hasta tener una versión asignada';
    await this.appendRun('error', 'version_missing', null, null, { stage: 'version', message, actionTaken })
      .catch((err) => logger.warn('bot appendRun failed', { botId: this.bot?.id, error: err.message }));
    this.emit('status', this.bot);
    this._emitRuntimeEvent('runtime_paused', { stage: 'version', message, actionTaken });
  }

  /** `v2`: { contract: 'v2', context } de una estrategia v2 (bot-parity.mixin.js). */
  async _evaluateStrategy(version, closedCandles, position, v2 = null) {
    let lastError = null;
    for (let attempt = 0; attempt <= STRATEGY_RETRIES; attempt += 1) {
      try {
        return await strategyEngine.validateStrategy({
          lane: 'live',
          source: version.scriptSource,
          context: v2?.context ?? {
            market: { candles: closedCandles },
            account: { position },
            params: version.params, // ya incluyen los ajustes del bot
          },
          customIndicators: version.indicators,
          ...(v2 && { contract: 'v2' }),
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
    return findPosition(snapshot, this.bot.asset);
  }

  /**
   * Cierre de una evaluación correcta con la posición aún sin SL/TP: avanza la
   * vela, pero el bot sigue degradado. En silencio, porque ya se avisó.
   */
  async _markUnprotected({ signal, signalHash, latestCandle, notice = this._runtime().context.unownedPosition }) {
    const runtime = this._runtime();
    const now = Date.now();
    const previous = this._pendingProtection();
    const marker = { ...previous, attempts: (previous.attempts || 1) + 1 };
    const degradedStartedAt = runtime.context.degradedStartedAt || now;
    const message = [this._unprotectedText('sigue'), notice?.message].filter(Boolean).join('. ');
    const { unownedPosition: known, ...context } = runtime.context;

    if ((now - degradedStartedAt) >= config.bots.maxDegradedMs) {
      await this._pauseBySystem({
        stage: 'protection', message, signal, candle: latestCandle, degradedStartedAt, failures: runtime.consecutiveFailures,
      });
      return;
    }
    await this._setPendingProtection(marker);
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
        nextRetryAt: now + (marker.confirmed
          ? getRetryDelay(marker.attempts)
          : Math.min(getRetryDelay(marker.attempts), UNCONFIRMED_RETRY_MAX_MS)),
        lastRecoveryAt: now,
        lastRecoveryAction: 'protection_pending',
        systemPauseReason: null,
        context: {
          ...context,
          ...(notice && { unownedPosition: notice }),
          degradedStartedAt,
          lastFailureAt: now,
          stage: 'protection',
          message,
        },
      },
    });
    if (isNewNotice(notice, known)) await this._announceNotice(notice, { signal, candle: latestCandle });
  }

  /** El aviso que queda tras aplicar una señal; undefined deja el que hubiera. */
  _noticeAfter(execution, { ownership, position, isFallback }) {
    if (execution.action === 'close_deferred') return this._ownershipNotice('unconfirmed', position);
    // De un respaldo no sale ningún otro aviso: la posición puede ser ya otra.
    if (isFallback) return undefined;
    // Cerrada su parte de una ampliada, el resto ya no es suyo.
    if (ownership === 'larger' && !this.managed) return this._ownershipNotice('foreign', position);
    return this._ownershipNotice(ownership === 'unconfirmed' ? 'larger' : ownership, position);
  }

  /** Una sola vez por posición ajena: después queda en `last_error` mientras siga ahí. */
  async _announceNotice(notice, { signal, candle }) {
    if (!notice || this.bot.status !== 'active') return;
    const details = { stage: 'position', message: notice.message, actionTaken: 'Revisa esa posición en Hyperliquid' };
    const action = notice.kind === UNCONFIRMED_NOTICE ? UNCONFIRMED_NOTICE : 'position_not_owned';
    await this.appendRun('warning', action, signal, candle, { ...details, side: notice.side, kind: notice.kind })
      .catch((err) => logger.warn('bot appendRun failed', { botId: this.bot?.id, error: err.message }));
    this._emitRuntimeEvent('runtime_warning', details);
  }

  async _attemptExecutionRecovery(error) {
    if (!['execution', 'protection'].includes(error.stage) || !error.signal) return null;
    // Sin entrada enviada o con rechazo claro no hay nada que reconciliar.
    if (error.entryRejected) return null;

    const snapshot = await balanceCacheService.getSnapshot(this.userId, this.bot.accountId, { force: true }).catch((err) => { logger.warn('bot getSnapshot failed', { botId: this.bot?.id, error: err.message }); return null; });
    // Sin lectura, la marca guardada antes de la entrada espera a la siguiente.
    if (!snapshot) return null;

    const position = this._findPosition(snapshot);
    await this._reconcileManaged(position);
    // Falló un cierre y no queda nada a la vista, con una entrada aún en duda.
    if (!error.entryStartedAt && this._isEntryUnresolved(position)) return { unresolved: true };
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
        await this._setManagedPosition(null);
        await this.appendRun('warning', 'execution_reconciled', error.signal, error.candle, details).catch((err) => logger.warn('bot appendRun failed', { botId: this.bot?.id, error: err.message }));
        this._emitRuntimeEvent('runtime_fallback_applied', details);
        return {
          action: 'close_recovered',
          details: { reconciled: true, reason: 'position_already_closed' },
        };
      }
      return null;
    }

    // No verla puede ser una lectura atrasada: la marca sin confirmar se queda.
    if (!position || position.side !== error.signal.type) return null;

    if (this._hasProtectionConfig()) {
      const marker = this._pendingProtection();
      if (marker?.since !== error.entryStartedAt) return null;
      const recognized = this._recognizePosition(marker, position);
      if (!recognized) {
        await this._abandonForeignPosition(marker);
        return null;
      }
      await this._setPendingProtection(recognized);
      // Si no se sabe si la orden llegó, la lista puede ir atrasada: colocarla ya
      // podría duplicarla. Lo hace el siguiente reintento.
      if (error.placementAmbiguous) return null;
      const { done } = await this._protectPosition(recognized, position);
      if (!done) return null;
      await this._setPendingProtection(null);
    } else if (!['own', 'larger', 'unconfirmed'].includes(this._classifyPosition(position, true))) {
      return null;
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
    if (row) this._loadRow(row);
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
    const saved = await this._inTurn(() => this._persistEvaluation({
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
    }).then(() => true)).run.catch((err) => {
      logger.error('bot persistRuntime failed', { botId: this.bot?.id, error: err.message });
      return false;
    });
    if (!saved) return; // sigue activo: la próxima evaluación lo vuelve a intentar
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

  /**
   * `notice`: aviso de una posición que no es suya; sin indicarlo sigue el que hubiera, y null lo retira.
   * `keepsDegraded`: la evaluación salió bien, pero la cuenta sigue sin poder leerse.
   */
  async _markHealthy({ signal, signalHash, latestCandle, keepsDegraded = false, notice = this._runtime().context.unownedPosition }) {
    if (this._pendingProtection()) {
      await this._markUnprotected({ signal, signalHash, latestCandle, notice });
      return;
    }
    if (keepsDegraded) {
      await this._persistEvaluation({
        lastCandleAt: latestCandle?.closeTime ?? this.bot.lastCandleAt,
        lastSignalHash: signalHash ?? this.bot.lastSignalHash,
        lastEvaluatedAt: Date.now(),
        lastSignal: signal ?? this.bot.lastSignal,
      });
      if (this.bot.status !== 'active') await this._syncInactiveError();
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
      lastError: notice?.message || null,
      lastEvaluatedAt: Date.now(),
      lastSignal: signal ?? this.bot.lastSignal,
      runtime: notice ? {
        ...this._cleanRuntime('position_not_owned'),
        state: 'degraded',
        nextRetryAt: notice.kind === 'unconfirmed' ? Date.now() + UNCONFIRMED_CLOSE_RETRY_MS
          : notice.kind === UNCONFIRMED_NOTICE ? Date.now() + UNCONFIRMED_RETRY_MAX_MS : null,
        context: { unownedPosition: notice, stage: 'position', message: notice.message },
      } : {
        ...defaultRuntime(),
        lastRecoveryAt: hadIncident ? Date.now() : runtime.lastRecoveryAt,
        lastRecoveryAction: hadIncident ? 'runtime_recovered' : recoveryAction,
      },
    });

    if (this.bot.status !== 'active') {
      // Pausado durante la evaluación: no hay recuperación que anunciar.
      await this._syncInactiveError();
      return;
    }
    if (notice) {
      if (isNewNotice(notice, runtime.context.unownedPosition)) await this._announceNotice(notice, { signal, candle: latestCandle });
      return;
    }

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
    if (this.isEvaluating || this.bot.status !== 'active' || this._stopRequest || this.destroyed) return null;

    const runtime = this._runtime();
    if (!force && runtime.nextRetryAt && runtime.nextRetryAt > Date.now()) {
      return null;
    }

    this.isEvaluating = true;
    this._evaluationStops = this.stopRequests;
    let latestCandle = null;
    let signal = null;
    let signalHash = null;

    try {
      await this._applyingFills;
      const botRow = await botsRepository.getById(this.userId, this.bot.id);
      if (!botRow) return null;
      this._loadRow(botRow);
      if (!KNOWN_EXECUTION_PROFILES.includes(this.bot.executionProfile)) {
        await this._haltUnknownProfile();
        return null;
      }
      if (this._unsavedMarker) await this._saveUnsavedMarker();
      if (this._unsavedManaged) await this._setManagedPosition(this._unsavedManaged.record);
      await this._discardInvalidMarker();
      if (this.bot.status !== 'active') return null;

      const hadPendingProtection = Boolean(this._pendingProtection());
      const unresolved = await this._retryPendingProtection();
      if (this.bot.status !== 'active') return null;
      if (unresolved) {
        // Ni se evalúa ni se gasta la vela: la señal se verá al resolverse.
        await this._markUnprotected({});
        return null;
      }

      const version = await this._loadVersion();
      if (!version) {
        // Primero se protege lo que el bot dejara abierto.
        if (this._pendingProtection()) await this._markUnprotected({});
        else await this._haltWithoutVersion();
        return null;
      }

      const isParity = this._isParity();
      const candles = await this._getCandles(force, isParity ? await this._parityCandleLimit(version) : 300);
      const closedCandles = candles.filter((item) => item.closeTime < Date.now());
      latestCandle = closedCandles[closedCandles.length - 1];
      if (!latestCandle) {
        throw new RuntimeStageError('market_data', 'No hay velas cerradas disponibles', {
          action: 'market_data_failed',
        });
      }
      // Antes de leer la cuenta: qué fue de las órdenes de las que no se supo nada.
      const unresolvedOrders = isParity ? await this._settleParityOrders(latestCandle) : 0;
      const isOldCandle = !force && this.bot.lastCandleAt && latestCandle.closeTime <= this.bot.lastCandleAt;
      // Entre velas: la salida parcial ya ejecutada y los SL/TP a medio cambiar.
      if (isOldCandle && isParity && !unresolvedOrders) await this._runParityPending(latestCandle);
      if (isOldCandle && !unresolvedOrders && this._runtime().context.unownedPosition?.kind === UNCONFIRMED_NOTICE) {
        await this._markHealthy({ latestCandle: null, notice: null });
        return null;
      }
      if (isOldCandle) {
        // Vela ya evaluada: solo queda cerrar el reintento de la protección.
        if (hadPendingProtection) await this._markHealthy({ latestCandle });
        return null;
      }

      const snapshot = await this._getSnapshot(true);
      const position = this._positionForSignal(snapshot);
      if (this._isEntryUnresolved(position)) {
        await this._markUnprotected({});
        return null;
      }
      const ownership = this._classifyPosition(position, !snapshot.isFallback);
      if (ownership === 'wait') {
        // Puede faltar por ver la suya: no se decide nada ni se gasta la vela.
        if (this._pendingProtection()) await this._markUnprotected({});
        return null;
      }
      const signalResult = isParity
        ? await this._evaluateIntents(version, closedCandles, position, snapshot)
        : await this._evaluateStrategy(version, closedCandles, position);
      await this._endRunnerOutage();
      // El usuario pudo pausar o parar el bot mientras corría el script.
      const current = await botsRepository.getById(this.userId, this.bot.id);
      if (!current || current.status !== 'active' || this._isEvaluationHalted()) {
        if (current) this._loadRow(current);
        return null;
      }
      signal = isParity
        ? { type: 'intents', contract: signalResult.contract, intents: signalResult.intents }
        : this._withDeferredClose(normalizeSignal(signalResult.signal));
      signalHash = createHash('sha1')
        .update(JSON.stringify({ signal, candle: latestCandle.closeTime }))
        .digest('hex');

      const execution = isParity
        ? await this._applyIntents(signalResult, latestCandle, position, ownership, snapshot)
        : await this.applySignal(signal, latestCandle, position, ownership, snapshot);
      const notice = execution.notice ?? this._noticeAfter(execution, { ownership, position, isFallback: snapshot.isFallback });
      await this._markHealthy({
        signal,
        signalHash,
        latestCandle: execution.repeatsCandle ? null : latestCandle,
        notice,
        keepsDegraded: Boolean(snapshot.isFallback && execution.action === 'close'),
      });
      if (!execution.isRepeated) await this.appendRun('success', execution.action, signal, latestCandle, execution.details);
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

      if (recoveredExecution?.unresolved) {
        await this._markUnprotected({});
        return null;
      }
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
        this._loadRow(current);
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
      if (this._hasNewFills) {
        this._hasNewFills = false;
        this.applyFills();
      }
    }
  }

  /**
   * `ownership`: de quién es `position` (ver classifyPosition). Con `isFallback`
   * puede cerrar, pero no abrir. `repeatsCandle` en el resultado: queda señal por
   * aplicar y la vela no debe darse por evaluada. `isRepeated`: ya consta en el historial.
   */
  async applySignal(signal, candle, position, ownership = position ? 'own' : 'none', { isFallback = false } = {}) {
    const normalizedAsset = this.bot.asset;

    if (signal.type === 'hold') {
      return { action: 'hold', details: { reason: 'signal_hold' } };
    }
    if (['foreign', 'uncertain'].includes(ownership)) {
      return { action: 'skip_not_owned', details: { reason: 'position_not_owned', side: position.side } };
    }

    if (ownership === 'unconfirmed' && signal.type !== position.side) {
      return {
        action: 'close_deferred',
        details: { reason: 'ownership_unconfirmed', side: position.side },
        repeatsCandle: true,
        isRepeated: this._runtime().context.unownedPosition?.kind === 'unconfirmed',
      };
    }

    const trading = await tradingFactory.getTradingService(this.userId, this.bot.accountId, { origin: 'bot' });

    if (signal.type === 'close') {
      if (!position) {
        return { action: 'close_skip', details: { reason: 'no_position' } };
      }
      let closeResult;
      try {
        closeResult = await this._closeOwnPosition(trading, position, ownership, candle?.closeTime);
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
    let unclosed = 0;
    if (position && position.side !== signal.type) {
      let closeResult;
      try {
        closeResult = await this._closeOwnPosition(trading, position, ownership, candle?.closeTime);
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
      unclosed = unclosedSize(closeResult);
      if (closeResult.leavesForeign) {
        return {
          action: 'close',
          details: { side: position.side, closedTrade, reason: 'position_not_owned' },
        };
      }
      if (isFallback) {
        return {
          action: 'close',
          details: { side: position.side, closedTrade, reason: 'account_unread' },
          repeatsCandle: true,
        };
      }
      // El usuario pudo pausar o parar durante el cierre: no se abre la contraria.
      const current = await botsRepository.getById(this.userId, this.bot.id).catch((error) => {
        throw new RuntimeStageError('runtime', error.message, { closedTrade, cause: error });
      });
      if (!current || current.status !== 'active' || this._isEvaluationHalted()) {
        if (current) this._loadRow(current);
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
    const failure = (stage, message, options) => new RuntimeStageError(stage, message, {
      signal,
      candle,
      referencePrice,
      action: 'execution_failed',
      desiredSide: signal.type,
      executionSize: size,
      closedTrade,
      ...options,
    });

    const isProtected = this._hasProtectionConfig();
    // Solo sirve para reconocer luego la posición; sin él se usa el de la vela.
    const midPrice = await this._readEntryMidPrice(trading);
    // Copias propias: una pausa simultánea puede dejar las de memoria sin ellas.
    const entryId = this._newOrderId();
    let entry;
    try {
      entry = await this._beginManagedEntry({ side: signal.type, size, referencePrice, midPrice, since: entryStartedAt, entryId });
    } catch (error) {
      throw failure('execution', `No se envía la entrada porque no se pudo guardar su registro: ${error.message}`, {
        entryRejected: true, cause: error,
      });
    }
    let marker = null;
    if (isProtected && entry) {
      try {
        marker = await this._beginProtectedEntry({
          side: signal.type, referencePrice, requestedSize: size, midPrice, since: entryStartedAt, candleTime: candle.closeTime,
        });
      } catch (error) {
        await this._setManagedPosition(entry.previous);
        throw failure('execution', `No se envía la entrada porque no se pudo guardar su control de SL/TP: ${error.message}`, {
          entryRejected: true, cause: error,
        });
      }
    }
    const halted = this._isEvaluationHalted();
    if (halted && marker) await this._cancelProtectedEntry(marker);
    if (halted || !entry || (isProtected && !marker)) {
      if (entry) await this._setManagedPosition(entry.previous);
      return {
        action: closedTrade ? 'close' : 'open_skip',
        details: { side: closedTrade?.side || signal.type, closedTrade, reason: 'paused_before_open' },
      };
    }

    this._trackOrder('entry', entryId, { candleTime: candle.closeTime });
    let openResult;
    try {
      openResult = await trading.openPosition({
        accountId: this.bot.accountId,
        asset: normalizedAsset,
        side: signal.type,
        size,
        leverage: this.bot.leverage,
        marginMode: this.bot.marginMode,
        cloid: entryId,
      });
    } catch (error) {
      this._trackFailure(entryId, error);
      const entryRejected = Boolean(error.orderNotSent || error.exchangeRejected);
      await this._setManagedPosition(entryRejected ? entry.previous : {
        ...entry, settleFrom: Date.now(), ...(error.orderMidPrice && { orderMidPrice: error.orderMidPrice }),
      });
      if (isProtected && entryRejected) {
        await this._cancelProtectedEntry(marker);
      } else if (isProtected) {
        await this._setPendingProtection({
          ...marker, settleFrom: Date.now(), ...(error.orderMidPrice && { orderMidPrice: error.orderMidPrice }),
        });
      }
      throw failure('execution', error.message, { entryStartedAt, entryRejected, cause: error });
    }

    // Se espera más abajo: guardarlo no debe retrasar el stop.
    this._trackOrder('entry', entryId, { oid: openResult?.result?.oid, candleTime: candle.closeTime });
    const recorded = this._recordOpen(entry, openResult, unclosed);
    if (isProtected) {
      const fillPrice = Number(openResult?.result?.avgPx) || null;
      // Si parte de la orden cerró lo que quedaba de la contraria, la entrada tiene otro precio.
      marker = { ...marker, filled: true, settleFrom: Date.now(), ...(fillPrice && unclosed === 0 && { entryPrice: fillPrice }) };
      // Se vuelve a guardar por si una pausa la pisó, sin retrasar el stop.
      const saved = this._setPendingProtection(marker);
      // Es parte de la entrada: se envía aunque el usuario acabe de pausar.
      const outcome = await this._sendProtection(trading, marker, {
        sl: this.bot.stopLossPct ? size : 0,
        tp: this.bot.takeProfitPct ? size : 0,
      }, { price: fillPrice, recheckStatus: false });
      await saved;
      await recorded;
      if (outcome.missing.length) {
        await this._setPendingProtection(this._markerAfter(marker, outcome));
        throw failure('protection', outcome.errors.join('; '), {
          entryStartedAt, placementAmbiguous: outcome.ambiguous,
        });
      }
    }
    await recorded;
    await this._setPendingProtection(null, { operatedCandle: candle.closeTime });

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

Object.assign(BotRuntime.prototype, protectionMethods, managedPositionMethods, parityMethods);

module.exports = {
  BotRuntime,
};

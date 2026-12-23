const config = require('../config');
const db = require('../db');
const logger = require('./logger.service');
const walletPurpose = require('./wallet-purpose/wallet-purpose.service');
const { ConflictError, ValidationError } = require('../errors/app-error');
const protectedPoolRepository = require('../repositories/protected-uniswap-pool.repository');
const deltaRebalanceLogRepository = require('../repositories/protected-pool-delta-rebalance.repository');
const decisionLogRepository = require('../repositories/protection-decision-log.repository');
const hedgeAlertsRepository = require('../repositories/hedge-alerts.repository');
const timeInRangeService = require('./time-in-range.service');
const uniswapService = require('./uniswap.service');
const hlRegistry = require('./hyperliquid.registry');
const { getTradingService } = require('./trading.factory');
const marketService = require('./market.service');
const hyperliquidStreamService = require('./hyperliquid-stream.service');
const rpcBudgetManager = require('./rpc-budget-manager.service');
const settingsService = require('./settings.service');
const telegramRegistry = require('./telegram.registry');
const {
  computeSnapshotHash,
  normalizeProtectionSnapshot,
  validateNormalizedProtectionSnapshot,
} = require('./delta-neutral-snapshot.service');
const { resetDecisionStateForNewSegment } = require('./protected-pool-delta-neutral/segment-reset');
const { computeExtractableSlotSurplusUsd } = require('../utils/isolated-margin');
const KeyedLimiter = require('../utils/keyed-limiter');
const BLOCK_NOTIFICATION_THROTTLE_MS = 15 * 60_000;
const BLOCK_NOTIFICATION_DEDUPE_MS = 2 * 60_000;
// Margen de seguridad al recortar una orden a lo que el colateral permite. El
// precio se mueve entre el calculo y el fill, y quedarse pegado al limite
// convierte el recorte en el mismo rechazo que venia a evitar.
const MARGIN_CLAMP_SAFETY_FACTOR = 0.98;
// Cuanto dura la urgencia al entrar en zona de borde. Pasado esto se vuelve a
// la cadencia normal aunque se siga ahi. Ver `_tickProtection`.
const NEAR_BOUNDARY_URGENCY_MS = 15 * 60_000;
const POSITION_MISSING_CONFIRMATION_COUNT = 2;
const POSITION_MISSING_GRACE_MS = 15 * 60_000;
// Dust tolerance al verificar cierre en desactivación. Residuos por debajo de
// max($1, 1% del tamaño original) se consideran polvo y no bloquean deactivate.
const DEACTIVATION_RESIDUAL_DUST_USD = 1;
const DEACTIVATION_RESIDUAL_PCT = 0.01;
const DELTA_NEUTRAL_LOCK_NAMESPACE = 0x444e;
// Cuanto espera, en total, una desactivacion a que la evaluacion en curso (de
// este proceso o de otro) suelte el candado. Pasado el plazo no falla: la
// peticion ya esta guardada, ninguna orden que suba el short sale mientras
// tanto y se cumple al acabar la evaluacion (ver `requestDeactivate`).
// Por debajo de los 30 s de la peticion del navegador, para que la persona vea
// la respuesta.
const DEACTIVATION_LOCK_WAIT_MS = 20_000;
const EVALUATION_LOCK_POLL_MS = 250;
const DEFAULT_MAX_CONCURRENT_EVALS = 3;
// Cada evaluacion puede retener una conexion del pool de Postgres (max 10)
// para su lock consultivo: mas de 5 a la vez dejaria al resto del servidor sin
// conexiones.
const MAX_CONCURRENT_EVALS_CAP = 5;

// Clave del limitador de evaluaciones: la cuenta de Hyperliquid. Activos
// distintos de la misma cuenta comparten `withdrawable` para los top-ups de
// margen, y dos preflights a la vez contra el margen previo al trade del otro
// darian por bueno un colateral que ya no esta. Sin cuenta, todas comparten
// la clave 'unknown' y van en serie (lo conservador).
function deltaNeutralEvalKey(protection) {
  const accountId = protection?.accountId;
  return accountId == null || accountId === '' ? 'unknown' : String(accountId);
}

// Un valor de entorno roto (NaN, 0, negativo) no puede tumbar el arranque: el
// constructor de `KeyedLimiter` lanza con cualquier cosa que no sea un entero >= 1.
function sanitizeMaxConcurrentEvals(value) {
  return Number.isInteger(value) && value >= 1 ? Math.min(value, MAX_CONCURRENT_EVALS_CAP) : null;
}

// El snapshot leido es de una posicion que la proteccion ya no sigue: un
// modify-range la migro al tokenId nuevo mientras se leia el viejo.
class StaleProtectionIdentityError extends Error {
  constructor(protection) {
    super(`La proteccion ${protection?.id} ya no sigue la posicion ${protection?.positionIdentifier}`);
    this.name = 'StaleProtectionIdentityError';
  }
}
const {
  DEFAULT_BAND_MODE,
  DEFAULT_BASE_REBALANCE_PRICE_MOVE_PCT,
  DEFAULT_REBALANCE_INTERVAL_SEC,
  DEFAULT_TARGET_HEDGE_RATIO,
  DEFAULT_MIN_REBALANCE_NOTIONAL_PCT,
  resolveMinRebalanceNotionalUsd,
  DEFAULT_MAX_SLIPPAGE_BPS,
  DEFAULT_TWAP_MIN_NOTIONAL_USD,
  DEFAULT_EXECUTION_MODE,
  DEFAULT_MAX_SPREAD_BPS,
  DEFAULT_MAX_EXECUTION_FEE_USD,
  DEFAULT_MAX_AUTO_TOPUPS_PER_24H,
  DEFAULT_MIN_AUTO_TOPUP_CAP_USD,
  DEFAULT_AUTO_TOPUP_CAP_PCT_OF_INITIAL,
  DEFAULT_MIN_AUTO_TOPUP_FLOOR_USD,
  DEFAULT_RISK_PAUSE_LIQ_DISTANCE_PCT,
  DEFAULT_MARGIN_TOP_UP_LIQ_DISTANCE_PCT,
  resolveMinOrderNotionalUsd,
  getCurrentBoundarySide,
  distanceToRangePct,
  buildInitialStrategyState,
  normalizeStrategyState,
  isCooldownActive,
  deriveBandSettings,
  resolveProtectionLivePolicy,
  computeVolatilityStats,
  hasPendingDeactivation,
} = require('./protected-pool-delta-neutral.helpers');
const { zoneMultiplier } = require('./legacy-zones-policy.service');
const { marginMethods } = require('./protected-pool-delta-neutral/margin');
const { pricingMethods } = require('./protected-pool-delta-neutral/pricing');
const { executionMethods } = require('./protected-pool-delta-neutral/execution');
const { evaluateMethods } = require('./protected-pool-delta-neutral/evaluate');

function evaluationLockBusyError() {
  const err = new Error('Otra evaluacion de esta proteccion sigue en curso; no se ha tocado nada, reintenta.');
  err.code = 'EVALUATION_LOCK_BUSY';
  return err;
}

class ProtectedPoolDeltaNeutralService {
  constructor(deps = {}) {
    this.repo = deps.protectedPoolRepository || protectedPoolRepository;
    this.deltaLogRepo = deps.deltaRebalanceLogRepository || deltaRebalanceLogRepository;
    this.decisionLogRepo = deps.protectionDecisionLogRepository || decisionLogRepository;
    this.hedgeAlertsRepo = deps.hedgeAlertsRepository || hedgeAlertsRepository;
    this.uniswapService = deps.uniswapService || uniswapService;
    this.hlRegistry = deps.hlRegistry || hlRegistry;
    this.getTradingService = deps.getTradingService || getTradingService;
    this.marketService = deps.marketService || marketService;
    this.hyperliquidStreamService = deps.hyperliquidStreamService || hyperliquidStreamService;
    this.rpcBudgetManager = deps.rpcBudgetManager || rpcBudgetManager;
    this.settingsService = deps.settingsService || settingsService;
    this.telegramRegistry = deps.telegramRegistry || telegramRegistry;
    this.logger = deps.logger || logger;
    this.loopMs = deps.loopMs || config.intervals.deltaNeutralLoopMs || 2_000;
    this.fullEvalMs = deps.fullEvalMs || config.intervals.deltaNeutralEvalMs || 30_000;
    this.trackingMode = deps.trackingMode || config.deltaNeutral.trackingMode || 'hybrid';
    this.truthRefreshNormalMs = deps.truthRefreshNormalMs || config.deltaNeutral.truthRefreshNormalMs;
    this.truthRefreshEdgeMs = deps.truthRefreshEdgeMs || config.deltaNeutral.truthRefreshEdgeMs;
    this.fullScanTtlMs = deps.fullScanTtlMs || config.deltaNeutral.fullScanTtlMs;
    this.basisGuardBps = deps.basisGuardBps || config.deltaNeutral.basisGuardBps;
    this.lowConfidenceBasisBps = deps.lowConfidenceBasisBps || config.deltaNeutral.lowConfidenceBasisBps;
    this.minDwellMs = deps.minDwellMs || config.deltaNeutral.minDwellMs;
    // Inyectable a proposito (no leer `config` en el punto de uso): un test que
    // afirme sobre este umbral leyendo el .env real pasa en CI limpio y falla en
    // la maquina de prod. Ya paso con los multiplicadores de zona (619cfd4).
    this.urgentMinRebalanceNotionalPct = deps.urgentMinRebalanceNotionalPct
      ?? config.deltaNeutral.urgentMinRebalanceNotionalPct;
    // Default de la zona central sin rebalanceo para las protecciones que no
    // traen `centerDeadZonePct` propio (todas las migradas). Mismo motivo que
    // arriba para inyectarlo en vez de leer `config` en el punto de uso.
    this.centerDeadZonePct = deps.centerDeadZonePct
      ?? config.deltaNeutral.centerDeadZonePct;
    // Multiplicadores del hedge ratio por zona (configurables). Los usa la
    // politica legacy, este viva o en sombra. Ver config.deltaNeutral.zoneHedge*.
    this.zoneHedgeMultipliers = deps.zoneHedgeMultipliers || {
      center: config.deltaNeutral.zoneHedgeMultiplierCenter,
      transition: config.deltaNeutral.zoneHedgeMultiplierTransition,
      edge: config.deltaNeutral.zoneHedgeMultiplierEdge,
    };
    this.bandTightening = deps.bandTightening || {
      intervalTightenFactor: config.deltaNeutral.bandIntervalTightenFactor,
      bandTightenFactor: config.deltaNeutral.bandPriceTightenFactor,
    };
    // Inyectable para tests: fallback a db real si no se pasa.
    this._db = deps.db || db;
    this.useDistributedLocks = deps.useDistributedLocks != null
      ? deps.useDistributedLocks
      : Boolean(process.env.DATABASE_URL || (process.env.PGHOST && process.env.PGUSER && process.env.PGDATABASE));
    this.interval = null;
    this.running = false;
    this.lastEvalAt = new Map();
    // Desde cuando la proteccion no sale de la zona de borde. Ver el gate de
    // `_tickProtection`.
    this.nearBoundarySince = new Map();
    this.twapSessions = new Map();
    this.rvCache = new Map();
    this.blockNotifLastSentAt = new Map();
    // Cache de `getUserFills` por address: el endpoint pesa 20 del budget
    // HL y se llamaba cada tick por protección (≈ 95% de utilización del
    // límite, dominado por userFills). Con TTL de 30 s el drop es ~15×
    // sin perder reconciliación útil porque los fills llegan en ráfagas
    // tras una ejecución, no de forma continua.
    this.userFillsCache = new Map();
    this.evaluationLocks = new Map();
    // Protecciones con una desactivacion pedida en este proceso y aun sin
    // terminar: ninguna orden que suba el short sale para ellas (ver
    // `_deactivationRequested`). Lo guardado en BD cubre el reinicio.
    this.deactivationRequests = new Set();
    this.evaluationLockPollMs = deps.evaluationLockPollMs || EVALUATION_LOCK_POLL_MS;
    this.deactivationLockWaitMs = deps.deactivationLockWaitMs ?? DEACTIVATION_LOCK_WAIT_MS;
    // Las evaluaciones completas salen del bucle de 2 s por este limitador:
    // tope global (cada una puede retener una conexion del pool para el lock
    // consultivo) y en serie por cuenta de Hyperliquid. `queuedEvals` evita encolar
    // otra vez una proteccion que sigue en cola o en curso.
    this.maxConcurrentEvals = sanitizeMaxConcurrentEvals(deps.maxConcurrentEvals)
      || sanitizeMaxConcurrentEvals(config.deltaNeutral.maxConcurrentEvals)
      || DEFAULT_MAX_CONCURRENT_EVALS;
    this.evalLimiter = new KeyedLimiter({ maxConcurrent: this.maxConcurrentEvals });
    this.queuedEvals = new Set();
    // Contador monotono de evaluaciones despachadas terminadas, y el valor que
    // tenia al terminar la ultima de cada proteccion y de cada clave. Un
    // contador y no `Date.now()`: dos sucesos en el mismo milisegundo no se
    // pueden ordenar con el reloj. Ver `evaluateAll` y `_dispatchEvaluation`.
    this.evalFinishSeq = 0;
    this.evalFinishedSeqById = new Map();
    this.evalFinishedSeqByKey = new Map();
    // `stop()` lo activa: las evaluaciones en cola se resuelven sin ejecutarse
    // y el bucle deja de despachar. `drain()` espera a la vuelta en curso.
    this.stopping = false;
    this.currentLoop = null;
    // Estado de las politicas en sombra, indexado por `protectionId:politica`.
    // Vive en memoria durante la sesion y se rehidrata desde
    // `strategy_state_json.shadowSnapshots` al arrancar.
    this.shadowStates = new Map();
    this.hybridStats = {
      marketTicks: 0,
      truthRefreshes: 0,
      inspectRefreshes: 0,
      fullScans: 0,
      truthRefreshDeferred: 0,
    };
  }

  /**
   * Ejecuta fn dentro de una transacción DB cuando el `db` inyectado la
   * soporta. Para tests con stubs sin `transaction`, ejecuta fn(undefined)
   * como fallback (modo no-transaccional — los repos lo aceptan).
   */
  async _withTransaction(fn) {
    if (this._db && typeof this._db.transaction === 'function') {
      return this._db.transaction(fn);
    }
    return fn(undefined);
  }

  async _getRiskControls(userId) {
    const controls = await this.settingsService.getDeltaNeutralRiskControls(userId).catch((err) => {
      this.logger.warn('delta_neutral_risk_controls_load_failed', { userId, error: err.message });
      return null;
    });
    return {
      riskPauseLiqDistancePct: Number(controls?.riskPauseLiqDistancePct) || DEFAULT_RISK_PAUSE_LIQ_DISTANCE_PCT,
      marginTopUpLiqDistancePct: Number(controls?.marginTopUpLiqDistancePct) || DEFAULT_MARGIN_TOP_UP_LIQ_DISTANCE_PCT,
      maxAutoTopUpsPer24h: Number(controls?.maxAutoTopUpsPer24h) || DEFAULT_MAX_AUTO_TOPUPS_PER_24H,
      minAutoTopUpCapUsd: Number(controls?.minAutoTopUpCapUsd) || DEFAULT_MIN_AUTO_TOPUP_CAP_USD,
      autoTopUpCapPctOfInitial: Number(controls?.autoTopUpCapPctOfInitial) || DEFAULT_AUTO_TOPUP_CAP_PCT_OF_INITIAL,
      minAutoTopUpFloorUsd: Number(controls?.minAutoTopUpFloorUsd) >= 0 ? Number(controls.minAutoTopUpFloorUsd) : DEFAULT_MIN_AUTO_TOPUP_FLOOR_USD,
    };
  }

  _computeAutoTopUpCapUsd(protection, riskControls) {
    return Math.max(
      Number(riskControls?.minAutoTopUpCapUsd) || DEFAULT_MIN_AUTO_TOPUP_CAP_USD,
      (Number(riskControls?.autoTopUpCapPctOfInitial) || DEFAULT_AUTO_TOPUP_CAP_PCT_OF_INITIAL) / 100
        * Number(protection.initialConfiguredHedgeNotionalUsd || protection.configuredHedgeNotionalUsd || 0)
    );
  }

  start() {
    this.stopping = false;
    if (this.interval) return;
    this.hyperliquidStreamService.start?.();
    this.interval = setInterval(() => {
      this.evaluateAll().catch((err) => {
        this.logger.error('protected_pool_delta_neutral_unhandled_error', { error: err.message });
      });
    }, this.loopMs);
    this.interval.unref?.();
  }

  stop() {
    this.stopping = true;
    if (!this.interval) return;
    clearInterval(this.interval);
    this.interval = null;
    this.hyperliquidStreamService.stop?.();
  }

  getHybridDiagnostics() {
    return {
      trackingMode: this.trackingMode,
      stats: { ...this.hybridStats },
      rpcBudget: this.rpcBudgetManager.getSnapshot?.() || null,
      stream: this.hyperliquidStreamService.getDiagnostics?.() || null,
    };
  }

  _recordHybridStat(key) {
    this.hybridStats[key] = Number(this.hybridStats[key] || 0) + 1;
  }

  _trackProtection(protection) {
    this.hyperliquidStreamService.trackProtection?.(protection);
  }

  _deriveZoneState(protection, currentPrice) {
    const distancePct = Number(distanceToRangePct(protection, currentPrice));
    if (!Number.isFinite(distancePct)) return 'center';
    const currentBoundarySide = getCurrentBoundarySide(protection, currentPrice);
    if (currentBoundarySide && currentBoundarySide !== 'inside') return 'outside';
    if (distancePct <= 0.5) return 'edge';
    if (distancePct <= 2) return 'transition';
    return 'center';
  }

  _zoneMultiplier(zoneState, multipliers = this.zoneHedgeMultipliers) {
    return zoneMultiplier(zoneState, multipliers);
  }

  /**
   * Reconcilia los acumuladores de PnL realizado, fees y funding del hedge
   * a partir del historial de fills de Hyperliquid. Esto cubre TODOS los
   * caminos de cierre (rebalance interno, deactivation, cierre manual,
   * liquidación o margin call) — el motor antes solo capturaba realized
   * cuando ejecutaba un rebalance, así que pérdidas en cierres por otra
   * vía quedaban huérfanas (visibles en el balance de la cuenta pero no
   * en `strategy_state_json.hedgeRealizedPnlUsd`).
   *
   * Devuelve los deltas a aplicar y el timestamp del último fill leído,
   * para que el caller pueda persistir `lastReconciledFillsAt` y evitar
   * doble conteo en ticks futuros.
   *
   * @param {object} protection
   * @param {object} hl - cliente Hyperliquid de la cuenta
   * @param {number} sinceMs - timestamp del último fill ya contabilizado
   * @returns {Promise<{ realizedDelta: number, feeDelta: number, lastFillTime: number, fillsCount: number }>}
   */
  /**
   * Wrap de `hl.getUserFills()` con cache por address. TTL 30 s cubre el
   * caso feliz (ningún cambio → seguir con el mismo array) sin sacrificar
   * la reconciliación: después de cada ejecución llamamos
   * `_invalidateUserFillsCache(hl)` para forzar un refetch en el próximo
   * tick. Devuelve `null` cuando el fetch falla (para que el caller
   * retorne early sin lanzar).
   */
  async _getUserFillsCached(hl, protection) {
    const USER_FILLS_TTL_MS = 30_000;
    const address = String(hl?.address || '').toLowerCase();
    const now = Date.now();
    if (address) {
      const cached = this.userFillsCache.get(address);
      if (cached && (now - cached.cachedAt) < USER_FILLS_TTL_MS) {
        return cached.fills;
      }
    }
    try {
      // El cliente `hl` ya está vinculado a la cuenta Hyperliquid correcta.
      // Si forzamos `protection.walletAddress` aquí, terminamos consultando
      // la wallet del LP y no la cuenta de trading del hedge. En ese caso los
      // fills del short no aparecen y el PnL realizado queda falsamente en 0.
      const fills = await hl.getUserFills();
      const safeFills = Array.isArray(fills) ? fills : [];
      if (address) {
        this.userFillsCache.set(address, { fills: safeFills, cachedAt: now });
      }
      return safeFills;
    } catch (err) {
      this.logger.warn('hedge_fills_fetch_failed', {
        protectionId: protection?.id,
        asset: protection?.inferredAsset,
        queriedAddress: hl?.address || null,
        error: err.message,
      });
      return null;
    }
  }

  _invalidateUserFillsCache(hl) {
    const address = String(hl?.address || '').toLowerCase();
    if (!address) return;
    this.userFillsCache.delete(address);
  }

  async _reconcileHedgeFills(protection, hl, sinceMs) {
    if (!hl || typeof hl.getUserFills !== 'function') {
      return { realizedDelta: 0, feeDelta: 0, lastFillTime: Number(sinceMs || 0), fillsCount: 0 };
    }
    // Fallback: si nunca reconciliamos antes (lastReconciledFillsAt está
    // unset), tomamos como cursor inicial el `createdAt` de la protección.
    // Esto permite que protecciones legacy capturen automáticamente todos
    // los fills históricos sin necesidad de migración.
    let since = Number(sinceMs || 0);
    if (!since && protection?.createdAt) {
      since = Number(protection.createdAt);
    }

    const fills = await this._getUserFillsCached(hl, protection);
    if (fills === null) {
      return { realizedDelta: 0, feeDelta: 0, lastFillTime: since, fillsCount: 0 };
    }
    if (!Array.isArray(fills) || fills.length === 0) {
      return { realizedDelta: 0, feeDelta: 0, lastFillTime: since, fillsCount: 0 };
    }

    const asset = String(protection?.inferredAsset || '').toUpperCase();
    let realizedDelta = 0;
    let feeDelta = 0;
    let lastFillTime = since;
    let fillsCount = 0;

    for (const fill of fills) {
      const t = Number(fill?.time || 0);
      if (!Number.isFinite(t) || t <= since) continue;
      if (asset && String(fill?.coin || '').toUpperCase() !== asset) continue;
      const closedPnl = Number(fill?.closedPnl || 0);
      const fee = Number(fill?.fee || 0);
      if (Number.isFinite(closedPnl)) realizedDelta += closedPnl;
      if (Number.isFinite(fee)) feeDelta += fee;
      if (t > lastFillTime) lastFillTime = t;
      fillsCount += 1;
    }

    return { realizedDelta, feeDelta, lastFillTime, fillsCount };
  }

  _normalizeSnapshot(protection, snapshot = null) {
    const source = snapshot || protection?.poolSnapshot || {};
    const normalizedSnapshot = normalizeProtectionSnapshot(source, {
      network: protection?.network || source.network,
      version: protection?.version || source.version,
      positionIdentifier: protection?.positionIdentifier || source.positionIdentifier || source.identifier,
      poolAddress: source.poolAddress || protection?.poolAddress,
      poolId: source.poolId || protection?.positionIdentifier,
      owner: source.owner || source.creator || protection?.walletAddress,
      snapshotFreshAt: source.snapshotFreshAt || protection?.snapshotFreshAt || Date.now(),
    });
    const validation = validateNormalizedProtectionSnapshot(normalizedSnapshot, {
      livePolicy: resolveProtectionLivePolicy(protection),
    });
    return {
      normalizedSnapshot,
      validation,
      snapshotFreshAt: normalizedSnapshot.snapshotFreshAt,
      snapshotHash: computeSnapshotHash(normalizedSnapshot),
    };
  }

  async _persistDecision(protection, payload) {
    await this.decisionLogRepo.create({
      protectedPoolId: protection.id,
      ...payload,
    }).catch((err) => {
      this.logger.warn('protected_pool_delta_decision_log_write_failed', {
        protectionId: protection.id,
        error: err.message,
      });
    });
  }

  _normalizeBlockReason(reason = '') {
    const normalized = String(reason || '').trim().toLowerCase();
    if (!normalized) return 'unknown';
    // Hyperliquid no dice "insufficient margin" en todas sus variantes:
    //   "Account does not have sufficient margin available for increasing position"
    //   "Position does not have sufficient margin for reduction."
    //   "Insufficient margin to place order"
    // Las dos primeras NO contienen "insufficient margin", asi que caian al
    // `replace(/\s+/g,'_')` del final y se guardaban crudas como si fueran una
    // categoria propia: el 2026-09-18 el mismo evento quedo partido en 41 filas
    // normalizadas y 355 crudas, y cualquier conteo sobre `insufficient_margin`
    // subcontaba por nueve.
    //
    // Se matchea la familia entera con "sufficient margin", que es substring de
    // "insufficient margin" y cubre las tres. Aqui no hay falso positivo posible
    // por un "has sufficient margin" afirmativo: esta funcion solo recibe
    // motivos de bloqueo.
    if (normalized.includes('sufficient_margin')
      || normalized.includes('sufficient margin')
      || normalized.includes('margen insuficiente')) {
      return 'insufficient_margin';
    }
    if (normalized.includes('cooldown_active') || normalized.includes('cooldown activo')) {
      return 'cooldown_active';
    }
    return normalized.replace(/\s+/g, '_');
  }

  _serializePositionSnapshot(position) {
    if (!position) return null;
    return {
      coin: position.coin || null,
      szi: position.szi != null ? Number(position.szi) : null,
      liquidationPx: position.liquidationPx != null ? Number(position.liquidationPx) : null,
      unrealizedPnl: position.unrealizedPnl != null ? Number(position.unrealizedPnl) : null,
      leverage: position.leverage || null,
      cumFunding: position.cumFunding || null,
    };
  }

  _hasRecentSuccessfulExecution(strategyState, now = Date.now()) {
    const outcome = String(strategyState?.lastExecutionOutcome || '').trim().toLowerCase();
    const recentAttemptAt = Number(strategyState?.lastExecutionAttemptAt || strategyState?.lastRebalanceAt || 0);
    if (!recentAttemptAt || !['success', 'partial', 'pending'].includes(outcome)) return false;
    return (now - recentAttemptAt) <= POSITION_MISSING_GRACE_MS;
  }

  _hasRecentFillEvidence(strategyState, now = Date.now()) {
    const lastReconciledFillsAt = Number(strategyState?.lastReconciledFillsAt || 0);
    if (!lastReconciledFillsAt) return false;
    return (now - lastReconciledFillsAt) <= POSITION_MISSING_GRACE_MS;
  }

  _extractShortQty(position) {
    return position && Number(position.szi) < 0 ? Math.abs(Number(position.szi)) : 0;
  }

  async _readPositionAttempt(hl, protection, label) {
    try {
      const position = await hl.getPosition(protection.inferredAsset);
      return { position, error: null, label };
    } catch (err) {
      this.logger.warn('delta_neutral_get_position_failed', {
        protectionId: protection.id,
        accountId: protection.accountId,
        asset: protection.inferredAsset,
        readLabel: label,
        error: err.message,
      });
      return { position: null, error: err, label };
    }
  }

  async _observeHedgePosition({ protection, hl, strategyState, forceReason = null }) {
    const now = Date.now();
    const fallbackActualQty = Math.max(Number(
      strategyState?.lastActualQty
      ?? protection?.hedgeSize
      ?? 0
    ) || 0, 0);
    const first = await this._readPositionAttempt(hl, protection, 'primary');
    const firstActualQty = this._extractShortQty(first.position);
    // Una lectura que falla no dice nada de la posicion: nunca cuenta como "no
    // hay posicion" (contarla dejaba la fila inactiva con el short abierto).
    // Sin ninguna lectura buena, la posicion es desconocida: se mantiene la
    // ultima cantidad conocida, el contador de ausencias no avanza y quien
    // llama espera (no opera ni desactiva).
    const unknownPosition = (attempts, error) => ({
      position: null,
      rawPosition: null,
      actualQtyRaw: 0,
      effectiveActualQty: fallbackActualQty,
      positionObserved: false,
      positionUnknown: true,
      positionMissingUnconfirmed: true,
      positionMissingConfirmed: false,
      positionMissingSince: strategyState?.positionMissingSince ?? null,
      positionMissingConsecutiveCount: Number(strategyState?.positionMissingConsecutiveCount || 0),
      lastPositionReadAt: strategyState?.lastPositionReadAt ?? null,
      lastPositionReadSource: 'position_read_failed',
      readCount: attempts,
      readError: error?.message || String(error),
      fallbackActualQty,
    });

    if (first.position) {
      return {
        position: first.position,
        rawPosition: first.position,
        actualQtyRaw: firstActualQty,
        effectiveActualQty: firstActualQty,
        positionObserved: true,
        positionMissingUnconfirmed: false,
        positionMissingConfirmed: false,
        positionMissingSince: null,
        positionMissingConsecutiveCount: 0,
        lastPositionReadAt: now,
        lastPositionReadSource: firstActualQty > 0 ? 'short_position' : 'non_short_position',
        readCount: 1,
        fallbackActualQty,
      };
    }

    if (first.error) {
      const retried = await this._readPositionAttempt(hl, protection, 'retry');
      if (!retried.position) return unknownPosition(2, retried.error || first.error);
      const retriedQty = this._extractShortQty(retried.position);
      return {
        position: retried.position,
        rawPosition: retried.position,
        actualQtyRaw: retriedQty,
        effectiveActualQty: retriedQty,
        positionObserved: true,
        positionMissingUnconfirmed: false,
        positionMissingConfirmed: false,
        positionMissingSince: null,
        positionMissingConsecutiveCount: 0,
        lastPositionReadAt: now,
        lastPositionReadSource: retriedQty > 0 ? 'retry_short_position' : 'retry_non_short_position',
        readCount: 2,
        fallbackActualQty,
      };
    }

    const missingHints = {
      lastActualQty: fallbackActualQty > 1e-8,
      recentExecution: this._hasRecentSuccessfulExecution(strategyState, now),
      recentFills: this._hasRecentFillEvidence(strategyState, now),
    };
    const shouldVerifyMissing = Object.values(missingHints).some(Boolean);
    const priorMissingCount = Number(strategyState?.positionMissingConsecutiveCount || 0);
    const missingSince = Number(strategyState?.positionMissingSince || now);

    if (!shouldVerifyMissing) {
      return {
        position: null,
        rawPosition: null,
        actualQtyRaw: 0,
        effectiveActualQty: 0,
        positionObserved: false,
        positionMissingUnconfirmed: false,
        positionMissingConfirmed: true,
        positionMissingSince: missingSince,
        positionMissingConsecutiveCount: priorMissingCount + 1,
        lastPositionReadAt: now,
        lastPositionReadSource: 'missing_without_recent_evidence',
        readCount: 1,
        fallbackActualQty,
      };
    }

    const second = await this._readPositionAttempt(hl, protection, 'retry');
    const secondActualQty = this._extractShortQty(second.position);
    if (second.position) {
      return {
        position: second.position,
        rawPosition: second.position,
        actualQtyRaw: secondActualQty,
        effectiveActualQty: secondActualQty,
        positionObserved: true,
        positionMissingUnconfirmed: false,
        positionMissingConfirmed: false,
        positionMissingSince: null,
        positionMissingConsecutiveCount: 0,
        lastPositionReadAt: now,
        lastPositionReadSource: secondActualQty > 0 ? 'retry_short_position' : 'retry_non_short_position',
        readCount: 2,
        fallbackActualQty,
      };
    }

    if (second.error) return unknownPosition(2, second.error);

    const consecutiveMissing = priorMissingCount + 1;
    const positionMissingConfirmed = consecutiveMissing >= POSITION_MISSING_CONFIRMATION_COUNT
      || forceReason === 'restart_reconcile';
    return {
      position: null,
      rawPosition: null,
      actualQtyRaw: 0,
      effectiveActualQty: positionMissingConfirmed ? 0 : fallbackActualQty,
      positionObserved: false,
      positionMissingUnconfirmed: !positionMissingConfirmed,
      positionMissingConfirmed,
      positionMissingSince: missingSince,
      positionMissingConsecutiveCount: consecutiveMissing,
      lastPositionReadAt: now,
      lastPositionReadSource: positionMissingConfirmed ? 'missing_confirmed_after_retry' : 'missing_unconfirmed_after_retry',
      readCount: 2,
      fallbackActualQty,
      missingHints,
    };
  }

  /**
   * Posicion ilegible: log y aviso como los demas bloqueos, como mucho uno por
   * intervalo (la marca va en el estado, asi que tambien tras un reinicio).
   * Devuelve los campos a guardar en el estado.
   */
  _positionUnreadableNotice(protection, strategyState, observation, { context } = {}) {
    if (!observation?.positionUnknown) return {};
    const now = Date.now();
    const last = Number(strategyState?.positionUnreadableNotifiedAt || 0);
    if (last && (now - last) < BLOCK_NOTIFICATION_THROTTLE_MS) return { positionUnreadableNotifiedAt: last };
    this.logger.warn('delta_neutral_position_unreadable', {
      protectionId: protection.id,
      accountId: protection.accountId,
      asset: protection.inferredAsset,
      context,
      lastKnownQty: observation.fallbackActualQty,
      error: observation.readError,
    });
    this._notifyBlock(protection, {
      blockType: 'position_unreadable',
      reason: 'position_read_failed',
      detail: `No se pudo leer la posición en Hyperliquid (${observation.readError}); se reintenta sin operar.`,
      extra: { context },
    }).catch(() => {});
    return { positionUnreadableNotifiedAt: now };
  }

  async _notifyBlock(protection, { blockType, reason, detail, extra = {} }) {
    const normalizedReason = this._normalizeBlockReason(reason || detail || blockType);
    const semanticKey = `semantic:${protection.id}:${normalizedReason}`;
    const throttleKey = `block:${protection.id}:${blockType}:${normalizedReason}`;
    const now = Date.now();
    const lastSemanticSent = this.blockNotifLastSentAt.get(semanticKey) || 0;
    const lastSent = this.blockNotifLastSentAt.get(throttleKey) || 0;
    if (
      blockType === 'cooldown_active'
      && normalizedReason === 'insufficient_margin'
      && (now - lastSemanticSent) < BLOCK_NOTIFICATION_DEDUPE_MS
    ) {
      return;
    }
    if ((now - lastSent) < BLOCK_NOTIFICATION_THROTTLE_MS) return;

    this.blockNotifLastSentAt.set(throttleKey, now);
    this.blockNotifLastSentAt.set(semanticKey, now);

    if (this.blockNotifLastSentAt.size > 500) {
      const cutoff = now - 60 * 60_000;
      for (const [k, ts] of this.blockNotifLastSentAt) {
        if (ts < cutoff) this.blockNotifLastSentAt.delete(k);
      }
    }

    try {
      const tg = await this.telegramRegistry.getOrCreate(protection.userId);
      if (tg && tg.enabled) {
        await tg.notifyDeltaNeutralBlock({ protection, blockType, reason, detail, extra });
      }
    } catch (err) {
      this.logger.warn('delta_neutral_block_telegram_failed', {
        protectionId: protection.id,
        blockType,
        error: err.message,
      });
    }
  }

  async _refreshProtectionSnapshot(protection) {
    const scanResult = await this.uniswapService.scanPoolsCreatedByWallet({
      userId: protection.userId,
      wallet: protection.walletAddress,
      network: protection.network,
      version: protection.version,
    });
    const freshPool = (scanResult?.pools || []).find((pool) => (
      String(pool.identifier || '').trim() === String(protection.positionIdentifier || '').trim()
    ));
    if (!freshPool) return null;

    const rangeMetrics = await timeInRangeService.computeIncrementalRangeMetrics(protection, {
      endAt: Date.now(),
      poolSnapshot: freshPool,
      asset: protection.inferredAsset,
    }).catch(() => null);
    const poolSnapshot = rangeMetrics
      ? timeInRangeService.applyRangeMetricsToSnapshot(freshPool, rangeMetrics)
      : freshPool;
    const snapshotMeta = this._normalizeSnapshot(protection, poolSnapshot);

    const written = await this.repo.updateSnapshot(protection.userId, protection.id, {
      expectedPositionIdentifier: protection.positionIdentifier,
      poolAddress: freshPool.poolAddress || protection.poolAddress,
      token0Symbol: freshPool.token0?.symbol || protection.token0Symbol,
      token1Symbol: freshPool.token1?.symbol || protection.token1Symbol,
      token0Address: freshPool.token0Address || protection.token0Address,
      token1Address: freshPool.token1Address || protection.token1Address,
      rangeLowerPrice: freshPool.rangeLowerPrice,
      rangeUpperPrice: freshPool.rangeUpperPrice,
      priceCurrent: freshPool.priceCurrent,
      poolSnapshot,
      snapshotStatus: snapshotMeta.validation.status,
      snapshotFreshAt: snapshotMeta.snapshotFreshAt,
      snapshotHash: snapshotMeta.snapshotHash,
      updatedAt: Date.now(),
      isCurrentlyInRange: freshPool.inRange === true,
      ...(rangeMetrics || {}),
    });
    if (!written) {
      // Ver `_refreshProtectionTruth`: la proteccion migro de posicion
      // mientras se escaneaba. El snapshot escaneado es del LP viejo.
      throw new StaleProtectionIdentityError(protection);
    }

    return this.repo.getById(protection.userId, protection.id);
  }

  async _refreshProtectionTruth(protection, {
    strategyState = normalizeStrategyState(protection?.strategyState),
    reason = 'normal_truth_refresh',
    urgent = false,
    useFullScan = false,
  } = {}) {
    const weight = useFullScan ? 25 : 3;
    const budget = this.rpcBudgetManager.canSpend?.({ weight, urgent }) || { allowed: true, snapshot: null };
    if (!budget.allowed) {
      this._recordHybridStat('truthRefreshDeferred');
      return {
        protection,
        refreshed: false,
        deferred: true,
        reason: budget.reason,
        budget: budget.snapshot || null,
      };
    }

    const persistSuccessState = async (freshProtection, nextStrategyState = {}) => {
      await this.repo.updateStrategyState(freshProtection.userId, freshProtection.id, {
        strategyState: {
          ...normalizeStrategyState(freshProtection.strategyState),
          ...nextStrategyState,
          trackingMode: this.trackingMode,
          lastTruthAt: Date.now(),
          lastTruthPrice: Number(freshProtection.poolSnapshot?.priceCurrent ?? freshProtection.priceCurrent ?? 0) || null,
          lastTruthReason: reason,
          truthPending: false,
          consecutiveTruthFailures: 0,
          consecutiveInspectFailures: 0,
          rpcBudgetState: budget.snapshot || this.rpcBudgetManager.getSnapshot?.() || null,
          ...(useFullScan ? { lastFullScanAt: Date.now() } : {}),
        },
      });
      return this.repo.getById(freshProtection.userId, freshProtection.id);
    };

    try {
      this.rpcBudgetManager.record?.({
        kind: useFullScan ? 'truth_full_scan' : 'truth_direct_inspect',
        protectionId: protection.id,
        urgent,
        weight,
      });

      if (useFullScan) {
        this._recordHybridStat('truthRefreshes');
        this._recordHybridStat('fullScans');
        const refreshedProtection = await this._refreshProtectionSnapshot(protection);
        if (!refreshedProtection) {
          throw new Error('No se pudo refrescar el snapshot via full scan.');
        }
        return {
          protection: await persistSuccessState(refreshedProtection),
          refreshed: true,
          source: 'full_scan',
        };
      }

      this._recordHybridStat('truthRefreshes');
      this._recordHybridStat('inspectRefreshes');
      const freshPool = await this.uniswapService.inspectPositionByIdentifier({
        userId: protection.userId,
        wallet: protection.walletAddress,
        network: protection.network,
        version: protection.version,
        positionIdentifier: protection.positionIdentifier,
        lightweight: true,
      });

      if (!freshPool) {
        const nextFailures = Number(strategyState.consecutiveInspectFailures || 0) + 1;
        await this.repo.updateStrategyState(protection.userId, protection.id, {
          strategyState: {
            ...strategyState,
            trackingMode: this.trackingMode,
            truthPending: true,
            lastTruthReason: `${reason}:position_missing`,
            consecutiveInspectFailures: nextFailures,
            consecutiveTruthFailures: Number(strategyState.consecutiveTruthFailures || 0),
            rpcBudgetState: budget.snapshot || this.rpcBudgetManager.getSnapshot?.() || null,
          },
        });
        if (urgent || nextFailures >= 2) {
          return this._refreshProtectionTruth(protection, {
            strategyState: {
              ...strategyState,
              consecutiveInspectFailures: nextFailures,
            },
            reason: `${reason}:fallback_full_scan`,
            urgent,
            useFullScan: true,
          });
        }
        return {
          protection,
          refreshed: false,
          missing: true,
          source: 'direct_inspect',
        };
      }

      const rangeMetrics = await timeInRangeService.computeIncrementalRangeMetrics(protection, {
        endAt: Date.now(),
        poolSnapshot: freshPool,
        asset: protection.inferredAsset,
      }).catch(() => null);
      const poolSnapshot = rangeMetrics
        ? timeInRangeService.applyRangeMetricsToSnapshot(freshPool, rangeMetrics)
        : freshPool;
      const snapshotMeta = this._normalizeSnapshot(protection, poolSnapshot);

      const written = await this.repo.updateSnapshot(protection.userId, protection.id, {
        expectedPositionIdentifier: protection.positionIdentifier,
        poolAddress: freshPool.poolAddress || protection.poolAddress,
        token0Symbol: freshPool.token0?.symbol || protection.token0Symbol,
        token1Symbol: freshPool.token1?.symbol || protection.token1Symbol,
        token0Address: freshPool.token0Address || protection.token0Address,
        token1Address: freshPool.token1Address || protection.token1Address,
        rangeLowerPrice: freshPool.rangeLowerPrice,
        rangeUpperPrice: freshPool.rangeUpperPrice,
        priceCurrent: freshPool.priceCurrent,
        poolSnapshot,
        snapshotStatus: snapshotMeta.validation.status,
        snapshotFreshAt: snapshotMeta.snapshotFreshAt,
        snapshotHash: snapshotMeta.snapshotHash,
        updatedAt: Date.now(),
        isCurrentlyInRange: freshPool.inRange === true,
        ...(rangeMetrics || {}),
      });
      if (!written) throw new StaleProtectionIdentityError(protection);

      const refreshedProtection = await this.repo.getById(protection.userId, protection.id);
      return {
        protection: await persistSuccessState(refreshedProtection),
        refreshed: true,
        source: 'direct_inspect',
      };
    } catch (err) {
      if (err instanceof StaleProtectionIdentityError) {
        // No es un fallo de la verdad on-chain: la protección ya apunta al LP
        // nuevo (modify-range / rebalance) y lo leído es del viejo. Se
        // devuelve la fila vigente para que la evaluación en curso decida
        // sobre el LP nuevo, y no se toca el estado: escribirlo aquí, con el
        // `strategyState` leído antes de la migración, pisaría el de la fila.
        this.logger.warn('protected_pool_truth_stale_identity', {
          protectionId: protection.id,
          reason,
          staleIdentifier: protection.positionIdentifier,
        });
        const current = await this.repo.getById(protection.userId, protection.id);
        return {
          protection: current || protection,
          refreshed: false,
          staleIdentity: true,
          source: useFullScan ? 'full_scan' : 'direct_inspect',
        };
      }
      const nextFailures = Number(strategyState.consecutiveTruthFailures || 0) + 1;
      await this.repo.updateStrategyState(protection.userId, protection.id, {
        strategyState: {
          ...strategyState,
          trackingMode: this.trackingMode,
          truthPending: true,
          lastTruthReason: `${reason}:failed`,
          consecutiveTruthFailures: nextFailures,
          rpcBudgetState: budget.snapshot || this.rpcBudgetManager.getSnapshot?.() || null,
        },
      });
      this.logger.warn('protected_pool_truth_refresh_failed', {
        protectionId: protection.id,
        reason,
        useFullScan,
        error: err.message,
      });
      if (!useFullScan && (urgent || nextFailures >= 2)) {
        return this._refreshProtectionTruth(protection, {
          strategyState: {
            ...strategyState,
            consecutiveTruthFailures: nextFailures,
          },
          reason: `${reason}:full_scan_after_failure`,
          urgent,
          useFullScan: true,
        });
      }
      return {
        protection,
        refreshed: false,
        failed: true,
        source: useFullScan ? 'full_scan' : 'direct_inspect',
      };
    }
  }

  async _buildPreflight({
    protection,
    hl,
    strategyState,
    actualQty = 0,
    currentPrice,
    tracking,
    bands,
    decision,
    accountState = null,
    assetContext = null,
    bbo = null,
    positionObserved = false,
    positionReadSource = null,
    positionMissingUnconfirmed = false,
  }) {
    let resolvedAccountState = accountState || await hl.getClearinghouseState().catch((err) => {
      this.logger.warn('hl_clearinghouse_preflight_failed', {
        protectionId: protection.id,
        accountId: protection.accountId,
        error: err.message,
      });
      return null;
    });
    const hasProtectionCooldownReason = Boolean(protection)
      && Object.prototype.hasOwnProperty.call(protection, 'cooldownReason');
    const cooldownReason = ((hasProtectionCooldownReason ? protection.cooldownReason : strategyState.cooldownReason) || '').trim();
    const targetIncreaseQty = Math.max(Number(tracking.trackingErrorQty || 0), 0);
    const increaseNotionalUsd = targetIncreaseQty * currentPrice;
    const leverage = Math.max(Number(protection.leverage || 1), 1);
    let requiredMarginUsd = increaseNotionalUsd / leverage;
    let withdrawable = Number(resolvedAccountState?.withdrawable || 0);
    const cooldownActive = isCooldownActive(protection, strategyState);
    const snapshotStatus = protection.snapshotStatus || 'ready';
    const resolvedAssetContext = assetContext || (() => null)();

    // Cached clearinghouse state from the WS stream can lag reality: si el
    // slot isolated fue fondeado recientemente, `assetPositions` viene sin la
    // posición o con un `marginUsed` obsoleto. Forzamos re-lectura fresca vía
    // HTTP cuando intentamos crecer la cobertura y la cache se ve incompleta
    // (withdrawable==0, sin assetPositions, o sin el asset objetivo), no solo
    // cuando withdrawable<=0. Sin esto, `existingMarginUsd` quedaba en 0 y el
    // preflight marcaba `insufficient_margin` aunque el slot estuviera
    // sobre-colateralizado.
    const asset = String(protection.inferredAsset || '').toUpperCase();
    const hasAssetPositionInCache = Array.isArray(resolvedAccountState?.assetPositions)
      && resolvedAccountState.assetPositions.some((p) => String(p?.position?.coin || '').toUpperCase() === asset);
    const cacheLooksStale = !resolvedAccountState
      || !Array.isArray(resolvedAccountState.assetPositions)
      || (Number(actualQty || 0) > 0 && !hasAssetPositionInCache);
    const shouldRefresh = targetIncreaseQty > 0 && (withdrawable <= 0 || cacheLooksStale);
    if (shouldRefresh) {
      const freshAccountState = await hl.getClearinghouseState().catch((err) => {
        this.logger.warn('hl_clearinghouse_preflight_refresh_failed', {
          protectionId: protection.id,
          accountId: protection.accountId,
          error: err.message,
        });
        return null;
      });
      if (freshAccountState) {
        const freshWithdrawable = Number(freshAccountState.withdrawable || 0);
        const freshHasAsset = Array.isArray(freshAccountState.assetPositions)
          && freshAccountState.assetPositions.some((p) => String(p?.position?.coin || '').toUpperCase() === asset);
        this.logger.info?.('delta_neutral_withdrawable_refreshed', {
          protectionId: protection.id,
          accountId: protection.accountId,
          asset: protection.inferredAsset,
          cachedWithdrawable: withdrawable,
          freshWithdrawable,
          cacheHadAsset: hasAssetPositionInCache,
          freshHasAsset,
        });
        resolvedAccountState = freshAccountState;
        withdrawable = freshWithdrawable;
      }
    }

    // En isolated margin, la posición ya tiene `marginUsed` bloqueado. Para
    // crecer la posición sólo se necesita margen ADICIONAL cuando el nuevo
    // requerimiento supera al que ya está aparcado en el aislado. Sin este
    // ajuste, una posición sobre-colateralizada (donde el marginUsed excede
    // lo que la nueva size requeriría) disparaba `insufficient_margin` aunque
    // el incremento fuera perfectamente viable sin añadir dinero.
    // IMPORTANTE: leer `existingMarginUsd` DESPUÉS del refresh para no usar
    // datos stale cuando el stream devuelve una snapshot incompleta.
    const positionEntry = (resolvedAccountState?.assetPositions || []).find(
      (p) => String(p.position?.coin || '').toUpperCase() === asset
    );
    const existingMarginUsd = Number(positionEntry?.position?.marginUsed || 0);
    const slotRawUsd = Number(positionEntry?.position?.leverage?.rawUsd || 0);
    const newTotalSize = Math.abs(Number(actualQty || 0)) + targetIncreaseQty;
    const newTotalRequiredMarginUsd = (newTotalSize * currentPrice) / leverage;
    const extraMarginNeededUsd = Math.max(0, newTotalRequiredMarginUsd - existingMarginUsd);
    // HL exige margen del `withdrawable` para el INCREMENTO; el excedente
    // del slot isolated no se auto-usa. Por eso aquí calculamos la capacidad
    // total disponible = withdrawable + surplus extraíble del slot.
    // `_ensureIsolatedMarginBuffer` ejecuta la extracción antes del placeOrder
    // cuando hace falta. Ver `utils/isolated-margin.js` para por qué el
    // excedente se mide sobre `marginUsed` y no sobre `rawUsd`.
    const slotSurplusExtractableUsd = computeExtractableSlotSurplusUsd(positionEntry, {
      leverage,
      price: currentPrice,
    });
    const incrementMarginUsd = (targetIncreaseQty * currentPrice) / leverage;
    const availableForIncrementUsd = withdrawable + slotSurplusExtractableUsd;

    if (snapshotStatus !== 'ready') {
      return {
        ok: false,
        status: 'snapshot_invalid',
        reason: `snapshot_${snapshotStatus}`,
        executionSkippedBecause: `snapshot_${snapshotStatus}`,
        withdrawable,
        requiredMarginUsd,
        positionObserved,
        positionReadSource,
        positionMissingUnconfirmed,
      };
    }
    const marginCooldownActive = cooldownActive && cooldownReason === 'insufficient_margin';
    if (cooldownActive && !(marginCooldownActive && (targetIncreaseQty <= 0 || incrementMarginUsd <= availableForIncrementUsd))) {
      return {
        ok: false,
        status: strategyState.status || 'tracking',
        reason: 'cooldown_active',
        executionSkippedBecause: cooldownReason || 'cooldown_active',
        withdrawable,
        requiredMarginUsd,
        positionObserved,
        positionReadSource,
        positionMissingUnconfirmed,
      };
    }
    const effectiveMinOrderNotionalUsd = resolveMinOrderNotionalUsd(protection);
    // Bypass del mínimo notional cuando es un reduce-only que cierra la
    // posición por completo: Hyperliquid acepta reduceOnly sub-mínimo si
    // deja la posición en 0. Sin este bypass, residuos entre $0 y $11
    // quedan atascados indefinidamente.
    const isFullCloseReduce = Number(tracking.trackingErrorQty || 0) < 0
      && actualQty > 0
      && Math.abs(Number(tracking.trackingErrorQty || 0)) + 1e-8 >= actualQty;
    if (decision !== 'hold' && tracking.trackingErrorUsd < effectiveMinOrderNotionalUsd && !isFullCloseReduce) {
      return {
        ok: false,
        status: 'tracking',
        reason: 'below_min_order_notional',
        executionSkippedBecause: 'below_min_order_notional',
        withdrawable,
        requiredMarginUsd,
        positionObserved,
        positionReadSource,
        positionMissingUnconfirmed,
      };
    }
    // `incrementMarginUsd` (margen requerido para la NUEVA size) debe caber en
    // `withdrawable + slotSurplusExtractable`. Así el block real ocurre solo
    // cuando ni cross ni la extracción del slot pueden cubrir el incremento.
    if (targetIncreaseQty > 0 && incrementMarginUsd > availableForIncrementUsd) {
      // Se RECORTA la orden a lo que el margen permite, en vez de rechazarla
      // entera.
      //
      // El todo-o-nada es el que dejó a pp24 siete días en `actual_qty =
      // 0.00010` contra un target de 0.068 —descubierto medio $170, pico $270—
      // porque reentrar al rango exige reconstruir el hedge completo, que es la
      // orden más grande que ese pool emite. Cerrar es gratis y reabrir no: esa
      // asimetría es la que convierte un episodio en una semana.
      //
      // La compuerta además sólo existe hacia arriba (`Math.max(..., 0)` en
      // `targetIncreaseQty`): medido sobre 25 días, 56.722 bloqueos con el hedge
      // corto contra 664 con el hedge largo. Entrar al 60% y completar en el
      // tick siguiente domina a quedarse en 0.
      const affordableQty = ((availableForIncrementUsd * leverage) / currentPrice)
        * MARGIN_CLAMP_SAFETY_FACTOR;
      const affordableNotionalUsd = Math.max(0, affordableQty) * currentPrice;
      if (affordableQty > 0 && affordableNotionalUsd >= effectiveMinOrderNotionalUsd) {
        return {
          ok: true,
          status: 'tracking',
          reason: 'margin_clamped_increase',
          executionSkippedBecause: null,
          // El caller recorta el target a `actualQty + maxIncreaseQty`.
          maxIncreaseQty: affordableQty,
          clampedFromQty: targetIncreaseQty,
          affordableNotionalUsd,
          extraMarginNeededUsd,
          existingMarginUsd,
          slotRawUsd,
          slotSurplusExtractableUsd,
          incrementMarginUsd,
          withdrawable,
          requiredMarginUsd,
          positionObserved,
          positionReadSource,
          positionMissingUnconfirmed,
        };
      }
      // Aquí no cabe NADA. Es un estado distinto de "no cabe todo" y hasta
      // ahora los dos se registraban igual, así que no se podían separar.
      return {
        ok: false,
        status: 'margin_pending',
        reason: 'insufficient_margin',
        executionSkippedBecause: 'insufficient_margin',
        affordableNotionalUsd,
        extraMarginNeededUsd,
        existingMarginUsd,
        slotRawUsd,
        slotSurplusExtractableUsd,
        incrementMarginUsd,
        withdrawable,
        requiredMarginUsd,
        positionObserved,
        positionReadSource,
        positionMissingUnconfirmed,
      };
    }
    if (Number.isFinite(Number(bbo?.spreadBps)) && Number(bbo.spreadBps) > Number(protection.maxSpreadBps ?? DEFAULT_MAX_SPREAD_BPS)) {
      return {
        ok: false,
        status: 'tracking',
        reason: 'spread_too_wide',
        executionSkippedBecause: 'spread_too_wide',
        withdrawable,
        requiredMarginUsd,
        positionObserved,
        positionReadSource,
        positionMissingUnconfirmed,
      };
    }
    if (Number(bands?.estimatedCostUsd || 0) > Number(protection.maxExecutionFeeUsd ?? DEFAULT_MAX_EXECUTION_FEE_USD)) {
      return {
        ok: false,
        status: 'tracking',
        reason: 'estimated_execution_fee_too_high',
        executionSkippedBecause: 'estimated_execution_fee_too_high',
        withdrawable,
        requiredMarginUsd,
        positionObserved,
        positionReadSource,
        positionMissingUnconfirmed,
      };
    }

    return {
      ok: true,
      status: 'rebalance_pending',
      reason: 'preflight_ok',
      executionSkippedBecause: null,
      withdrawable,
      requiredMarginUsd,
      fundingRate: resolvedAssetContext?.fundingRate != null ? Number(resolvedAssetContext.fundingRate) : null,
      spreadBps: Number.isFinite(Number(bbo?.spreadBps)) ? Number(bbo.spreadBps) : null,
      estimatedExecutionCostUsd: bands.estimatedCostUsd,
      positionObserved,
      positionReadSource,
      positionMissingUnconfirmed,
    };
  }

  async evaluateAll() {
    if (this.running) return;
    this.running = true;
    // Se guarda la vuelta en curso para que `drain()` la espere.
    const loop = this._evaluateAllOnce().finally(() => {
      this.running = false;
      this.currentLoop = null;
    });
    this.currentLoop = loop;
    await loop;
  }

  async _evaluateAllOnce() {
    // Una evaluacion que termina despues de este punto puede haber persistido
    // estado (p. ej. `lastObservedBoundarySide`) que la lista leida ya no ve.
    const listedSeq = this.evalFinishSeq;
    const protections = await this.repo.listActiveDeltaNeutral();
    for (const protection of protections) {
      if (this.stopping) break;
      // Fila posiblemente vieja: tickearla re-detectaria un cruce ya atendido
      // y despacharia otra evaluacion urgente. La vuelta siguiente (2 s) trae
      // la fila fresca.
      if ((this.evalFinishedSeqById.get(protection.id) ?? 0) > listedSeq) continue;
      const tickSeq = this.evalFinishSeq;
      // El chequeo ligero sigue en serie; la evaluacion completa se despacha
      // sin esperarla para que una RPC lenta no frene al resto del bucle.
      const decision = await this._tickProtection(protection).catch((err) => {
        this.logger.warn('protected_pool_delta_neutral_tick_failed', {
          protectionId: protection.id,
          userId: protection.userId,
          error: err.message,
        });
        return null;
      });
      // Mismo chequeo que arriba, otra vez: una evaluacion de ESTA proteccion
      // pudo terminar mientras se esperaba el tick, y la fila que se tickeo ya
      // no la refleja (re-detectaria el mismo cruce de borde).
      if ((this.evalFinishedSeqById.get(protection.id) ?? 0) > listedSeq) continue;
      if (decision && !this.stopping) this._dispatchEvaluation(protection, decision, tickSeq);
    }
  }

  _dispatchEvaluation(protection, decision, tickSeq = this.evalFinishSeq) {
    const id = protection.id;
    if (this.queuedEvals.has(id)) return false;
    this.queuedEvals.add(id);
    const key = deltaNeutralEvalKey(protection);
    // El `marketContext` del tick (precio, bbo, clearinghouseState del
    // preflight de margen) solo vale si la evaluacion arranca ya y ninguna
    // otra de la misma cuenta termino mientras se tomaba (su trade lo deja
    // viejo). `KeyedLimiter` ejecuta `fn` en sincrono dentro de `run` cuando
    // hay hueco y la clave esta libre; si espero en la cola, arranca despues
    // de que `startedInline` pase a false. Sin contexto, `evaluate` lo pide de
    // nuevo con los precios y el margen actuales.
    let startedInline = true;
    const contextFresh = (this.evalFinishedSeqByKey.get(key) ?? 0) <= tickSeq;
    const task = async () => {
      if (this.stopping) return null;
      try {
        return await this.evaluateProtection(
          protection,
          startedInline && contextFresh ? decision : { forceReason: decision.forceReason },
        );
      } finally {
        // Se anota dentro de la tarea, antes de que el limitador libere la
        // clave: cualquier despacho posterior en la misma cuenta ya lo ve.
        this.evalFinishSeq += 1;
        this.evalFinishedSeqById.set(id, this.evalFinishSeq);
        this.evalFinishedSeqByKey.set(key, this.evalFinishSeq);
      }
    };
    // `run` nunca lanza en sincrono (un throw de `fn` llega como rechazo), y
    // el `catch` deja la promesa siempre resuelta: no hay rechazos sin manejar.
    this.evalLimiter.run(key, task)
      .catch((err) => {
        this.logger.warn('protected_pool_delta_neutral_tick_failed', {
          protectionId: id,
          userId: protection.userId,
          error: err?.message,
        });
      })
      .finally(() => {
        this.queuedEvals.delete(id);
      });
    startedInline = false;
    return true;
  }

  // Espera a que terminen las evaluaciones en cola o en curso, con tope: el
  // apagado no puede colgarse por una RPC que no vuelve.
  async drain(timeoutMs = 30_000) {
    let timer = null;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
      timer.unref?.();
    });
    const settle = async () => {
      // Primero la vuelta en curso (puede despachar aun si no se llamo a
      // `stop()`), luego la cola del limitador.
      if (this.currentLoop) await this.currentLoop.catch(() => {});
      await this.evalLimiter.idle();
    };
    try {
      await Promise.race([settle(), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  async bootstrapProtection(protection) {
    const current = protection?.poolSnapshot
      ? protection
      : await this.repo.getById(protection.userId, protection.id);
    if (!current || current.protectionMode !== 'delta_neutral') return current;
    if (current.status !== 'active') {
      this.logger.warn('protected_pool_delta_neutral_bootstrap_inactive', {
        protectionId: current.id,
        status: current.status,
      });
      return current;
    }
    try {
      await this.evaluateProtection(current, { forceReason: 'restart_reconcile', forceRebalance: true });
    } catch (err) {
      this.logger.error('protected_pool_delta_neutral_bootstrap_failed', {
        protectionId: current.id,
        error: err.message,
      });
    }
    return this.repo.getById(current.userId, current.id);
  }

  /**
   * Cierra el short y desactiva. Corre con el candado de la evaluacion (en
   * proceso y consultivo): una evaluacion en curso termina antes y ninguna
   * empieza hasta que la fila quede desactivada, asi que ninguna orden de la
   * evaluacion puede llegar despues del cierre. Un TWAP en curso se corta en el
   * siguiente tramo. La fila se relee con el candado: la evaluacion pudo
   * cambiarla mientras esperabamos.
   */
  async requestDeactivate(protection) {
    const protectionId = Number(protection.id);
    this.deactivationRequests.add(protectionId);
    const session = this.twapSessions.get(protection.id);
    if (session) session.cancelRequested = true;
    let requestedAt = null;
    let finished = false;
    try {
      // Antes de esperar: si el proceso muere esperando, la siguiente
      // evaluacion encuentra la peticion y desactiva. Dentro del try: si no se
      // guarda, la marca en memoria se borra y no bloquea subir el short.
      requestedAt = await this.repo.requestDeactivation(protection.userId, protection.id, Date.now());
      const result = await this._runExclusive(protection, async () => {
        const current = (await this.repo.getById(protection.userId, protection.id)) || protection;
        // Otra desactivacion termino mientras se esperaba (doble clic, el boton
        // a la vez que el cierre del LP): cerrar ahora cerraria un short que ya
        // no es de esta proteccion.
        if (current.status !== 'active') return current;
        const strategyState = normalizeStrategyState(current.strategyState);
        strategyState.status = 'deactivating';
        strategyState.deactivationRequestedAt = Date.now();
        await this.repo.updateStrategyState(current.userId, current.id, { strategyState });
        return this._continueDeactivation({
          ...current,
          strategyState,
        });
      });
      finished = true;
      return result;
    } catch (err) {
      if (err.code !== 'EVALUATION_LOCK_BUSY') {
        finished = true;
        throw err;
      }
      return this._deactivationPending(protection, requestedAt);
    } finally {
      if (finished) this.deactivationRequests.delete(protectionId);
    }
  }

  /**
   * La evaluacion en curso no solto el candado a tiempo. La peticion ya esta
   * guardada y, mientras siga en `deactivationRequests`, la evaluacion no puede
   * subir el short; se repite en cuanto acabe (y, si es de otro proceso, la
   * cumple la siguiente evaluacion al encontrarla en la fila).
   */
  _deactivationPending(protection, requestedAt) {
    const protectionId = Number(protection.id);
    this.logger.warn('delta_neutral_deactivation_pending_lock', { protectionId, userId: protection.userId });
    const running = this.evaluationLocks.get(protectionId);
    if (running) {
      Promise.resolve(running).catch(() => null)
        .then(() => this.requestDeactivate(protection))
        .catch((err) => this.logger.warn('delta_neutral_deactivation_retry_failed', { protectionId, error: err.message }));
    } else {
      this.deactivationRequests.delete(protectionId);
    }
    return {
      ...protection,
      deactivation: {
        state: 'requested',
        requestedAt: requestedAt ?? Date.now(),
        reason: 'evaluation_in_progress',
        message: 'Desactivación pedida: hay una evaluación en curso. No se abrirá más cobertura y se cerrará en cuanto termine.',
      },
    };
  }

  /**
   * Force-close del short del hedge. Útil cuando una protección quedó en
   * `inactive` (en BD) pero la posición short en Hyperliquid sigue abierta
   * — típicamente porque un flujo legacy de close-LP marcó la protección
   * como inactiva sin cerrar el hedge. Detecta el size actual on-chain y
   * llama directamente a `closePosition` + reconcilia los fills.
   *
   * Este método NO requiere que la protección esté `active`: funciona
   * sobre cualquier registro de protected_pool y la dejará deactivated.
   *
   * Salvo si está inactiva y su wallet es ahora de bots: ese short puede ser de
   * un bot. Una activa se cierra siempre, y también si no se puede leer el uso.
   */
  async forceCloseHedge(protection) {
    const protectionId = Number(protection.id);
    const active = protection.status === 'active';
    if (active) this.deactivationRequests.add(protectionId);
    let requestedAt = null;
    let finished = false;
    try {
      // Activa: como desactivar, la peticion se guarda antes de esperar (y si
      // no se guarda, la marca en memoria se borra al salir).
      requestedAt = await this.repo.requestDeactivation(protection.userId, protection.id, Date.now());
      // Releida con el candado: la evaluacion por la que se espero pudo
      // contabilizar fills que la copia de la ruta no tiene.
      const result = await this._runExclusive(protection, async () => this._forceCloseHedgeUnlocked(
        (await this.repo.getById(protection.userId, protection.id)) || protection,
      ));
      finished = true;
      return result;
    } catch (err) {
      if (err.code !== 'EVALUATION_LOCK_BUSY' || !active) {
        finished = true;
        throw err;
      }
      // Activa: cerrar y desactivar es lo mismo que pide la desactivacion.
      const pending = this._deactivationPending(protection, requestedAt);
      return { closed: false, reason: 'deactivation_requested', deactivation: pending.deactivation };
    } finally {
      if (finished && active) this.deactivationRequests.delete(protectionId);
    }
  }

  async _forceCloseHedgeUnlocked(protection) {
    const strategyState = normalizeStrategyState(protection.strategyState);
    const hl = await this.hlRegistry.getOrCreate(protection.userId, protection.accountId, { origin: 'hedge' });
    if (protection.status === 'inactive' && await walletPurpose.isConfirmedForBots(hl.address)) {
      throw new ValidationError('La protección está inactiva y su cuenta es ahora para bots: el short abierto puede ser de un bot. Ciérralo a mano desde Trading si sabes que no lo es.');
    }
    const tradingService = await this.getTradingService(protection.userId, protection.accountId, { origin: 'hedge' });
    // Una lectura fallida no es "sin posicion": responder eso diria "plano" con
    // el short quiza abierto. Se responde que no se pudo leer (la peticion de
    // desactivar de una activa sigue guardada y el lazo la reintenta).
    const position = await hl.getPosition(protection.inferredAsset).catch((err) => {
      logger.warn('forceCloseHedge_getPosition_failed', { protectionId: protection.id, asset: protection.inferredAsset, error: err.message });
      throw new ConflictError('No se pudo leer la posición en Hyperliquid, así que no se sabe si el short sigue abierto. Reintentá en un momento.', {
        code: 'POSITION_UNREADABLE',
        details: { reason: 'position_unreadable' },
      });
    });
    const actualQty = position && Number(position.szi) < 0 ? Math.abs(Number(position.szi)) : 0;

    if (actualQty <= 0) {
      this.logger.info('force_close_hedge_no_position', {
        protectionId: protection.id,
        asset: protection.inferredAsset,
      });
      return { closed: false, reason: 'no_open_position', actualQty: 0 };
    }

    // El fill del cierre no esta en la cache de 30 s: se invalida (pase lo que
    // pase con la orden) para que la reconciliacion de abajo lo cuente.
    const closeResult = await tradingService.closePosition({
      asset: protection.inferredAsset,
      size: actualQty,
    }).finally(() => this._invalidateUserFillsCache(hl));

    // Verificar que quedó realmente cerrado. Si hay residuo no dust, NO
    // marcamos la protección como inactive — dejamos que el siguiente tick
    // o una llamada posterior a forceCloseHedge lo termine.
    const verifyPrice = Number(closeResult?.closePrice || 0);
    const residualCheck = await this._verifyHedgeClosed(protection, hl, {
      expectedPrice: verifyPrice,
      originalQty: actualQty,
    });
    if (!residualCheck.closed) {
      this.logger.warn('force_close_hedge_partial_residual', {
        protectionId: protection.id,
        asset: protection.inferredAsset,
        originalQty: actualQty,
        residualQty: residualCheck.residualQty,
        residualUsd: residualCheck.residualUsd,
      });
      return {
        closed: false,
        partial: true,
        actualQty,
        residualQty: residualCheck.residualQty,
        residualUsd: residualCheck.residualUsd,
        reason: 'partial_fill',
      };
    }

    // Reconcilia fills para que los costos del cierre queden contabilizados.
    try {
      const wasNeverReconciled = !strategyState.lastReconciledFillsAt;
      const fillsSince = Number(strategyState.lastReconciledFillsAt || 0);
      const reconciled = await this._reconcileHedgeFills(protection, hl, fillsSince);
      await this.repo.updateStrategyState(protection.userId, protection.id, {
        strategyState: {
          ...strategyState,
          hedgeRealizedPnlUsd: wasNeverReconciled
            ? reconciled.realizedDelta
            : Number(strategyState.hedgeRealizedPnlUsd || 0) + reconciled.realizedDelta,
          executionFeesUsd: wasNeverReconciled
            ? reconciled.feeDelta
            : Number(strategyState.executionFeesUsd || 0) + reconciled.feeDelta,
          hedgeUnrealizedPnlUsd: 0,
          lastReconciledFillsAt: reconciled.lastFillTime,
          lastActualQty: 0,
          status: 'inactive',
          lastError: null,
        },
      });
    } catch (reconcileErr) {
      this.logger.warn('force_close_hedge_reconcile_failed', {
        protectionId: protection.id,
        error: reconcileErr.message,
      });
    }

    // Asegura que la protección quede como inactive si todavía está activa.
    if (protection.status === 'active') {
      await this.repo.deactivate(protection.userId, protection.id, {
        deactivatedAt: Date.now(),
      }).catch((err) => logger.warn('force_close_hedge_deactivate_failed', { protectionId: protection.id, error: err.message }));
    }

    this.logger.info('force_close_hedge_completed', {
      protectionId: protection.id,
      asset: protection.inferredAsset,
      closedQty: actualQty,
    });
    return { closed: true, actualQty };
  }

  async _tickProtection(protection) {
    const now = Date.now();
    const strategyState = normalizeStrategyState(protection.strategyState);
    const marketContext = await this._getHybridMarketContext(protection).catch(() => null);
    const twin = this._buildDigitalTwin(protection, marketContext);
    const currentPrice = Number(twin?.syntheticPriceCurrent ?? protection.poolSnapshot?.priceCurrent ?? protection.priceCurrent);
    const currentBoundarySide = getCurrentBoundarySide(protection, currentPrice);
    const lastBoundarySide = strategyState.lastObservedBoundarySide || 'inside';
    const crossedBoundary = currentBoundarySide && lastBoundarySide !== currentBoundarySide;
    const zoneState = this._deriveZoneState(protection, currentPrice);
    const nearBoundary = zoneState === 'edge' || zoneState === 'outside';
    const evalDue = (now - (this.lastEvalAt.get(protection.id) || 0)) >= this.fullEvalMs
      || strategyState.truthPending === true
      // Una senal forzada esperando a que venza el min-dwell no puede quedarse
      // a merced de la cadencia larga: es capital descubierto.
      || strategyState.pendingForceReason != null;
    // Una desactivacion pendiente (pedida o con el LP cerrado) va con la cadencia normal: tras un
    // reinicio entra en la primera vuelta (lastEvalAt vacio) y, si el cierre
    // falla en Hyperliquid, se reintenta cada fullEvalMs y no cada 2 s.

    // Estar en el borde solo saltea el throttle un rato.
    //
    // `nearBoundary` incluye `outside`, y fuera del rango eso es
    // permanentemente cierto: el camino urgente —pensado para un cruce
    // transitorio— se volvia permanente y el lazo pasaba de 30 s a 2 s sin
    // volver. Medido: 120 filas/hora/pool dentro de rango contra 1.760 fuera, y
    // `protection_decision_log` en 6,49 M de filas / 1,79 GB contra 592
    // rebalanceos reales.
    //
    // El diseno estaba invertido: cuando el precio se estaciona fuera, el LP no
    // cobra fees y deberia trabajar MENOS, no 15 veces mas. El cruce en si
    // (`crossedBoundary`) sigue disparando evaluacion inmediata siempre.
    if (!nearBoundary) {
      this.nearBoundarySince.delete(protection.id);
    } else if (!this.nearBoundarySince.has(protection.id)) {
      this.nearBoundarySince.set(protection.id, now);
    }
    const nearBoundaryFresh = nearBoundary
      && (now - (this.nearBoundarySince.get(protection.id) || now)) <= NEAR_BOUNDARY_URGENCY_MS;

    // Lo mismo con el precio en el borde: desactivar no depende del rango.
    const pendingDeactivation = hasPendingDeactivation(protection);
    if (!evalDue && (pendingDeactivation || (!crossedBoundary && !nearBoundaryFresh))) return null;

    this._recordHybridStat('marketTicks');
    this.lastEvalAt.set(protection.id, now);
    // Devuelve la decision: la evaluacion la despacha `evaluateAll`.
    return {
      marketContext,
      forceReason: crossedBoundary ? 'boundary_cross' : nearBoundary ? 'boundary_watch' : null,
    };
  }

  /**
   * Abre tramo con el estado de decision limpio. Espera a la evaluacion en
   * curso (que podria reescribir el estado viejo despues) y nunca opera: la
   * siguiente evaluacion encuentra `pendingForceReason`.
   */
  async resetForNewSegment(protection) {
    const protectionId = Number(protection?.id);
    if (!Number.isInteger(protectionId) || protectionId <= 0) return;
    // El reset ocupa el candado en proceso: una evaluacion en curso termina
    // antes, los ticks normales reusan esta promesa y un forzado se encola
    // detras, asi que ninguno lee la fila vieja ni la reescribe despues.
    await this._holdInProcessEvaluationLock(protectionId, async () => {
      const fresh = (await this.repo.getById(protection.userId, protectionId)) || protection;
      // Columnas coherentes con el estado reiniciado (que borra el motivo, el
      // cooldown y nextEligibleAttemptAt): el repo anula cooldown_reason y
      // last_decision_reason, y next_eligible_attempt_at se pide explicito.
      await this.repo.updateStrategyState(fresh.userId ?? protection.userId, protectionId, {
        strategyState: resetDecisionStateForNewSegment(fresh.strategyState),
        cooldownReason: null,
        lastDecisionReason: null,
        clearNextEligibleAttemptAt: true,
      });

      const prefix = `${protectionId}:`;
      for (const [key, entry] of this.shadowStates.entries()) {
        if (key.startsWith(prefix)) this.shadowStates.set(key, { ...(entry || {}), shadowPolicyState: {} });
      }
    });
  }

  /**
   * Ocupa el candado en proceso de la evaluacion mientras corre `fn`: espera a
   * la evaluacion en curso, los ticks normales reusan esta promesa y un
   * forzado se encola detras.
   */
  async _holdInProcessEvaluationLock(protectionId, fn, { waitMs = Infinity } = {}) {
    const deadline = Date.now() + waitMs;
    let lock;
    while ((lock = this.evaluationLocks.get(protectionId))) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw evaluationLockBusyError();
      let timer;
      const timedOut = Number.isFinite(remaining)
        ? new Promise((resolve) => { timer = setTimeout(resolve, remaining); timer.unref?.(); })
        : null;
      await (timedOut ? Promise.race([Promise.resolve(lock).catch(() => null), timedOut]) : Promise.resolve(lock).catch(() => null));
      clearTimeout(timer);
    }
    let release;
    const mine = new Promise((resolve) => { release = resolve; });
    this.evaluationLocks.set(protectionId, mine);
    try {
      return await fn();
    } finally {
      if (this.evaluationLocks.get(protectionId) === mine) this.evaluationLocks.delete(protectionId);
      release();
    }
  }

  /**
   * Corre `fn` como unico escritor de la posicion de la proteccion: con el
   * candado en proceso y el consultivo de la evaluacion, esperando a que se
   * suelten, como mucho `deactivationLockWaitMs` entre los dos. Pasado el
   * plazo falla sin tocar nada (EVALUATION_LOCK_BUSY).
   */
  async _runExclusive(protection, fn) {
    const deadline = Date.now() + this.deactivationLockWaitMs;
    return this._holdInProcessEvaluationLock(Number(protection.id), () => (
      this._withProtectionEvaluationLock(protection, {}, fn, { waitMs: Math.max(deadline - Date.now(), 1) })
    ), { waitMs: this.deactivationLockWaitMs });
  }

  async evaluateProtection(protection, options = {}) {
    const protectionId = Number(protection?.id);
    if (!Number.isInteger(protectionId) || protectionId <= 0) return null;
    const existing = this.evaluationLocks.get(protectionId);
    if (existing) {
      // Un forzado no se puede absorber en la evaluacion en curso: esa empezo
      // sin pedirlo y, tras un modify-range, con la foto del LP anterior. Se
      // encola detras para que corra sobre la fila ya migrada.
      if (!options.forceRebalance) return existing;
      return existing.catch(() => null).then(() => this.evaluateProtection(protection, options));
    }

    const evaluation = this._withProtectionEvaluationLock(protection, options)
      .finally(() => this.evaluationLocks.delete(protectionId));
    this.evaluationLocks.set(protectionId, evaluation);
    return evaluation;
  }

  async _withProtectionEvaluationLock(
    protection,
    options,
    run = () => this._evaluateProtectionUnlocked(protection, options),
    { waitMs = 0 } = {},
  ) {
    const pool = this._db?.pool;
    if (!this.useDistributedLocks || !pool || typeof pool.connect !== 'function') {
      return run();
    }

    const client = await pool.connect();
    let acquired = false;
    // Un unlock que falla deja el candado en la sesion: esa conexion no puede
    // volver al pool (otro la reusaria con el candado puesto); se destruye.
    let unlockFailed = false;
    try {
      const deadline = Date.now() + waitMs;
      for (;;) {
        const { rows } = await client.query(
          'SELECT pg_try_advisory_lock($1::integer, $2::integer) AS acquired',
          [DELTA_NEUTRAL_LOCK_NAMESPACE, Number(protection.id)]
        );
        acquired = rows[0]?.acquired === true;
        if (acquired || Date.now() >= deadline) break;
        await new Promise((resolve) => setTimeout(resolve, this.evaluationLockPollMs));
      }
      if (!acquired && waitMs > 0) {
        throw evaluationLockBusyError();
      }
      if (!acquired) {
        this.logger.info?.('delta_neutral_evaluation_lock_busy', {
          protectionId: protection.id,
          userId: protection.userId,
        });
        // El forzado es one-shot: si el lock lo descarta, el tick que si
        // evalua lo recoge de `pendingForceReason`.
        if (options?.forceRebalance) {
          await this._persistBusyLockForce(protection, options).catch((err) => this.logger.warn?.(
            'delta_neutral_busy_lock_force_persist_failed',
            { protectionId: protection.id, error: err.message },
          ));
        }
        return null;
      }
      return await run();
    } finally {
      if (acquired) {
        await client.query(
          'SELECT pg_advisory_unlock($1::integer, $2::integer)',
          [DELTA_NEUTRAL_LOCK_NAMESPACE, Number(protection.id)]
        ).catch((err) => {
          unlockFailed = true;
          this.logger.error('delta_neutral_evaluation_unlock_failed', {
            protectionId: protection.id,
            error: err.message,
          });
        });
      }
      client.release(unlockFailed);
    }
  }

  async _persistBusyLockForce(protection, options) {
    // Solo `pendingForceReason`, con merge atomico en SQL: leer y reescribir el
    // estado entero pisaria lo que el titular del lock escriba entre medias.
    // Residual: un titular a mitad de tick aun puede sobrescribir la senal con
    // su propio nextState (solo posible entre procesos).
    await this.repo.setPendingForceReason(
      protection.userId,
      protection.id,
      options.forceReason || 'forced',
    );
  }

  async _continueDeactivation(protection, context = {}) {
    const strategyState = normalizeStrategyState(protection.strategyState);
    const tradingService = context.tradingService || await this.getTradingService(protection.userId, protection.accountId, { origin: 'hedge' });
    const hl = context.hl || await this.hlRegistry.getOrCreate(protection.userId, protection.accountId, { origin: 'hedge' });

    // Lectura de posición robusta: si el contexto ya la trae (desde el tick
    // principal) la usamos; si no (p. ej. desde requestDeactivate) pasamos por
    // _observeHedgePosition, que reintenta y aplica fallback a lastActualQty
    // ante fallos de red. Evita el bug de "HL.getPosition falla → actualQty=0
    // → desactivamos sin cerrar el short".
    let actualQty;
    if (context.actualQty != null) {
      actualQty = context.actualQty;
    } else {
      const observation = await this._observeHedgePosition({
        protection,
        hl,
        strategyState,
        forceReason: 'deactivation',
      }).catch((err) => {
        logger.warn('observeHedgePosition failed in deactivation', { poolId: protection.id, asset: protection.inferredAsset, error: err.message });
        // Sin observacion la posicion es desconocida, no "cerrada".
        return {
          positionUnknown: true,
          positionMissingUnconfirmed: true,
          positionMissingSince: strategyState.positionMissingSince ?? null,
          positionMissingConsecutiveCount: Number(strategyState.positionMissingConsecutiveCount || 0),
          lastPositionReadAt: strategyState.lastPositionReadAt ?? null,
          lastPositionReadSource: 'position_read_failed',
          readError: err.message,
          fallbackActualQty: Number(strategyState.lastActualQty || 0),
        };
      });
      if (observation?.positionMissingUnconfirmed) {
        // Lectura no confirmada o imposible: no desactivamos; reintentamos en el
        // siguiente tick. Se guarda el contador de lecturas sin posicion: sin el,
        // cada reintento volvia a ser la "primera" lectura y la desactivacion no
        // confirmaba nunca. Un fallo de lectura no lo hace avanzar.
        const nextState = {
          ...strategyState,
          status: 'deactivation_pending',
          positionMissingSince: observation.positionMissingSince,
          positionMissingConsecutiveCount: observation.positionMissingConsecutiveCount,
          lastPositionReadAt: observation.lastPositionReadAt,
          lastPositionReadSource: observation.lastPositionReadSource,
          lastError: observation.positionUnknown
            ? 'No se pudo leer la posición en Hyperliquid; no se desactiva hasta poder comprobar que el short está cerrado.'
            : 'Lectura de posición no confirmada; se reintenta cierre antes de desactivar.',
          ...this._positionUnreadableNotice(protection, strategyState, observation, { context: 'deactivation' }),
        };
        await this.repo.updateStrategyState(protection.userId, protection.id, { strategyState: nextState });
        return nextState;
      }
      actualQty = Number(observation?.effectiveActualQty || 0);
    }

    if (actualQty <= 0) {
      // Reconciliar fills pendientes incluso si la posición ya está cerrada:
      // el cierre pudo haber ocurrido en un tick anterior o manualmente y los
      // fills (closedPnl, fees) podrían no haberse capturado todavía.
      try {
        const wasNeverReconciled = !strategyState.lastReconciledFillsAt;
        const fillsSince = Number(strategyState.lastReconciledFillsAt || protection.createdAt || 0);
        const reconciled = await this._reconcileHedgeFills(protection, hl, fillsSince);
        if (reconciled.fillsCount > 0 || reconciled.realizedDelta !== 0) {
          Object.assign(strategyState, {
            hedgeRealizedPnlUsd: wasNeverReconciled
              ? reconciled.realizedDelta
              : Number(strategyState.hedgeRealizedPnlUsd || 0) + reconciled.realizedDelta,
            executionFeesUsd: wasNeverReconciled
              ? reconciled.feeDelta
              : Number(strategyState.executionFeesUsd || 0) + reconciled.feeDelta,
            hedgeUnrealizedPnlUsd: 0,
            lastReconciledFillsAt: reconciled.lastFillTime,
          });
        }
      } catch (reconcileErr) {
        this.logger.warn('hedge_fills_reconcile_on_deactivation_no_position', {
          protectionId: protection.id, error: reconcileErr.message,
        });
      }

      const deactivatedAt = Date.now();
      const finalRangeMetrics = await timeInRangeService.computeIncrementalRangeMetrics(protection, {
        endAt: deactivatedAt,
        rangeFrozenAt: deactivatedAt,
      });
      // Commit atómico de desactivación: sin hedge activo en HL (nada on-chain
      // que revertir), pero deactivate + strategyState deben ir juntos para
      // que un siguiente tick no intente re-abrir por lectura parcial.
      await this._withTransaction(async (client) => {
        await this.repo.deactivate(protection.userId, protection.id, {
          deactivatedAt,
          ...(finalRangeMetrics ? {
            ...finalRangeMetrics,
            poolSnapshot: timeInRangeService.applyRangeMetricsToSnapshot(protection.poolSnapshot || {}, finalRangeMetrics),
          } : {}),
        }, client);
        await this.repo.updateStrategyState(protection.userId, protection.id, {
          strategyState: {
            ...strategyState,
            status: 'deactivating',
            lastActualQty: 0,
          },
        }, client);
      }).catch((err) => logger.warn('deactivate_tx_failed', { poolId: protection.id, error: err.message }));
      return this.repo.getById(protection.userId, protection.id);
    }

    try {
      // Como tras un rebalanceo: el fill del cierre no esta en la cache de 30 s.
      const closeResult = await tradingService.closePosition({
        asset: protection.inferredAsset,
        size: actualQty,
      }).finally(() => this._invalidateUserFillsCache(hl));
      // Reconciliar el realized PnL del cierre antes de marcar como
      // desactivado: los $ perdidos en el close van al accounting del
      // orquestador en el siguiente tick.
      try {
        const wasNeverReconciledClose = !strategyState.lastReconciledFillsAt;
        const fillsSince = Number(strategyState.lastReconciledFillsAt || 0);
        const reconciled = await this._reconcileHedgeFills(protection, hl, fillsSince);
        if (reconciled.fillsCount > 0 || reconciled.lastFillTime > fillsSince) {
          await this.repo.updateStrategyState(protection.userId, protection.id, {
            strategyState: {
              ...strategyState,
              hedgeRealizedPnlUsd: wasNeverReconciledClose
                ? reconciled.realizedDelta
                : Number(strategyState.hedgeRealizedPnlUsd || 0) + reconciled.realizedDelta,
              executionFeesUsd: wasNeverReconciledClose
                ? reconciled.feeDelta
                : Number(strategyState.executionFeesUsd || 0) + reconciled.feeDelta,
              hedgeUnrealizedPnlUsd: 0,
              lastReconciledFillsAt: reconciled.lastFillTime,
              lastActualQty: 0,
            },
          });
        }
      } catch (reconcileErr) {
        this.logger.warn('hedge_fills_reconcile_on_deactivation_failed', {
          protectionId: protection.id,
          error: reconcileErr.message,
        });
      }

      // Verificar que la posición realmente quedó cerrada. Los fills
      // parciales de IOC pueden dejar un residuo silencioso — sin este
      // check el short quedaba huérfano tras repo.deactivate().
      const verifyPrice = Number(closeResult?.closePrice || context.currentPrice || 0);
      const residualCheck = await this._verifyHedgeClosed(protection, hl, {
        expectedPrice: verifyPrice,
        originalQty: actualQty,
      });
      if (!residualCheck.closed) {
        const nextState = {
          ...strategyState,
          status: 'deactivation_pending',
          lastActualQty: residualCheck.residualQty,
          lastError: `Cierre parcial: residuo ${residualCheck.residualQty.toFixed(8)} (${residualCheck.residualUsd.toFixed(2)} USD). Reintentando.`,
        };
        await this.repo.updateStrategyState(protection.userId, protection.id, { strategyState: nextState });
        this.logger.warn('deactivation_close_partial_residual', {
          protectionId: protection.id,
          asset: protection.inferredAsset,
          originalQty: actualQty,
          residualQty: residualCheck.residualQty,
          residualUsd: residualCheck.residualUsd,
          closedSize: closeResult?.closedSize,
          requestedSize: closeResult?.requestedSize,
        });
        return nextState;
      }

      const deactivatedAt = Date.now();
      const finalRangeMetrics = await timeInRangeService.computeIncrementalRangeMetrics(protection, {
        endAt: deactivatedAt,
        rangeFrozenAt: deactivatedAt,
      });
      await this.repo.deactivate(protection.userId, protection.id, {
        deactivatedAt,
        ...(finalRangeMetrics ? {
          ...finalRangeMetrics,
          poolSnapshot: timeInRangeService.applyRangeMetricsToSnapshot(protection.poolSnapshot || {}, finalRangeMetrics),
        } : {}),
      });
      return this.repo.getById(protection.userId, protection.id);
    } catch (err) {
      const nextState = {
        ...strategyState,
        status: 'deactivation_pending',
        lastError: err.message,
      };
      await this.repo.updateStrategyState(protection.userId, protection.id, {
        strategyState: nextState,
      });
      return nextState;
    }
  }

  /**
   * Verifica que el hedge haya quedado cerrado tras una llamada a closePosition.
   * Tolera dust (residuos por debajo de max($1, 1% del tamaño original)).
   * Devuelve { closed, residualQty, residualUsd }.
   */
  async _verifyHedgeClosed(protection, hl, { expectedPrice = 0, originalQty = 0 } = {}) {
    const rawPosition = await hl.getPosition(protection.inferredAsset).catch((err) => {
      logger.warn('verifyHedgeClosed_getPosition_failed', { poolId: protection.id, asset: protection.inferredAsset, error: err.message });
      return undefined; // undefined = read failed, conservador
    });
    if (rawPosition === undefined) {
      // Lectura falló: NO asumir cerrado. Mejor reintentar en el siguiente tick.
      return { closed: false, residualQty: originalQty, residualUsd: originalQty * expectedPrice, readFailed: true };
    }
    const residualQty = rawPosition && Number(rawPosition.szi) < 0
      ? Math.abs(Number(rawPosition.szi))
      : 0;
    const price = Number.isFinite(expectedPrice) && expectedPrice > 0
      ? expectedPrice
      : Number(rawPosition?.entryPx) || 0;
    const residualUsd = residualQty * price;
    const originalUsd = originalQty * price;
    const dustThresholdUsd = Math.max(DEACTIVATION_RESIDUAL_DUST_USD, originalUsd * DEACTIVATION_RESIDUAL_PCT);
    const closed = residualQty <= 0 || residualUsd <= dustThresholdUsd;
    return { closed, residualQty, residualUsd };
  }

  _estimateRealizedPnl(positionBefore, executionSummary, driftQty) {
    const entryPrice = Number(positionBefore?.entryPx);
    const fillPrice = Number(executionSummary?.fillPrice);
    const executedQty = Number(executionSummary?.executedQty);
    if (!Number.isFinite(entryPrice) || !Number.isFinite(fillPrice) || !Number.isFinite(executedQty) || executedQty <= 0) {
      return 0;
    }
    if (driftQty >= 0) return 0;
    return (entryPrice - fillPrice) * executedQty;
  }

  async _getVolatilityStats(hl, asset) {
    const cacheKey = String(asset || '').toUpperCase();
    const cached = this.rvCache.get(cacheKey);
    if (cached && (Date.now() - cached.updatedAt) < 5 * 60_000) {
      return cached.value;
    }

    const endTime = Date.now();
    const startTime = endTime - (24 * 60 * 60 * 1000);
    const candles = await hl.getCandleSnapshot({
      asset,
      interval: '1h',
      startTime,
      endTime,
    }).catch(() => []);
    const value = computeVolatilityStats(Array.isArray(candles) ? candles : []);
    this.rvCache.set(cacheKey, { value, updatedAt: Date.now() });
    return value;
  }

  async _fetchSpot(protection) {
    const snapshot = protection.poolSnapshot || {};
    const token0Decimals = Number(snapshot.token0?.decimals ?? 18);
    const token1Decimals = Number(snapshot.token1?.decimals ?? 18);
    if (!snapshot.poolAddress && !snapshot.poolId) return null;
    return this.uniswapService.getPoolSpotData({
      network: protection.network,
      version: protection.version,
      poolAddress: snapshot.poolAddress || protection.poolAddress,
      poolId: snapshot.poolId || protection.positionIdentifier,
      token0Decimals,
      token1Decimals,
    }).catch((err) => {
      this.logger.warn('protected_pool_delta_neutral_spot_failed', {
        protectionId: protection.id,
        error: err.message,
      });
      return null;
    });
  }
}

// Bloques de comportamiento extraídos a `protected-pool-delta-neutral/`. Se
// componen sobre el prototipo para que sigan siendo métodos de la clase: el
// corte es puramente de fichero, no cambia quién es `this` ni la API.
Object.assign(ProtectedPoolDeltaNeutralService.prototype, pricingMethods, evaluateMethods, executionMethods, marginMethods);

module.exports = new ProtectedPoolDeltaNeutralService();
module.exports.ProtectedPoolDeltaNeutralService = ProtectedPoolDeltaNeutralService;
module.exports.deltaNeutralEvalKey = deltaNeutralEvalKey;
module.exports.DEFAULT_BAND_MODE = DEFAULT_BAND_MODE;
module.exports.DEFAULT_BASE_REBALANCE_PRICE_MOVE_PCT = DEFAULT_BASE_REBALANCE_PRICE_MOVE_PCT;
module.exports.DEFAULT_REBALANCE_INTERVAL_SEC = DEFAULT_REBALANCE_INTERVAL_SEC;
module.exports.DEFAULT_TARGET_HEDGE_RATIO = DEFAULT_TARGET_HEDGE_RATIO;
module.exports.DEFAULT_MIN_REBALANCE_NOTIONAL_PCT = DEFAULT_MIN_REBALANCE_NOTIONAL_PCT;
module.exports.resolveMinRebalanceNotionalUsd = resolveMinRebalanceNotionalUsd;
module.exports.DEFAULT_MAX_SLIPPAGE_BPS = DEFAULT_MAX_SLIPPAGE_BPS;
module.exports.DEFAULT_TWAP_MIN_NOTIONAL_USD = DEFAULT_TWAP_MIN_NOTIONAL_USD;
module.exports.DEFAULT_MAX_AUTO_TOPUPS_PER_24H = DEFAULT_MAX_AUTO_TOPUPS_PER_24H;
module.exports.DEFAULT_EXECUTION_MODE = DEFAULT_EXECUTION_MODE;
module.exports.buildInitialStrategyState = buildInitialStrategyState;
module.exports.computeVolatilityStats = computeVolatilityStats;
module.exports.deriveBandSettings = deriveBandSettings;
module.exports.normalizeStrategyState = normalizeStrategyState;

/**
 * Evaluacion de una proteccion: contexto de mercado, metricas delta-neutral,
 * gates de riesgo, decision de rebalanceo y gemelo en sombra.
 *
 * Es el corazon del motor y por si solo pesaba un tercio del servicio. Se
 * compone sobre el prototipo (ver margin.js): el cuerpo viaja literal, asi que
 * el corte no cambia comportamiento ni quien es `this`.
 */
const {
  DEFAULT_EXECUTION_MODE,
  DEFAULT_MAX_AUTO_TOPUPS_PER_24H,
  DEFAULT_MAX_EXECUTION_FEE_USD,
  DEFAULT_MAX_SPREAD_BPS,
  DEFAULT_TARGET_HEDGE_RATIO,
  MARGIN_COOLDOWN_MS,
  buildCooldown,
  computeLiquidationDistancePct,
  deriveBandSettings,
  estimateExecutionCostUsd,
  getCurrentBoundarySide,
  isIsolatedPosition,
  normalizeEvaluationStatus,
  normalizeStrategyState,
  resolveMinOrderNotionalUsd,
  resolveCenterDeadZone,
  resolveMinRebalanceNotionalUsd,
  resolveNakedExposure,
  resolveNakedNotionalBreach,
  resolveNakedNotionalCapUsd,
  resolveExposureMeasureUsd,
  resolveCapTrimTarget,
  resolveRebalanceDecision,
  resolveUrgentMinRebalanceNotionalUsd,
  safeJsonClone,
  hasPendingDeactivation,
} = require('../protected-pool-delta-neutral.helpers');
const {
  NET_PROFIT_V1,
  NET_PROFIT_V2,
  decideNetProfitV1,
} = require('../net-profit-policy.service');
const { RANGE_EXIT_V1, decideRangeExitV1 } = require('../range-exit-policy.service');
const { accumulateFundingUsd } = require('../../utils/hl-funding');
const {
  TERMINAL_RANGE_V1,
  buildLpValuation,
  computeBalancedShortQty,
  evaluateTerminalRange,
  resolveTerminalConfig,
} = require('./terminal-range');

// A partir de que fraccion del cap una divergencia "por diseno" vuelve a
// merecer aviso. 0.75 deja callado el regimen normal de `range_exit_v1` y
// devuelve la voz en el tramo donde la intervencion es plausible.
const NAKED_ALERT_CAP_PROXIMITY = 0.75;
const {
  NEAR_ZERO_TARGET_QTY,
  ORPHAN_TARGET_QTY,
  decideLegacyZones,
  isCenterDeadZoneBlocking,
} = require('../legacy-zones-policy.service');
const {
  SHADOW_SNAPSHOT_THROTTLE_MS,
  resolveLivePolicy,
  runShadowPolicies,
  buildShadowSnapshots,
} = require('./shadow-policies');

// Recordatorio de un snapshot invalido que persiste (LP cerrado o vacio).
const SNAPSHOT_INVALID_REMINDER_MS = 24 * 60 * 60_000;

// Una senal forzada (p. ej. cambio de rango del LP) es one-shot: si la
// evaluacion sale temprano sin ejecutarla hay que dejarla pendiente, o se pierde.
function persistPendingForce(state, { forceReason = null, forceRebalance = false } = {}) {
  if (!forceRebalance) return state;
  return { ...state, pendingForceReason: forceReason || state.pendingForceReason || 'forced' };
}

const evaluateMethods = {
  async _evaluateProtectionUnlocked(protection, options = {}) {
    const { marketContext = null } = options;
    let { forceReason = null, forceRebalance = false } = options;
    const current = await this.repo.getById(protection.userId, protection.id);
    if (!current || current.status !== 'active' || current.protectionMode !== 'delta_neutral') {
      return null;
    }

    const strategyState = normalizeStrategyState(current.strategyState);

    // Rehidrata una senal forzada que el min-dwell bloqueo en un tick anterior.
    // Quien las emite —el orquestador tras un cambio de liquidez— lo hace una
    // sola vez y sin reintento, asi que sin esto la cobertura se queda colgada
    // hasta que venza el temporizador (hasta 12 h) o el precio salga de banda.
    if (!forceRebalance && strategyState.pendingForceReason) {
      forceReason = forceReason || strategyState.pendingForceReason;
      forceRebalance = true;
    }
    // Una desactivacion en curso no necesita la foto del LP (solo cerrar el
    // short): si el LP ya no existe, el snapshot invalido devolvia antes de
    // llegar a _continueDeactivation y la proteccion no se cerraba nunca.
    // `deactivationRequestedAt` se guarda antes de esperar al candado: sobrevive
    // a un reinicio y a que una evaluacion reescriba el estado.
    // El LP cerrado tambien cuenta como peticion (si su escritura se perdio).
    if (hasPendingDeactivation(current)
      || strategyState.status === 'deactivating' || strategyState.status === 'deactivation_pending') {
      return this._continueDeactivation({ ...current, strategyState });
    }

    let activeProtection = current;
    if ((current.snapshotStatus && current.snapshotStatus !== 'ready') || !current.poolSnapshot) {
      const refreshed = await this._refreshProtectionTruth(current, {
        strategyState,
        reason: 'bootstrap_missing_snapshot',
        urgent: true,
        useFullScan: true,
      }).catch(() => null);
      activeProtection = refreshed?.protection || current;
      // Migrada a un tokenId nuevo sin su foto: lo que hay en la fila es el LP
      // viejo y valida como `ready`. Operar con eso dimensiona el hedge contra
      // una posicion que ya no existe, asi que se espera a la relectura.
      if (current.snapshotStatus === 'refresh_pending' && !refreshed?.refreshed) {
        if (forceRebalance) {
          await this.repo.updateStrategyState(current.userId, current.id, {
            strategyState: persistPendingForce(strategyState, { forceReason, forceRebalance }),
            // El repo sobreescribe estas dos columnas con NULL si no se pasan.
            cooldownReason: current.cooldownReason,
            lastDecisionReason: current.lastDecisionReason,
          });
        }
        await this._persistDecision(current, {
          decision: 'refresh_snapshot',
          reason: 'snapshot_refresh_pending',
          strategyStatus: strategyState.status,
          spotSource: 'snapshot',
          snapshotStatus: current.snapshotStatus,
          executionSkippedBecause: 'snapshot_refresh_pending',
          finalStrategyStatus: strategyState.status,
          riskGateTriggered: false,
          createdAt: Date.now(),
        });
        return null;
      }
    }

    let snapshotMeta = this._normalizeSnapshot(activeProtection, activeProtection.poolSnapshot);
    if (!snapshotMeta.validation.valid) {
      const lastError = `Snapshot invalido: ${snapshotMeta.validation.reasons.join(', ')}`;
      // Aviso persistente y sin spam: un LP cerrado/vacio queda en este estado
      // en cada ciclo. Solo se avisa al entrar al estado (o si cambia el motivo)
      // y despues como recordatorio diario; el throttle en memoria (15 min) no
      // basta porque cada ciclo llega despues de que venza.
      const nowMs = Date.now();
      const lastNotifiedAt = Number(strategyState.snapshotInvalidNotifiedAt || 0);
      const shouldNotify = strategyState.status !== 'snapshot_invalid'
        || strategyState.lastError !== lastError
        || (nowMs - lastNotifiedAt) >= SNAPSHOT_INVALID_REMINDER_MS;
      const invalidState = {
        ...strategyState,
        status: 'snapshot_invalid',
        lastError,
        lastDecision: 'refresh_snapshot',
        lastDecisionReason: 'snapshot_invalid',
        snapshotInvalidNotifiedAt: shouldNotify ? nowMs : lastNotifiedAt,
      };
      await this.repo.updateStrategyState(current.userId, current.id, {
        strategyState: persistPendingForce(invalidState, { forceReason, forceRebalance }),
        snapshotStatus: snapshotMeta.validation.status,
        snapshotFreshAt: snapshotMeta.snapshotFreshAt,
        snapshotHash: snapshotMeta.snapshotHash,
        lastDecision: invalidState.lastDecision,
        lastDecisionReason: invalidState.lastDecisionReason,
      });
      await this._persistDecision(current, {
        decision: 'refresh_snapshot',
        reason: 'snapshot_invalid',
        strategyStatus: invalidState.status,
        spotSource: 'snapshot',
        snapshotStatus: snapshotMeta.validation.status,
        executionSkippedBecause: invalidState.lastError,
        finalStrategyStatus: invalidState.status,
        riskGateTriggered: false,
        createdAt: Date.now(),
      });
      if (shouldNotify) {
        this._notifyBlock(current, {
          blockType: 'snapshot_invalid',
          reason: invalidState.lastError,
          detail: snapshotMeta.validation.reasons.join(', '),
        }).catch(() => {});
      }
      return null;
    }

    const hl = await this.hlRegistry.getOrCreate(activeProtection.userId, activeProtection.accountId, { origin: 'hedge' });
    const tradingService = await this.getTradingService(activeProtection.userId, activeProtection.accountId, { origin: 'hedge' });
    let liveMarket = marketContext || await this._getHybridMarketContext(activeProtection).catch(() => null);
    if (!liveMarket?.clearinghouseState) {
      const fallbackAccountState = await hl.getClearinghouseState().catch((err) => {
        this.logger.warn('hl_clearinghouse_live_market_fallback_failed', {
          protectionId: activeProtection.id,
          accountId: activeProtection.accountId,
          error: err.message,
        });
        return null;
      });
      if (fallbackAccountState) {
        liveMarket = {
          ...(liveMarket || {}),
          clearinghouseState: fallbackAccountState,
        };
      }
    }
    const requireHyperliquidPrice = (activeProtection.policyVersion || strategyState.policyVersion) === TERMINAL_RANGE_V1
      && (activeProtection.strategyState?.executionIntent || strategyState.executionIntent) === 'live';
    let {
      currentPrice,
      twin,
      spotSource,
      spotFailureReason,
    } = await this._resolvePricingContext(activeProtection, snapshotMeta, liveMarket, { requireHyperliquidPrice });
    let truthAgeMs = Math.max(
      Date.now() - Number(strategyState.lastTruthAt || snapshotMeta.snapshotFreshAt || activeProtection.snapshotFreshAt || 0),
      0,
    );
    let basisSpreadBps = this._computeBasisSpreadBps(
      currentPrice,
      Number(strategyState.lastTruthPrice || activeProtection.poolSnapshot?.priceCurrent || activeProtection.priceCurrent),
    );
    let zoneState = twin?.zoneState || this._deriveZoneState(activeProtection, currentPrice);
    let modelConfidence = this._resolveModelConfidence({
      truthAgeMs,
      basisSpreadBps,
      zoneState,
      truthPending: strategyState.truthPending,
    });
    const refreshPolicy = this._shouldRefreshTruth({
      protection: activeProtection,
      strategyState,
      forceReason,
      zoneState,
      truthAgeMs,
      basisSpreadBps,
      modelConfidence,
    });
    if (refreshPolicy.refresh) {
      const refreshed = await this._refreshProtectionTruth(activeProtection, {
        strategyState,
        reason: refreshPolicy.reason,
        urgent: refreshPolicy.urgent,
        useFullScan: refreshPolicy.useFullScan,
      }).catch(() => null);
      if (refreshed?.protection) {
        activeProtection = refreshed.protection;
        snapshotMeta = this._normalizeSnapshot(activeProtection, activeProtection.poolSnapshot);
        liveMarket = await this._getHybridMarketContext(activeProtection).catch(() => liveMarket);
        if (!liveMarket?.clearinghouseState) {
          const fallbackAccountState = await hl.getClearinghouseState().catch((err) => {
            this.logger.warn('hl_clearinghouse_post_truth_refresh_failed', {
              protectionId: activeProtection.id,
              accountId: activeProtection.accountId,
              error: err.message,
            });
            return null;
          });
          if (fallbackAccountState) {
            liveMarket = {
              ...(liveMarket || {}),
              clearinghouseState: fallbackAccountState,
            };
          }
        }
        ({
          currentPrice,
          twin,
          spotSource,
          spotFailureReason,
        } = await this._resolvePricingContext(activeProtection, snapshotMeta, liveMarket, { requireHyperliquidPrice }));
        truthAgeMs = Math.max(
          Date.now() - Number(activeProtection.strategyState?.lastTruthAt || snapshotMeta.snapshotFreshAt || 0),
          0,
        );
        basisSpreadBps = this._computeBasisSpreadBps(
          currentPrice,
          Number(activeProtection.strategyState?.lastTruthPrice || activeProtection.poolSnapshot?.priceCurrent || activeProtection.priceCurrent),
        );
        zoneState = twin?.zoneState || this._deriveZoneState(activeProtection, currentPrice);
        modelConfidence = this._resolveModelConfidence({
          truthAgeMs,
          basisSpreadBps,
          zoneState,
          truthPending: normalizeStrategyState(activeProtection.strategyState).truthPending,
        });
      }
    }

    if (!Number.isFinite(currentPrice) || currentPrice <= 0 || !twin?.eligible) {
      const priceError = spotFailureReason || 'No se pudo obtener el precio actual del pool.';
      const cooldown = buildCooldown(priceError, strategyState);
      const staleState = {
        ...strategyState,
        status: cooldown.status,
        lastError: priceError,
        lastDecision: 'refresh_snapshot',
        lastDecisionReason: 'spot_stale',
        nextEligibleAttemptAt: cooldown.nextEligibleAttemptAt,
        cooldownReason: cooldown.cooldownReason,
        lastSpotFailureAt: Date.now(),
        lastSpotFailureReason: priceError,
      };
      await this.repo.updateStrategyState(activeProtection.userId, activeProtection.id, {
        strategyState: persistPendingForce(staleState, { forceReason, forceRebalance }),
        snapshotStatus: snapshotMeta.validation.status,
        snapshotFreshAt: snapshotMeta.snapshotFreshAt,
        snapshotHash: snapshotMeta.snapshotHash,
        nextEligibleAttemptAt: cooldown.nextEligibleAttemptAt,
        cooldownReason: cooldown.cooldownReason,
        lastDecision: staleState.lastDecision,
        lastDecisionReason: staleState.lastDecisionReason,
      });
      await this._persistDecision(activeProtection, {
        decision: 'refresh_snapshot',
        reason: 'spot_stale',
        strategyStatus: staleState.status,
        spotSource,
        snapshotStatus: snapshotMeta.validation.status,
        executionSkippedBecause: staleState.lastError,
        finalStrategyStatus: staleState.status,
        riskGateTriggered: false,
        createdAt: Date.now(),
      });
      return null;
    }

    const snapshot = {
      ...(safeJsonClone(activeProtection.poolSnapshot) || {}),
      ...snapshotMeta.normalizedSnapshot,
      priceCurrent: currentPrice,
      inRange: twin.syntheticInRange === true,
    };
    const metrics = twin;
    if (!metrics.eligible) {
      const degradedState = {
        ...strategyState,
        status: 'degraded_partial',
        lastError: metrics.reason,
        lastDecision: 'hold',
        lastDecisionReason: 'metrics_ineligible',
      };
      await this.repo.updateStrategyState(activeProtection.userId, activeProtection.id, {
        strategyState: persistPendingForce(degradedState, { forceReason, forceRebalance }),
        priceCurrent: currentPrice,
        snapshotStatus: snapshotMeta.validation.status,
        snapshotFreshAt: snapshotMeta.snapshotFreshAt,
        snapshotHash: snapshotMeta.snapshotHash,
        lastDecision: degradedState.lastDecision,
        lastDecisionReason: degradedState.lastDecisionReason,
      });
      await this._persistDecision(activeProtection, {
        decision: 'hold',
        reason: 'metrics_ineligible',
        strategyStatus: degradedState.status,
        spotSource,
        snapshotStatus: snapshotMeta.validation.status,
        executionSkippedBecause: metrics.reason,
        currentPrice,
        finalStrategyStatus: degradedState.status,
        riskGateTriggered: false,
      });
      return null;
    }

    const hedgePriceUsd = metrics.volatilePriceUsd ?? currentPrice;
    const rvStats = await this._getVolatilityStats(hl, activeProtection.inferredAsset);
    const band = deriveBandSettings(activeProtection, rvStats, metrics, currentPrice, this.bandTightening);
    const positionObservation = await this._observeHedgePosition({
      protection: activeProtection,
      hl,
      strategyState,
      forceReason,
    });
    const position = positionObservation.position;
    const actualQty = positionObservation.effectiveActualQty;
    const currentBoundarySide = getCurrentBoundarySide(activeProtection, currentPrice);
    const riskControls = await this._getRiskControls(activeProtection.userId);
    const marginModeVerified = position ? isIsolatedPosition(position) : true;
    const distanceToLiqPct = computeLiquidationDistancePct(position, hedgePriceUsd);
    // Con signo recibido: `cumFunding` de Hyperliquid es positivo al PAGAR.
    // El respaldo no se recorta a >= 0 porque el funding pagado es negativo.
    const fundingState = accumulateFundingUsd(position, strategyState);
    const fundingAccumUsd = fundingState.fundingAccumUsd;
    const hedgeUnrealizedPnlUsd = position?.unrealizedPnl != null ? Number(position.unrealizedPnl) : 0;
    const lpPnlUsd = Number(snapshot.pnlTotalUsd || 0);
    const topUpState = this._refreshTopUpWindow(strategyState);
    const referencePrice = Number(strategyState.lastSnapshotPrice || currentPrice);

    // Reconcilia los acumuladores realizados (PnL realized + fees) leyendo
    // fills nuevos desde Hyperliquid. Esto cubre cierres por cualquier vía
    // (rebalance interno, deactivation, manual, liquidación) ya que el motor
    // antes solo capturaba realized en `_executeRebalance` y los $ perdidos
    // en otros caminos quedaban huérfanos en el balance de la cuenta.
    //
    // Si nunca reconciliamos antes, tratamos los acumuladores actuales como
    // estimaciones legacy y los REEMPLAZAMOS por la suma de fills históricos
    // (fuente de verdad). En ticks subsecuentes acumulamos sólo el delta.
    const wasNeverReconciled = !strategyState.lastReconciledFillsAt;
    const fillsSince = Number(strategyState.lastReconciledFillsAt || 0);
    const reconciled = await this._reconcileHedgeFills(activeProtection, hl, fillsSince);
    const reconciledRealizedPnlUsd = wasNeverReconciled
      ? reconciled.realizedDelta
      : Number(strategyState.hedgeRealizedPnlUsd || 0) + reconciled.realizedDelta;
    const reconciledExecutionFeesUsd = wasNeverReconciled
      ? reconciled.feeDelta
      : Number(strategyState.executionFeesUsd || 0) + reconciled.feeDelta;

    const nextState = {
      ...strategyState,
      ...topUpState,
      status: strategyState.status === 'deactivation_pending' ? 'deactivation_pending' : 'tracking',
      lastSnapshotPrice: referencePrice,
      lastDeltaQty: metrics.deltaQty,
      lastGamma: metrics.gamma,
      lastTargetQty: metrics.targetQty,
      // Ya no hay UN target de sombra: hay uno por politica no viva, y cada uno
      // vive en `shadowSnapshots`. Se anula en vez de dejarse de escribir para
      // que una fila migrada no arrastre para siempre el ultimo valor del
      // mecanismo viejo como si siguiera midiendose.
      lastShadowTargetQty: null,
      lastActualQty: actualQty,
      monitorHeartbeatAt: Date.now(),
      coverageRatioPct: Number(metrics.targetQty) > NEAR_ZERO_TARGET_QTY
        ? (actualQty / Number(metrics.targetQty)) * 100
        : actualQty <= NEAR_ZERO_TARGET_QTY ? 100 : null,
      effectiveBandPct: band.effectiveBandPct,
      rv4hPct: band.rv4hPct,
      rv24hPct: band.rv24hPct,
      fundingAccumUsd,
      fundingAllTimeBaselineUsd: fundingState.fundingAllTimeBaselineUsd,
      hedgeUnrealizedPnlUsd,
      hedgeRealizedPnlUsd: reconciledRealizedPnlUsd,
      executionFeesUsd: reconciledExecutionFeesUsd,
      lastReconciledFillsAt: reconciled.lastFillTime,
      lpPnlUsd,
      distanceToLiqPct,
      marginModeVerified,
      positionMissingSince: positionObservation.positionMissingConfirmed || positionObservation.positionMissingUnconfirmed
        ? positionObservation.positionMissingSince
        : null,
      positionMissingConsecutiveCount: positionObservation.positionMissingConfirmed || positionObservation.positionMissingUnconfirmed
        ? positionObservation.positionMissingConsecutiveCount
        : 0,
      lastPositionReadAt: positionObservation.lastPositionReadAt,
      lastPositionReadSource: positionObservation.lastPositionReadSource,
      topUpMaxCount24h: Number(riskControls.maxAutoTopUpsPer24h) || DEFAULT_MAX_AUTO_TOPUPS_PER_24H,
      topUpCapUsd: this._computeAutoTopUpCapUsd(activeProtection, riskControls),
      lastObservedBoundarySide: currentBoundarySide,
      trackingMode: this.trackingMode,
      truthAgeMs,
      lastTruthAt: Number(activeProtection.strategyState?.lastTruthAt || strategyState.lastTruthAt || snapshotMeta.snapshotFreshAt || activeProtection.snapshotFreshAt || Date.now()),
      lastTruthPrice: Number(activeProtection.strategyState?.lastTruthPrice || strategyState.lastTruthPrice || activeProtection.poolSnapshot?.priceCurrent || activeProtection.priceCurrent || currentPrice),
      lastModelAt: Date.now(),
      lastModelPrice: currentPrice,
      modelConfidence,
      basisSpreadBps,
      consecutiveTruthFailures: Number((activeProtection.strategyState?.consecutiveTruthFailures ?? strategyState.consecutiveTruthFailures) || 0),
      consecutiveInspectFailures: Number((activeProtection.strategyState?.consecutiveInspectFailures ?? strategyState.consecutiveInspectFailures) || 0),
      zoneState,
      lastTrackedMidPrice: Number(liveMarket?.hlPrice || strategyState.lastTrackedMidPrice || 0) || null,
      lastBboSpreadBps: Number.isFinite(Number(liveMarket?.bbo?.spreadBps)) ? Number(liveMarket.bbo.spreadBps) : null,
      rpcBudgetState: this.rpcBudgetManager.getSnapshot?.() || strategyState.rpcBudgetState || null,
      netProtectionPnlUsd:
        lpPnlUsd
        + reconciledRealizedPnlUsd
        + hedgeUnrealizedPnlUsd
        + fundingAccumUsd
        - reconciledExecutionFeesUsd
        - Number(strategyState.slippageUsd || 0),
      lastError: null,
      cooldownReason: null,
    };

    const policyVersion = activeProtection.policyVersion || strategyState.policyVersion;
    const isNetProfitLive = [NET_PROFIT_V1, NET_PROFIT_V2].includes(policyVersion)
      && (activeProtection.strategyState?.executionIntent || strategyState.executionIntent) === 'live';
    const expectedPolicyCostUsd = estimateExecutionCostUsd(
      Number(metrics.deltaQty) - actualQty,
      hedgePriceUsd
    );
    const netProfitDecision = isNetProfitLive
      ? decideNetProfitV1({
        policyVersion,
        deltaQty: Number(metrics.deltaQty),
        actualQty,
        currentPrice,
        hedgePriceUsd,
        rangeLowerPrice: activeProtection.rangeLowerPrice,
        rangeUpperPrice: activeProtection.rangeUpperPrice,
        lpValueUsd: Number(metrics.poolValueUsd),
        expectedCostUsd: expectedPolicyCostUsd,
        state: strategyState.netProfitPolicyState || {},
        forceRebalance,
        minOrderNotionalUsd: resolveMinOrderNotionalUsd(activeProtection),
      })
      : null;

    // `range_exit_v1` viva. Se rutea explicitamente: sin esta rama caeria en
    // `resolveRebalanceDecision` y ejecutaria LEGACY mientras el selector dice
    // "borde de rango". Ese silencio es peor que no ofrecer la politica.
    const isRangeExitLive = policyVersion === RANGE_EXIT_V1
      && (activeProtection.strategyState?.executionIntent || strategyState.executionIntent) === 'live';
    // El ratio de cobertura escala el objetivo de esta politica igual que el
    // del motor: la politica recibe el delta YA escalado (`metrics.targetQty`)
    // y el equilibrado escalado igual. Asi la orden y el `committedTargetQty`
    // que guarda la politica hablan del mismo numero.
    const rangeExitHedgeRatio = Number(activeProtection.targetHedgeRatio ?? DEFAULT_TARGET_HEDGE_RATIO);
    const rangeExitBalancedQty = isRangeExitLive ? computeBalancedShortQty(activeProtection.poolSnapshot) : null;
    const rangeExitDecision = isRangeExitLive
      ? decideRangeExitV1({
        deltaQty: Number(metrics.targetQty),
        actualQty,
        currentPrice,
        hedgePriceUsd,
        rangeLowerPrice: activeProtection.rangeLowerPrice,
        rangeUpperPrice: activeProtection.rangeUpperPrice,
        state: strategyState.rangeExitPolicyState || {},
        forceRebalance,
        // El mismo piso que juzga el preflight. Sin esto la politica decide
        // ordenes que el exchange rechaza y las reintenta sin fin.
        minOrderNotionalUsd: resolveMinOrderNotionalUsd(activeProtection),
        // Short equilibrado (secante entre bordes) del LP real: es a donde va
        // la reentrada. Sin valoracion posible llega null y la politica usa
        // el delta, como antes.
        balancedQty: rangeExitBalancedQty != null && Number.isFinite(rangeExitHedgeRatio)
          ? rangeExitBalancedQty * rangeExitHedgeRatio
          : null,
        // Sello de la lectura on-chain de la que sale este delta; `null` si las
        // comisiones no se pudieron leer. Un refresco diferido o fallido deja la
        // foto anterior, con su sello viejo.
        feesReadAt: activeProtection.poolSnapshot?.feesReadAt ?? null,
      })
      : null;
    // `terminal_range_v1` viva. Mismo motivo que range_exit para rutearla
    // explicito: sin esta rama ejecutaria legacy bajo la etiqueta terminal.
    // Toda su logica vive en el adaptador; aqui solo se consume el resultado.
    const isTerminalLive = policyVersion === TERMINAL_RANGE_V1
      && (activeProtection.strategyState?.executionIntent || strategyState.executionIntent) === 'live';
    const terminalResult = isTerminalLive
      ? evaluateTerminalRange({
        // La misma foto CRUDA que alimenta el gemelo (y por tanto `deltaQty`):
        // valorar con otra liquidez haria que V y delta hablaran de LPs
        // distintos.
        snapshot: activeProtection.poolSnapshot,
        metrics,
        priorPolicyState: strategyState.terminalRangePolicyState || {},
        tickState: nextState,
        actualQty,
        currentPrice,
        markPrice: Number(liveMarket?.hlPrice) || hedgePriceUsd,
        rangeLowerPrice: activeProtection.rangeLowerPrice,
        rangeUpperPrice: activeProtection.rangeUpperPrice,
        forceRebalance,
        minOrderNotionalUsd: resolveMinOrderNotionalUsd(activeProtection),
        estimatedCostUsd: expectedPolicyCostUsd,
      })
      : null;
    // No modificamos el record para ejecutar: esta vista efímera aplica los
    // límites aprobados a cada IOC y a todos sus reintentos. Riesgo >=15% del
    // LP puede usar 30 bps, pero sigue pasando los mismos gates de snapshot,
    // margen aislado, BBO y cooldown que cualquier ajuste live.
    const executionProtection = isNetProfitLive
      ? {
        ...activeProtection,
        maxSpreadBps: Number.isFinite(Number(activeProtection.maxSpreadBps))
          ? Math.min(Number(activeProtection.maxSpreadBps), 10)
          : 10,
        maxSlippageBps: netProfitDecision?.riskToInner
          ? 30
          : Number.isFinite(Number(activeProtection.maxSlippageBps))
            ? Math.min(Number(activeProtection.maxSlippageBps), 15)
            : 15,
        executionMode: 'ioc',
      }
      : activeProtection;
    // La política calcula el delta completo para medir el riesgo, pero la
    // orden live lleva sólo su corrección parcial. Conservamos ambos targets:
    // `targetQty` para ejecutar y `policyTargetQty` para observabilidad.
    // Bajo terminal la orden lleva SU objetivo (secante/solver), nunca el
    // delta: `metrics.targetQty` queda solo como referencia.
    const executionMetrics = isTerminalLive
      ? terminalResult.executionMetrics
      : isNetProfitLive && netProfitDecision?.decision === 'rebalance'
        ? {
          ...metrics,
          targetQty: actualQty + Number(netProfitDecision.adjustQty || 0),
          policyTargetQty: Number(metrics.deltaQty),
        }
        // `range_exit_v1` va al delta salvo en la reentrada (equilibrado):
        // la orden lleva SU objetivo, no el del motor.
        : isRangeExitLive && rangeExitDecision?.decision === 'rebalance'
          ? { ...metrics, targetQty: Number(rangeExitDecision.targetQty) }
          : metrics;
    // El preflight (minimo de orden, margen, cierre total) tiene que medir la
    // orden REAL. Sin esto, una reentrada equilibrada se juzgaba contra el
    // delta: con el short pegado al delta el hueco caia bajo el minimo y la
    // orden de verdad (~50% del LP) se bloqueaba para siempre.
    const executionTracking = isTerminalLive
      ? terminalResult.executionTracking
      : (isNetProfitLive && netProfitDecision?.decision === 'rebalance')
        || (isRangeExitLive && rangeExitDecision?.decision === 'rebalance')
        ? {
          trackingErrorQty: Number(executionMetrics.targetQty) - actualQty,
          trackingErrorUsd: Math.abs(Number(executionMetrics.targetQty) - actualQty) * hedgePriceUsd,
        }
        : null;
    const rebalanceDecision = isTerminalLive
      ? terminalResult.rebalanceDecision
      : isNetProfitLive
      ? {
        decision: netProfitDecision.decision === 'rebalance' ? 'net_profit_rebalance' : 'hold',
        tracking: {
          trackingErrorQty: Number(metrics.deltaQty) - actualQty,
          trackingErrorUsd: Math.abs(Number(metrics.deltaQty) - actualQty) * hedgePriceUsd,
        },
        bands: {
          holdBandUsd: netProfitDecision.minNotionalUsd,
          estimatedCostUsd: expectedPolicyCostUsd,
        },
      }
      : isRangeExitLive
        ? {
          // A diferencia de net_profit, esta politica NO corrige parcialmente:
          // cuando decide va a SU objetivo completo (el delta, o el short
          // equilibrado al reentrar). `executionMetrics`/`executionTracking`
          // llevan ese objetivo; este `tracking` sigue midiendo contra el delta
          // porque es la divergencia por diseno que se reporta.
          decision: rangeExitDecision.decision === 'rebalance' ? 'range_exit_rebalance' : 'hold',
          tracking: {
            trackingErrorQty: Number(metrics.deltaQty) - actualQty,
            trackingErrorUsd: Math.abs(Number(metrics.deltaQty) - actualQty) * hedgePriceUsd,
          },
          // Su piso economico no es un notional sino el corrimiento del
          // trigger, que ya se aplico dentro de la politica: reportar un
          // `holdBandUsd` aqui se leeria como un umbral que nunca consulto.
          bands: {
            holdBandUsd: null,
            estimatedCostUsd: expectedPolicyCostUsd,
          },
        }
        : resolveRebalanceDecision({
          protection: activeProtection,
          metrics,
          actualQty,
          currentPrice: hedgePriceUsd,
          forceReason,
          forceRebalance,
        });
    // Lo que terminal PRETENDE tener ahora: el objetivo si decide, y si no su
    // ultima orden comandada. Es lo que se reporta y contra lo que se mide.
    const terminalReportedTargetQty = isTerminalLive ? terminalResult.reportedTargetQty : null;
    if (isTerminalLive) {
      nextState.lastTargetQty = terminalReportedTargetQty;
      // Bloque propio: nunca toca `rangeExitPolicyState` ni
      // `netProfitPolicyState`. El lado y la zona NO avanzan aqui: solo la
      // ejecucion confirmada promueve la intencion (ver `execution.js`).
      nextState.terminalRangePolicyState = terminalResult.policyState;
      nextState.terminalRangePolicyGate = terminalResult.decision.gate;
      nextState.terminalRangeTargetQty = terminalReportedTargetQty;
      nextState.terminalRangeResidualUsd = terminalResult.decision.residualUsd ?? null;
      nextState.terminalRangeInfeasible = terminalResult.decision.infeasible === true;
    }
    if (isRangeExitLive) {
      // El estado de la maquina (ancla del rango, zona y cruce a medio
      // confirmar) solo avanza cuando la politica decide; en `hold` se
      // conserva el `nextState` que ella misma devuelve, que es como sostiene
      // la confirmacion temporal entre ticks.
      nextState.rangeExitPolicyState = rangeExitDecision.nextState
        || strategyState.rangeExitPolicyState
        || {};
      nextState.rangeExitPolicyGate = rangeExitDecision.gate;
      // En el tick que decide, el objetivo reportado es el de la politica (el
      // equilibrado al reentrar), no el delta del motor.
      if (rangeExitDecision.decision === 'rebalance') {
        nextState.lastTargetQty = Number(rangeExitDecision.targetQty);
      }
    }
    if (isNetProfitLive) {
      // El presupuesto de V2 se consume únicamente cuando el IOC/TWAP termina
      // correctamente. Esta evaluación persiste antes del preflight para que
      // el monitor sea observable; gastar aquí penalizaría un intento
      // rechazado por margen, spread o fallo de red.
      const decisionState = netProfitDecision.nextState || strategyState.netProfitPolicyState || {};
      if (policyVersion === NET_PROFIT_V2 && netProfitDecision.decision === 'rebalance') {
        const priorPolicyState = strategyState.netProfitPolicyState || {};
        nextState.netProfitPolicyState = {
          ...decisionState,
          rotationBudgetDay: priorPolicyState.rotationBudgetDay,
          rotationBudgetCount: priorPolicyState.rotationBudgetCount,
        };
        nextState.pendingRotationBudgetIncrement = {
          rotationBudgetDay: decisionState.rotationBudgetDay,
          rotationBudgetCount: decisionState.rotationBudgetCount,
        };
      } else {
        nextState.netProfitPolicyState = decisionState;
      }
      nextState.netProfitPolicyGate = netProfitDecision.gate;
      // El forzado ya se resolvio: el drift cabe bajo el minimo de orden. Sin
      // esto la senal rehidratada quedaria viva y forzaria cada tick.
      if (netProfitDecision.gate === 'forced_within_min_notional') nextState.pendingForceReason = null;
      nextState.netProfitPolicyTargetQty = Number(metrics.deltaQty);
    }
    const tracking = rebalanceDecision.tracking;
    nextState.trackingErrorQty = tracking.trackingErrorQty;
    nextState.trackingErrorUsd = tracking.trackingErrorUsd;
    nextState.lastSpotFailureAt = spotFailureReason ? Date.now() : (strategyState.lastSpotFailureAt || null);
    nextState.lastSpotFailureReason = spotFailureReason || null;
    nextState.truthPending = normalizeStrategyState(activeProtection.strategyState).truthPending === true;

    // Exposicion direccional sostenida: se calcula justo antes del estado (ver
    // mas abajo), porque el estado depende de ella y la alerta depende de la
    // decision, que todavia no esta resuelta en este punto.
    const exposureWasMaterial = Number(strategyState.nakedExposureSince) > 0;

    this.logger.info?.('delta_neutral_position_observed', {
      protectionId: activeProtection.id,
      accountId: activeProtection.accountId,
      asset: activeProtection.inferredAsset,
      forceReason: forceReason || null,
      positionObserved: positionObservation.positionObserved,
      positionReadSource: positionObservation.lastPositionReadSource,
      positionReadCount: positionObservation.readCount,
      positionMissingUnconfirmed: positionObservation.positionMissingUnconfirmed,
      positionMissingConfirmed: positionObservation.positionMissingConfirmed,
      actualQtyRaw: positionObservation.actualQtyRaw,
      actualQtyEffective: actualQty,
      lastActualQty: Number(strategyState.lastActualQty || 0),
      lastExecutionOutcome: strategyState.lastExecutionOutcome || null,
      lastReconciledFillsAt: Number(strategyState.lastReconciledFillsAt || 0) || null,
      rawPosition: this._serializePositionSnapshot(positionObservation.rawPosition),
    });

    if (positionObservation.positionMissingUnconfirmed) {
      nextState.status = 'reconciling';
      // Una ausencia limpia sin confirmar pide la relectura rapida. Una posicion
      // ilegible no: el LP no esta en duda, y marcar truthPending pondria la
      // fila en el lazo de 2 s (con relectura urgente del LP) durante toda la
      // caida de Hyperliquid. Se espera con la cadencia normal.
      if (!positionObservation.positionUnknown) nextState.truthPending = true;
      nextState.lastError = 'Lectura de posicion no confirmada; se reintentara antes de reabrir el hedge.';
      nextState.lastDecision = 'hold';
      nextState.lastDecisionReason = 'position_unconfirmed';
      nextState.nextEligibleAttemptAt = null;
      nextState.cooldownReason = null;
      nextState.lastMissingDetectedAt = Date.now();
      Object.assign(nextState, this._positionUnreadableNotice(activeProtection, strategyState, positionObservation, { context: 'evaluation' }));

      this.logger.warn?.('delta_neutral_position_gap_unconfirmed', {
        protectionId: activeProtection.id,
        accountId: activeProtection.accountId,
        asset: activeProtection.inferredAsset,
        forceReason: forceReason || null,
        positionReadSource: positionObservation.lastPositionReadSource,
        positionMissingConsecutiveCount: positionObservation.positionMissingConsecutiveCount,
        fallbackActualQty: positionObservation.fallbackActualQty,
        targetQty: metrics.targetQty,
        trackingErrorUsd: tracking.trackingErrorUsd,
      });

      await this.repo.updateStrategyState(activeProtection.userId, activeProtection.id, {
        strategyState: nextState,
        priceCurrent: currentPrice,
        hedgeSize: actualQty,
        hedgeNotionalUsd: actualQty * hedgePriceUsd,
        snapshotStatus: snapshotMeta.validation.status,
        snapshotFreshAt: snapshotMeta.snapshotFreshAt,
        snapshotHash: snapshotMeta.snapshotHash,
        nextEligibleAttemptAt: null,
        cooldownReason: null,
        lastDecision: nextState.lastDecision,
        lastDecisionReason: nextState.lastDecisionReason,
        trackingErrorQty: tracking.trackingErrorQty,
        trackingErrorUsd: tracking.trackingErrorUsd,
        executionMode: activeProtection.executionMode || DEFAULT_EXECUTION_MODE,
      });
      await this._persistDecision(activeProtection, {
        decision: nextState.lastDecision,
        reason: nextState.lastDecisionReason,
        strategyStatus: nextState.status,
        spotSource,
        snapshotStatus: snapshotMeta.validation.status,
        snapshotFreshnessMs: Math.max(Date.now() - Number(snapshotMeta.snapshotFreshAt || Date.now()), 0),
        executionSkippedBecause: 'position_unconfirmed',
        executionMode: activeProtection.executionMode || DEFAULT_EXECUTION_MODE,
        estimatedCostUsd: rebalanceDecision.bands.estimatedCostUsd,
        targetQty: metrics.targetQty,
        actualQty,
        trackingErrorQty: tracking.trackingErrorQty,
        trackingErrorUsd: tracking.trackingErrorUsd,
        currentPrice,
        finalStrategyStatus: nextState.status,
        riskGateTriggered: false,
        liquidationDistancePct: distanceToLiqPct,
        modelConfidence: nextState.modelConfidence,
        basisSpreadBps: nextState.basisSpreadBps,
        zoneState: nextState.zoneState,
      });
      return nextState;
    }

    let riskGateTriggered = false;
    let riskGateReason = null;
    let forcedStatus = null;

    if (!marginModeVerified || (position && Number(position.szi) > 0)) {
      nextState.status = 'risk_paused';
      nextState.lastError = !marginModeVerified
        ? 'La posicion dejo de estar en isolated margin.'
        : 'Se detecto una posicion long manual en el activo cubierto.';
      nextState.lastDecision = 'hold';
      nextState.lastDecisionReason = 'risk_paused';
      riskGateTriggered = true;
      riskGateReason = nextState.lastError;
      await this.repo.updateStrategyState(activeProtection.userId, activeProtection.id, {
        strategyState: nextState,
        priceCurrent: currentPrice,
        hedgeSize: actualQty,
        hedgeNotionalUsd: actualQty * hedgePriceUsd,
        snapshotStatus: snapshotMeta.validation.status,
        snapshotFreshAt: snapshotMeta.snapshotFreshAt,
        snapshotHash: snapshotMeta.snapshotHash,
        lastDecision: nextState.lastDecision,
        lastDecisionReason: nextState.lastDecisionReason,
        trackingErrorQty: tracking.trackingErrorQty,
        trackingErrorUsd: tracking.trackingErrorUsd,
      });
      await this._persistDecision(activeProtection, {
        decision: nextState.lastDecision,
        reason: nextState.lastDecisionReason,
        strategyStatus: nextState.status,
        spotSource,
        snapshotStatus: snapshotMeta.validation.status,
        executionSkippedBecause: nextState.lastError,
        targetQty: metrics.targetQty,
        actualQty,
        trackingErrorQty: tracking.trackingErrorQty,
        trackingErrorUsd: tracking.trackingErrorUsd,
        currentPrice,
        finalStrategyStatus: nextState.status,
        riskGateTriggered,
        liquidationDistancePct: distanceToLiqPct,
      });
      const riskBlockType = !marginModeVerified ? 'risk_paused_margin_mode' : 'risk_paused_manual_long';
      this._notifyBlock(activeProtection, {
        blockType: riskBlockType,
        reason: nextState.lastError,
        extra: { liquidationDistancePct: distanceToLiqPct },
      }).catch(() => {});
      return nextState;
    }

    if (nextState.status === 'deactivating' || nextState.status === 'deactivation_pending') {
      return this._continueDeactivation({ ...activeProtection, strategyState: nextState }, { tradingService, hl, actualQty, currentPrice });
    }

    if (Number.isFinite(distanceToLiqPct)) {
      if (distanceToLiqPct <= riskControls.riskPauseLiqDistancePct) {
        forcedStatus = 'risk_paused';
        nextState.lastError = 'La distancia a liquidacion es demasiado baja.';
        riskGateTriggered = true;
        riskGateReason = nextState.lastError;
      } else if (distanceToLiqPct <= riskControls.marginTopUpLiqDistancePct) {
        const toppedUp = await this._maybeTopUpMargin({
          protection: activeProtection,
          hl,
          currentPrice: hedgePriceUsd,
          actualQty,
          strategyState: nextState,
          riskControls,
          distanceToLiqPct,
          withdrawableUsd: liveMarket?.clearinghouseState?.withdrawable,
        });
        if (!toppedUp.allowed && !toppedUp.success) {
          forcedStatus = 'risk_paused';
          nextState.lastError = toppedUp.reason;
          riskGateTriggered = true;
          riskGateReason = toppedUp.reason;
        } else if (!toppedUp.success) {
          forcedStatus = 'margin_pending';
          nextState.lastError = toppedUp.reason || 'Top-up no ejecutado; distancia a liquidacion baja.';
          Object.assign(nextState, toppedUp.strategyState);
          riskGateTriggered = true;
          riskGateReason = nextState.lastError;
        } else {
          Object.assign(nextState, toppedUp.strategyState);
        }
      }
    }

    // Bajo terminal el drift se mide contra SU objetivo: decide si la baja
    // confianza bloquea (solo incrementos) y si una pausa de riesgo puede
    // reducir. Medido contra el delta, una pausa llevaria el short hacia el
    // objetivo de otra politica.
    const driftQty = isTerminalLive
      ? terminalReportedTargetQty - actualQty
      : Number(metrics.targetQty) - actualQty;
    const driftUsd = Math.abs(driftQty) * hedgePriceUsd;
    const isReduceOnlyPath = driftQty < -1e-8;

    // Diagnostico de cobertura (Tarea 6 del plan 2026-08-10). El `hedge_beta`
    // medido sobre snapshots da 0.29-0.50 en los v4 vivos contra 0.87-0.92 que
    // daban los v3, pero `ratio_tgt_delta` sale 1.00 en el log de rebalanceos
    // porque delta/target/actual se escriben del mismo valor: el log no puede
    // detectar un delta mal calculado.
    //
    // La comparacion decisiva es el valor del LP segun el MODELO
    // (`calculatePoolValueAtPrice`, que reconstruye los amounts desde
    // `snapshot.liquidity` + ticks) contra el valor que ya conocemos por otra
    // via. Si divergen, la liquidez de entrada esta mal y el delta hereda el
    // error. `inRange` va incluido porque fuera de rango el delta cae a ~0 de
    // forma legitima y confundiria la lectura.
    const rawSnapshot = activeProtection.poolSnapshot || {};
    const snapshotPoolValueUsd = Number(rawSnapshot.currentValueUsd);
    const modelPoolValueUsd = Number(metrics.poolValueUsd);
    this.logger.info?.('delta_neutral_delta_diagnostic', {
      protectionId: activeProtection.id,
      accountId: activeProtection.accountId,
      asset: activeProtection.inferredAsset,
      version: activeProtection.version || snapshot.version || null,
      inRange: snapshot.inRange === true,
      zoneState: metrics.zoneState || null,
      currentPrice,
      modelPoolValueUsd: Number.isFinite(modelPoolValueUsd) ? modelPoolValueUsd : null,
      snapshotPoolValueUsd: Number.isFinite(snapshotPoolValueUsd) ? snapshotPoolValueUsd : null,
      // ~1.0 esperado. Desviarse es la firma de una liquidez mal leida.
      modelValueRatio: (Number.isFinite(modelPoolValueUsd) && snapshotPoolValueUsd > 0)
        ? modelPoolValueUsd / snapshotPoolValueUsd
        : null,
      deltaQty: Number(metrics.deltaQty),
      targetQty: Number(metrics.targetQty),
      actualQty,
      volatileAmount: Number(metrics.volatileAmount),
      stableAmount: Number(metrics.stableAmount),
      normalizedGamma: Number(metrics.normalizedGamma),
      // OJO: hay que loguear la liquidez CRUDA, que es la que consume
      // `_buildDigitalTwin` (clona `protection.poolSnapshot` sin normalizar).
      // La normalizada pasa por `toPositiveNumber` (delta-neutral-snapshot
      // .service.js:71) y puede diferir o volverse null; loguear esa en vez de
      // la cruda haria que el diagnostico mintiera justo sobre el campo que
      // investiga. Se exponen las dos: divergencia entre ambas ya es la senal.
      liquidity: rawSnapshot.liquidity != null ? String(rawSnapshot.liquidity) : null,
      liquidityNormalized: snapshot.liquidity != null ? String(snapshot.liquidity) : null,
      tickLower: rawSnapshot.tickLower ?? null,
      tickUpper: rawSnapshot.tickUpper ?? null,
    });

    // `range_exit_v1` trae sus propios frenos y estos dos la estorban:
    //
    //   minDwell        pensado para politicas que rebalancean seguido. Esta
    //                   rebalancea solo en bordes, y ya exige 120 s de
    //                   confirmacion del cruce — ese ES su dwell.
    //   confianza baja  bloquea CRECER. Una reentrada por el borde inferior es
    //                   crecer, y es justo cuando mas urge: el delta del LP
    //                   esta en su maximo. Su senal de confianza es el cruce
    //                   confirmado, no el modelo de volatilidad.
    //
    // El segundo no es teorico: bloquear el ajuste por borde es la familia de
    // fallo que dejo a pp27 con $53.90 de short desnudo durante 72 h.
    // `terminal_range_v1` tambien se salta el dwell (su confirmacion por cierres
    // de minuto ES su dwell) pero NO el de confianza: con datos en los que no
    // confiamos no se aumenta exposicion, y la intencion pendiente se reemite
    // cuando la confianza vuelve.
    const minDwellActive = !isRangeExitLive
      && !isTerminalLive
      && Number.isFinite(Number(nextState.minDwellUntil))
      && Date.now() < Number(nextState.minDwellUntil);
    const confidenceBlocksIncrease = !isRangeExitLive
      && nextState.modelConfidence === 'low'
      && driftQty > 0;
    // Porcentaje del valor VIVO del LP, no un absoluto congelado al crear la
    // proteccion: si el LP crece o mengua, el umbral lo sigue.
    const minRebalanceNotionalUsd = resolveMinRebalanceNotionalUsd(activeProtection, metrics.poolValueUsd);
    // Banda de no-trade de las rutas urgentes. `boundary_cross` y `price_band`
    // disparaban sin ningun piso: cualquier cruce de borde mandaba orden aunque
    // la correccion valiera centavos, y cada orden paga taker fee + slippage y
    // realiza PnL del hedge. Las rutas que SI son de riesgo (reducir a cero,
    // hedge huerfano sin posicion, force manual) siguen sin gate.
    const urgentMinNotionalUsd = resolveUrgentMinRebalanceNotionalUsd(
      activeProtection,
      metrics.poolValueUsd,
      this.urgentMinRebalanceNotionalPct
    );
    // Zona central del rango donde el usuario pidio no rebalancear. Congela
    // los brazos economicos (urgente y temporizador) mientras el precio este
    // en el centro del rango, donde el delta se mueve despacio y cada ajuste
    // paga fee + slippage sin recuperarlo. Las rutas de seguridad la ignoran:
    // nunca dejamos capital descubierto por una preferencia de costo.
    const centerDeadZone = resolveCenterDeadZone(
      activeProtection,
      currentPrice,
      this.centerDeadZonePct
    );
    // La politica legacy se evalua SIEMPRE, tambien bajo net_profit live. Su
    // veredicto solo manda cuando ella es la politica viva; el resto del tiempo
    // se usan sus diagnosticos (temporizador y movimiento de precio, que no
    // dependen del target) para los logs comunes a las dos rutas.
    const legacyDecision = decideLegacyZones({
      // El target del motor, NO uno derivado: es el mismo numero que dimensiona
      // la orden mas abajo y con el que se persiste la decision.
      targetQty: Number(metrics.targetQty),
      deltaQty: Number(metrics.deltaQty),
      targetHedgeRatio: activeProtection.targetHedgeRatio ?? DEFAULT_TARGET_HEDGE_RATIO,
      zoneState,
      multipliers: this.zoneHedgeMultipliers,
      actualQty,
      currentPrice,
      hedgePriceUsd,
      referencePrice,
      hasPosition: Boolean(position),
      bandDecision: rebalanceDecision.decision,
      effectiveBandPct: band.effectiveBandPct,
      intervalSec: band.intervalSec,
      minRebalanceNotionalUsd,
      urgentMinNotionalUsd,
      centerDeadZone,
      lastRebalanceAt: nextState.lastRebalanceAt,
      forceReason,
      forceRebalance,
      now: Date.now(),
    });
    const { priceMovePct, timerDue } = legacyDecision;
    // `forceReduceNearZero` anula el `hold` de la politica cuando el target cae
    // a ~0 con posicion viva. Para `range_exit_v1` eso puentearia la
    // confirmacion de 120 s del cruce: una mecha que asome por encima del borde
    // cerraria el hedge sin confirmar, y si el precio vuelve hay que
    // reconstruirlo — el whipsaw que la confirmacion existe para evitar.
    //
    // Hoy no dispara: exige `targetQty <= 1e-6` y por encima del rango el delta
    // no decae a cero, se queda en ~1e-4. Medido sobre ~570.000 ticks de todas
    // las protecciones, eso paso UNA vez (pp17); pp24, que es `range_exit`,
    // nunca bajo de 0.00009014 en 198.315 ticks — noventa veces el umbral.
    //
    // Se excluye igualmente para que no pueda activarse en silencio: si algun
    // dia el calculo del delta llega a cero de verdad, la politica perderia su
    // confirmacion de cruce sin que nadie lo relacione. Y no hace falta — ya
    // cierra residuos por su cuenta con `commit_incomplete`, que tiene el
    // bypass de cierre total.
    const forceReduceNearZero = !isNetProfitLive
      && !isRangeExitLive
      // Terminal cierra sus residuos con `commit_incomplete` y, arriba del
      // rango, ya ordena cero por su cuenta; este atajo puentearia su maquina.
      && !isTerminalLive
      && legacyDecision.forceReduceNearZero;
    // Solo alimenta un log; se deja igual para no aparentar un cambio de
    // comportamiento donde no lo hay.
    const urgentTrigger = !isNetProfitLive && !isTerminalLive && legacyDecision.urgentTrigger;
    const centerDeadZoneBlocks = isNetProfitLive
      ? isCenterDeadZoneBlocking({
        centerDeadZone,
        forceRebalance,
        forceReduceNearZero,
        hasPosition: Boolean(position),
        targetQty: Number(metrics.targetQty),
      })
      : isRangeExitLive || isTerminalLive
        // La zona muerta central es un concepto de las zonas legacy y aqui
        // seria redundante: esta politica ya se queda quieta DENTRO del rango
        // por diseno, y cuando decide es en el borde, que nunca es centro.
        ? false
        : legacyDecision.centerDeadZoneBlocks;
    const shouldRebalance = isTerminalLive
      ? terminalResult.decision.decision === 'rebalance'
      : isNetProfitLive
      ? !centerDeadZoneBlocks && netProfitDecision.decision === 'rebalance'
      : isRangeExitLive
        ? rangeExitDecision.decision === 'rebalance'
        : legacyDecision.decision === 'rebalance';

    // Comparativa de coberturas: la viva ya decidio arriba y es la unica que
    // ejecuta; aqui se simulan las OTRAS DOS sobre los mismos datos de este
    // tick. `runShadowPolicies` es aritmetica pura mas un Map en memoria: no
    // anade ni una llamada de red ni una consulta de base al tick de 2 s.
    const shadowResults = runShadowPolicies({
      protectionId: activeProtection.id,
      memory: this.shadowStates,
      strategyState,
      declaredPolicy: policyVersion || null,
      livePolicy: resolveLivePolicy({
        policyVersion,
        executionIntent: activeProtection.strategyState?.executionIntent || strategyState.executionIntent,
      }),
      liveActualQty: actualQty,
      deltaQty: Number(metrics.deltaQty),
      currentPrice,
      hedgePriceUsd,
      bid: Number(liveMarket?.bbo?.bid ?? hedgePriceUsd),
      ask: Number(liveMarket?.bbo?.ask ?? hedgePriceUsd),
      feeRate: Number(liveMarket?.assetContext?.takerFeeRate) || 0.0005,
      realFundingUsd: fundingAccumUsd,
      now: Date.now(),
      feesReadAt: activeProtection.poolSnapshot?.feesReadAt ?? null,
      rangeLowerPrice: activeProtection.rangeLowerPrice,
      rangeUpperPrice: activeProtection.rangeUpperPrice,
      lpValueUsd: Number(metrics.poolValueUsd),
      // La sombra legacy recibe delta + zona + multiplicadores y DERIVA su
      // target. No se le pasa `metrics.targetQty` a proposito: bajo net_profit
      // ese target va al 100% del delta y sin escalones de zona, asi que la
      // sombra legacy simularia a la politica viva y la comparativa saldria
      // empatada por construccion.
      targetHedgeRatio: activeProtection.targetHedgeRatio ?? DEFAULT_TARGET_HEDGE_RATIO,
      zoneState,
      multipliers: this.zoneHedgeMultipliers,
      effectiveBandPct: band.effectiveBandPct,
      intervalSec: band.intervalSec,
      minRebalanceNotionalUsd,
      urgentMinNotionalUsd,
      centerDeadZone,
      forceReason,
      forceRebalance,
      // Gates de ejecucion que la ruta viva aplica DESPUES de la decision. Sin
      // ellos la sombra mediria "esta politica si nada la frenara".
      minOrderNotionalUsd: resolveMinOrderNotionalUsd(activeProtection),
      minDwellMs: this.minDwellMs,
      // Solo la sombra terminal lo usa: valora el LP real para su objetivo.
      // Aritmetica pura sobre la foto ya cargada, sin IO.
      lpValuation: isTerminalLive ? null : buildLpValuation(activeProtection.poolSnapshot),
      terminalConfig: resolveTerminalConfig(strategyState),
    });
    if (shadowResults.length) {
      const snapshotDue = !nextState.lastShadowSnapshotAt
        || Date.now() - Number(nextState.lastShadowSnapshotAt) >= SHADOW_SNAPSHOT_THROTTLE_MS;
      if (snapshotDue) {
        nextState.shadowSnapshots = buildShadowSnapshots(shadowResults);
        nextState.lastShadowSnapshotAt = Date.now();
        // El singular ya se migro dentro de `shadowSnapshots` si tenia dueno
        // entre las sombras. Si su dueno es hoy la politica VIVA no hay ranura
        // donde guardarlo y se descarta: se avisa para que el borrado de una
        // medicion real deje rastro.
        if (nextState.shadowSnapshot && !nextState.shadowSnapshots[policyVersion]) {
          this.logger.warn?.('delta_neutral_shadow_snapshot_discarded', {
            protectionId: activeProtection.id,
            accountId: activeProtection.accountId,
            reason: 'owner_is_live_policy',
            ownerPolicyVersion: policyVersion || null,
            discarded: nextState.shadowSnapshot,
          });
        }
        // Se borran en el MISMO tick en que se escribe el formato nuevo, nunca
        // antes: un reinicio a mitad de camino no pierde lo ya medido.
        delete nextState.shadowSnapshot;
        delete nextState.shadowPolicyState;
        delete nextState.shadowFundingSourceUsd;
      }
      // Mismo ritmo que el snapshot: a 2 s por tick, un log por politica y por
      // tick serian ~86.400 lineas/dia por proteccion, y ahora se emite para
      // TODAS las delta-neutral, no solo las net_profit.
      if (snapshotDue) {
        for (const shadow of shadowResults) {
          this.logger.info?.('delta_neutral_shadow_policy', {
            protectionId: activeProtection.id,
            accountId: activeProtection.accountId,
            asset: activeProtection.inferredAsset,
            liveTargetQty: Number(metrics.targetQty),
            liveActualQty: actualQty,
            ...shadow.log,
          });
        }
      }
    }

    if (centerDeadZoneBlocks) {
      this.logger.info?.('delta_neutral_rebalance_skipped_center_dead_zone', {
        protectionId: activeProtection.id,
        accountId: activeProtection.accountId,
        asset: activeProtection.inferredAsset,
        centerDeadZonePct: centerDeadZone.pct,
        rangePositionPct: centerDeadZone.positionPct,
        driftUsd,
        forceReason: forceReason || null,
      });
    }

    if (urgentTrigger && driftUsd < urgentMinNotionalUsd) {
      this.logger.info?.('delta_neutral_urgent_rebalance_skipped_below_band', {
        protectionId: activeProtection.id,
        accountId: activeProtection.accountId,
        asset: activeProtection.inferredAsset,
        forceReason: forceReason || null,
        priceMovePct,
        effectiveBandPct: band.effectiveBandPct,
        driftUsd,
        urgentMinNotionalUsd,
      });
    }

    if (!position && metrics.targetQty > ORPHAN_TARGET_QTY) {
      this.logger.info?.('delta_neutral_restart_reconcile_candidate', {
        protectionId: activeProtection.id,
        accountId: activeProtection.accountId,
        asset: activeProtection.inferredAsset,
        positionReadSource: positionObservation.lastPositionReadSource,
        positionMissingConfirmed: positionObservation.positionMissingConfirmed,
        targetQty: metrics.targetQty,
        actualQty,
        trackingErrorUsd: tracking.trackingErrorUsd,
      });
    }

    if (forceReduceNearZero && rebalanceDecision.decision === 'hold') {
      rebalanceDecision.decision = 'rebalance_full';
    }

    // Que se mide como exposicion depende de la politica viva: bajo
    // `range_exit_v1` el hueco contra el delta es el producto, y la averia es
    // el hueco contra lo que ELLA ordeno. Ver `resolveExposureMeasureUsd`.
    const exposureUsd = resolveExposureMeasureUsd({
      livePolicy: isRangeExitLive ? RANGE_EXIT_V1 : isTerminalLive ? TERMINAL_RANGE_V1 : null,
      actualQty,
      deltaQty: Number(metrics.deltaQty),
      committedTargetQty: isTerminalLive
        ? nextState.terminalRangePolicyState?.committedTargetQty
        // Tras un recorte por riesgo el ancla es el tamano recortado, no lo que
        // la politica queria: medir contra ella daba cero descubierto y dejaba
        // muda la alerta. Sin ancla se mide contra el delta.
        : nextState.rangeExitPolicyState?.riskReduced
          ? undefined
          : nextState.rangeExitPolicyState?.committedTargetQty,
      currentPrice: hedgePriceUsd,
    });

    const nakedExposure = resolveNakedExposure({
      nakedNotionalUsd: exposureUsd,
      poolValueUsd: metrics.poolValueUsd,
      priorSince: strategyState.nakedExposureSince,
      priorTier: strategyState.nakedExposureTier,
    });
    // Divergencia POR DISENO, que no es lo mismo que exposicion sin cubrir.
    //
    // `range_exit_v1` congela el hedge entre cruces de borde y deja que el
    // delta se aleje: esa divergencia no es un fallo, es el producto. El
    // detector, en cambio, solo mira dolares y porcentaje, asi que la denuncia
    // igual — 5 episodios en 11 h sobre pp28, con la politica funcionando
    // exactamente como debe. Un aviso que suena cuando no pasa nada entrena a
    // ignorar el que si importa.
    //
    // Solo callan los dos gates que implican que la ultima orden SI aterrizo:
    // `commit_incomplete` y `commit_below_min_notional` retornan antes, asi que
    // llegar aqui ya es prueba de que no hay ninguna orden pendiente.
    //
    // Lo que NO se toca es el seguimiento ni el cap: `nakedExposure` se sigue
    // calculando entero porque `resolveNakedNotionalBreach` se alimenta de su
    // `tier`. Silenciar el detector habria desactivado el limite de riesgo, que
    // es justo la pieza que faltaba cuando pp27 sostuvo $53.90 desnudos.
    // Y solo mientras esté LEJOS del cap. Cerca deja de ser diseño: es el
    // preludio de una intervención.
    //
    // Medido en pp28: de 5 episodios, 4 eran ruido y el quinto precedió al
    // `naked_notional_cap_exceeded` del 2026-09-23 01:13, que corto el short de
    // 0.09330 a 0.06420. Callarlos todos habria dejado esa intervencion sin
    // aviso previo — cambiar ruido por sordera no es una mejora.
    const nakedCapUsd = resolveNakedNotionalCapUsd(activeProtection, metrics.poolValueUsd);
    const farFromCap = !(nakedCapUsd > 0)
      || Math.abs(exposureUsd) < nakedCapUsd * NAKED_ALERT_CAP_PROXIMITY;

    const divergenceByDesign = (isRangeExitLive
      && farFromCap
      && (rangeExitDecision?.gate === 'inside_range_hold'
        || rangeExitDecision?.gate === 'outside_range_hold'))
      || (isTerminalLive && farFromCap && terminalResult.divergenceByDesign);

    nextState.nakedExposureSince = nakedExposure.since;
    nextState.nakedExposureTier = nakedExposure.tier;
    nextState.nakedExposureByDesign = divergenceByDesign;
    nextState.nakedNotionalUsd = nakedExposure.material ? Math.abs(exposureUsd) : 0;

    // Tope de exposicion direccional: limite de RIESGO, por encima de la
    // politica. Ninguna de las tres lo tenia, y por eso `upper_exit_latched`
    // pudo sostener $53.90 desnudos sin que nada lo contradijera.
    //
    // Sobrescribe el `hold` de la politica, pero NO los gates de riesgo
    // (risk_paused / margin_pending), ni el min-dwell, ni el preflight, ni el
    // bloqueo por baja confianza del modelo: crecer la cobertura sobre datos
    // en los que no confiamos seria cambiar un riesgo por otro.
    const nakedBreach = resolveNakedNotionalBreach({
      nakedNotionalUsd: exposureUsd,
      poolValueUsd: metrics.poolValueUsd,
      tier: nakedExposure.tier,
      protection: activeProtection,
    });
    nextState.nakedNotionalCapUsd = nakedBreach.capUsd;
    const capOverridesPolicy = nakedBreach.breached && rebalanceDecision.decision === 'hold';

    // A donde lleva el cap cuando interviene. Se calcula AQUI, antes de
    // persistir el estado, porque la politica tiene que enterarse de que su
    // ancla cambio.
    //
    // Sin eso los dos mecanismos se anulaban. Medido en pp28 el 2026-09-23:
    //
    //   12:18:16  el cap recorta a 0.0959 (no al delta 0.11047): correcto
    //   12:19:43  `commit_incomplete` ve held 0.0959 != committed 0.0785
    //             y reintenta al delta COMPLETO
    //   12:19:48  short en 0.10960 — justo donde el cap trataba de no ponerlo
    //
    // El recorte vivio 92 segundos. La politica interpretaba el movimiento del
    // cap como SU orden incumplida, porque no distingue "me movieron" de "mi
    // orden no aterrizo". Adoptar el valor recortado como `committedTargetQty`
    // convierte la intervencion en el ancla nueva, que es lo que es.
    const capTrimTargetQty = capOverridesPolicy
      ? resolveCapTrimTarget({
        actualQty,
        targetQty: Number(executionMetrics.targetQty),
        currentPrice: hedgePriceUsd,
        capUsd: nakedBreach.capUsd,
      })
      : null;
    if (capOverridesPolicy && isTerminalLive && Number.isFinite(capTrimTargetQty)) {
      // Mismo contrato que range_exit: el recorte del tope es el ancla nueva,
      // no una orden suya incumplida que reintentar.
      nextState.terminalRangePolicyState = {
        ...(nextState.terminalRangePolicyState || {}),
        committedTargetQty: capTrimTargetQty,
      };
    }
    if (capOverridesPolicy && isRangeExitLive && Number.isFinite(capTrimTargetQty)) {
      nextState.rangeExitPolicyState = {
        ...(nextState.rangeExitPolicyState || {}),
        committedTargetQty: capTrimTargetQty,
        // El recorte no es una reentrada: si no aterriza, se reintenta con la
        // regla del delta, como antes de existir el equilibrado.
        committedRule: 'delta',
      };
    }

    const preflight = await this._buildPreflight({
      protection: executionProtection,
      hl,
      strategyState: nextState,
      actualQty,
      currentPrice: hedgePriceUsd,
      tracking: executionTracking || tracking,
      bands: rebalanceDecision.bands,
      decision: rebalanceDecision.decision,
      accountState: liveMarket?.clearinghouseState || null,
      assetContext: liveMarket?.assetContext || null,
      bbo: liveMarket?.bbo || null,
      positionObserved: positionObservation.positionObserved,
      positionReadSource: positionObservation.lastPositionReadSource,
      positionMissingUnconfirmed: positionObservation.positionMissingUnconfirmed,
    });
    // El tope se suma como razon para actuar, sin desactivar los frenos que
    // protegen la ejecucion en si (dwell y confianza del modelo).
    const effectiveShouldRebalance = (shouldRebalance || capOverridesPolicy)
      && !minDwellActive && !confidenceBlocksIncrease;

    this.logger.info?.('delta_neutral_preflight_result', {
      protectionId: activeProtection.id,
      accountId: activeProtection.accountId,
      asset: activeProtection.inferredAsset,
      forceReason: forceReason || null,
      positionObserved: positionObservation.positionObserved,
      positionReadSource: positionObservation.lastPositionReadSource,
      positionMissingUnconfirmed: positionObservation.positionMissingUnconfirmed,
      actualQty,
      targetQty: metrics.targetQty,
      trackingErrorUsd: tracking.trackingErrorUsd,
      withdrawable: preflight.withdrawable ?? null,
      requiredMarginUsd: preflight.requiredMarginUsd ?? null,
      preflightOk: preflight.ok,
      preflightReason: preflight.reason,
      executionSkippedBecause: preflight.executionSkippedBecause,
      // Por que NO se ejecuta pese a `preflightOk`. Sin esto, una cobertura
      // congelada por umbral/dwell/temporizador es indistinguible en los logs
      // de una sana: todos los campos de arriba salen en verde.
      shouldRebalance: effectiveShouldRebalance,
      poolValueUsd: metrics.poolValueUsd ?? null,
      minRebalanceNotionalUsd: Number.isFinite(minRebalanceNotionalUsd) ? minRebalanceNotionalUsd : null,
      driftUsd,
      timerDue,
      minDwellActive,
      centerDeadZonePct: centerDeadZone.pct,
      centerDeadZoneActive: centerDeadZone.active,
      rangePositionPct: centerDeadZone.positionPct,
    });
    if (preflight.reason === 'insufficient_margin') {
      this.logger.warn?.('delta_neutral_insufficient_margin_blocked', {
        protectionId: activeProtection.id,
        accountId: activeProtection.accountId,
        asset: activeProtection.inferredAsset,
        positionObserved: positionObservation.positionObserved,
        positionReadSource: positionObservation.lastPositionReadSource,
        actualQty,
        targetQty: metrics.targetQty,
        trackingErrorUsd: tracking.trackingErrorUsd,
        withdrawable: preflight.withdrawable ?? null,
        requiredMarginUsd: preflight.requiredMarginUsd ?? null,
        slotRawUsd: preflight.slotRawUsd ?? null,
        slotSurplusExtractableUsd: preflight.slotSurplusExtractableUsd ?? null,
        incrementMarginUsd: preflight.incrementMarginUsd ?? null,
      });
    }


    nextState.status = normalizeEvaluationStatus({
      nakedExposureSustained: nakedExposure.tier >= 0 && !divergenceByDesign,
      decision: rebalanceDecision.decision,
      trackingErrorUsd: tracking.trackingErrorUsd,
      riskStatus: forcedStatus,
      preflightStatus: preflight.ok ? null : preflight.status,
      shouldRebalance: effectiveShouldRebalance,
      preflightOk: preflight.ok,
    });
    nextState.lastDecision = rebalanceDecision.decision;
    // El motivo lo pone QUIEN decidio.
    //
    // `range_exit_v1` caia en la rama legacy y quedaba registrada con
    // `within_cost_aware_band` / `drift_exceeds_cost_aware_band`: compuertas de
    // un motor que no la gobierna. Medido en pp28 el 2026-09-23: de 37
    // ejecuciones, CERO llevaban una compuerta suya como motivo. La politica
    // decidia y otro se atribuia el porque, asi que no habia forma de saber que
    // fraccion de las ordenes eran realmente suyas — la respuesta era 0% y el
    // registro no lo dejaba ver.
    nextState.lastDecisionReason = isTerminalLive
      ? (forceReason || terminalResult.decision.gate)
      : isNetProfitLive
      ? netProfitDecision.gate
      : isRangeExitLive
        ? (forceReason || rangeExitDecision.gate)
        : forceReason
          || (rebalanceDecision.decision === 'hold' ? 'within_cost_aware_band' : 'drift_exceeds_cost_aware_band');
    // Quien goberno este tick. `policy` es la politica viva decidiendo por si
    // misma; el resto son mecanismos que la sobrescriben. Sin esto, una
    // politica anulada en el 100% de los ticks se lee igual que una que manda.
    nextState.decisionOwner = 'policy';
    if (forceReason) nextState.decisionOwner = 'force';
    if (capOverridesPolicy) {
      nextState.lastDecision = 'naked_notional_cap';
      nextState.lastDecisionReason = 'naked_notional_cap_exceeded';
      nextState.decisionOwner = 'naked_cap';
    }
    if (confidenceBlocksIncrease) {
      nextState.lastDecision = 'refresh_snapshot';
      nextState.lastDecisionReason = 'low_confidence_model';
      nextState.decisionOwner = 'confidence_gate';
      nextState.truthPending = true;
    } else if (minDwellActive && shouldRebalance) {
      nextState.lastDecision = 'hold';
      nextState.lastDecisionReason = 'min_dwell_active';
      nextState.decisionOwner = 'min_dwell';
      // Solo las senales forzadas se guardan: un trigger por deriva o por
      // precio se vuelve a evaluar solo en el tick siguiente, y marcarlo como
      // pendiente lo convertiria en un forzado permanente que se salta las
      // bandas de coste.
      if (forceRebalance || forceReason === 'boundary_cross') {
        nextState.pendingForceReason = forceReason || 'forced';
      }
    }
    if (forcedStatus === 'margin_pending') {
      nextState.nextEligibleAttemptAt = Date.now() + MARGIN_COOLDOWN_MS;
      nextState.cooldownReason = riskGateReason;
    } else if (preflight.ok) {
      nextState.nextEligibleAttemptAt = null;
      nextState.cooldownReason = null;
    } else {
      nextState.nextEligibleAttemptAt = preflight.status === 'margin_pending'
        ? Date.now() + MARGIN_COOLDOWN_MS
        : strategyState.nextEligibleAttemptAt;
      nextState.cooldownReason = preflight.executionSkippedBecause;
    }
    // Manda sobre el "sin cooldown" de arriba: con una senal pendiente hay una
    // fecha concreta en la que vuelve a ser elegible, y el monitor la necesita
    // para no quedarse esperando al temporizador largo.
    if (nextState.pendingForceReason && minDwellActive) {
      nextState.nextEligibleAttemptAt = Number(nextState.minDwellUntil) || null;
      nextState.cooldownReason = 'min_dwell_active';
    }
    // Un forzado rehidratado (p. ej. `segment_opened` de resetForNewSegment)
    // queda resuelto cuando esta evaluacion forzada termino con datos validos
    // y la politica dijo `hold` o el ajuste cae bajo el minimo de orden. Sin
    // esto cada tick repetiria una evaluacion forzada y, el dia que
    // |delta - held| alcanzara el minimo, saldria una orden que la politica no
    // pondria. Solo los bloqueos transitorios (min-dwell, riesgo/margen,
    // confianza baja, cooldown, spread...) lo conservan; las salidas tempranas
    // (snapshot pendiente/invalido, spot stale, lock) ya lo conservan arriba.
    const forcedPolicyHold = !capOverridesPolicy
      && (rebalanceDecision.decision === 'hold' || !shouldRebalance);
    const forcedBelowMinimum = preflight.reason === 'below_min_order_notional';
    if (forceRebalance
      && nextState.pendingForceReason
      && !minDwellActive
      && !forcedStatus
      && !confidenceBlocksIncrease
      && (forcedBelowMinimum || (preflight.ok && forcedPolicyHold))) {
      nextState.pendingForceReason = null;
    }
    if (forcedStatus) {
      if ((forcedStatus === 'risk_paused' || forcedStatus === 'margin_pending') && isReduceOnlyPath) {
        nextState.lastDecision = 'risk_paused_reduce';
        nextState.lastDecisionReason = 'risk_paused_reduce_only';
        nextState.decisionOwner = 'risk_gate';
      } else {
        nextState.lastDecision = 'hold';
        nextState.lastDecisionReason = forcedStatus === 'risk_paused' ? 'risk_paused' : 'margin_pending';
      }
    }

    // Aviso de exposicion direccional. Antes esto era un `warn` por tick que
    // nadie consumia: 5.265 emisiones en 3 horas, todas identicas, ninguna
    // entregada. El detector funcionaba; lo que faltaba era que la senal
    // sobreviviera hasta un humano. Ahora el episodio tiene principio, duracion
    // y escalones, y solo se avisa al CRUZAR uno — 3 avisos por episodio en vez
    // de miles. Va aqui y no donde se calcula porque necesita la decision ya
    // resuelta: sin el motivo, la alerta no dice que hacer.
    if (nakedExposure.escalated && !divergenceByDesign) {
      const usd = Math.abs(exposureUsd);
      const minutos = Math.round(nakedExposure.elapsedMs / 60_000);
      this.logger.warn?.('delta_neutral_naked_exposure', {
        protectionId: activeProtection.id,
        accountId: activeProtection.accountId,
        asset: activeProtection.inferredAsset,
        severity: nakedExposure.severity,
        nakedNotionalUsd: usd,
        poolValueUsd: Number(metrics.poolValueUsd) || null,
        elapsedMinutes: minutos,
        targetQty: Number(metrics.targetQty),
        actualQty,
        coverageRatioPct: nextState.coverageRatioPct,
        decision: nextState.lastDecision,
        decisionReason: nextState.lastDecisionReason,
      });
      // Registro durable ANTES de intentar el envio. Telegram ya fallo 24 de 24
      // veces sin dejar rastro: si el unico canal es tambien el unico registro,
      // un canal caido borra la evidencia. La fila queda aunque el mensaje no
      // salga, y es lo que alimenta /api/health y /metrics.
      this.hedgeAlertsRepo.create({
        protectedPoolId: activeProtection.id,
        alertType: 'naked_exposure',
        severity: nakedExposure.severity,
        episodeStartedAt: nakedExposure.since,
        message: `Exposicion direccional sin cubrir: $${usd.toFixed(2)} desde hace ${minutos} min`,
        details: {
          nakedNotionalUsd: usd,
          poolValueUsd: Number(metrics.poolValueUsd) || null,
          targetQty: Number(metrics.targetQty),
          actualQty,
          coverageRatioPct: nextState.coverageRatioPct,
          decision: nextState.lastDecision,
          decisionReason: nextState.lastDecisionReason,
          asset: activeProtection.inferredAsset,
          accountId: activeProtection.accountId,
        },
      }).catch((err) => {
        this.logger.warn?.('hedge_alert_persist_failed', {
          protectionId: activeProtection.id,
          error: err.message,
        });
      });

      this._notifyBlock(activeProtection, {
        blockType: 'naked_exposure',
        reason: `Exposicion direccional sin cubrir: $${usd.toFixed(2)} desde hace ${minutos} min`,
        extra: {
          severidad: nakedExposure.severity,
          nakedNotionalUsd: usd,
          targetQty: Number(metrics.targetQty),
          actualQty,
          motivo: nextState.lastDecisionReason || null,
        },
      }).catch(() => {});
    } else if (exposureWasMaterial && !nakedExposure.material) {
      this.logger.info?.('delta_neutral_naked_exposure_cleared', {
        protectionId: activeProtection.id,
        accountId: activeProtection.accountId,
        asset: activeProtection.inferredAsset,
        durationMinutes: Math.round(
          (Date.now() - Number(strategyState.nakedExposureSince)) / 60_000
        ),
      });
      this.hedgeAlertsRepo.resolveOpenByType({
        protectedPoolId: activeProtection.id,
        alertType: 'naked_exposure',
      }).catch((err) => {
        this.logger.warn?.('hedge_alert_resolve_failed', {
          protectionId: activeProtection.id,
          error: err.message,
        });
      });
    }

    await this.repo.updateStrategyState(activeProtection.userId, activeProtection.id, {
      strategyState: nextState,
      priceCurrent: currentPrice,
      hedgeSize: actualQty,
      hedgeNotionalUsd: actualQty * hedgePriceUsd,
      snapshotStatus: snapshotMeta.validation.status,
      snapshotFreshAt: snapshotMeta.snapshotFreshAt,
      snapshotHash: snapshotMeta.snapshotHash,
      nextEligibleAttemptAt: nextState.nextEligibleAttemptAt,
      cooldownReason: nextState.cooldownReason,
      lastDecision: nextState.lastDecision,
      lastDecisionReason: nextState.lastDecisionReason,
      trackingErrorQty: tracking.trackingErrorQty,
      trackingErrorUsd: tracking.trackingErrorUsd,
      executionMode: activeProtection.executionMode || DEFAULT_EXECUTION_MODE,
    });

    const riskPausedCanReduce = (forcedStatus === 'risk_paused' || forcedStatus === 'margin_pending') && isReduceOnlyPath;

    // Por que NO se ejecuta. Tiene que cubrir las MISMAS ramas que el gate del
    // final de esta funcion, o el log dice que no hubo impedimento cuando si lo
    // hubo.
    //
    // El agujero que esto tapa: bajo zonas legacy, `rebalanceDecision` sale de
    // `resolveRebalanceDecision`, que es drift-contra-banda PURO y no sabe nada
    // del temporizador; quien gatea la ejecucion es `effectiveShouldRebalance`,
    // que si lo incluye. Cuando el drift superaba la banda pero el timer no
    // habia vencido, se registraba `rebalance_full` con `executionSkippedBecause`
    // en NULL — indistinguible de una ejecucion exitosa. pp26 acumulo asi 2.870
    // filas el 2026-09-12 y 2.860 el 09-13 sin ejecutar una sola orden.
    //
    // `decision === 'hold'` NO es un bloqueo: es la politica diciendo que no hay
    // nada que hacer. Ahi el NULL es correcto y se conserva.
    const isLegacyLive = !isNetProfitLive && !isRangeExitLive && !isTerminalLive;
    let executionBlockedBecause = null;
    if (forcedStatus && !riskPausedCanReduce) {
      executionBlockedBecause = riskGateReason;
    } else if (!preflight.ok) {
      executionBlockedBecause = preflight.executionSkippedBecause;
    } else if (!riskPausedCanReduce && rebalanceDecision.decision !== 'hold' && !effectiveShouldRebalance) {
      // `riskPausedCanReduce` queda fuera a proposito: esa rama del gate se
      // salta `effectiveShouldRebalance` y ejecuta el reduce igual.
      executionBlockedBecause = confidenceBlocksIncrease
        ? 'low_confidence_model'
        : minDwellActive
          ? 'min_dwell_active'
          // `legacyDecision.gate` ya trae el motivo exacto que frena
          // (`timer_not_due`, `below_min_notional`, `center_dead_zone`...).
          : (isLegacyLive && legacyDecision?.gate) || 'not_triggered';
    }

    await this._persistDecision(activeProtection, {
      decision: nextState.lastDecision,
      reason: nextState.lastDecisionReason,
      strategyStatus: nextState.status,
      spotSource,
      snapshotStatus: snapshotMeta.validation.status,
      snapshotFreshnessMs: Math.max(Date.now() - Number(snapshotMeta.snapshotFreshAt || Date.now()), 0),
      executionSkippedBecause: executionBlockedBecause,
      executionMode: activeProtection.executionMode || DEFAULT_EXECUTION_MODE,
      estimatedCostUsd: rebalanceDecision.bands.estimatedCostUsd,
      targetQty: isTerminalLive ? terminalReportedTargetQty : metrics.targetQty,
      actualQty,
      trackingErrorQty: tracking.trackingErrorQty,
      trackingErrorUsd: tracking.trackingErrorUsd,
      currentPrice,
      finalStrategyStatus: nextState.status,
      riskGateTriggered,
      liquidationDistancePct: distanceToLiqPct,
      // Recorte por margen: no es un salto, es haber ejecutado MENOS. El
      // preflight ya corrio, asi que el dato esta disponible aqui sin mover
      // nada. Solo vivia en los logs del contenedor, que se pierden en cada
      // rebuild: el panel contaba rechazos y era ciego a los recortes.
      marginClampedFromQty: Number(preflight.maxIncreaseQty) > 0
        ? (Number(preflight.clampedFromQty) || null)
        : null,
      decisionOwner: nextState.decisionOwner || null,
      modelConfidence: nextState.modelConfidence,
      basisSpreadBps: nextState.basisSpreadBps,
      zoneState: nextState.zoneState,
      marketSpreadBps: preflight.spreadBps ?? null,
    });

    // --- Block notifications ---
    if (riskGateTriggered && forcedStatus) {
      const riskBlockType = forcedStatus === 'risk_paused'
        ? 'risk_paused_liq_distance'
        : 'margin_pending_topup';
      this._notifyBlock(activeProtection, {
        blockType: riskBlockType,
        reason: riskGateReason,
        extra: { liquidationDistancePct: distanceToLiqPct },
      }).catch(() => {});
    }
    if (!preflight.ok && effectiveShouldRebalance && rebalanceDecision.decision !== 'hold') {
      const preflightExtra = {};
      if (preflight.reason === 'insufficient_margin') {
        preflightExtra.withdrawable = preflight.withdrawable;
        preflightExtra.requiredMargin = preflight.requiredMarginUsd ?? ((Math.max(Number(tracking.trackingErrorQty || 0), 0) * hedgePriceUsd)
          / Math.max(Number(activeProtection.leverage || 1), 1));
        preflightExtra.positionObserved = positionObservation.positionObserved;
        preflightExtra.actualQty = actualQty;
        preflightExtra.targetQty = metrics.targetQty;
        preflightExtra.positionReadSource = positionObservation.lastPositionReadSource;
      }
      if (preflight.reason === 'spread_too_wide') {
        preflightExtra.spreadBps = liveMarket?.bbo?.spreadBps;
        preflightExtra.maxSpreadBps = executionProtection.maxSpreadBps ?? DEFAULT_MAX_SPREAD_BPS;
      }
      if (preflight.reason === 'estimated_execution_fee_too_high') {
        preflightExtra.estimatedCost = rebalanceDecision.bands?.estimatedCostUsd;
        preflightExtra.maxCost = activeProtection.maxExecutionFeeUsd ?? DEFAULT_MAX_EXECUTION_FEE_USD;
      }
      if (preflight.reason === 'cooldown_active') {
        preflightExtra.cooldownReason = preflight.executionSkippedBecause;
      }
      if (preflight.reason === 'below_min_order_notional') {
        // Lo que se imprime tiene que ser lo que la compuerta JUZGO. El
        // preflight recibe `executionTracking || tracking`: bajo net_profit la
        // orden es una correccion parcial, mas chica que el drift. Imprimir el
        // drift completo daba mensajes que se contradecian solos —"Drift
        // $11.50 / Minimo $11.00" y aun asi bloqueado— porque eran dos
        // cantidades distintas presentadas como la misma.
        const judged = executionTracking || tracking;
        preflightExtra.driftUsd = judged.trackingErrorUsd;
        preflightExtra.minNotionalUsd = resolveMinOrderNotionalUsd(activeProtection);
        if (executionTracking) preflightExtra.fullDriftUsd = tracking.trackingErrorUsd;
      }
      this._notifyBlock(activeProtection, {
        blockType: preflight.reason === 'estimated_execution_fee_too_high' ? 'execution_fee_too_high' : preflight.reason,
        reason: preflight.executionSkippedBecause,
        extra: preflightExtra,
      }).catch(() => {});
    }

    if (riskPausedCanReduce) {
      if (!preflight.ok) return nextState;
      // Reduce permitido — fall through a _executeRebalance
    } else if (forcedStatus
      || !effectiveShouldRebalance
      || (rebalanceDecision.decision === 'hold' && !capOverridesPolicy)
      || !preflight.ok) {
      return nextState;
    }

    const reason = capOverridesPolicy
      ? 'naked_notional_cap'
      : isNetProfitLive || isTerminalLive
        ? policyVersion
        : forceReason
          || (!position && metrics.targetQty > ORPHAN_TARGET_QTY ? 'restart_reconcile' : priceMovePct >= band.effectiveBandPct ? 'price_band' : 'timer_and_drift');
    // La senal pendiente se cobra aqui: se ejecuta con su motivo original y no
    // debe sobrevivir a su propia ejecucion.
    nextState.pendingForceReason = null;
    // El preflight puede haber recortado el incremento a lo que el colateral
    // aguanta. Entrar parcial y completar en el tick siguiente domina a no
    // entrar: es la diferencia entre el 60% y el 0% de cobertura.
    // El cap RECORTA, no reinicia. Llevar al delta completo imponia descubierto
    // cero —el objetivo de otra politica— y bajo `range_exit_v1` re-anclaba la
    // cobertura donde el cap la interrumpio. Ver `resolveCapTrimTarget`.
    const capTrimmedMetrics = capOverridesPolicy && Number.isFinite(capTrimTargetQty)
      ? { ...executionMetrics, targetQty: capTrimTargetQty }
      : executionMetrics;
    const clampedMetrics = Number(preflight.maxIncreaseQty) > 0
      ? {
        ...capTrimmedMetrics,
        targetQty: actualQty + Number(preflight.maxIncreaseQty),
        // Lo que se PRETENDIA, para que el ancla no adopte el recorte por
        // margen como si fuera la orden cumplida. Entrar parcial y completar
        // en el tick siguiente es el diseno; darlo por bueno lo anularia.
        policyTargetQty: Number(capTrimmedMetrics.targetQty),
      }
      : capTrimmedMetrics;
    if (clampedMetrics !== capTrimmedMetrics) {
      this.logger.info?.('delta_neutral_increase_clamped_to_margin', {
        protectionId: activeProtection.id,
        accountId: activeProtection.accountId,
        asset: activeProtection.inferredAsset,
        requestedIncreaseQty: Number(preflight.clampedFromQty) || null,
        grantedIncreaseQty: Number(preflight.maxIncreaseQty),
        affordableNotionalUsd: Number(preflight.affordableNotionalUsd) || null,
        withdrawable: preflight.withdrawable ?? null,
      });
    }
    return this._executeRebalance({
      protection: executionProtection,
      tradingService,
      hl,
      position,
      actualQty,
      currentPrice,
      hedgePriceUsd,
      metrics: clampedMetrics,
      band,
      strategyState: nextState,
      reason,
      riskReduction: riskPausedCanReduce,
    });
  },
};

module.exports = { evaluateMethods };

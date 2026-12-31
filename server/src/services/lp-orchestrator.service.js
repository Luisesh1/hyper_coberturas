/**
 * lp-orchestrator.service.js
 *
 * Capa delgada de coordinación que gestiona el ciclo de vida de un LP a
 * través del tiempo. NUNCA firma transacciones — solo evalúa, contabiliza,
 * persiste decisiones y notifica al usuario.
 *
 * Patrón de DI igual que `protected-pool-refresh.service.js` y
 * `protected-pool-dynamic.service.js`.
 */

const config = require('../config');
const db = require('../db');
const lpOrchestratorRepository = require('../repositories/lp-orchestrator.repository');
const lpOrchestratorSegmentRepository = require('../repositories/lp-orchestrator-segment.repository');
const protectedPoolDeltaRebalanceRepository = require('../repositories/protected-pool-delta-rebalance.repository');
const protectedPoolRepository = require('../repositories/protected-uniswap-pool.repository');
const uniswapService = require('./uniswap.service');
const positionActionsService = require('./uniswap-position-actions.service');
const uniswapProtectionService = require('./uniswap-protection.service');
const walletPurposeService = require('./wallet-purpose/wallet-purpose.service');
const protectedPoolRefreshService = require('./protected-pool-refresh.service');
const protectedPoolDeltaNeutralService = require('./protected-pool-delta-neutral.service');
const { loadWalletPoolSnapshot } = require('./uniswap/actions/helpers');
const logger = require('./logger.service');
const onChainManager = require('./onchain-manager.service');
const { ValidationError, ExternalServiceError } = require('../errors/app-error');
const { computeSnapshotHash } = require('./delta-neutral-snapshot.service');
const gasCalibration = require('./cross-chain/gas-calibration');
const { rpcSender } = require('./cross-chain/fee-oracle');
const { getNetworkConfig } = require('./uniswap/networks');

function observeFinalizedGas(network, txHashes) {
  if (!network || !txHashes?.length) return;
  Promise.resolve()
    .then(() => gasCalibration.observeTxHashes({
      network,
      provider: rpcSender(onChainManager.getProvider(getNetworkConfig(network), { scope: 'cross-chain' })),
      txHashes,
    }))
    .catch((err) => logger.warn('lp_orchestrator_gas_observation_failed', { network, error: err?.message }));
}

// ABIs mínimos usados por `_inspectPositionTokensOwed` y el chequeo
// directo `ownerOf`. NO toca otras funciones del PositionManager.
const V3_POSITION_MANAGER_ABI_MIN = [
  'function ownerOf(uint256 tokenId) view returns (address)',
  'function positions(uint256 tokenId) view returns (uint96 nonce, address operator, address token0, address token1, uint24 fee, int24 tickLower, int24 tickUpper, uint128 liquidity, uint256 feeGrowthInside0LastX128, uint256 feeGrowthInside1LastX128, uint128 tokensOwed0, uint128 tokensOwed1)',
];
const V4_POSITION_MANAGER_ABI_MIN = [
  'function ownerOf(uint256 tokenId) view returns (address)',
  'function getPositionLiquidity(uint256 tokenId) view returns (uint128)',
];

function _getRecoveryProvider(network) {
  const networkConfig = uniswapService.SUPPORTED_NETWORKS?.[String(network || '').toLowerCase()];
  if (!networkConfig?.rpcUrl) return null;
  return onChainManager.getProvider(networkConfig, { scope: 'lp-orchestrator-recovery' });
}

const { resolveTerminalRecenterDecision } = require('./lp-orchestrator/terminal-recenter');
const rangeEvaluator = require('./lp-orchestrator/range-evaluator');
const { recommendRangeWidthPct } = require('./lp-orchestrator/range-recommender');
const accounting = require('./lp-orchestrator/accounting');
const LpOrchestratorCostEstimator = require('./lp-orchestrator/cost-estimator');
const verifier = require('./lp-orchestrator/verifier');
const LpOrchestratorNotifier = require('./lp-orchestrator/notifier');
const protectionRecovery = require('./lp-orchestrator/protection-recovery');
const redeployHedgeAdapter = require('./lp-orchestrator/redeploy-hedge');
const lpRedeployRepository = require('../repositories/lp-redeploy.repository');
const {
  SEGMENT_OPENING_ACTIONS,
  SEGMENT_CLOSING_ACTIONS,
  subtractAccounting,
  classifyCloseReason,
  estimateSigningDriftUsd,
  resolveVolatileTokenIndex,
  summarizeCoverage,
} = require('./lp-orchestrator/segments');

// Un ajuste que lleva más de esto en `closing` con la posición vieja aún
// con liquidez se da por abandonado (firma cancelada) y el tramo vuelve a `open`.
const CLOSING_ABANDON_MS = 30 * 60_000;
const FAILED_COOLDOWN_MS = 60 * 60 * 1000; // 1 h tras drift detectado
const POSITION_MISSING_CONFIRMATIONS = config.deltaNeutral.positionMissingConfirmations || 2;
const POSITION_MISSING_CONFIRMATION_GAP_MS = config.deltaNeutral.positionMissingConfirmationGapMs || (3 * 60_000);

class LpOrchestratorService {
  constructor(deps = {}) {
    this.repo = deps.lpOrchestratorRepository || lpOrchestratorRepository;
    this.segmentRepo = deps.segmentRepository || lpOrchestratorSegmentRepository;
    this.rebalanceRepo = deps.rebalanceRepository || protectedPoolDeltaRebalanceRepository;
    this.protectedPoolRepo = deps.protectedPoolRepository || protectedPoolRepository;
    this.uniswapService = deps.uniswapService || uniswapService;
    this.positionActionsService = deps.positionActionsService || positionActionsService;
    this.uniswapProtectionService = deps.uniswapProtectionService || uniswapProtectionService;
    this.walletPurposeService = deps.walletPurposeService || walletPurposeService;
    this.protectedPoolRefreshService = deps.protectedPoolRefreshService || protectedPoolRefreshService;
    this.protectedPoolDeltaNeutralService = deps.protectedPoolDeltaNeutralService || protectedPoolDeltaNeutralService;
    this.loadWalletPoolSnapshot = deps.loadWalletPoolSnapshot || loadWalletPoolSnapshot;
    this.rangeEvaluator = deps.rangeEvaluator || rangeEvaluator;
    this.accounting = deps.accounting || accounting;
    this.costEstimator = deps.costEstimator || new LpOrchestratorCostEstimator({
      positionActionsService: this.positionActionsService,
      logger: deps.logger || logger,
    });
    this.verifier = deps.verifier || verifier;
    this.protectionRecovery = deps.protectionRecovery || protectionRecovery;
    this.notifier = deps.notifier || new LpOrchestratorNotifier({ logger: deps.logger || logger });
    this.logger = deps.logger || logger;
    // Redespliegue v3 en dos fases: la fila viva en lp_redeploys es el estado
    // "redesplegando" del LP. El servicio se resuelve al usarlo (ver el final
    // del archivo: el de por defecto se suscribe a sus eventos).
    this.redeployRepo = deps.redeployRepository || lpRedeployRepository;
    this._redeployService = deps.redeployService || null;
    this.redeployHedge = deps.redeployHedgeAdapter || redeployHedgeAdapter;
    // Inyectable para tests: si el caller no pasa `db`, usamos el real.
    // Tests con repos fake pueden pasar un stub que ejecute fn(undefined)
    // (modo no-transaccional) sin tocar el pool pg.
    this._db = deps.db || db;
  }

  /**
   * Ejecuta una secuencia de escrituras dentro de una transacción. Si el
   * `db` inyectado no soporta transacciones (tests con fake), degrada a
   * ejecución directa — los repos aceptan `executor=undefined` y usan el
   * pool global. En prod siempre hay transacción real.
   */
  async _withTransaction(fn) {
    if (this._db && typeof this._db.transaction === 'function') {
      return this._db.transaction(fn);
    }
    return fn(undefined);
  }

  /**
   * Identidad extra del pool v4 para las acciones de posicion. Solo aplica
   * un `tickSpacing` no estandar: el resto de la poolKey (currency0/1, fee,
   * hooks) la lee `loadV4PositionContext` directamente del tokenId on-chain.
   * Devuelve {} en v3 para no ensuciar el payload de las acciones existentes.
   */
  _v4IdentityPayload(orch) {
    if (orch?.version !== 'v4') return {};
    const tickSpacing = orch.strategyConfig?.v4TickSpacing;
    return tickSpacing != null ? { tickSpacing: Number(tickSpacing) } : {};
  }

  async _deactivateLinkedProtection(userId, protectionId, { orchestratorId, reason } = {}) {
    if (!protectionId) return null;
    try {
      const result = await this.uniswapProtectionService.deactivateProtectedPool(userId, protectionId);
      // Pedida pero sin hacer (una evaluacion en curso no solto a tiempo): la
      // proteccion se desactivara sola, pero aun no se puede desvincular ni
      // leer su contabilidad final. El paso falla y se reintenta.
      if (result?.deactivation?.state === 'requested') {
        const pending = new ExternalServiceError(
          'La desactivación de la cobertura sigue pendiente; se reintenta en cuanto termine la evaluación en curso.',
          { protectionId },
        );
        pending.code = 'DEACTIVATION_PENDING';
        throw pending;
      }
      return result;
    } catch (err) {
      this.logger.warn('lp_orchestrator_linked_protection_deactivate_failed', {
        orchestratorId,
        protectionId,
        reason,
        error: err.message,
      });
      throw err;
    }
  }

  // ---------- TRAMOS (segmentos) -------------------------------------------

  /**
   * Tramo vivo (`open`/`closing`) del orquestador, o null. Prefiere el
   * `activeSegmentId` y cae a la búsqueda por estado si apunta a uno cerrado.
   */
  async _loadLiveSegment(orch, executor) {
    if (orch?.activeSegmentId != null) {
      const byId = await this.segmentRepo.getById(orch.id, orch.activeSegmentId, executor);
      if (byId && (byId.status === 'open' || byId.status === 'closing')) return byId;
    }
    return this.segmentRepo.getActive(orch.id, executor);
  }

  /**
   * Índice del token volátil: el snapshot manda y, sin él, los símbolos del
   * orquestador. Los precios del tramo van crudos (token1 por token0).
   */
  _volatileTokenIndex(orch, snapshot) {
    return resolveVolatileTokenIndex({
      token0Symbol: orch?.token0Symbol,
      token1Symbol: orch?.token1Symbol,
      ...(snapshot && typeof snapshot === 'object' ? snapshot : {}),
    });
  }

  /**
   * Rellena `open_price` del tramo vivo con el `priceAtOpen` del snapshot
   * cuando el tramo aún no lo tiene y el snapshot es de su mismo LP. Solo
   * con un precio real (finito y > 0); el repo nunca pisa un valor existente.
   */
  async _fillLiveSegmentOpenPrice(orch, live, pool) {
    if (!live || live.openPrice != null || typeof this.segmentRepo?.fillOpenPrice !== 'function') return;
    if (live.status !== 'open' && live.status !== 'closing') return;
    if (live.positionIdentifier == null || pool?.identifier == null
      || String(live.positionIdentifier) !== String(pool.identifier)) return;
    const raw = pool.priceAtOpen;
    const price = raw == null || raw === '' ? NaN : Number(raw);
    if (!Number.isFinite(price) || price <= 0) return;
    try {
      const filled = await this.segmentRepo.fillOpenPrice(live.id, price);
      if (filled != null) {
        this.logger.info('lp_orchestrator_segment_open_price_filled', {
          orchestratorId: orch.id, segmentId: live.id, openPrice: price,
        });
      }
    } catch (err) {
      this.logger.warn('lp_orchestrator_segment_open_price_fill_failed', {
        orchestratorId: orch.id, segmentId: live.id, error: err.message,
      });
    }
  }

  /**
   * Un finalize que llega cuando el corte ya ocurrió (por reconciliación o
   * por un intento previo): el tramo anterior se cerró como `unknown` y el
   * vivo se abrió sin hashes. Se les pone el motivo y los hashes reales; los
   * repos solo tocan lo que siga como `unknown` / sin hashes.
   */
  async _relabelReconciledCut(orch, live, { action, openReason, txHashes }, executor) {
    const hashes = txHashes?.length ? txHashes : null;
    const segments = await this.segmentRepo.listByOrchestrator(orch.id, executor);
    const predecessor = (segments || []).find((s) => s.seq === live.seq - 1 && s.status === 'closed') || null;
    const write = async (client) => {
      if (predecessor && predecessor.closeReason === 'unknown') {
        const snap = orch.lastEvaluation?.poolSnapshot || null;
        const snapOfOldLp = snap && snap.identifier != null
          && String(snap.identifier) === String(predecessor.positionIdentifier);
        const prePrice = snapOfOldLp && snap.priceCurrent != null && Number.isFinite(Number(snap.priceCurrent))
          ? Number(snap.priceCurrent)
          : predecessor.closePrice;
        await this.segmentRepo.relabelClose(predecessor.id, {
          closeReason: classifyCloseReason({
            action,
            price: prePrice,
            rangeLowerPrice: predecessor.rangeLowerPrice,
            rangeUpperPrice: predecessor.rangeUpperPrice,
            volatileTokenIndex: this._volatileTokenIndex(orch, snap),
          }),
          closeTxHashes: hashes,
        }, client);
      }
      if (!live.openTxHashes || live.openTxHashes.length === 0) {
        await this.segmentRepo.relabelOpen(live.id, { openReason, openTxHashes: hashes }, client);
      }
    };
    if (executor !== undefined) await write(executor);
    else await this._withTransaction(write);
    this.logger.info('lp_orchestrator_segment_cut_relabelled', {
      orchestratorId: orch.id, liveSegmentId: live.id, predecessorId: predecessor?.id ?? null, action,
    });
  }

  /**
   * Cierra el tramo vivo y, si se pide (`openReason`), abre el siguiente, en
   * una sola transacción. Ver «Corte entre tramos» en la spec:
   *
   *  1. Con protección, foto del hedge y de las sombras: lo acumulado hasta
   *     aquí es del tramo que cierra y la foto pasa a ser el baseline.
   *  2. Si cambia el tokenId o se cierra el LP, la deriva del LP viejo hasta
   *     el precio del finalize es del tramo viejo.
   *  3. Cierra el tramo vivo con `acumulado − baseline`.
   *  4. Abre el nuevo con `baselineAccounting = acumulado` (antes de gas y
   *     swaps, que así caen en el tramo nuevo).
   *  5. `active_segment_id`, contabilidad y baselines del orquestador.
   *
   * `accounting` + `skipHedgeSnapshot` los usa el cierre del LP, que ya hizo
   * el flush final del hedge: el paso 1 no se repite.
   *
   * @returns {{ closedSegmentId, openedSegmentId, accounting, strategyState, lastEvaluation, replacedSnapshot }}
   */
  async _cutSegment(orch, {
    action = null,
    closeReason = null,
    finalizePrice = null,
    txHashes = null,
    newSnapshot = null,
    newPositionIdentifier = null,
    openReason = null,
    protectedPoolId,
    accounting: accountingOverride = null,
    skipHedgeSnapshot = false,
    hedgeQty = null,
    executor,
  } = {}) {
    const now = Date.now();
    const live = await this._loadLiveSegment(orch, executor);
    const price = finalizePrice != null && Number.isFinite(Number(finalizePrice)) ? Number(finalizePrice) : null;

    // 1) Foto del hedge (solo con protección vinculada).
    let acc = this.accounting.normalizeAccounting(accountingOverride || orch.accounting);
    let hedgeBaseline = orch.strategyState?.hedgeBaseline || null;
    let shadowBaselines = orch.strategyState?.shadowBaselines || {};
    let currentHedgeQty = hedgeQty != null && Number.isFinite(Number(hedgeQty)) ? Number(hedgeQty) : null;
    let protection = null;
    if (!skipHedgeSnapshot && orch.activeProtectedPoolId) {
      try {
        protection = await this.protectedPoolRepo.getById(orch.userId, orch.activeProtectedPoolId);
        const hedgeState = this.accounting.readHedgeStateFromProtection(protection);
        if (hedgeState) {
          const result = this.accounting.applyHedgeStateDelta(acc, hedgeBaseline, hedgeState);
          acc = result.accounting;
          hedgeBaseline = result.hedgeBaseline;
        }
        const shadowResult = this.accounting.applyShadowStatesDelta(
          acc, shadowBaselines, this.accounting.readShadowStatesFromProtection(protection)
        );
        acc = shadowResult.accounting;
        shadowBaselines = shadowResult.shadowBaselines;
        const lastQty = Number(protection?.strategyState?.lastActualQty);
        if (currentHedgeQty == null && Number.isFinite(lastQty)) currentHedgeQty = lastQty;
      } catch (err) {
        this.logger.warn('lp_orchestrator_segment_hedge_snapshot_failed', {
          orchestratorId: orch.id, protectedPoolId: orch.activeProtectedPoolId, error: err.message,
        });
      }
    }

    // 2) + 3) Cierre del tramo vivo.
    let closePatch = null;
    if (live) {
      const oldSnap = orch.lastEvaluation?.poolSnapshot || null;
      const sameLp = Boolean(oldSnap) && (
        live.positionIdentifier == null || oldSnap.identifier == null
        || String(oldSnap.identifier) === String(live.positionIdentifier)
      );
      const targetIdent = newPositionIdentifier ?? newSnapshot?.identifier ?? null;
      const tokenChanged = targetIdent != null && live.positionIdentifier != null
        && String(targetIdent) !== String(live.positionIdentifier);
      const isClosing = SEGMENT_CLOSING_ACTIONS.has(action);
      const drift = (sameLp && price != null && (tokenChanged || isClosing))
        ? estimateSigningDriftUsd(oldSnap, price)
        : 0;
      if (drift !== 0) acc = this.accounting.applyAccountingDelta(acc, { priceDriftDelta: drift });

      const lastValue = sameLp ? Number(oldSnap.currentValueUsd) : NaN;
      let coverage = null;
      const coveragePoolId = live.protectedPoolId ?? orch.activeProtectedPoolId ?? null;
      if (coveragePoolId != null && typeof this.rebalanceRepo?.listByProtectedPoolId === 'function') {
        try {
          const rows = await this.rebalanceRepo.listByProtectedPoolId(coveragePoolId, { limit: 500 }, executor);
          // summarizeCoverage cuenta todo lo que recibe: solo filas del tramo.
          const inSegment = (rows || []).filter((r) => Number(r.createdAt) >= Number(live.openedAt)
            && Number(r.createdAt) <= now);
          coverage = summarizeCoverage(inSegment, { openedAt: live.openedAt, closedAt: now });
        } catch (err) {
          this.logger.warn('lp_orchestrator_segment_coverage_failed', {
            orchestratorId: orch.id, segmentId: live.id, error: err.message,
          });
        }
      }

      closePatch = {
        closedAt: now,
        closePrice: price ?? (sameLp && Number.isFinite(Number(oldSnap.priceCurrent)) ? Number(oldSnap.priceCurrent) : null),
        closeValueUsd: Number.isFinite(lastValue) ? lastValue + drift : null,
        // El lado se mide con el precio de ANTES del ajuste (última foto del LP
        // viejo): al finalizar el precio suele haber vuelto al rango.
        closeReason: closeReason || classifyCloseReason({
          action,
          price: sameLp && Number.isFinite(Number(oldSnap.priceCurrent)) && oldSnap.priceCurrent != null
            ? Number(oldSnap.priceCurrent)
            : price,
          rangeLowerPrice: live.rangeLowerPrice ?? oldSnap?.rangeLowerPrice,
          rangeUpperPrice: live.rangeUpperPrice ?? oldSnap?.rangeUpperPrice,
          volatileTokenIndex: this._volatileTokenIndex(orch, oldSnap),
        }),
        closeTxHashes: txHashes,
        accounting: subtractAccounting(acc, live.baselineAccounting),
        hedgeCloseQty: currentHedgeQty ?? coverage?.lastQty ?? null,
        coverage,
      };
    }

    // 4) Apertura del tramo nuevo.
    const openIdent = newPositionIdentifier ?? newSnapshot?.identifier ?? null;
    const openPoolId = protectedPoolId !== undefined ? protectedPoolId : (orch.activeProtectedPoolId ?? null);
    const finiteOrNull = (v) => (v != null && Number.isFinite(Number(v)) ? Number(v) : null);
    const openInput = openReason ? {
      orchestratorId: orch.id,
      accuracy: 'exact',
      positionIdentifier: openIdent != null ? String(openIdent) : null,
      poolAddress: newSnapshot?.poolAddress || orch.activePoolAddress || null,
      protectedPoolId: openPoolId,
      policyVersion: protection?.policyVersion || orch.protectionConfig?.policyVersion || null,
      openedAt: now,
      openPrice: finiteOrNull(newSnapshot?.priceCurrent),
      rangeLowerPrice: finiteOrNull(newSnapshot?.rangeLowerPrice),
      rangeUpperPrice: finiteOrNull(newSnapshot?.rangeUpperPrice),
      openValueUsd: finiteOrNull(newSnapshot?.currentValueUsd),
      openAmount0: finiteOrNull(newSnapshot?.positionAmount0 ?? newSnapshot?.amount0),
      openAmount1: finiteOrNull(newSnapshot?.positionAmount1 ?? newSnapshot?.amount1),
      openReason,
      openTxHashes: txHashes,
      baselineAccounting: acc,
      hedgeBaseline,
      shadowBaselines,
      lpBaselineSnapshot: newSnapshot,
      hedgeOpenQty: openPoolId != null ? currentHedgeQty : null,
    } : null;

    // El LP nuevo arranca con su propio snapshot: la siguiente evaluación
    // no compara contra el LP viejo. Solo con un valor usable, o la deriva
    // del primer tick sería el LP entero.
    const prevIdent = orch.lastEvaluation?.poolSnapshot?.identifier;
    const replacedSnapshot = Boolean(openInput && newSnapshot && openIdent != null
      && Number.isFinite(Number(newSnapshot.currentValueUsd))
      && newSnapshot.currentValueUsd != null
      && (prevIdent == null || String(prevIdent) !== String(openIdent)));
    const strategyState = { ...(orch.strategyState || {}), hedgeBaseline, shadowBaselines };
    const lastEvaluation = replacedSnapshot
      ? { ...(orch.lastEvaluation || {}), poolSnapshot: { ...newSnapshot } }
      : orch.lastEvaluation;

    // 5) Escrituras atómicas.
    const write = async (client) => {
      if (live) await this.segmentRepo.close(live.id, closePatch, client);
      const opened = openInput ? await this.segmentRepo.create(openInput, client) : null;
      await this.repo.updateActiveSegment(orch.userId, orch.id, opened?.id ?? null, client);
      await this.repo.updateAccounting(orch.userId, orch.id, acc, client);
      await this.repo.updateStrategyState(orch.userId, orch.id, {
        strategyState,
        ...(replacedSnapshot ? { lastEvaluation } : {}),
      }, client);
      return opened;
    };
    const opened = executor !== undefined ? await write(executor) : await this._withTransaction(write);

    this.logger.info('lp_orchestrator_segment_cut', {
      orchestratorId: orch.id,
      action,
      closedSegmentId: live?.id ?? null,
      closeReason: closePatch?.closeReason ?? null,
      openedSegmentId: opened?.id ?? null,
      openReason,
    });

    return {
      closedSegmentId: live?.id ?? null,
      openedSegmentId: opened?.id ?? null,
      accounting: acc,
      strategyState,
      lastEvaluation,
      replacedSnapshot,
    };
  }

  // ---------- LIFECYCLE: CREATE / ATTACH / KILL / ARCHIVE ------------------

  /**
   * Reserva para coberturas las cuentas que usará, en la transacción de `client`.
   * Falla si alguna no es del usuario o ya es de bots. Con la cobertura
   * desactivada, la de su configuración solo tiene que ser del usuario.
   */
  async _reserveAccounts(client, userId, { accountId = null, protectionConfig = null }) {
    const configured = protectionConfig?.accountId ?? null;
    const isOff = protectionConfig?.enabled === false;
    const ids = [...new Set([accountId, isOff ? null : configured].filter((id) => id != null).map(Number))].sort((a, b) => a - b);
    for (const id of ids) {
      await this.walletPurposeService.claim(client, { userId, accountId: id, purpose: 'hedge' });
    }
    if (isOff && configured != null) await this.walletPurposeService.assertOwnAccount(client, { userId, accountId: configured });
  }

  async createOrchestrator({ userId, ...input }) {
    if (!userId) throw new ValidationError('userId es requerido');
    if (!input.name) throw new ValidationError('name es requerido');
    if (!input.network || !input.version) throw new ValidationError('network y version son requeridos');
    if (!input.walletAddress) throw new ValidationError('walletAddress es requerido');
    if (!input.token0Address || !input.token1Address) {
      throw new ValidationError('token0Address y token1Address son requeridos');
    }
    if (!input.token0Symbol || !input.token1Symbol) {
      throw new ValidationError('token0Symbol y token1Symbol son requeridos');
    }
    if (!Number.isFinite(Number(input.initialTotalUsd)) || Number(input.initialTotalUsd) <= 0) {
      throw new ValidationError('initialTotalUsd debe ser positivo');
    }
    if (!input.strategyConfig || typeof input.strategyConfig !== 'object') {
      throw new ValidationError('strategyConfig es requerido');
    }

    const now = Date.now();
    const record = {
      userId,
      accountId: input.accountId ?? null,
      name: input.name,
      network: input.network,
      version: input.version,
      walletAddress: input.walletAddress,
      token0Address: input.token0Address,
      token1Address: input.token1Address,
      token0Symbol: input.token0Symbol,
      token1Symbol: input.token1Symbol,
      inferredAsset: input.inferredAsset || null,
      feeTier: input.feeTier ?? null,
      phase: 'idle',
      status: 'active',
      initialTotalUsd: Number(input.initialTotalUsd),
      strategyConfig: input.strategyConfig,
      protectionConfig: input.protectionConfig || null,
      strategyState: {},
      lastEvaluation: null,
      lastEvaluationAt: null,
      accounting: { ...this.accounting.DEFAULT_ACCOUNTING },
      creationOperationId: input.creationOperationId ?? null,
      createdAt: now,
      updatedAt: now,
    };
    const id = await this._withTransaction(async (client) => {
      await this._reserveAccounts(client, userId, record);
      return this.repo.create(record, client);
    });

    if (!id) throw new Error('No se pudo crear el orquestador');
    return this.repo.getById(userId, id);
  }

  /**
   * Llamado por la UI tras firmar un create-position. Marca el LP como
   * activo, crea la protección si está configurada y asienta el primer
   * snapshot de contabilidad.
   */
  /**
   * @param {'strict'|'lenient'} [params.protectionFailureMode] Default `strict`:
   *   si la cobertura no se puede crear, el caller debe compensar y abortar —
   *   un orquestador que se cree "protegido" sin hedge opera descubierto.
   *   `lenient` registra el fallo de la protección y sigue: es el
   *   comportamiento que necesita `adoptLp`, donde el LP ya existía antes y
   *   dejarlo sin vincular sería peor que dejarlo sin cobertura.
   */
  /**
   * Snapshot fiable de la posición para crear la cobertura. `finalizeResult`
   * lo trae casi siempre, pero cuando el escaneo post-mint llegó tarde viene
   * vacío. Antes se fabricaba un stub `{identifier, network, version}` que
   * `normalizePoolSnapshot` rechazaba con un mensaje sobre la versión — el
   * LP acababa adjunto y descubierto. Ahora se recarga o se falla claro.
   */
  async _loadProtectionSnapshot(orch, positionIdentifier) {
    return this.loadWalletPoolSnapshot(orch.userId, {
      network: orch.network,
      version: orch.version,
      walletAddress: orch.walletAddress,
      positionIdentifier: String(positionIdentifier),
    });
  }

  async attachLp({
    userId,
    orchestratorId,
    finalizeResult,
    protectionConfig,
    protectionFailureMode = 'strict',
    creationOperationId = null,
    // Adopción de un LP que ya tiene cobertura: se vincula la existente en
    // vez de abrir un segundo short sobre la misma posición.
    existingProtectedPoolId = null,
    // Motivo de apertura del tramo: `create` (saga), `adopt` o `attach`.
    openReason = 'attach',
  }) {
    const orch = await this._loadOrThrow(userId, orchestratorId);
    if (orch.activePositionIdentifier) {
      throw new ValidationError('Este orquestador ya tiene un LP activo. Mátalo antes de adjuntar otro.');
    }

    const newPositionIdentifier = finalizeResult?.positionChanges?.newPositionIdentifier
      || finalizeResult?.positionIdentifier
      || null;
    if (!newPositionIdentifier) {
      throw new ValidationError('No se pudo resolver la nueva positionIdentifier desde finalizeResult');
    }
    let refreshedSnapshot = finalizeResult?.refreshedSnapshot || null;

    let protectedPoolId = existingProtectedPoolId != null ? Number(existingProtectedPoolId) : null;
    if (protectedPoolId == null && protectionConfig && protectionConfig.enabled !== false) {
      try {
        refreshedSnapshot ||= await this._loadProtectionSnapshot(orch, newPositionIdentifier);
        const protectionResult = await this.uniswapProtectionService.createProtectedPool({
          userId,
          pool: refreshedSnapshot,
          accountId: protectionConfig.accountId,
          leverage: protectionConfig.leverage,
          configuredNotionalUsd: protectionConfig.configuredNotionalUsd,
          stopLossDifferencePct: protectionConfig.stopLossDifferencePct,
          protectionMode: 'delta_neutral',
          bandMode: protectionConfig.bandMode,
          baseRebalancePriceMovePct: protectionConfig.baseRebalancePriceMovePct,
          rebalanceIntervalSec: protectionConfig.rebalanceIntervalSec,
          targetHedgeRatio: protectionConfig.targetHedgeRatio,
          minRebalanceNotionalPct: protectionConfig.minRebalanceNotionalPct,
          centerDeadZonePct: protectionConfig.centerDeadZonePct,
          maxSlippageBps: protectionConfig.maxSlippageBps,
          twapMinNotionalUsd: protectionConfig.twapMinNotionalUsd,
          policyVersion: protectionConfig.policyVersion,
          terminalRangeConfig: protectionConfig.terminalRangeConfig,
          executionIntent: protectionConfig.executionIntent,
          activationConfirmed: protectionConfig.activationConfirmed,
          creationOperationId,
        });
        protectedPoolId = protectionResult?.id || protectionResult?.protectedPoolId || null;
      } catch (err) {
        this.logger.warn('lp_orchestrator_protection_creation_failed', {
          orchestratorId,
          protectionFailureMode,
          code: err.code || null,
          error: err.message,
        });
        if (protectionFailureMode === 'strict') {
          // La saga de creación compensa arriba: cierra el hedge si llegó a
          // abrirse y borra el orquestador. Seguir aquí dejaría un
          // orquestador en `lp_active` con `activeProtectedPoolId = null`,
          // es decir operando descubierto mientras la UI lo pinta protegido.
          const failure = new Error(`No se pudo crear la protección: ${err.message}`);
          failure.code = err.code === 'SNAPSHOT_NOT_FOUND'
            ? 'PROTECTION_SNAPSHOT_UNAVAILABLE'
            : 'PROTECTION_CREATION_FAILED';
          failure.cause = err;
          throw failure;
        }
        // `lenient`: el LP quedó creado. El loop lo reintentará (ver
        // protection-recovery) y la UI lo marcará como descubierto.
      }
    }

    const newAccounting = this.accounting.incrementLpCount(orch.accounting);
    let openedSegmentId = null;
    // Commit atómico de estado post-creación de LP: accounting + activeLp +
    // strategyState + log. Si algo falla entre estas escrituras el estado
    // del orquestador quedaría inconsistente con la LP ya creada on-chain.
    await this._withTransaction(async (client) => {
      // Tramo nuevo: su baseline es la contabilidad previa al LP (el +1 de
      // lpCount ya es del tramo). Sin hedge previo: la cobertura es nueva.
      const cut = await this._cutSegment(orch, {
        action: 'attach-lp',
        closeReason: 'unknown',
        txHashes: finalizeResult?.txHashes || null,
        newSnapshot: refreshedSnapshot,
        newPositionIdentifier,
        openReason,
        protectedPoolId,
        accounting: orch.accounting,
        skipHedgeSnapshot: true,
        executor: client,
      });
      openedSegmentId = cut.openedSegmentId;
      await this.repo.updateAccounting(userId, orchestratorId, newAccounting, client);
      await this.repo.updateActiveLp(userId, orchestratorId, {
        activePositionIdentifier: String(newPositionIdentifier),
        activePoolAddress: refreshedSnapshot?.poolAddress || null,
        activeProtectedPoolId: protectedPoolId,
        phase: 'lp_active',
      }, client);
      // Reset del baseline del hedge, del tracking de time-in-range y del
      // reintento de cobertura pendiente: el próximo tick los toma como
      // inicio (sin computar delta) para evitar doble conteo del estado
      // del nuevo hedge / nuevo LP. `protectionRetry` en null es lo que
      // evita que un LP nuevo herede el backoff agotado del anterior — sin
      // esto, matar y re-adjuntar un LP tras 8 fallos deja el nuevo LP
      // igual de bloqueado que el viejo aunque ya no tenga motivo.
      await this.repo.updateStrategyState(userId, orchestratorId, {
        strategyState: {
          ...orch.strategyState,
          hedgeBaseline: null,
          shadowBaselines: {},
          timeTracking: null,
          protectionRetry: null,
        },
      }, client);
      await this.repo.appendActionLog({
        orchestratorId,
        segmentId: openedSegmentId,
        kind: 'attach_lp',
        action: 'create-position',
        positionIdentifier: newPositionIdentifier,
        txHashes: finalizeResult?.txHashes || null,
        snapshotHash: refreshedSnapshot ? computeSnapshotHash(refreshedSnapshot) : null,
        payload: { protectedPoolId, protectionEnabled: !!protectionConfig?.enabled },
        createdAt: Date.now(),
      }, client);
    });

    return this.repo.getById(userId, orchestratorId);
  }

  /**
   * Lee directamente `positions(tokenId)` y `ownerOf(tokenId)` del
   * NonfungiblePositionManager (V3) para detectar el caso "decrease firmada
   * sin collect": liquidity = 0 pero tokensOwed > 0. Si el NFT ya no existe
   * o no es propiedad de la wallet, devuelve `null`. NO usa el scanner
   * indexado por etherscan — es una llamada eth_call directa, mucho más
   * barata y resiliente a fallas del scanner.
   *
   * @param {object} orch
   * @param {string|number|bigint} tokenId
   * @returns {Promise<{ tokenId, owner, liquidity, tokensOwed0, tokensOwed1, hasTokensOwed, hasLiquidity }|null>}
   */
  async _inspectPositionOnChain(orch, tokenId) {
    if (!tokenId) return null;
    const network = String(orch.network || '').toLowerCase();
    const networkConfig = uniswapService.SUPPORTED_NETWORKS?.[network];
    const version = String(orch.version || '').toLowerCase();
    const pmAddress = networkConfig?.deployments?.[version]?.positionManager;
    if (!networkConfig || !pmAddress) return null;
    const provider = _getRecoveryProvider(network);
    if (!provider) return null;

    try {
      // V4 no expone `positions()` con la misma forma que V3: leemos owner y
      // liquidez directamente. En v4 no hay `tokensOwed` (decrease y collect
      // van en la misma tx), pero la liquidez SÍ hay que leerla: suponer 0
      // hacía que un scan degradado (RPC 429) declarara cerrado un LP vivo.
      if (version === 'v4') {
        const pm = onChainManager.getContract({ runner: provider, address: pmAddress, abi: V4_POSITION_MANAGER_ABI_MIN });
        const owner = await pm.ownerOf(BigInt(tokenId));
        if (String(owner).toLowerCase() !== String(orch.walletAddress).toLowerCase()) {
          return null;
        }
        const liquidity = BigInt(await pm.getPositionLiquidity(BigInt(tokenId)));
        return {
          tokenId: String(tokenId),
          owner,
          liquidity,
          tokensOwed0: 0n,
          tokensOwed1: 0n,
          hasTokensOwed: false,
          hasLiquidity: liquidity > 0n,
        };
      }

      // Multicall3: ownerOf + positions en 1 sola RPC. Si la red no
      // soporta Multicall3 caemos al path legacy con 2 calls paralelas.
      let owner;
      let pos;
      try {
        const batch = await onChainManager.aggregate({
          networkConfig,
          scope: 'lp-orchestrator-inspect',
          calls: [
            { target: pmAddress, abi: V3_POSITION_MANAGER_ABI_MIN, method: 'ownerOf', args: [BigInt(tokenId)] },
            { target: pmAddress, abi: V3_POSITION_MANAGER_ABI_MIN, method: 'positions', args: [BigInt(tokenId)] },
          ],
        });
        owner = batch[0].value;
        pos = batch[1].value;
      } catch (mcErr) {
        this.logger.warn('lp_orchestrator_inspect_multicall_fallback', {
          orchestratorId: orch.id,
          tokenId: String(tokenId),
          network,
          error: mcErr?.message,
          code: mcErr?.code,
        });
        const pm = onChainManager.getContract({ runner: provider, address: pmAddress, abi: V3_POSITION_MANAGER_ABI_MIN });
        [owner, pos] = await Promise.all([
          pm.ownerOf(BigInt(tokenId)),
          pm.positions(BigInt(tokenId)),
        ]);
      }
      if (String(owner).toLowerCase() !== String(orch.walletAddress).toLowerCase()) {
        return null;
      }
      const liquidity = BigInt(pos.liquidity ?? 0);
      const tokensOwed0 = BigInt(pos.tokensOwed0 ?? 0);
      const tokensOwed1 = BigInt(pos.tokensOwed1 ?? 0);
      return {
        tokenId: String(tokenId),
        owner,
        liquidity,
        tokensOwed0,
        tokensOwed1,
        hasTokensOwed: tokensOwed0 > 0n || tokensOwed1 > 0n,
        hasLiquidity: liquidity > 0n,
      };
    } catch (err) {
      // Tx revierte si el NFT fue quemado o no existe — eso ya nos sirve
      // como respuesta ("no hay nada que recuperar acá"). Cualquier otro
      // error lo logueamos y devolvemos null para que el caller no lo
      // confunda con "verificado y vacío".
      const msg = String(err?.message || '');
      if (/nonexistent token|owner query for nonexistent|invalid token id/i.test(msg)) {
        return null;
      }
      this.logger.warn('lp_orchestrator_inspect_position_failed', {
        orchestratorId: orch.id,
        tokenId: String(tokenId),
        network,
        version,
        error: msg.slice(0, 200),
      });
      // Devolvemos un sentinel para que el caller distinga "fallo de RPC"
      // de "verificado y limpio". Lo marcamos con `inspectFailed`.
      return { tokenId: String(tokenId), inspectFailed: true };
    }
  }

  /**
   * Reconcilia el `activePositionIdentifier` del orquestador escaneando la
   * wallet en on-chain. Esto cubre el caso en el que el cliente abortó el
   * `recordTxFinalized` (ej. timeout del HTTP client) tras un modify-range
   * o rebalance que CAMBIÓ el tokenId, dejando al orquestador apuntando a
   * una posición vieja vacía mientras la nueva ya existe en la wallet.
   *
   * Reglas:
   *  - Si la posición actual existe y tiene liquidez > 0 → no toca nada,
   *    devuelve el pool encontrado.
   *  - Si la posición actual está vacía o no existe, busca la posición
   *    MÁS RECIENTE de la misma wallet en la misma red/versión que coincida
   *    con los tokens del orquestador (token0/token1, ignorando orden) y
   *    tenga liquidez > 0. Si la encuentra, actualiza el orquestador y la
   *    devuelve.
   *  - Si NO hay candidato vivo, ANTES de declarar alreadyClosed verifica
   *    on-chain `positions(oldIdentifier).tokensOwed`: si > 0, devuelve
   *    `{ pool: null, needsCollect: { tokenId, tokensOwed0, tokensOwed1 } }`
   *    para que el caller pueda preparar un `collect-fees` en lugar de
   *    archivar el orquestador y dejar los fondos atascados.
   *  - Si el scan on-chain falla (RPC down, timeout), devuelve
   *    `{ pool: null, reconciled: false, scanFailed: true }`. El caller
   *    debe abortar la decisión y mostrar un error temporal al usuario en
   *    lugar de asumir "wallet vacía".
   *
   * @param {object} orch
   * @returns {Promise<{ pool: object|null, reconciled: boolean, oldIdentifier: string|null, scanFailed?: boolean, needsCollect?: object }>}
   */
  async _reconcileActivePosition(orch) {
    const oldIdentifier = orch.activePositionIdentifier || null;
    let scanResult;
    let scanFailed = false;
    try {
      scanResult = await this.uniswapService.scanPoolsCreatedByWallet({
        userId: orch.userId,
        wallet: orch.walletAddress,
        network: orch.network,
        version: orch.version,
      });
    } catch (err) {
      this.logger.warn('lp_orchestrator_reconcile_scan_failed', {
        orchestratorId: orch.id,
        error: err.message,
      });
      scanFailed = true;
    }

    const pools = Array.isArray(scanResult?.pools) ? scanResult.pools : [];
    const hasLiquidity = (p) => {
      try { return BigInt(p?.liquidity || 0) > 0n; } catch { return Number(p?.liquidity || 0) > 0; }
    };

    // 1) Si la posición actual sigue viva, ya estamos.
    if (!scanFailed && oldIdentifier) {
      const current = pools.find((p) => String(p.identifier || '') === String(oldIdentifier));
      if (current && hasLiquidity(current)) {
        return { pool: current, reconciled: false, oldIdentifier };
      }
    }

    // 2) Buscar candidata: misma wallet, mismo par (en cualquier orden),
    //    misma fee tier si está definida, liquidez > 0, la más reciente.
    //    Si el scan falló, saltamos directo al fallback on-chain del NFT
    //    específico (paso 3) sin asumir que la wallet está vacía.
    const lc = (s) => String(s || '').toLowerCase();
    const tokenA = lc(orch.token0Address);
    const tokenB = lc(orch.token1Address);
    const expectedFee = orch.feeTier != null ? Number(orch.feeTier) : null;

    let newest = null;
    if (!scanFailed) {
      const candidates = pools.filter((p) => {
        if (!hasLiquidity(p)) return false;
        const t0 = lc(p.token0?.address);
        const t1 = lc(p.token1?.address);
        const matchesPair = (t0 === tokenA && t1 === tokenB) || (t0 === tokenB && t1 === tokenA);
        if (!matchesPair) return false;
        if (expectedFee != null && p.feeTier != null && Number(p.feeTier) !== expectedFee) return false;
        return true;
      });

      candidates.sort((a, b) => (Number(b.openedAt || b.createdAt || 0) - Number(a.openedAt || a.createdAt || 0)));
      newest = candidates[0] || null;
    }

    if (!newest) {
      // 3) No encontramos un candidato vivo en el scan. Antes de declarar
      //    "LP cerrado", consultamos directamente el NFT en la chain:
      //    si liquidity=0 PERO tokensOwed>0, los fondos están atascados
      //    esperando un collect() — NO debemos archivar el orquestador.
      //    Esto es exactamente el caso del bug que perdió tus fondos en el
      //    orquestador "glglgl" #11 (NFT 5412248).
      const inspection = oldIdentifier ? await this._inspectPositionOnChain(orch, oldIdentifier) : null;

      if (inspection?.inspectFailed) {
        // El RPC también falló al consultar el NFT específico. NO podemos
        // tomar una decisión segura — devolvemos scanFailed para que el
        // caller aborte y muestre un error temporal al usuario.
        return { pool: null, reconciled: false, oldIdentifier, scanFailed: true };
      }

      if (inspection?.hasTokensOwed) {
        this.logger.warn('lp_orchestrator_position_needs_collect', {
          orchestratorId: orch.id,
          tokenId: inspection.tokenId,
          tokensOwed0: inspection.tokensOwed0.toString(),
          tokensOwed1: inspection.tokensOwed1.toString(),
        });
        await this.repo.appendActionLog({
          orchestratorId: orch.id,
          segmentId: orch.activeSegmentId ?? null,
          kind: 'recovery',
          reason: 'needs_collect_detected',
          payload: {
            tokenId: inspection.tokenId,
            tokensOwed0: inspection.tokensOwed0.toString(),
            tokensOwed1: inspection.tokensOwed1.toString(),
          },
          createdAt: Date.now(),
        });
        return {
          pool: null,
          reconciled: false,
          oldIdentifier,
          needsCollect: {
            tokenId: inspection.tokenId,
            owner: inspection.owner,
            tokensOwed0: inspection.tokensOwed0.toString(),
            tokensOwed1: inspection.tokensOwed1.toString(),
          },
        };
      }

      if (inspection?.hasLiquidity) {
        // El scan no listó la posición (típicamente porque su `ownerOf` falló
        // por un RPC saturado y se descartó en silencio), pero la lectura
        // directa confirma que sigue siendo nuestra y con liquidez: el LP
        // está VIVO. Nunca declararlo cerrado.
        this.logger.warn('lp_orchestrator_reconcile_scan_missed_live_position', {
          orchestratorId: orch.id,
          tokenId: inspection.tokenId,
          scanFailed,
          liquidity: inspection.liquidity.toString(),
        });
        return {
          pool: {
            identifier: String(oldIdentifier),
            liquidity: inspection.liquidity.toString(),
            fromInspection: true,
          },
          reconciled: false,
          oldIdentifier,
        };
      }

      if (scanFailed) {
        // Scan falló y la inspección directa del NFT (a) no encontró
        // tokensOwed o (b) devolvió null porque el NFT no nos pertenece.
        // Si ni siquiera la inspección directa nos confirmó que está vacío,
        // marcamos scanFailed para no romper nada por error.
        if (!inspection) {
          return { pool: null, reconciled: false, oldIdentifier, scanFailed: true };
        }
      }

      // El NFT existe y está completamente vacío (liquidity=0,
      // tokensOwed=0), o el NFT ya no nos pertenece. Camino seguro:
      // declarar alreadyClosed.
      return { pool: null, reconciled: false, oldIdentifier };
    }

    if (oldIdentifier && String(newest.identifier) === String(oldIdentifier)) {
      // El identificador no cambió, solo confirmamos que existe.
      return { pool: newest, reconciled: false, oldIdentifier };
    }

    // 4) Es una nueva posición distinta — actualizar el orquestador.
    //    Replicamos lo que haría `recordTxFinalized` para que la
    //    contabilidad quede coherente cuando el cliente no pudo registrar
    //    el cambio (timeout, navegador cerrado, etc.):
    //      - incrementamos lpCount (cuenta como un nuevo LP)
    //      - actualizamos activePositionIdentifier + activePoolAddress
    //      - si venía de failed, volvemos a lp_active
    //      - si hay protección activa, disparamos el refresh del hedge
    //      - logueamos en action_log como recovery con detalle
    // Commit atómico: tramo + accounting + activeLp + phase + log. El finalize
    // no llegó, así que el corte no sabe por qué cambió el LP (`unknown`).
    let newAccounting = null;
    let reconciledSegmentId = orch.activeSegmentId ?? null;
    await this._withTransaction(async (client) => {
      const cut = await this._cutSegment(orch, {
        action: null,
        closeReason: 'unknown',
        finalizePrice: newest.priceCurrent,
        newSnapshot: newest,
        newPositionIdentifier: String(newest.identifier),
        openReason: 'rerange',
        executor: client,
      });
      reconciledSegmentId = cut.openedSegmentId;
      newAccounting = this.accounting.incrementLpCount(cut.accounting);
      await this.repo.updateAccounting(orch.userId, orch.id, newAccounting, client);
      await this.repo.updateActiveLp(orch.userId, orch.id, {
        activePositionIdentifier: String(newest.identifier),
        activePoolAddress: newest.poolAddress || orch.activePoolAddress,
        activeProtectedPoolId: orch.activeProtectedPoolId,
      }, client);
      if (orch.phase === 'failed') {
        await this.repo.updatePhase(orch.userId, orch.id, {
          phase: 'lp_active',
          lastError: null,
          nextEligibleAttemptAt: null,
          cooldownReason: null,
        }, client);
      }
    });
    // Refresh del hedge cuando hay protección, igual que recordTxFinalized.
    if (orch.activeProtectedPoolId) {
      try {
        await this.protectedPoolRefreshService.refreshProtection(orch.userId, orch.activeProtectedPoolId);
      } catch (err) {
        this.logger.warn('lp_orchestrator_reconcile_protection_refresh_failed', {
          orchestratorId: orch.id,
          error: err.message,
        });
      }
    }
    // Invalidar cache del cost-estimator porque el snapshot cambió.
    if (typeof this.costEstimator?.invalidate === 'function') {
      this.costEstimator.invalidate(orch.id);
    }
    await this.repo.appendActionLog({
      orchestratorId: orch.id,
      segmentId: reconciledSegmentId,
      kind: 'recovery',
      reason: 'reconciled_position_identifier',
      payload: {
        oldIdentifier,
        newIdentifier: String(newest.identifier),
        newPoolAddress: newest.poolAddress || null,
        triggeredBy: 'monitor_or_kill_lp',
        appliedLpCount: true,
      },
      createdAt: Date.now(),
    });
    this.logger.info('lp_orchestrator_position_reconciled', {
      orchestratorId: orch.id,
      oldIdentifier,
      newIdentifier: String(newest.identifier),
      lpCount: newAccounting.lpCount,
    });
    return { pool: newest, reconciled: true, oldIdentifier };
  }

  /**
   * Prepara el cierre del LP activo. La acción usada es `close-to-usdc` por
   * defecto (consistente con la decisión de producto: al cerrar al final
   * convertimos a stablecoin). El usuario sigue firmando vía
   * PositionActionModal.
   *
   * Antes de preparar el tx intenta reconciliar el `activePositionIdentifier`
   * con la wallet on-chain — esto cubre el caso en el que el orquestador
   * quedó apuntando a una posición vacía tras un modify-range cuyo
   * `recordTxFinalized` no llegó al backend (timeout del cliente, etc).
   *
   * Si tras reconciliar NO hay ninguna posición viva del par en la wallet,
   * devuelve `{ alreadyClosed: true }` y limpia el `activePositionIdentifier`
   * del orquestador para que el caller pueda archivarlo directamente.
   */
  async killLp({ userId, orchestratorId, mode = 'auto', archiveAfter = false, slippageBps } = {}) {
    const orch = await this._loadOrThrow(userId, orchestratorId);
    if (!orch.activePositionIdentifier) {
      throw new ValidationError('No hay LP activo para cerrar');
    }

    // Intento de recovery: si la posición está vacía o el identificador
    // está desactualizado, intentamos engancharnos a la nueva posición o
    // detectar que ya no hay nada que cerrar.
    const reconcile = await this._reconcileActivePosition(orch);

    if (reconcile.scanFailed) {
      // El RPC está caído / inestable. NO podemos tomar una decisión
      // segura — abortamos el kill con un error temporal en lugar de
      // archivar el orquestador a ciegas (Bug #3 que perdió fondos).
      this.logger.warn('lp_orchestrator_kill_aborted_scan_failed', {
        orchestratorId,
        previousIdentifier: reconcile.oldIdentifier,
      });
      throw new ValidationError(
        'No se pudo verificar el estado del LP en on-chain (RPC inestable). '
        + 'Esperá unos segundos y volvé a intentar antes de archivar.'
      );
    }

    // Con mode 'usdc' el cierre normal ya cobra lo pendiente y además lo
    // convierte: mandarlo a collect-fees dejaría los tokens sin convertir.
    if (reconcile.needsCollect && mode !== 'usdc') {
      // La posición tiene `tokensOwed > 0` (decrease firmado sin collect).
      // En vez de declarar alreadyClosed (que dejaría los fondos
      // atascados), preparamos una acción `collect-fees` para que el
      // usuario firme una sola tx y recupere todo. NO limpiamos el
      // identifier hasta que el collect se confirme on-chain via
      // recordTxFinalized.
      this.logger.info('lp_orchestrator_kill_redirected_to_collect', {
        orchestratorId,
        tokenId: reconcile.needsCollect.tokenId,
        tokensOwed0: reconcile.needsCollect.tokensOwed0,
        tokensOwed1: reconcile.needsCollect.tokensOwed1,
      });
      const prepareResult = await this.positionActionsService.preparePositionAction({
        action: 'collect-fees',
        payload: {
          network: orch.network,
          version: orch.version,
          walletAddress: orch.walletAddress,
          positionIdentifier: reconcile.needsCollect.tokenId,
          ...this._v4IdentityPayload(orch),
        },
      });
      await this.repo.appendActionLog({
        orchestratorId,
        segmentId: orch.activeSegmentId ?? null,
        kind: 'kill_lp',
        action: 'collect-fees',
        positionIdentifier: reconcile.needsCollect.tokenId,
        payload: {
          mode,
          redirectedToCollect: true,
          reason: 'tokens_owed_pending_collect',
          tokensOwed0: reconcile.needsCollect.tokensOwed0,
          tokensOwed1: reconcile.needsCollect.tokensOwed1,
        },
        createdAt: Date.now(),
      });
      return {
        action: 'collect-fees',
        prepareResult,
        needsCollect: true,
        tokensOwed: {
          token0: reconcile.needsCollect.tokensOwed0,
          token1: reconcile.needsCollect.tokensOwed1,
        },
      };
    }

    if (!reconcile.pool && !reconcile.needsCollect) {
      // No hay ninguna posición viva del par en la wallet → el LP ya está
      // cerrado on-chain. Limpiamos el identificador del orquestador para
      // que el `archive` siguiente no falle, y devolvemos un marcador para
      // que el cliente sepa que no hay nada que firmar.
      if (orch.activeProtectedPoolId) {
        await this._deactivateLinkedProtection(userId, orch.activeProtectedPoolId, {
          orchestratorId,
          reason: 'lp_already_closed_on_chain',
        });
      }
      // El LP ya no existe: su tramo se cierra aquí y no se abre otro. Corte,
      // fase idle y log en una sola transacción: sin tramo vivo con el
      // orquestador aún apuntando al LP, ni al revés.
      await this._withTransaction(async (client) => {
        const closedCut = await this._cutSegment(orch, {
          action: null,
          closeReason: 'lp_closed',
          newSnapshot: null,
          executor: client,
        });
        await this.repo.updateActiveLp(userId, orchestratorId, {
          activePositionIdentifier: null,
          activePoolAddress: null,
          activeProtectedPoolId: null,
          phase: 'idle',
        }, client);
        await this.repo.appendActionLog({
          orchestratorId,
          segmentId: closedCut.closedSegmentId,
          kind: 'recovery',
          reason: 'lp_already_closed_on_chain',
          payload: { previousIdentifier: reconcile.oldIdentifier, mode },
          createdAt: Date.now(),
        }, client);
      });
      this.logger.info('lp_orchestrator_kill_skipped_already_closed', {
        orchestratorId,
        previousIdentifier: reconcile.oldIdentifier,
      });
      // "Cerrar y archivar": archivamos en la MISMA petición. Si lo dejáramos
      // al cliente, un timeout del navegador dejaba el LP marcado como
      // cerrado y la cobertura apagada pero el orquestador sin archivar.
      let archived = false;
      if (archiveAfter) {
        await this.archive({ userId, orchestratorId });
        archived = true;
      }
      return { action: null, prepareResult: null, alreadyClosed: true, archived };
    }

    // Releer el orquestador si la reconciliación cambió el identificador.
    const orchEffective = reconcile.reconciled
      ? await this._loadOrThrow(userId, orchestratorId)
      : orch;

    // mode: 'auto' = close-to-usdc si hay stable en el par, sino keep-assets
    // mode: 'usdc' = forzar close-to-usdc, mode: 'keep' = forzar keep-assets
    let action;
    if (mode === 'usdc') action = 'close-to-usdc';
    else if (mode === 'keep') action = 'close-keep-assets';
    else action = this._hasStableInPair(orchEffective) ? 'close-to-usdc' : 'close-keep-assets';

    const positionIdentifier = reconcile.needsCollect?.tokenId ?? orchEffective.activePositionIdentifier;
    const prepareResult = await this.positionActionsService.preparePositionAction({
      action,
      payload: {
        network: orchEffective.network,
        version: orchEffective.version,
        walletAddress: orchEffective.walletAddress,
        positionIdentifier,
        ...this._v4IdentityPayload(orchEffective),
        ...(slippageBps != null ? { slippageBps } : {}),
      },
    });

    await this.repo.appendActionLog({
      orchestratorId,
      segmentId: orch.activeSegmentId ?? null,
      kind: 'kill_lp',
      action,
      positionIdentifier,
      payload: { mode, reconciled: reconcile.reconciled },
      createdAt: Date.now(),
    });

    return { action, prepareResult, reconciled: reconcile.reconciled };
  }

  /**
   * El usuario empezó a firmar un cambio de LP: el tramo vivo pasa a
   * `closing` para que la tarjeta avise y la ausencia temporal del LP viejo
   * no cuente como `position_not_found`. Idempotente.
   */
  async markActionStarted({ userId, orchestratorId, action }) {
    if (!SEGMENT_OPENING_ACTIONS.has(action) && !SEGMENT_CLOSING_ACTIONS.has(action)) {
      throw new ValidationError(`Acción no soportada: ${action}`);
    }
    const orch = await this._loadOrThrow(userId, orchestratorId);
    const live = await this._loadLiveSegment(orch);
    if (live && live.status === 'open') {
      const at = Date.now();
      const marked = await this.segmentRepo.markClosing(live.id, { at });
      if (marked != null) {
        await this.repo.appendActionLog({
          orchestratorId,
          segmentId: live.id,
          kind: 'decision',
          reason: 'action_started',
          payload: { action },
          createdAt: at,
        });
      }
    }
    return this._loadOrThrow(userId, orchestratorId);
  }

  /**
   * Llamado tras firmar y finalizar una acción on-chain. Corre el verifier,
   * actualiza la contabilidad y, si la acción cambió el rango y hay
   * protección activa, dispara el refresh del hedge.
   */
  async recordTxFinalized({ userId, orchestratorId, action, finalizeResult, expected = {}, archiveAfter = false }) {
    const result = await this._recordTxFinalized({ userId, orchestratorId, action, finalizeResult, expected });
    // Cierre + archivo encadenados en el servidor: si el cliente corta por
    // timeout, el archivo igual ocurre (y un reintento es idempotente).
    const isClose = action === 'close-keep-assets' || action === 'close-to-usdc';
    const orchAfter = result?.orchestrator;
    if (
      archiveAfter
      && isClose
      && result?.verification?.ok !== false
      && orchAfter
      && !orchAfter.activePositionIdentifier
      && orchAfter.status !== 'archived'
    ) {
      try {
        const archivedOrch = await this.archive({ userId, orchestratorId });
        return { ...result, orchestrator: archivedOrch, archived: true };
      } catch (err) {
        this.logger.warn('lp_orchestrator_archive_after_close_failed', {
          orchestratorId,
          action,
          error: err.message,
        });
        return { ...result, archived: false, archiveError: err.message };
      }
    }
    return { ...result, archived: false };
  }

  async _recordTxFinalized({ userId, orchestratorId, action, finalizeResult, expected = {} }) {
    let orch = await this._loadOrThrow(userId, orchestratorId);

    // Idempotencia: si ya registramos un tx_finalized con cualquiera de
    // los mismos txHashes, evitamos volver a aplicar costos / lpCount.
    // Esto cubre el caso en el que el cliente reintenta tras un timeout
    // (HTTP 4 min de timeout pero la op tomó >5 min, etc).
    const incomingTxHashes = Array.isArray(finalizeResult?.txHashes)
      ? finalizeResult.txHashes.filter(Boolean).map(String)
      : [];
    if (incomingTxHashes.length > 0 && typeof this.repo.findFinalizedByTxHash === 'function') {
      const existing = await this.repo.findFinalizedByTxHash(orchestratorId, incomingTxHashes);
      if (existing) {
        this.logger.info('lp_orchestrator_record_tx_finalized_idempotent_skip', {
          orchestratorId,
          existingLogId: existing.id,
          txHashes: incomingTxHashes,
        });
        return {
          verification: { ok: true, severity: null, drifts: [] },
          orchestrator: orch,
          alreadyRecorded: true,
        };
      }
    }

    // Calibra el oráculo de comisiones con el gas real de estas txs. Fuera
    // del camino crítico: un fallo solo se registra.
    observeFinalizedGas(orch.network, incomingTxHashes);

    await this.repo.updatePhase(userId, orchestratorId, { phase: 'verifying' });

    const refreshedSnapshot = finalizeResult?.refreshedSnapshot || null;
    const verification = this.verifier.verifyExpectedState({
      action,
      expected,
      refreshedSnapshot,
    });

    // Estimar costo realizado del tx (gas + slippage). Usamos los costos
    // estimados que el prepareResult del cliente debió enviar como expected.
    //
    // Para increase-/decrease-liquidity computamos el delta de capital
    // comparando el `currentValueUsd` del refreshedSnapshot (post-tx) contra
    // el del último snapshot evaluado (pre-tx). Esto reusa la misma fuente
    // de valuación que el resto del orquestador y evita pedirle al cliente
    // que envíe el dato. NO afecta el netPnl, solo se acumula en
    // `capitalAdjustmentsUsd` y se usa para resetear el baseline de
    // price-drift abajo, así la próxima evaluación no contabiliza el cambio
    // de capital como deriva de precio.
    // reinvest-fees tambien: las fees ya se contaron en `lpFeesUsd` al crecer
    // sin cobrar, y al pasar al principal suben `currentValueUsd` (que no las
    // incluye). Sin el reset, la siguiente evaluacion las sumaba otra vez como
    // deriva de precio.
    const isCapitalAction = action === 'increase-liquidity'
      || action === 'decrease-liquidity'
      || action === 'reinvest-fees';
    let capitalDeltaUsd = 0;
    if (isCapitalAction && refreshedSnapshot && orch.lastEvaluation?.poolSnapshot) {
      const prevValue = Number(orch.lastEvaluation.poolSnapshot.currentValueUsd) || 0;
      const postValue = Number(refreshedSnapshot.currentValueUsd) || 0;
      capitalDeltaUsd = postValue - prevValue;
    }
    // Gas: el cliente raramente envía `expected.gasCostUsd` (llegaba 0), así que
    // si no vino y tenemos txHashes, lo calculamos server-side desde los receipts
    // on-chain. Sin esto, `gasSpentUsd` quedaba en 0 pese a múltiples re-ranges /
    // rebalanceos, subestimando la pérdida real del orquestador.
    let gasCostUsd = Number(expected.gasCostUsd) || 0;
    if (gasCostUsd === 0 && incomingTxHashes.length > 0
        && typeof this.positionActionsService.computeRealizedGasUsd === 'function') {
      try {
        gasCostUsd = await this.positionActionsService.computeRealizedGasUsd({
          network: orch.network,
          txHashes: incomingTxHashes,
        });
      } catch (err) {
        this.logger.warn('lp_orchestrator_realized_gas_failed', {
          orchestratorId,
          error: err.message,
        });
      }
    }
    const txCost = {
      gasCostUsd: Number(gasCostUsd) || 0,
      slippageCostUsd: Number(expected.slippageCostUsd) || 0,
      collectedFeesUsd: action === 'collect-fees' || action === 'reinvest-fees'
        ? Number(expected.collectedFeesUsd) || 0
        : 0,
      capitalDeltaUsd,
    };
    // Resolver el possible cambio de positionIdentifier (modify-range, rebalance v3 con redeploy)
    // y aplicar costos + lpCount en una única escritura para no dejar la
    // contabilidad parcialmente actualizada si la segunda escritura falla.
    const newPositionIdentifier = finalizeResult?.positionChanges?.newPositionIdentifier;
    const isNewLp = Boolean(
      newPositionIdentifier && newPositionIdentifier !== orch.activePositionIdentifier
    );
    const isClosingAction = SEGMENT_CLOSING_ACTIONS.has(action);
    const finalizePrice = refreshedSnapshot?.priceCurrent ?? expected?.priceCurrent ?? null;

    // Cierres: desactivar la protección y leer el flush final del hedge son
    // efectos/lecturas externas, así que van ANTES de la transacción. El
    // resultado es puro (un delta sobre la contabilidad) y se aplica dentro.
    let finalHedgeFlush = null;
    if (isClosingAction && orch.activeProtectedPoolId) {
      await this._deactivateLinkedProtection(userId, orch.activeProtectedPoolId, {
        orchestratorId,
        reason: action,
      });
      // Flush final del hedge state al accounting del orquestador antes de
      // deslindar la protección. Sin esto, los fills reconciliados durante
      // la desactivación (realized PnL, fees) se pierden porque el
      // orquestador ya no lee la protección después de limpiar el link.
      try {
        const protection = await this.protectedPoolRepo.getById(userId, orch.activeProtectedPoolId);
        finalHedgeFlush = {
          hedgeState: this.accounting.readHedgeStateFromProtection(protection),
          shadowStates: this.accounting.readShadowStatesFromProtection(protection),
        };
      } catch (err) {
        this.logger.warn('lp_orchestrator_final_hedge_flush_failed', {
          orchestratorId: orch.id, protectedPoolId: orch.activeProtectedPoolId, error: err.message,
        });
      }
    }

    // Todo lo que persiste el finalize va en UNA transacción: corte del tramo,
    // contabilidad (gas, lpCount), baseline de capital, tokenId activo, fase y
    // el log `tx_finalized` (el marcador de idempotencia). Una caída a mitad
    // no deja el tramo vivo en el tokenId nuevo con el orquestador en el
    // viejo (tramo fantasma en el tick siguiente) ni reaplica el gas en el
    // reintento: o entra todo o no entra nada.
    const preTxOrch = orch;
    const nextPhase = isClosingAction ? 'idle' : 'lp_active';
    const criticalFailure = !verification.ok && verification.severity === 'critical';
    const committed = await this._withTransaction(async (client) => {
      let txOrch = preTxOrch;
      // Corte de tramo ANTES de aplicar gas y swaps: así esos costes caen en el
      // tramo nuevo (son el coste de abrirlo). La idempotencia de arriba evita
      // que un finalize repetido corte dos veces. Los cierres cortan más abajo,
      // tras el flush final del hedge: no hay tramo nuevo donde dejar el gas ni
      // los fills de la desactivación.
      //
      // Las fees cobradas en el ajuste (reinvest-fees) son del tramo VIEJO: se
      // aplican antes del corte. Gas y slippage, después.
      let cut = null;
      let costAfterCut = txCost;
      if (SEGMENT_OPENING_ACTIONS.has(action)) {
        const openReason = isCapitalAction ? 'capital_change' : 'rerange';
        const live = await this._loadLiveSegment(txOrch, client);
        const alreadyCutByThisTx = Boolean(live) && Array.isArray(live.openTxHashes)
          && live.openTxHashes.some((h) => incomingTxHashes.includes(String(h)));
        const alreadyOnNewLp = Boolean(live && newPositionIdentifier)
          && live.positionIdentifier != null
          && String(live.positionIdentifier) === String(newPositionIdentifier);
        if (alreadyCutByThisTx || alreadyOnNewLp) {
          // Ya se cortó: la reconciliación / `_evaluateOne` vio el tokenId nuevo
          // antes que este finalize. No se corta otra vez: se pone el motivo
          // real a lo que quedó como `unknown` y el gas cae en el vivo.
          await this._relabelReconciledCut(txOrch, live, {
            action, openReason, txHashes: incomingTxHashes,
          }, client);
          // Si el corte ya llevaba los hashes de este tx, sus fees ya entraron.
          if (alreadyCutByThisTx) costAfterCut = { ...txCost, collectedFeesUsd: 0 };
        } else {
          const preCutAccounting = txCost.collectedFeesUsd
            ? this.accounting.applyTxCostDelta(txOrch.accounting, { collectedFeesUsd: txCost.collectedFeesUsd })
            : txOrch.accounting;
          cut = await this._cutSegment(txOrch, {
            action,
            finalizePrice,
            txHashes: incomingTxHashes.length ? incomingTxHashes : null,
            newSnapshot: refreshedSnapshot,
            newPositionIdentifier: newPositionIdentifier || txOrch.activePositionIdentifier,
            openReason,
            accounting: preCutAccounting,
            executor: client,
          });
          costAfterCut = { ...txCost, collectedFeesUsd: 0 };
          txOrch = {
            ...txOrch,
            accounting: cut.accounting,
            strategyState: cut.strategyState,
            lastEvaluation: cut.lastEvaluation,
            activeSegmentId: cut.openedSegmentId,
          };
        }
      }
      let logSegmentId = txOrch.activeSegmentId ?? null;

      let newAccounting = this.accounting.applyTxCostDelta(txOrch.accounting, costAfterCut);
      if (isNewLp) {
        // re-range cuenta como nuevo LP a efectos de lpCount
        newAccounting = this.accounting.incrementLpCount(newAccounting);
      }

      if (isClosingAction) {
        if (finalHedgeFlush) {
          try {
            if (finalHedgeFlush.hedgeState) {
              const prevBaseline = txOrch.strategyState?.hedgeBaseline || null;
              newAccounting = this.accounting.applyHedgeStateDelta(
                newAccounting, prevBaseline, finalHedgeFlush.hedgeState
              ).accounting;
            }
            // Mismo flush para cada contrafactual: sus snapshots mueren con la
            // protección y cada política conserva un baseline independiente.
            newAccounting = this.accounting.applyShadowStatesDelta(
              newAccounting, txOrch.strategyState?.shadowBaselines || {}, finalHedgeFlush.shadowStates
            ).accounting;
            // Zeroize unrealized ya que el hedge se está cerrando
            newAccounting = this.accounting.applyHedgeStateDelta(newAccounting, null, null).accounting;
            // Igual para cada contrafactual: el acumulado queda, el mark del LP
            // que acaba de cerrarse no.
            newAccounting = this.accounting.applyShadowStatesDelta(newAccounting, {}, {}).accounting;
          } catch (err) {
            this.logger.warn('lp_orchestrator_final_hedge_flush_failed', {
              orchestratorId: txOrch.id, protectedPoolId: txOrch.activeProtectedPoolId, error: err.message,
            });
          }
        }
        // El flush de arriba ya hizo la foto del hedge (paso 1 del corte):
        // el corte no la repite. Gas, fills de la desactivación y deriva de
        // la firma quedan en el tramo que se cierra; no se abre otro.
        const closeCut = await this._cutSegment(txOrch, {
          action,
          finalizePrice,
          txHashes: incomingTxHashes.length ? incomingTxHashes : null,
          newSnapshot: null,
          accounting: newAccounting,
          skipHedgeSnapshot: true,
          hedgeQty: txOrch.activeProtectedPoolId ? 0 : null,
          executor: client,
        });
        logSegmentId = closeCut.closedSegmentId;
        newAccounting = closeCut.accounting;
      }

      await this.repo.updateAccounting(userId, orchestratorId, newAccounting, client);

      // Si hubo un cambio de capital (increase/decrease liquidity), reseteamos
      // el baseline de price-drift en `lastEvaluation.poolSnapshot.currentValueUsd`
      // sumando el delta. Así el próximo `_evaluateOne` no contabiliza el
      // capital agregado/retirado como deriva de precio.
      // Si el corte ya dejó el snapshot del LP nuevo como baseline, no se suma
      // otra vez el delta de capital.
      if (capitalDeltaUsd !== 0 && txOrch.lastEvaluation?.poolSnapshot && !cut?.replacedSnapshot) {
        const prevValue = Number(txOrch.lastEvaluation.poolSnapshot.currentValueUsd) || 0;
        await this.repo.updateStrategyState(userId, orchestratorId, {
          lastEvaluation: {
            ...txOrch.lastEvaluation,
            poolSnapshot: {
              ...txOrch.lastEvaluation.poolSnapshot,
              currentValueUsd: prevValue + capitalDeltaUsd,
            },
          },
        }, client);
      }

      if (isClosingAction) {
        // Commit del cierre: tramo + accounting + activeLp reset + strategyState.
        await this.repo.updateActiveLp(userId, orchestratorId, {
          activePositionIdentifier: null,
          activePoolAddress: null,
          activeProtectedPoolId: null,
          phase: 'idle',
        }, client);
        // Reset baseline del hedge y del tracking de time-in-range: el siguiente
        // attachLp empezará un hedge fresco y un nuevo conteo de tiempo en rango.
        await this.repo.updateStrategyState(userId, orchestratorId, {
          strategyState: {
            ...txOrch.strategyState, hedgeBaseline: null, shadowBaselines: {}, timeTracking: null,
          },
        }, client);
      } else if (isNewLp) {
        await this.repo.updateActiveLp(userId, orchestratorId, {
          activePositionIdentifier: String(newPositionIdentifier),
          activePoolAddress: refreshedSnapshot?.poolAddress || txOrch.activePoolAddress,
          activeProtectedPoolId: txOrch.activeProtectedPoolId,
        }, client);
      }

      if (criticalFailure) {
        await this.repo.updatePhase(userId, orchestratorId, {
          phase: 'failed',
          lastError: `verification_failed:${verification.drifts.map((d) => d.kind).join(',')}`,
          nextEligibleAttemptAt: Date.now() + FAILED_COOLDOWN_MS,
          cooldownReason: 'verification_failed',
        }, client);
      } else {
        await this.repo.updatePhase(userId, orchestratorId, {
          phase: nextPhase,
          lastError: null,
          nextEligibleAttemptAt: null,
          cooldownReason: null,
        }, client);
      }

      await this.repo.appendActionLog({
        orchestratorId,
        segmentId: logSegmentId,
        kind: 'tx_finalized',
        action,
        positionIdentifier: newPositionIdentifier || txOrch.activePositionIdentifier,
        txHashes: finalizeResult?.txHashes || null,
        verificationStatus: verification.ok ? 'ok' : verification.severity,
        driftDetails: verification.drifts,
        realizedCostUsd: txCost.gasCostUsd + txCost.slippageCostUsd,
        accountingDelta: txCost,
        createdAt: Date.now(),
      }, client);

      return { orch: txOrch };
    });
    orch = committed.orch;

    // Tras el commit: avisos y efectos no críticos.
    if (isClosingAction) {
      this.notifier.lpKilled(orch).catch((err) => logger.warn('lp_orch_non_critical_failure', { error: err.message }));
    }
    if (criticalFailure) {
      this.notifier.verificationFailed(orch, { drifts: verification.drifts, action }).catch((err) => logger.warn('lp_orch_non_critical_failure', { error: err.message }));
    } else {
      // Una acción exitosa resuelve el estado urgent: limpiamos el alert.
      await this.repo.clearUrgentAlert(userId, orchestratorId).catch((err) => logger.warn('lp_orch_non_critical_failure', { error: err.message }));
      this.notifier.actionFinalized(orch, { action, drifts: verification.drifts }).catch((err) => logger.warn('lp_orch_non_critical_failure', { error: err.message }));
    }

    // Si cambió el rango o el capital del LP, refrescar el snapshot de la
    // protección y forzar la evaluación del hedge: el delta del LP depende de
    // su liquidez Y de su rango, y esperar al siguiente tick dejaría la
    // cobertura dimensionada contra el LP anterior.
    //
    // El cambio de rango tiene que forzar igual que el de liquidez. Mientras
    // se firma, la posición vieja lee liquidez 0 y el snapshot no valida, así
    // que el hedge se congela con el tamaño del LP viejo. Al migrar, el precio
    // cae en el centro del rango nuevo: sin cruce de borde ni movimiento de
    // banda, la política legacy no lo reajustaba hasta que venciera el timer
    // o la zona muerta del centro lo soltara, con el delta nuevo ya distinto.
    const isRangeAction = action === 'modify-range' || action === 'rebalance';
    const shouldRefreshProtection = isRangeAction || [
      'increase-liquidity',
      'decrease-liquidity',
    ].includes(action);
    if (shouldRefreshProtection && orch.activeProtectedPoolId) {
      try {
        const refreshedProtection = await this.protectedPoolRefreshService.refreshProtection(
          userId,
          orch.activeProtectedPoolId
        );
        if ((isCapitalAction || isRangeAction)
            && refreshedProtection?.status === 'active'
            && typeof this.protectedPoolDeltaNeutralService?.evaluateProtection === 'function') {
          await this.protectedPoolDeltaNeutralService.evaluateProtection(refreshedProtection, {
            forceReason: isRangeAction ? 'lp_range_changed' : 'lp_liquidity_changed',
            forceRebalance: true,
          });
        }
      } catch (err) {
        this.logger.warn('lp_orchestrator_protection_refresh_failed', {
          orchestratorId,
          action,
          error: err.message,
        });
      }
    }

    // Invalidar cache del cost-estimator porque el snapshot cambió.
    if (typeof this.costEstimator?.invalidate === 'function') {
      this.costEstimator.invalidate(orchestratorId);
    }

    return {
      verification,
      orchestrator: await this.repo.getById(userId, orchestratorId),
    };
  }

  /**
   * Actualiza strategyConfig y/o protectionConfig del orquestador.
   * - `strategyConfig` se mergea campo a campo (patch), conservando los
   *   valores previos para los campos no enviados.
   * - `protectionConfig` se reemplaza completo (el schema es una union
   *   enabled/disabled que no tiene sentido mezclar parcialmente).
   *
   * Los cambios en `protectionConfig` sólo afectan al próximo LP que se
   * adjunte: la proteccion activa ya tiene su configuracion copiada en
   * `protected_uniswap_pools` y mover esos campos en caliente requiere
   * invariantes adicionales (cerrar posicion, reabrir, etc.).
   */
  async updateConfig({ userId, orchestratorId, strategyConfig, protectionConfig }) {
    const orch = await this._loadOrThrow(userId, orchestratorId);
    if (orch.status === 'archived') {
      throw new ValidationError('No se puede editar un orquestador archivado');
    }
    if (!strategyConfig && !protectionConfig) {
      throw new ValidationError('Debe enviarse strategyConfig o protectionConfig');
    }

    const nextStrategy = strategyConfig
      ? { ...(orch.strategyConfig || {}), ...strategyConfig }
      : undefined;
    const nextProtection = protectionConfig !== undefined ? protectionConfig : undefined;

    await this._withTransaction(async (client) => {
      if (nextProtection) await this._reserveAccounts(client, userId, { protectionConfig: nextProtection });
      await this.repo.updateConfig(userId, orchestratorId, {
        strategyConfig: nextStrategy,
        protectionConfig: nextProtection,
      }, client);
    });

    // El JSON del orquestador es la INTENCION; quien rebalancea es la
    // proteccion vinculada, que se lee entera en cada tick. Sin esta
    // propagacion, editar la zona muerta (o el slippage, o las bandas) movia
    // el formulario y dejaba el hedge operando con los valores viejos: ningun
    // error, ninguna traza, y la tarjeta mostrando lo que el motor si hacia.
    //
    // Solo el subconjunto reajustable en caliente. El resto (apalancamiento,
    // notional, cuenta, politica) no se puede cambiar bajo una cobertura viva
    // y se informa como pendiente en vez de aplicarse a medias.
    let appliedToHedge = null;
    if (nextProtection && nextProtection.enabled !== false && orch.activeProtectedPoolId) {
      const patch = this.uniswapProtectionService.normalizeLiveTunables(nextProtection);
      if (Object.keys(patch).length) {
        await this.protectedPoolRepo.updateTunables(userId, orch.activeProtectedPoolId, patch);
        appliedToHedge = Object.keys(patch);
      }
    }

    await this.repo.appendActionLog({
      orchestratorId,
      segmentId: orch.activeSegmentId ?? null,
      kind: 'config_updated',
      action: 'update_config',
      payload: {
        changedStrategy: nextStrategy ? Object.keys(strategyConfig) : [],
        changedProtection: nextProtection !== undefined,
        // Que se aplico al hedge vivo y que se quedo solo en la intencion: sin
        // esto, la bitacora no distingue una edicion que cambio el
        // comportamiento de una que no.
        appliedToHedge,
        protectedPoolId: orch.activeProtectedPoolId ?? null,
      },
      createdAt: Date.now(),
    });
    return this.repo.getById(userId, orchestratorId);
  }

  async archive({ userId, orchestratorId }) {
    const orch = await this._loadOrThrow(userId, orchestratorId);
    if (orch.activePositionIdentifier) {
      throw new ValidationError('Cierra el LP activo antes de archivar el orquestador');
    }
    if (orch.activeProtectedPoolId) {
      await this._deactivateLinkedProtection(userId, orch.activeProtectedPoolId, {
        orchestratorId,
        reason: 'archive',
      });
      await this.repo.updateActiveLp(userId, orchestratorId, {
        activePositionIdentifier: null,
        activePoolAddress: null,
        activeProtectedPoolId: null,
        phase: orch.phase || 'idle',
      });
    }
    await this.repo.archive(userId, orchestratorId);
    await this.repo.appendActionLog({
      orchestratorId,
      segmentId: orch.activeSegmentId ?? null,
      kind: 'archive',
      createdAt: Date.now(),
    });
    return this.repo.getById(userId, orchestratorId);
  }

  // ---------- EVALUATION LOOP ---------------------------------------------

  async evaluateAll() {
    // Antes de evaluar: redespliegues sin actividad. Hoy (decisión de la
    // persona) solo se recuerdan y el hedge sigue abierto; con
    // REDEPLOY_TIMEOUT_ABANDONS se abandonarían. Un fallo aquí no frena el loop.
    try {
      await this._getRedeployService().sweepIdle();
    } catch (err) {
      this.logger.warn('lp_orchestrator_redeploy_expire_failed', { error: err.message });
    }
    const orchestrators = await this.repo.listActiveForLoop();
    for (const orch of orchestrators) {
      try {
        await this._evaluateOne(orch);
      } catch (err) {
        this.logger.warn('lp_orchestrator_eval_failed', {
          orchestratorId: orch.id,
          userId: orch.userId,
          error: err.message,
        });
      }
    }
    return { evaluated: orchestrators.length };
  }

  async evaluateOne(userId, orchestratorId) {
    const orch = await this._loadOrThrow(userId, orchestratorId);
    return this._evaluateOne(orch);
  }

  /**
   * Reconcilia el `activePositionIdentifier` del orquestador escaneando la
   * wallet, sin correr el ciclo completo de evaluación. Útil para que la
   * UI dispare un recovery inmediato tras un timeout en finalize sin
   * esperar al loop del monitor.
   */
  async reconcileOne(userId, orchestratorId) {
    const orch = await this._loadOrThrow(userId, orchestratorId);
    if (!orch.activePositionIdentifier && orch.phase !== 'failed') {
      return { skipped: 'no_active_lp', reconciled: false };
    }
    const result = await this._reconcileActivePosition(orch);

    // Si la reconciliacion encontro una posicion viva Y el orquestador
    // estaba en `failed` por `position_not_found`, lo rescatamos: limpiamos
    // el phase, cooldown y contador de missing detections. Esto cubre el
    // caso donde una accion "reduce-liquidity" puso al orquestador en
    // missing_pending -> failed porque un tick transitorio del RPC/scan
    // no vio la posicion, pero on-chain sigue viva. Sin este reset, el
    // usuario llamaba /reconcile y la respuesta decia que la pool existe
    // pero el orquestador seguia en failed hasta que expirara el cooldown.
    let recovered = false;
    if (result.pool && orch.phase === 'failed' && orch.lastError === 'position_not_found') {
      const now = Date.now();
      await this.repo.updatePhase(userId, orchestratorId, {
        phase: 'lp_active',
        lastError: null,
        nextEligibleAttemptAt: null,
        cooldownReason: null,
        updatedAt: now,
      });
      await this.repo.updateStrategyState(userId, orchestratorId, {
        strategyState: {
          ...(orch.strategyState || {}),
          consecutiveMissingDetections: 0,
          lastMissingDetectedAt: null,
        },
      });
      await this.repo.appendActionLog({
        orchestratorId,
        segmentId: orch.activeSegmentId ?? null,
        kind: 'recovery',
        reason: 'position_recovered_via_reconcile',
        payload: {
          oldIdentifier: result.oldIdentifier,
          identifier: result.pool.identifier != null ? String(result.pool.identifier) : null,
          liquidity: result.pool.liquidity != null ? String(result.pool.liquidity) : null,
        },
        createdAt: now,
      });
      this.logger.info('lp_orchestrator_position_recovered', {
        orchestratorId,
        oldIdentifier: result.oldIdentifier,
        identifier: result.pool.identifier,
      });
      recovered = true;
    }

    return {
      reconciled: result.reconciled,
      hasPool: Boolean(result.pool),
      oldIdentifier: result.oldIdentifier,
      newIdentifier: result.pool?.identifier ? String(result.pool.identifier) : null,
      recovered,
    };
  }

  /**
   * Escanea la wallet del orquestador buscando posiciones LP existentes
   * que coincidan con el par + red + version + fee tier configurados,
   * y que TODAVÍA tengan liquidez. Devuelve los candidatos para que el
   * usuario pueda "adoptar" uno (vincularlo al orquestador) sin firmar.
   *
   * Caso de uso: si el usuario creó un LP pero el `attachLp` falló (por
   * ejemplo el server estaba reiniciándose), el LP quedó huérfano en la
   * wallet. Esta función lo encuentra para que el usuario pueda
   * adoptarlo desde la UI con un click.
   */
  async discoverAdoptableLps(userId, orchestratorId) {
    const orch = await this._loadOrThrow(userId, orchestratorId);
    if (orch.activePositionIdentifier) {
      return { candidates: [], reason: 'already_has_lp' };
    }

    let scanResult;
    try {
      scanResult = await this.uniswapService.scanPoolsCreatedByWallet({
        userId: orch.userId,
        wallet: orch.walletAddress,
        network: orch.network,
        version: orch.version,
      });
    } catch (err) {
      this.logger.warn('lp_orchestrator_discover_scan_failed', {
        orchestratorId,
        error: err.message,
      });
      return { candidates: [], reason: 'scan_failed', error: err.message };
    }

    const lc = (s) => String(s || '').toLowerCase();
    const tokenA = lc(orch.token0Address);
    const tokenB = lc(orch.token1Address);
    const expectedFee = orch.feeTier != null ? Number(orch.feeTier) : null;
    const hasLiquidity = (p) => {
      try { return BigInt(p?.liquidity || 0) > 0n; } catch { return Number(p?.liquidity || 0) > 0; }
    };

    const candidates = (scanResult?.pools || [])
      .filter((p) => {
        if (!hasLiquidity(p)) return false;
        const t0 = lc(p.token0?.address);
        const t1 = lc(p.token1?.address);
        const matchesPair = (t0 === tokenA && t1 === tokenB) || (t0 === tokenB && t1 === tokenA);
        if (!matchesPair) return false;
        if (expectedFee != null && p.feeTier != null && Number(p.feeTier) !== expectedFee) return false;
        return true;
      })
      .map((p) => ({
        identifier: String(p.identifier || ''),
        poolAddress: p.poolAddress || null,
        token0Symbol: p.token0?.symbol || null,
        token1Symbol: p.token1?.symbol || null,
        feeTier: p.feeTier != null ? Number(p.feeTier) : null,
        liquidity: String(p.liquidity || '0'),
        currentValueUsd: Number(p.currentValueUsd || 0),
        rangeLowerPrice: p.rangeLowerPrice ?? null,
        rangeUpperPrice: p.rangeUpperPrice ?? null,
        inRange: p.inRange === true,
        openedAt: p.openedAt || p.createdAt || null,
      }))
      .sort((a, b) => Number(b.openedAt || 0) - Number(a.openedAt || 0));

    return {
      candidates,
      reason: candidates.length === 0 ? 'no_matches' : 'ok',
    };
  }

  /**
   * Adopta una posición LP existente de la wallet vinculándola al
   * orquestador. Equivalente a `attachLp`, pero en lugar de tomar el
   * `newPositionIdentifier` desde un `finalizeResult` (un create-position
   * recién firmado), lo toma directamente del identifier que el usuario
   * eligió en la lista de candidatos devuelta por `discoverAdoptableLps`.
   *
   * Esto permite recuperar LPs creados pero no vinculados (caso del bug
   * de race condition con shutdown del server durante attach-lp).
   */
  async adoptLp(userId, orchestratorId, { positionIdentifier, protectionConfig } = {}) {
    if (!positionIdentifier) {
      throw new ValidationError('positionIdentifier es requerido para adoptar un LP existente');
    }
    const orch = await this._loadOrThrow(userId, orchestratorId);
    if (orch.activePositionIdentifier) {
      throw new ValidationError('Este orquestador ya tiene un LP activo. No se puede adoptar otro.');
    }

    // Verificar que el NFT realmente le pertenece a la wallet del orquestador
    // y que coincide con el par configurado. _inspectPositionOnChain hace una
    // lectura on-chain directa (multicall ownerOf+positions) sin depender del
    // scanner de etherscan, por si el scan falla.
    const inspection = await this._inspectPositionOnChain(orch, positionIdentifier);
    if (!inspection || inspection.inspectFailed) {
      throw new ValidationError(
        `No se pudo verificar la posición ${positionIdentifier} en la wallet ${orch.walletAddress}`
      );
    }
    if (!inspection.hasLiquidity) {
      throw new ValidationError(
        `La posición ${positionIdentifier} no tiene liquidez activa. No se puede adoptar.`
      );
    }

    // Construimos un finalizeResult sintético para reusar attachLp.
    // refreshedSnapshot lo dejamos null: el monitor lo llenará en la
    // próxima evaluación.
    const syntheticFinalize = {
      action: 'create-position',
      txHashes: [],
      positionChanges: {
        oldPositionIdentifier: null,
        newPositionIdentifier: String(positionIdentifier),
      },
      refreshedSnapshot: null,
    };

    // `lenient`: el LP ya existía on-chain antes de esta llamada (adopción
    // manual). Si la cobertura falla, dejar el LP sin vincular sería peor
    // que dejarlo vinculado y descubierto — el usuario está aceptando la
    // exposición a sabiendas al adoptarlo.
    return this.attachLp({
      userId,
      orchestratorId,
      finalizeResult: syntheticFinalize,
      protectionConfig: protectionConfig || orch.protectionConfig || { enabled: false },
      protectionFailureMode: 'lenient',
      openReason: 'adopt',
    });
  }

  /**
   * Reintenta crear la cobertura de un LP que quedó descubierto. Devuelve
   * `{ recovered, skipped }`. Nunca lanza por fallos de negocio (crear la
   * protección puede fallar; se registra y se agenda el próximo intento).
   * Un fallo de infraestructura al persistir sí se propaga — el hook en
   * `_evaluateOne` lo captura y lo registra.
   */
  async _recoverMissingProtection(orch) {
    const now = Date.now();
    if (!this.protectionRecovery.shouldAttemptNow(orch, now)) {
      return { recovered: false, skipped: 'backoff' };
    }

    const previous = this.protectionRecovery.readRetryState(orch);
    let protectedPoolId = null;
    let error = null;

    try {
      const protection = orch.protectionConfig || {};
      // Si un intento anterior llegó a crear la protección (incluso abrió
      // el short real en Hyperliquid) pero la transacción que la vinculaba
      // falló después, `createProtectedPool` la rechazaría con "ya tiene
      // una proteccion activa" — un falso fallo sobre una cobertura que sí
      // existe. Buscarla primero por identidad y reutilizarla evita crear
      // una segunda y evita esa alerta falsa.
      //
      // Pero solo cuenta si es LA MISMA cobertura que se pidió: modo
      // `delta_neutral` y la misma cuenta de Hyperliquid. Una protección
      // `static`/`dynamic` (o en otra cuenta) puede coincidir en identidad
      // de posición porque el usuario la creó a mano para otro fin —
      // vincularla dejaría el orquestador creyéndose cubierto por un motor
      // que no lo está operando: la misma clase de fallo silencioso que
      // este plan existe para eliminar, solo que más difícil de notar. Si
      // no coincide, se deja caer a `createProtectedPool`, que fallará
      // ruidosamente con la alerta de siempre — un fallo visible es mejor
      // que una falsa sensación de cobertura.
      const existing = await this.protectedPoolRepo.findReusableByIdentity(orch.userId, {
        network: orch.network,
        version: orch.version,
        walletAddress: orch.walletAddress,
        positionIdentifier: orch.activePositionIdentifier,
      });
      const reusable = existing?.status === 'active'
        && existing.protectionMode === 'delta_neutral'
        && Number(existing.accountId) === Number(protection.accountId);
      if (reusable) {
        protectedPoolId = existing.id;
      } else {
        const pool = await this._loadProtectionSnapshot(orch, orch.activePositionIdentifier);
        const result = await this.uniswapProtectionService.createProtectedPool({
          userId: orch.userId,
          pool,
          accountId: protection.accountId,
          leverage: protection.leverage,
          configuredNotionalUsd: protection.configuredNotionalUsd,
          stopLossDifferencePct: protection.stopLossDifferencePct,
          protectionMode: 'delta_neutral',
          bandMode: protection.bandMode,
          baseRebalancePriceMovePct: protection.baseRebalancePriceMovePct,
          rebalanceIntervalSec: protection.rebalanceIntervalSec,
          targetHedgeRatio: protection.targetHedgeRatio,
          minRebalanceNotionalPct: protection.minRebalanceNotionalPct,
          centerDeadZonePct: protection.centerDeadZonePct,
          maxSlippageBps: protection.maxSlippageBps,
          twapMinNotionalUsd: protection.twapMinNotionalUsd,
          policyVersion: protection.policyVersion,
          terminalRangeConfig: protection.terminalRangeConfig,
          executionIntent: protection.executionIntent,
          activationConfirmed: protection.activationConfirmed,
        });
        protectedPoolId = result?.id || result?.protectedPoolId || null;
      }
    } catch (err) {
      error = err.message;
    }

    const retryState = this.protectionRecovery.nextRetryState(previous, {
      ok: Boolean(protectedPoolId),
      error,
      now,
    });

    try {
      await this._withTransaction(async (client) => {
        if (protectedPoolId) {
          await this.repo.updateActiveLp(orch.userId, orch.id, {
            activePositionIdentifier: orch.activePositionIdentifier,
            activePoolAddress: orch.activePoolAddress,
            activeProtectedPoolId: protectedPoolId,
          }, client);
          // Cerrar la incidencia, no solo resolverla.
          //
          // `lastError` sobrevivia a su propia causa: la tarjeta levanta
          // incidencia con la sola presencia de ese texto, asi que un
          // orquestador recuperado —proteccion activa, hedge vivo, fase
          // `lp_active`— seguia pidiendo "reconciliacion" indefinidamente. Un
          // aviso que no se apaga cuando el problema se va entrena a ignorar
          // los avisos.
          //
          // Tambien limpia el backoff de reintento: la recuperacion funciono,
          // y arrastrar la espera del fallo anterior retrasaria el siguiente.
          await this.repo.updatePhase(orch.userId, orch.id, {
            phase: 'lp_active',
            lastError: null,
          }, client);
        }
        await this.repo.updateStrategyState(orch.userId, orch.id, {
          strategyState: { ...orch.strategyState, protectionRetry: retryState },
        }, client);
        await this.repo.appendActionLog({
          orchestratorId: orch.id,
          segmentId: orch.activeSegmentId ?? null,
          kind: 'recovery',
          reason: protectedPoolId ? 'protection_recreated' : 'protection_recreate_failed',
          positionIdentifier: orch.activePositionIdentifier,
        }, client);
      });
    } catch (txErr) {
      // La protección (posiblemente con un hedge real ya abierto) puede
      // haberse creado igual: dejamos su id colgado del error para que el
      // log del hook la haga trazable. El orquestador se queda sin
      // `activeProtectedPoolId` hasta el próximo intento, que la
      // encontrará vía `findReusableByIdentity` y la vinculará sin
      // recrearla.
      txErr.protectedPoolId = protectedPoolId;
      throw txErr;
    }

    // Reflejar en memoria lo que se acaba de persistir: si no se actualiza
    // aquí, el resto de este mismo tick de `_evaluateOne` sigue leyendo el
    // `strategyState` viejo y su propio write (camino normal, más abajo)
    // sobrescribe `strategy_state_json` entero — borrando el
    // `protectionRetry` que acabamos de guardar. Ver Task 5 fix round 1.
    orch.strategyState = { ...orch.strategyState, protectionRetry: retryState };

    if (protectedPoolId) {
      this.logger.info('lp_orchestrator_protection_recovered', {
        orchestratorId: orch.id,
        protectedPoolId,
        attempts: (previous?.attempts || 0) + 1,
      });
      orch.activeProtectedPoolId = protectedPoolId;
      return { recovered: true };
    }

    this.logger.warn('lp_orchestrator_protection_recovery_failed', {
      orchestratorId: orch.id,
      attempts: retryState.attempts,
      exhausted: retryState.exhausted,
      error,
    });
    try {
      await this.notifier.protectionMissing(orch, {
        attempts: retryState.attempts,
        lastError: error,
        exhausted: retryState.exhausted,
      });
    } catch (err) {
      this.logger.warn('lp_orchestrator_notify_failed', { error: err.message });
    }
    return { recovered: false };
  }

  async _evaluateOne(orch) {
    if (orch.status !== 'active') return { skipped: 'not_active' };
    if (orch.phase === 'idle' || !orch.activePositionIdentifier) {
      return { skipped: 'no_active_lp' };
    }

    // Fail closed: un id vinculado no implica que la cobertura siga activa.
    // Si la protección desapareció o fue desactivada, no permitimos que el
    // orquestador continúe tomando decisiones de rango como si estuviera
    // cubierto. El supervisor de integridad registra además la exposición HL.
    const protectionExpected = orch.protectionConfig
      && orch.protectionConfig.enabled !== false;
    if (protectionExpected && orch.activeProtectedPoolId != null) {
      const linkedProtection = await this.protectedPoolRepo.getById(
        orch.userId,
        orch.activeProtectedPoolId
      ).catch((err) => {
        this.logger.warn('lp_orchestrator_linked_protection_load_failed', {
          orchestratorId: orch.id,
          protectedPoolId: orch.activeProtectedPoolId,
          error: err.message,
        });
        return null;
      });
      const protectionHealthy = linkedProtection?.status === 'active'
        && linkedProtection?.protectionMode === 'delta_neutral';
      if (!protectionHealthy) {
        const reason = linkedProtection
          ? `Protección #${linkedProtection.id} en estado ${linkedProtection.status}; requiere reconciliación.`
          : `No se pudo confirmar la protección vinculada #${orch.activeProtectedPoolId}.`;
        await this.repo.updatePhase(orch.userId, orch.id, {
          phase: 'protection_reconcile_required',
          lastError: reason,
        });
        this.logger.error('lp_orchestrator_protection_integrity_blocked', {
          orchestratorId: orch.id,
          protectedPoolId: orch.activeProtectedPoolId,
          protectionStatus: linkedProtection?.status || 'missing',
        });
        return { skipped: 'protection_reconcile_required', reason };
      }
    }

    // Antes de evaluar el rango: si el LP pidió cobertura y no la tiene,
    // está corriendo descubierto. Recuperarla es más urgente que decidir
    // si conviene rebalancear.
    if (this.protectionRecovery.needsProtectionRecovery(orch)) {
      try {
        await this._recoverMissingProtection(orch);
      } catch (err) {
        this.logger.warn('lp_orchestrator_protection_recovery_unhandled', {
          orchestratorId: orch.id,
          protectedPoolId: err.protectedPoolId ?? null,
          error: err.message,
        });
      }
    }

    const hasLiquidity = (p) => {
      try { return BigInt(p?.liquidity || 0) > 0n; } catch { return Number(p?.liquidity || 0) > 0; }
    };
    let pool = null;
    const canInspectDirectly = typeof this.uniswapService.inspectPositionByIdentifier === 'function';
    // Usamos lightweight para la mayoría de evaluaciones (ahorra RPC).
    // Si no tenemos priceAtOpen previo, hacemos UN scan completo para resolverlo.
    // Solo vale el priceAtOpen del MISMO LP: tras un re-range el del anterior
    // no sirve y hace falta el scan completo.
    const prevSnapForOpen = orch.lastEvaluation?.poolSnapshot || null;
    const hasPriceAtOpen = prevSnapForOpen?.priceAtOpen != null
      && prevSnapForOpen.identifier != null
      && String(prevSnapForOpen.identifier) === String(orch.activePositionIdentifier);
    if (canInspectDirectly) {
      try {
        pool = await this.uniswapService.inspectPositionByIdentifier({
          userId: orch.userId,
          wallet: orch.walletAddress,
          network: orch.network,
          version: orch.version,
          positionIdentifier: orch.activePositionIdentifier,
          lightweight: hasPriceAtOpen,
        });
      } catch (err) {
        this.logger.warn('lp_orchestrator_direct_inspect_failed', {
          orchestratorId: orch.id,
          positionIdentifier: orch.activePositionIdentifier,
          error: err.message,
        });
      }
    }

    // Recovery: si la posición original no aparece o está vacía, intentamos
    // reconciliar buscando una nueva posición del mismo par en la wallet.
    // Esto cubre el caso en el que `recordTxFinalized` no pudo correr tras
    // un modify-range que cambió el tokenId (ej. timeout del cliente).
    if (!pool || !hasLiquidity(pool)) {
      const reconcile = await this._reconcileActivePosition(orch);

      if (reconcile.scanFailed) {
        // RPC inestable. NO marcamos failed (sería ruido en el monitor).
        // Saltamos este tick y reintentamos en el siguiente.
        this.logger.warn('lp_orchestrator_eval_skipped_scan_failed', {
          orchestratorId: orch.id,
        });
        return { skipped: 'scan_failed' };
      }

      if (reconcile.needsCollect) {
        // Detectamos `tokensOwed > 0` (decrease firmada sin collect).
        // No marcamos failed: el orquestador sigue activo, solo dejamos
        // un log y una notificación para que el usuario haga el collect
        // manualmente. La acción de collect no se puede disparar
        // automáticamente porque requiere firma.
        this.logger.warn('lp_orchestrator_eval_needs_collect', {
          orchestratorId: orch.id,
          tokenId: reconcile.needsCollect.tokenId,
          tokensOwed0: reconcile.needsCollect.tokensOwed0,
          tokensOwed1: reconcile.needsCollect.tokensOwed1,
        });
        return { skipped: 'needs_collect', needsCollect: reconcile.needsCollect };
      }

      if (reconcile.pool) {
        pool = reconcile.pool;
        if (reconcile.reconciled) {
          // Releemos el orquestador para tener el identificador actualizado
          // antes de continuar con la evaluación.
          orch = await this.repo.getById(orch.userId, orch.id);
        }
      } else {
        // Redespliegue v3 a medio camino: la fase 1 retiró el LP y los fondos
        // esperan en la wallet a la fase 2. No es una ausencia, ni pasado el
        // plazo de closing: su salida es el mint, el abandono o el vencimiento.
        const redeploy = await this._findLiveRedeploy(orch);
        if (redeploy) return { skipped: 'redeploying', redeployId: redeploy.id };

        // Ajuste en firma: el LP viejo puede estar vacío o no aparecer
        // mientras llega el nuevo. No cuenta como ausencia.
        let closingLive = null;
        try {
          closingLive = await this._loadLiveSegment(orch);
        } catch (err) {
          this.logger.warn('lp_orchestrator_live_segment_load_failed', { orchestratorId: orch.id, error: err.message });
        }
        // Pasado el plazo sin LP nuevo (firma abandonada tras vaciar el viejo),
        // la ausencia vuelve a contar: sigue el camino normal de position_not_found.
        const closingExpired = closingLive?.status === 'closing'
          && Date.now() - Number(closingLive.closingStartedAt || 0) >= CLOSING_ABANDON_MS;
        if (closingLive?.status === 'closing' && !closingExpired) return { skipped: 'segment_closing' };

        const now = Date.now();
        const strategyState = { ...(orch.strategyState || {}) };
        const lastMissingAt = Number(strategyState.lastMissingDetectedAt || 0);
        const withinWindow = lastMissingAt > 0 && (now - lastMissingAt) <= POSITION_MISSING_CONFIRMATION_GAP_MS;
        const consecutiveMissingDetections = withinWindow
          ? Number(strategyState.consecutiveMissingDetections || 0) + 1
          : 1;

        await this.repo.updateStrategyState(orch.userId, orch.id, {
          strategyState: {
            ...strategyState,
            consecutiveMissingDetections,
            lastMissingDetectedAt: now,
          },
          lastEvaluation: {
            ...(orch.lastEvaluation || {}),
            status: 'position_missing_pending',
            consecutiveMissingDetections,
          },
          lastEvaluationAt: now,
          lastDecision: 'truth_pending',
        });

        if (consecutiveMissingDetections < POSITION_MISSING_CONFIRMATIONS) {
          await this.repo.appendActionLog({
            orchestratorId: orch.id,
            segmentId: orch.activeSegmentId ?? null,
            kind: 'recovery',
            reason: 'position_missing_pending',
            payload: { consecutiveMissingDetections },
            createdAt: now,
          });
          return { skipped: 'position_missing_pending', confirmations: consecutiveMissingDetections };
        }

        await this.repo.updatePhase(orch.userId, orch.id, {
          phase: 'failed',
          lastError: 'position_not_found',
          nextEligibleAttemptAt: now + FAILED_COOLDOWN_MS,
          cooldownReason: 'position_not_found',
        });
        await this.repo.appendActionLog({
          orchestratorId: orch.id,
          segmentId: orch.activeSegmentId ?? null,
          kind: 'recovery',
          reason: 'position_not_found',
          payload: { consecutiveMissingDetections },
          createdAt: now,
        });
        this.notifier.positionMissing(orch).catch((err) => logger.warn('lp_orch_non_critical_failure', { error: err.message }));
        return { decision: 'failed' };
      }
    }

    if (Number(orch.strategyState?.consecutiveMissingDetections || 0) > 0) {
      await this.repo.updateStrategyState(orch.userId, orch.id, {
        strategyState: {
          ...(orch.strategyState || {}),
          consecutiveMissingDetections: 0,
          lastMissingDetectedAt: null,
        },
      });
      orch = await this.repo.getById(orch.userId, orch.id);
    }

    // Auto-recovery: si el orquestador venia en `failed` por
    // `position_not_found` pero ahora hemos encontrado una pool viva
    // (reconcile o inspect), limpiamos el estado de error y el cooldown
    // para que el loop siga operando normalmente.
    if (orch.phase === 'failed' && orch.lastError === 'position_not_found') {
      await this.repo.updatePhase(orch.userId, orch.id, {
        phase: 'lp_active',
        lastError: null,
        nextEligibleAttemptAt: null,
        cooldownReason: null,
      });
      await this.repo.appendActionLog({
        orchestratorId: orch.id,
        segmentId: orch.activeSegmentId ?? null,
        kind: 'recovery',
        reason: 'position_auto_recovered',
        payload: {
          identifier: pool.identifier != null ? String(pool.identifier) : null,
          liquidity: pool.liquidity != null ? String(pool.liquidity) : null,
        },
        createdAt: Date.now(),
      });
      this.logger.info('lp_orchestrator_position_auto_recovered', {
        orchestratorId: orch.id,
        identifier: pool.identifier,
      });
      orch = await this.repo.getById(orch.userId, orch.id);
    }

    // Corte de tramo si el LP cambió sin pasar por recordTxFinalized (ajuste
    // desde otra página, pestaña cerrada): el tramo vivo apunta a otro tokenId.
    let liveForOpenPrice = null;
    if (pool?.identifier != null) {
      let live = null;
      try {
        live = await this._loadLiveSegment(orch);
      } catch (err) {
        this.logger.warn('lp_orchestrator_live_segment_load_failed', { orchestratorId: orch.id, error: err.message });
      }
      liveForOpenPrice = live;
      if (live?.status === 'closing'
        && live.positionIdentifier != null
        && String(live.positionIdentifier) === String(pool.identifier)
        && hasLiquidity(pool)
        && Date.now() - Number(live.closingStartedAt || 0) >= CLOSING_ABANDON_MS) {
        // Firma abandonada: el LP viejo sigue con liquidez, el tramo no se queda cerrando.
        await this.segmentRepo.reopen(live.id);
        await this.repo.appendActionLog({
          orchestratorId: orch.id,
          segmentId: live.id,
          kind: 'decision',
          reason: 'action_abandoned',
          payload: { closingStartedAt: live.closingStartedAt },
          createdAt: Date.now(),
        });
      } else if (live?.positionIdentifier != null && String(live.positionIdentifier) !== String(pool.identifier)) {
        const cut = await this._cutSegment(orch, {
          action: null,
          closeReason: 'unknown',
          finalizePrice: pool.priceCurrent,
          newSnapshot: pool,
          newPositionIdentifier: String(pool.identifier),
          openReason: 'rerange',
        });
        // El tramo recién abierto ya lleva su precio de apertura.
        liveForOpenPrice = null;
        orch = {
          ...orch,
          accounting: cut.accounting,
          strategyState: cut.strategyState,
          lastEvaluation: cut.lastEvaluation,
          activeSegmentId: cut.openedSegmentId,
        };
      }
    }

    const snapshotHash = computeSnapshotHash(pool);

    // Carry-forward: el scan lightweight omite priceAtOpen y valuación
    // inicial para ahorrar RPC. Si el snapshot anterior ya los resolvió,
    // los preservamos para que la UI y la contabilidad los tengan siempre.
    // Solo entre snapshots del MISMO LP: el precio de apertura de un LP
    // viejo no es el del nuevo.
    const prevSnapshot = orch.lastEvaluation?.poolSnapshot || null;
    const sameLpAsPrev = Boolean(prevSnapshot) && prevSnapshot.identifier != null
      && String(prevSnapshot.identifier) === String(pool.identifier);
    if (sameLpAsPrev && prevSnapshot.priceAtOpen != null) {
      const carryFields = [
        'priceAtOpen', 'priceAtOpenAccuracy', 'priceAtOpenSource', 'priceAtOpenBlock',
      ];
      for (const field of carryFields) {
        if (pool[field] == null || pool[field] === 'unavailable') {
          pool[field] = prevSnapshot[field] ?? pool[field];
        }
      }
    }
    if (sameLpAsPrev) {
      const valuationFields = [
        'initialValueUsd', 'initialValueUsdAccuracy', 'initialValueUsdSource',
        'initialAmount0', 'initialAmount1',
      ];
      for (const field of valuationFields) {
        if (pool[field] == null && prevSnapshot[field] != null) {
          pool[field] = prevSnapshot[field];
        }
      }
    }

    // El tramo vivo sembrado por la 048 (o uno abierto con un snapshot pobre)
    // no tiene open_price: se toma del primer priceAtOpen real de SU LP.
    await this._fillLiveSegmentOpenPrice(orch, liveForOpenPrice, pool);

    // 2) Delta de contabilidad del LP (fees acumuladas + deriva de precio).
    //    Gas y slippage de swaps se aplican en recordTxFinalized.

    const delta = this.accounting.computeAccountingDelta(prevSnapshot, pool);
    let newAccounting = this.accounting.applyAccountingDelta(orch.accounting, delta);

    // 2b) Delta de costos del hedge: si la protección está activa, leemos su
    //     strategyState (donde el motor delta-neutral persiste funding,
    //     execution fees, slippage, realized + unrealized PnL) y aplicamos
    //     la diferencia contra el baseline guardado en el orquestador.
    let newHedgeBaseline = orch.strategyState?.hedgeBaseline || null;
    let newShadowBaselines = orch.strategyState?.shadowBaselines || {};
    // La misma lectura sirve para la regla de recentrado de terminal (paso 4).
    let linkedProtectionForPolicy = null;
    if (orch.activeProtectedPoolId) {
      try {
        const protection = await this.protectedPoolRepo.getById(orch.userId, orch.activeProtectedPoolId);
        linkedProtectionForPolicy = protection;
        const currentHedgeState = this.accounting.readHedgeStateFromProtection(protection);
        if (currentHedgeState) {
          const result = this.accounting.applyHedgeStateDelta(
            newAccounting,
            newHedgeBaseline,
            currentHedgeState
          );
          newAccounting = result.accounting;
          newHedgeBaseline = result.hedgeBaseline;
        }
        // Misma protección, misma query: cada política no viva aporta su
        // contrafactual y su baseline, sin mezclar P&L entre ellas.
        const currentShadowStates = this.accounting.readShadowStatesFromProtection(protection);
        const shadowResult = this.accounting.applyShadowStatesDelta(
          newAccounting, newShadowBaselines, currentShadowStates
        );
        newAccounting = shadowResult.accounting;
        newShadowBaselines = shadowResult.shadowBaselines;
      } catch (err) {
        this.logger.warn('lp_orchestrator_hedge_state_load_failed', {
          orchestratorId: orch.id,
          protectedPoolId: orch.activeProtectedPoolId,
          error: err.message,
        });
      }
    } else {
      // Sin protección activa: zeroize el unrealized del hedge en el accounting
      // (los acumuladores se preservan porque pueden venir de hedges anteriores).
      const result = this.accounting.applyHedgeStateDelta(newAccounting, null, null);
      newAccounting = result.accounting;
      newHedgeBaseline = null;
      const shadowResult = this.accounting.applyShadowStatesDelta(newAccounting, newShadowBaselines, {});
      newAccounting = shadowResult.accounting;
      newShadowBaselines = {};
    }

    // 3) Range eval
    const evaluation = this.rangeEvaluator.evaluateRangePosition({
      priceCurrent: Number(pool.priceCurrent),
      rangeLowerPrice: Number(pool.rangeLowerPrice),
      rangeUpperPrice: Number(pool.rangeUpperPrice),
      edgeMarginPct: Number(orch.strategyConfig?.edgeMarginPct ?? 40),
    });

    // 3b) Time-in-range tracking incremental.
    //
    // Acumulamos cuánto tiempo ha vivido el LP dentro y fuera del rango.
    // El delta del tick anterior (lastTimeInRangeAt → ahora) se atribuye al
    // ÚLTIMO estado conocido (lastInRange) — esto es la convención de "step
    // function" sobre el tiempo, igual a lo que hace `time-in-range.service`
    // para los pools protegidos. Funciona aunque no haya protección activa.
    const nowTs = Date.now();
    const prevTracking = orch.strategyState?.timeTracking || null;
    const lastSampleAt = Number(prevTracking?.lastSampleAt) || 0;
    const lastInRange = prevTracking?.lastInRange == null
      ? evaluation.inRange   // primer tick: usa el estado actual como semilla
      : prevTracking.lastInRange === true;
    let timeInRangeMs = Number(prevTracking?.timeInRangeMs) || 0;
    let timeTrackedMs = Number(prevTracking?.timeTrackedMs) || 0;
    if (lastSampleAt > 0) {
      const deltaMs = Math.max(0, nowTs - lastSampleAt);
      timeTrackedMs += deltaMs;
      if (lastInRange) timeInRangeMs += deltaMs;
    }
    const timeInRangePct = timeTrackedMs > 0
      ? (timeInRangeMs / timeTrackedMs) * 100
      : null;
    const newTimeTracking = {
      lastSampleAt: nowTs,
      lastInRange: evaluation.inRange,
      timeInRangeMs,
      timeTrackedMs,
      timeInRangePct,
    };

    // Recomendación ADVISORY de ancho de rango (corrección #4): usa el feedback
    // de time-in-range — que antes se calculaba y descartaba — para sugerir un
    // rango más ancho si el LP vive poco en rango (era el caso histórico: 34%
    // con ±5%) o más angosto si vive casi siempre dentro. El usuario sigue
    // firmando el re-range; esto solo informa el ancho sugerido.
    const rangeRecommendation = recommendRangeWidthPct({
      rvPct: Number(pool.realizedVolPct) || undefined,
      timeInRangePct: timeInRangePct == null ? undefined : timeInRangePct,
      currentWidthPct: Number(orch.strategyConfig?.rangeWidthPct ?? 5),
      volMultiplier: Number(orch.strategyConfig?.rangeVolMultiplier ?? 0.15),
      minWidthPct: Number(orch.strategyConfig?.minRangeWidthPct ?? 1),
      maxWidthPct: Number(orch.strategyConfig?.maxRangeWidthPct ?? 30),
      // Coste de cobertura acumulado vs fees brutas: bloquea el angostamiento
      // cuando cubrir el LP ya se come mas de un tercio de lo que rinde. Solo
      // fees de ejecucion + slippage del hedge — el PnL realizado se deja fuera
      // a proposito, porque un hedge sano lo tiene distinto de cero por diseno
      // y meterlo confundiria cobertura con coste.
      hedgeCostUsd: newAccounting.hedgeExecutionFeesUsd + newAccounting.hedgeSlippageUsd,
      lpFeesUsd: newAccounting.lpFeesUsd,
      maxHedgeCostRatio: Number(orch.strategyConfig?.maxHedgeCostRatio ?? 0.3333),
    });

    // 4) Decisión
    let decision = 'hold';
    let reason = 'in_central_band';
    let costEstimate = null;
    const netEarnings = newAccounting.lpFeesUsd - newAccounting.gasSpentUsd - newAccounting.swapSlippageUsd;
    const minEarnings = Number(orch.strategyConfig?.minNetLpEarningsForRebalanceUsd ?? 0);
    const threshold = Number(orch.strategyConfig?.costToRewardThreshold ?? 0.3333);
    const reinvestThreshold = Number(orch.strategyConfig?.reinvestThresholdUsd ?? 0);

    // `terminal_range_v1` viva trae su propia regla: recentrar solo fuera del
    // rango y con 24 h desde la apertura del ciclo. El resto sigue igual.
    const terminalRecenter = resolveTerminalRecenterDecision({
      protection: linkedProtectionForPolicy,
      evaluation,
      cooldownSec: orch.strategyConfig?.minRebalanceCooldownSec,
      now: Date.now(),
    });
    if (terminalRecenter) {
      decision = terminalRecenter.decision;
      reason = terminalRecenter.reason;
    } else if (!evaluation.inRange) {
      decision = 'urgent_adjust';
      reason = `out_of_range_${evaluation.outOfRangeSide}`;
    } else if (!evaluation.inCentralBand) {
      if (netEarnings <= minEarnings) {
        decision = 'hold';
        reason = 'edge_warning_in_loss';
      } else {
        try {
          costEstimate = await this.costEstimator.estimateModifyRangeCost({
            orchestrator: orch,
            pool,
            snapshotHash,
            rangeWidthPct: Number(orch.strategyConfig?.rangeWidthPct ?? 5),
            slippageBps: Number(orch.strategyConfig?.maxSlippageBps ?? 100),
          });
        } catch (err) {
          costEstimate = { totalCostUsd: 0, gasCostUsd: 0, slippageCostUsd: 0, txCount: 0, reason: 'error' };
        }
        const ratio = costEstimate.totalCostUsd / Math.max(netEarnings, 1e-9);
        if (costEstimate.totalCostUsd > 0 && ratio < threshold) {
          decision = 'recommend_rebalance';
          reason = `cost_${costEstimate.totalCostUsd.toFixed(2)}_vs_earn_${netEarnings.toFixed(2)}`;
        } else {
          decision = 'hold';
          reason = 'edge_warning_unprofitable';
        }
      }
    } else {
      decision = 'hold';
      reason = 'in_central_band';
    }

    // Recomendación paralela: cobrar fees si pasaron del umbral.
    let recommendCollect = false;
    const unclaimedFees = Number(pool.unclaimedFeesUsd) || 0;
    if (reinvestThreshold > 0 && unclaimedFees >= reinvestThreshold) {
      recommendCollect = true;
    }

    // 5) Persistir
    const newPhase =
      decision === 'urgent_adjust' ? 'urgent_adjust'
      : decision === 'recommend_rebalance' ? 'needs_rebalance'
      : 'lp_active';

    await this.repo.updateAccounting(orch.userId, orch.id, newAccounting);
    await this.repo.updateStrategyState(orch.userId, orch.id, {
      strategyState: {
        ...orch.strategyState,
        lastDecision: decision,
        lastReason: reason,
        hedgeBaseline: newHedgeBaseline,
        shadowBaselines: newShadowBaselines,
        timeTracking: newTimeTracking,
      },
      lastEvaluation: {
        evaluation,
        costEstimate,
        netEarnings,
        recommendCollect,
        unclaimedFeesUsd: unclaimedFees,
        poolSnapshot: pool,
        snapshotHash,
        timeInRangePct: newTimeTracking.timeInRangePct,
        timeInRangeMs: newTimeTracking.timeInRangeMs,
        timeTrackedMs: newTimeTracking.timeTrackedMs,
        rangeRecommendation,
      },
      lastEvaluationAt: nowTs,
      lastDecision: decision,
    });

    if (newPhase !== orch.phase) {
      await this.repo.updatePhase(orch.userId, orch.id, {
        phase: newPhase,
        lastError: null,
        nextEligibleAttemptAt: null,
        cooldownReason: null,
      });
    }

    await this.repo.appendActionLog({
      orchestratorId: orch.id,
      segmentId: orch.activeSegmentId ?? null,
      kind: 'decision',
      decision,
      reason,
      currentPrice: Number(pool.priceCurrent),
      rangeLowerPrice: Number(pool.rangeLowerPrice),
      rangeUpperPrice: Number(pool.rangeUpperPrice),
      centralBandLower: evaluation.centralBandLower,
      centralBandUpper: evaluation.centralBandUpper,
      estimatedCostUsd: costEstimate?.totalCostUsd ?? null,
      estimatedRewardUsd: netEarnings,
      costToRewardRatio: costEstimate?.totalCostUsd
        ? costEstimate.totalCostUsd / Math.max(netEarnings, 1e-9)
        : null,
      snapshotHash,
      accountingDelta: delta,
      recommendedRangeWidthPct: rangeRecommendation.recommendedWidthPct,
      rangeRecommendationReason: rangeRecommendation.feedback,
      createdAt: Date.now(),
    });

    // 6) Notificaciones (con dedup / repetición temporal)
    await this._maybeNotify(orch, decision, evaluation, costEstimate, netEarnings, recommendCollect, unclaimedFees, pool);

    return { decision, reason, costEstimate, evaluation };
  }

  async _maybeNotify(orch, decision, evaluation, costEstimate, netEarnings, recommendCollect, unclaimedFees, pool) {
    const now = Date.now();
    const repeatMinutes = Number(orch.strategyConfig?.urgentAlertRepeatMinutes ?? 30);
    const repeatMs = Math.max(60_000, repeatMinutes * 60_000);

    if (decision === 'urgent_adjust') {
      const lastAlertAt = orch.lastUrgentAlertAt || 0;
      const isFirst = lastAlertAt === 0;
      if (isFirst || now - lastAlertAt >= repeatMs) {
        try {
          await this.notifier.urgentOutOfRange(
            { ...orch, lastEvaluation: { poolSnapshot: pool } },
            { ...evaluation, priceCurrent: pool?.priceCurrent },
            { repeat: !isFirst }
          );
        } catch (err) {
          this.logger.warn('lp_orchestrator_notify_failed', { error: err.message });
        }
        await this.repo.markUrgentAlertSent(orch.userId, orch.id, { at: now });
        await this.repo.appendActionLog({
          orchestratorId: orch.id,
          segmentId: orch.activeSegmentId ?? null,
          kind: 'notification',
          decision: 'urgent_adjust',
          reason: isFirst ? 'first' : 'repeat',
          createdAt: now,
        });
      }
    } else if (decision === 'recommend_rebalance') {
      const lastNotif = await this.repo.findLastNotification(orch.id);
      if (!lastNotif || lastNotif.decision !== 'recommend_rebalance') {
        try {
          await this.notifier.recommendRebalance(orch, { evaluation, costEstimate, netEarnings });
        } catch (err) {
          this.logger.warn('lp_orchestrator_notify_failed', { error: err.message });
        }
        await this.repo.appendActionLog({
          orchestratorId: orch.id,
          segmentId: orch.activeSegmentId ?? null,
          kind: 'notification',
          decision: 'recommend_rebalance',
          createdAt: now,
        });
      }
    } else if (decision === 'hold' && orch.lastUrgentAlertAt) {
      // El precio volvió al rango: limpiar el alert para que la próxima salida
      // produzca una notificación de "primera vez" otra vez.
      await this.repo.clearUrgentAlert(orch.userId, orch.id);
    }

    if (recommendCollect) {
      const lastNotif = await this.repo.findLastNotification(orch.id);
      if (!lastNotif
          || lastNotif.decision !== 'recommend_collect_fees'
          || (now - (lastNotif.createdAt || 0)) > repeatMs) {
        try {
          await this.notifier.recommendCollectFees(orch, { feesUsd: unclaimedFees });
        } catch (err) {
          this.logger.warn('lp_orchestrator_notify_failed', { error: err.message });
        }
        await this.repo.appendActionLog({
          orchestratorId: orch.id,
          segmentId: orch.activeSegmentId ?? null,
          kind: 'notification',
          decision: 'recommend_collect_fees',
          createdAt: now,
        });
      }
    }
  }

  // ---------- API de tramos ------------------------------------------------

  _segmentSummary(segment, { accounting: acc, coverage } = {}) {
    return {
      id: segment.id,
      seq: segment.seq,
      status: segment.status,
      accuracy: segment.accuracy,
      openedAt: segment.openedAt,
      closedAt: segment.closedAt ?? null,
      rangeLowerPrice: segment.rangeLowerPrice,
      rangeUpperPrice: segment.rangeUpperPrice,
      openPrice: segment.openPrice,
      closePrice: segment.closePrice ?? null,
      openReason: segment.openReason,
      closeReason: segment.closeReason ?? null,
      accounting: acc ?? segment.accounting,
      coverage: coverage !== undefined ? coverage : segment.coverage,
    };
  }

  /** Tramo vivo: P&L = acumulado − baseline; cobertura calculada al vuelo. */
  async _liveSegmentView(orch, segment) {
    const rows = typeof this.rebalanceRepo.listBySegmentId === 'function'
      ? await this.rebalanceRepo.listBySegmentId(segment.id, { limit: 500 })
      : [];
    return this._segmentSummary(segment, {
      accounting: subtractAccounting(orch.accounting, segment.baselineAccounting),
      coverage: summarizeCoverage(rows, { openedAt: segment.openedAt, closedAt: null, now: Date.now() }),
    });
  }

  async _segmentView(orch, segment) {
    if (segment.status !== 'closed') return this._liveSegmentView(orch, segment);
    const approximate = segment.accuracy === 'approximate';
    // En un tramo aproximado (sembrado o reconstruido) «0 reajustes» no es un
    // dato: es que no hay filas de esa época. Se expone como sin datos (null).
    const storedKnown = segment.coverage
      && !(approximate && !(Number(segment.coverage.adjustments) > 0));
    if (storedKnown) return this._segmentSummary(segment);
    if (typeof this.rebalanceRepo.listBySegmentId !== 'function') {
      return this._segmentSummary(segment, { coverage: approximate ? null : segment.coverage });
    }
    // Cerrado sin resumen guardado (histórico sembrado): se calcula al vuelo.
    const rows = await this.rebalanceRepo.listBySegmentId(segment.id, { limit: 500 });
    if (approximate && !(rows || []).length) return this._segmentSummary(segment, { coverage: null });
    return this._segmentSummary(segment, {
      coverage: summarizeCoverage(rows, { openedAt: segment.openedAt, closedAt: segment.closedAt }),
    });
  }

  /**
   * Tramos del orquestador (seq desc) y su cuadre contra el acumulado.
   * Devuelve null si el orquestador no es del usuario.
   */
  async listSegments(userId, orchestratorId) {
    const orch = await this.repo.getById(userId, orchestratorId);
    if (!orch) return null;
    const rows = await this.segmentRepo.listByOrchestrator(orch.id);
    const segments = [];
    for (const row of rows) segments.push(await this._segmentView(orch, row));
    const round = (v) => Math.round(v * 1e6) / 1e6 + 0;
    const sum = segments.reduce((acc, s) => acc + (Number(s.accounting?.totalNetPnlUsd) || 0), 0);
    const total = Number(orch.accounting?.totalNetPnlUsd) || 0;
    return {
      segments,
      totals: {
        sumNetPnlUsd: round(sum),
        orchestratorNetPnlUsd: round(total),
        differenceUsd: round(total - sum),
      },
    };
  }

  async getSegment(userId, orchestratorId, segmentId) {
    const orch = await this.repo.getById(userId, orchestratorId);
    if (!orch) return null;
    const segment = await this.segmentRepo.getById(orch.id, segmentId);
    if (!segment) return null;
    const view = await this._segmentView(orch, segment);
    const [log, rebalances] = await Promise.all([
      this.repo.listActionLog(userId, orch.id, { limit: 500 }),
      typeof this.rebalanceRepo.listBySegmentId === 'function'
        ? this.rebalanceRepo.listBySegmentId(segment.id, { limit: 500 })
        : [],
    ]);
    return {
      ...view,
      events: (log || []).filter((e) => e.segmentId === segment.id),
      rebalances,
    };
  }

  // ---------- REDESPLIEGUE v3 EN DOS FASES -----------------------------------

  _getRedeployService() {
    if (!this._redeployService) this._redeployService = require('./uniswap/redeploy.service');
    return this._redeployService;
  }

  async _findLiveRedeploy(orch) {
    try {
      return await this.redeployRepo.findLiveForPosition({
        userId: orch.userId,
        network: orch.network,
        walletAddress: orch.walletAddress,
        positionIdentifier: String(orch.activePositionIdentifier),
      });
    } catch (err) {
      // Sin poder confirmarlo seguimos el camino de siempre (closing y, pasado
      // el plazo, position_not_found).
      this.logger.warn('lp_orchestrator_redeploy_lookup_failed', { orchestratorId: orch.id, error: err.message });
      return null;
    }
  }

  async _orchestratorsForRedeploy(redeploy) {
    const all = await this.repo.listForUser(redeploy.userId);
    const wallet = String(redeploy.walletAddress || '').toLowerCase();
    return all.filter((o) => o.status === 'active'
      && o.network === redeploy.network
      && String(o.walletAddress || '').toLowerCase() === wallet
      && o.activePositionIdentifier != null
      && String(o.activePositionIdentifier) === String(redeploy.positionIdentifier));
  }

  /**
   * Eventos del servicio de redespliegue ({ type, redeploy }):
   *  - withdrawn: la fase 1 está minada. El orquestador sigue apuntando al LP
   *    viejo (la evaluación salta mientras tanto); se avisa a la persona y se
   *    marca la cobertura como redesplegando.
   *  - abandoned: la persona dejó los fondos en la wallet o venció el plazo.
   *    Como un LP ya cerrado: se apaga la cobertura, se cierra el tramo con
   *    redeploy_abandoned y el orquestador pasa a idle.
   *  - done: el mint de la fase 2 está minado. El tramo nuevo lo abre el
   *    finalize de siempre (o la reconciliación del loop); aquí solo se
   *    levanta la marca de la cobertura.
   */
  async handleRedeployEvent({ type, redeploy } = {}) {
    if (!redeploy) return { orchestratorIds: [] };
    const orchestrators = await this._orchestratorsForRedeploy(redeploy);
    for (const orch of orchestrators) {
      try {
        if (type === 'withdrawn') await this._onRedeployWithdrawn(orch, redeploy);
        else if (type === 'abandoned') await this._onRedeployAbandoned(orch, redeploy);
        else if (type === 'done') await this._onRedeployDone(orch, redeploy);
        else if (type === 'reminder') await this._onRedeployReminder(orch, redeploy);
      } catch (err) {
        this.logger.warn('lp_orchestrator_redeploy_event_failed', {
          orchestratorId: orch.id, redeployId: redeploy.id, type, error: err.message,
        });
      }
    }
    return { orchestratorIds: orchestrators.map((o) => o.id) };
  }

  async _hedgeCall(method, orch, payload) {
    if (orch.activeProtectedPoolId == null) return;
    try {
      await this.redeployHedge[method](Number(orch.activeProtectedPoolId), payload);
    } catch (err) {
      this.logger.warn('lp_orchestrator_redeploy_hedge_failed', {
        orchestratorId: orch.id, protectedPoolId: orch.activeProtectedPoolId, method, error: err.message,
      });
    }
  }

  async _onRedeployWithdrawn(orch, redeploy) {
    await this.repo.appendActionLog({
      orchestratorId: orch.id,
      segmentId: orch.activeSegmentId ?? null,
      kind: 'decision',
      reason: 'redeploy_withdrawn',
      payload: { redeployId: redeploy.id, action: redeploy.action, released: redeploy.released },
      createdAt: Date.now(),
    });
    await this._hedgeCall('markRedeploying', orch, {
      operationId: redeploy.id, released: redeploy.released, since: redeploy.createdAt,
    });
    await this.notifier.redeployPending(orch, redeploy);
  }

  async _onRedeployAbandoned(orch, redeploy) {
    const protectedPoolId = orch.activeProtectedPoolId;
    if (protectedPoolId) {
      await this._deactivateLinkedProtection(orch.userId, protectedPoolId, {
        orchestratorId: orch.id, reason: 'redeploy_abandoned',
      });
    }
    await this._withTransaction(async (client) => {
      const cut = await this._cutSegment(orch, {
        action: null, closeReason: 'redeploy_abandoned', newSnapshot: null, executor: client,
      });
      await this.repo.updateActiveLp(orch.userId, orch.id, {
        activePositionIdentifier: null,
        activePoolAddress: null,
        activeProtectedPoolId: null,
        phase: 'idle',
      }, client);
      await this.repo.appendActionLog({
        orchestratorId: orch.id,
        segmentId: cut.closedSegmentId,
        kind: 'recovery',
        reason: 'redeploy_abandoned',
        payload: {
          redeployId: redeploy.id,
          abandonReason: redeploy.abandonReason,
          previousIdentifier: redeploy.positionIdentifier,
          released: redeploy.released,
        },
        createdAt: Date.now(),
      }, client);
    });
    if (protectedPoolId) {
      await this._hedgeCall('clearRedeploying', { ...orch, activeProtectedPoolId: protectedPoolId }, {
        operationId: redeploy.id, outcome: 'abandoned',
      });
    }
    await this.notifier.redeployAbandoned(orch, redeploy);
  }

  // Solo avisa y lo registra: la cobertura, el tramo y el orquestador siguen
  // igual (el hedge sigue abierto hasta que la persona continúe o abandone).
  async _onRedeployReminder(orch, redeploy) {
    await this.repo.appendActionLog({
      orchestratorId: orch.id,
      segmentId: orch.activeSegmentId ?? null,
      kind: 'decision',
      reason: 'redeploy_reminder',
      payload: { redeployId: redeploy.id, lastRemindedAt: redeploy.lastRemindedAt ?? null },
      createdAt: Date.now(),
    });
    await this.notifier.redeployReminder(orch, redeploy);
  }

  async _onRedeployDone(orch, redeploy) {
    await this.repo.appendActionLog({
      orchestratorId: orch.id,
      segmentId: orch.activeSegmentId ?? null,
      kind: 'decision',
      reason: 'redeploy_done',
      payload: { redeployId: redeploy.id, newPositionIdentifier: redeploy.newPositionIdentifier },
      createdAt: Date.now(),
    });
    await this._hedgeCall('clearRedeploying', orch, { operationId: redeploy.id, outcome: 'redeployed' });
  }

  // ---------- helpers ------------------------------------------------------

  async _loadOrThrow(userId, id) {
    const orch = await this.repo.getById(userId, id);
    if (!orch) throw new ValidationError(`Orquestador ${id} no encontrado`);
    return orch;
  }

  _hasStableInPair(orch) {
    const stableSymbols = new Set(['USDC', 'USDT', 'DAI', 'USDC.E', 'USDBC', 'USDG']);
    return stableSymbols.has(String(orch.token0Symbol || '').toUpperCase())
      || stableSymbols.has(String(orch.token1Symbol || '').toUpperCase());
  }
}

const defaultInstance = new LpOrchestratorService();
// El orquestador por defecto sigue los redespliegues del servicio por defecto.
defaultInstance._getRedeployService().subscribe((event) => defaultInstance.handleRedeployEvent(event));
defaultInstance.redeployEventsAttached = true;

module.exports = defaultInstance;
module.exports.LpOrchestratorService = LpOrchestratorService;

const { ethers } = require('ethers');
const { ValidationError, ExternalServiceError } = require('../../../errors/app-error');
const {
  TRANSFER_EVENT_ABI,
} = require('../abis');
const {
  DEFAULT_SLIPPAGE_BPS,
  CLOSE_ACTIONS,
} = require('../constants');
const uniswapService = require('../../uniswap.service');
const protectedPoolRepo = require('../../../repositories/protected-uniswap-pool.repository');
const protectedPoolRefreshService = require('../../protected-pool-refresh.service');
const protectedPoolDeltaNeutralService = require('../../protected-pool-delta-neutral.service');
const uniswapProtectionService = require('../../uniswap-protection.service');
const smartPoolCreatorService = require('../../smart-pool-creator.service');
const logger = require('../../logger.service');
const { SEGMENT_OPENING_ACTIONS } = require('../../lp-orchestrator/segments');
const onChainManager = require('../../onchain-manager.service');

const {
  normalizeAddress,
  getNetworkConfig,
  getProvider,
  ensureSupportedAction,
  loadV3PositionContext,
  loadV4PositionContext,
  loadWalletPoolSnapshot,
} = require('./helpers');

const {
  prepareIncreaseLiquidity,
  prepareDecreaseLiquidity,
  prepareCollectFees,
  prepareReinvestFees,
  prepareModifyRange,
  prepareRebalance,
  prepareCloseKeepAssets,
  prepareCloseToUsdc,
  prepareCreatePosition,
} = require('./prepare-v3');

const {
  prepareIncreaseLiquidityV4,
  prepareDecreaseLiquidityV4,
  prepareReinvestFeesV4,
  prepareModifyRangeV4,
  prepareCreatePositionV4,
  prepareRebalanceV4,
  prepareCloseKeepAssetsV4,
  prepareCloseToUsdcV4,
} = require('./prepare-v4');

const { prepareCloseConversion } = require('./close-to-stable');

// ─── Module-level state ──────────────────────────────────────────────

const _finalizeCache = new Map();
const FINALIZE_CACHE_TTL_MS = 300_000; // 5 min

// ─── Main router ─────────────────────────────────────────────────────

async function preparePositionAction({ action, payload }) {
  ensureSupportedAction(action);
  const version = String(payload.version || '').toLowerCase();
  if (!['v3', 'v4'].includes(version)) {
    throw new ValidationError('Solo v3 y v4 estan soportados');
  }

  const normalizedPayload = {
    ...payload,
    version,
    network: String(payload.network || '').toLowerCase(),
  };

  let result;
  switch (action) {
    case 'increase-liquidity':
      result = await (version === 'v4'
        ? prepareIncreaseLiquidityV4(normalizedPayload)
        : prepareIncreaseLiquidity(normalizedPayload));
      break;
    case 'decrease-liquidity':
      result = await (version === 'v4'
        ? prepareDecreaseLiquidityV4(normalizedPayload)
        : prepareDecreaseLiquidity(normalizedPayload));
      break;
    case 'collect-fees':
      result = await prepareCollectFees(normalizedPayload);
      break;
    case 'reinvest-fees':
      result = await (version === 'v4'
        ? prepareReinvestFeesV4(normalizedPayload)
        : prepareReinvestFees(normalizedPayload));
      break;
    case 'modify-range':
      result = await (version === 'v4'
        ? prepareModifyRangeV4(normalizedPayload)
        : prepareModifyRange(normalizedPayload));
      break;
    case 'rebalance':
      result = await (version === 'v4'
        ? prepareRebalanceV4(normalizedPayload)
        : prepareRebalance(normalizedPayload));
      break;
    case 'create-position':
      result = await (version === 'v4'
        ? prepareCreatePositionV4(normalizedPayload)
        : prepareCreatePosition(normalizedPayload));
      break;
    case 'close-to-usdc':
      // Con el retiro ya minado solo queda convertir lo que devolvió.
      if (normalizedPayload.withdrawTxHashes?.length) {
        result = await prepareCloseConversion(normalizedPayload);
        break;
      }
      result = await (version === 'v4'
        ? prepareCloseToUsdcV4(normalizedPayload)
        : prepareCloseToUsdc(normalizedPayload));
      break;
    case 'close-keep-assets':
      result = await (version === 'v4'
        ? prepareCloseKeepAssetsV4(normalizedPayload)
        : prepareCloseKeepAssets(normalizedPayload));
      break;
    default:
      throw new ValidationError(`Accion no soportada: ${action}`);
  }

  if (Array.isArray(result.txPlan)) {
    result.txPlan.forEach((tx, i) => { if (tx) tx.sequence = i; });
  }

  result.preparedAt = Date.now();
  result.expiresAt = Date.now() + 600_000; // 10 minutes

  return result;
}

// ─── Receipt / Finalize helpers ──────────────────────────────────────

async function waitForReceipt(networkConfig, txHash) {
  try {
    return await onChainManager.waitForReceipt({
      networkConfig,
      txHash,
      confirmations: 1,
      timeoutMs: 90_000,
      scope: 'uniswap-position-actions',
    });
  } catch (err) {
    throw new ExternalServiceError(`No se pudo obtener el receipt de ${txHash}: ${err.message}`);
  }
}

function extractMintedPositionId(receipts, positionManagerAddress, walletAddress) {
  const iface = new ethers.Interface(TRANSFER_EVENT_ABI);
  let minted = null;
  for (const receipt of receipts) {
    for (const log of receipt.logs || []) {
      if (String(log.address || '').toLowerCase() !== String(positionManagerAddress || '').toLowerCase()) continue;
      try {
        const parsed = iface.parseLog(log);
        if (
          parsed?.name === 'Transfer' &&
          String(parsed.args.from || '').toLowerCase() === ethers.ZeroAddress.toLowerCase() &&
          String(parsed.args.to || '').toLowerCase() === String(walletAddress || '').toLowerCase()
        ) {
          minted = parsed.args.tokenId.toString();
        }
      } catch {
        // Ignore unrelated logs.
      }
    }
  }
  return minted;
}

// Un tramo nuevo empieza sin cooldowns ni latches del LP anterior. Solo
// reescribe estado (no opera) y un fallo no debe romper el finalize.
async function resetSegmentDecisionState(userId, protection, action) {
  if (!SEGMENT_OPENING_ACTIONS.has(action) || protection.protectionMode !== 'delta_neutral') return;
  try {
    await protectedPoolDeltaNeutralService.resetForNewSegment(
      await protectedPoolRepo.getById(userId, protection.id),
    );
  } catch (err) {
    logger.warn('uniswap_position_action_segment_reset_failed', {
      action,
      userId,
      protectionId: protection.id,
      error: err.message,
    });
  }
}

async function updateProtectionRecords({
  userId,
  action,
  network,
  version,
  walletAddress,
  oldPositionIdentifier,
  newPositionIdentifier,
  txHashes,
  refreshedSnapshot,
}) {
  if (!oldPositionIdentifier) {
    return {
      migratedCount: 0,
      migratedProtectionIds: [],
      refreshed: false,
    };
  }

  const protections = await protectedPoolRepo.findByPositionIdentifier(oldPositionIdentifier, network, version);
  const userProtections = protections.filter((item) => item.userId === userId);
  if (!userProtections.length) {
    return {
      affectedCount: 0,
      deactivatedCount: 0,
      migratedCount: 0,
      migratedProtectionIds: [],
      refreshed: false,
    };
  }

  if (CLOSE_ACTIONS.has(action)) {
    const now = Date.now();
    for (const protection of userProtections) {
      await protectedPoolRepo.updateOnchainOperation(userId, protection.id, {
        lastOnchainAction: action,
        lastTxHash: txHashes[txHashes.length - 1] || null,
        lastTxAt: now,
      });

      // CRITICO: cerrar las coberturas en Hyperliquid ANTES de marcar la
      // proteccion inactive, por el mismo camino que el boton "desactivar":
      // delta-neutral cierra el short; normal y dinamica cancelan sus stops de
      // entrada. Marcar solo inactive en BD dejaba el short huerfano o los
      // stops armados, sin LP detras.
      // Delta-neutral: la peticion se guarda antes de nada (escritura propia que
      // la evaluacion no pisa). Si la desactivacion falla, espera o el proceso
      // muere, la siguiente evaluacion cierra el short y desactiva.
      if (protection.protectionMode === 'delta_neutral') {
        await protectedPoolRepo.requestDeactivation(userId, protection.id, now)
          .catch((stateErr) => logger.warn('hedge_close_request_persist_failed', { protectionId: protection.id, error: stateErr.message }));
      }
      try {
        await uniswapProtectionService.deactivateProtectedPool(userId, protection.id);
      } catch (err) {
        logger.error('uniswap_position_action_hedge_close_failed', {
          action,
          userId,
          protectionId: protection.id,
          asset: protection.inferredAsset,
          error: err.message,
        });
        // No re-lanzamos: el LP ya se cerro on-chain. La proteccion queda
        // `active` y se reintenta:
        // - delta-neutral: la peticion guardada arriba lleva el bucle
        //   delta-neutral a `_continueDeactivation`;
        // - normal y dinamica: `lastOnchainAction` (ya escrito arriba) marca el
        //   LP cerrado y el refresco repite la desactivacion.
      }
    }

    try {
      await protectedPoolRefreshService.refreshUser(userId);
    } catch (err) {
      logger.warn('uniswap_position_action_refresh_failed', {
        action,
        userId,
        network,
        version,
        oldPositionIdentifier,
        newPositionIdentifier,
        error: err.message,
      });
    }

    return {
      affectedCount: userProtections.length,
      deactivatedCount: userProtections.length,
      migratedCount: 0,
      migratedProtectionIds: userProtections.map((item) => item.id),
      refreshed: true,
    };
  }

  for (const protection of userProtections) {
    if (newPositionIdentifier && newPositionIdentifier !== oldPositionIdentifier) {
      await protectedPoolRepo.updateOnchainOperation(userId, protection.id, {
        lastOnchainAction: action,
        lastTxHash: txHashes[txHashes.length - 1] || null,
        lastTxAt: Date.now(),
        replacedByPositionIdentifier: newPositionIdentifier,
      });

      await protectedPoolRepo.migratePositionIdentity(userId, protection.id, {
        network,
        version,
        walletAddress,
        poolAddress: refreshedSnapshot?.poolAddress || protection.poolAddress,
        positionIdentifier: newPositionIdentifier,
        token0Address: refreshedSnapshot?.token0Address || protection.token0Address,
        token1Address: refreshedSnapshot?.token1Address || protection.token1Address,
        token0Symbol: refreshedSnapshot?.token0?.symbol || protection.token0Symbol,
        token1Symbol: refreshedSnapshot?.token1?.symbol || protection.token1Symbol,
        rangeLowerPrice: refreshedSnapshot?.rangeLowerPrice || protection.rangeLowerPrice,
        rangeUpperPrice: refreshedSnapshot?.rangeUpperPrice || protection.rangeUpperPrice,
        priceCurrent: refreshedSnapshot?.priceCurrent || protection.priceCurrent,
        poolSnapshot: refreshedSnapshot || protection.poolSnapshot,
        lastOnchainAction: action,
        lastTxHash: txHashes[txHashes.length - 1] || null,
        lastTxAt: Date.now(),
        // Sin foto del LP nuevo, la fila hereda la del viejo bajo el tokenId
        // nuevo, y nada en el snapshot delata la diferencia. Se marca para que
        // el motor la relea antes de dimensionar el hedge.
        snapshotStatus: refreshedSnapshot ? null : 'refresh_pending',
      });
      await resetSegmentDecisionState(userId, protection, action);
      continue;
    }

    await protectedPoolRepo.updateOnchainOperation(userId, protection.id, {
      lastOnchainAction: action,
      lastTxHash: txHashes[txHashes.length - 1] || null,
      lastTxAt: Date.now(),
    });
    await resetSegmentDecisionState(userId, protection, action);
  }

  try {
    await protectedPoolRefreshService.refreshUser(userId);
  } catch (err) {
    logger.warn('uniswap_position_action_refresh_failed', {
      action,
      userId,
      network,
      version,
      oldPositionIdentifier,
      newPositionIdentifier,
      error: err.message,
    });
  }

  return {
    affectedCount: userProtections.length,
    deactivatedCount: 0,
    migratedCount: userProtections.length,
    migratedProtectionIds: userProtections.map((item) => item.id),
    refreshed: true,
  };
}

async function collectFinalizeReceipts({
  action,
  network,
  version: _version,
  walletAddress,
  txHashes,
  onProgress,
}) {
  ensureSupportedAction(action);
  if (!Array.isArray(txHashes) || txHashes.length === 0) {
    throw new ValidationError('txHashes es requerido');
  }

  const networkConfig = getNetworkConfig(network);
  const provider = getProvider(networkConfig);
  const normalizedWallet = normalizeAddress(walletAddress, 'walletAddress');
  const receipts = [];
  for (const txHash of txHashes) {
    onProgress?.('waiting_receipts', { txHash });
    const receipt = await waitForReceipt(networkConfig, txHash);
    if (!receipt) throw new ExternalServiceError(`Timeout esperando receipt de ${txHash}`);
    if (receipt.status !== 1) throw new ValidationError(`La transaccion ${txHash} fallo on-chain`);
    receipts.push(receipt);
  }

  return {
    networkConfig,
    provider,
    normalizedWallet,
    receipts,
  };
}

async function finalizePositionActionAfterReceipts({
  userId,
  action,
  network,
  version,
  walletAddress,
  positionIdentifier,
  txHashes,
  receipts,
  onProgress,
}) {
  ensureSupportedAction(action);
  if (!Array.isArray(txHashes) || txHashes.length === 0) {
    throw new ValidationError('txHashes es requerido');
  }

  const _finalizeCacheKey = [...txHashes].sort().join(':');
  const _cachedFinalize = _finalizeCache.get(_finalizeCacheKey);
  if (_cachedFinalize && Date.now() - _cachedFinalize.ts < FINALIZE_CACHE_TTL_MS) {
    return _cachedFinalize.result;
  }

  const networkConfig = getNetworkConfig(network);
  const normalizedWallet = normalizeAddress(walletAddress, 'walletAddress');

  const positionManagerAddress = version === 'v3'
    ? normalizeAddress(networkConfig.deployments.v3.positionManager)
    : normalizeAddress(networkConfig.deployments.v4.positionManager);
  const mintedPositionIdentifier = extractMintedPositionId(receipts, positionManagerAddress, normalizedWallet);
  const finalPositionIdentifier = mintedPositionIdentifier || (positionIdentifier ? String(positionIdentifier) : null);

  let refreshedSnapshot = null;
  if (finalPositionIdentifier) {
    onProgress?.('refreshing_snapshot', { positionIdentifier: finalPositionIdentifier });
    try {
      refreshedSnapshot = await loadWalletPoolSnapshot(userId, {
        network,
        version,
        walletAddress: normalizedWallet,
        positionIdentifier: finalPositionIdentifier,
      });
    } catch (err) {
      logger.warn('uniswap_position_action_snapshot_refresh_failed', {
        action,
        userId,
        network,
        version,
        positionIdentifier: finalPositionIdentifier,
        code: err.code || null,
        error: err.message,
      });
    }
  }

  // Redespliegue v3 en dos fases: el mint de la fase 2 lo cierra con la
  // posición nueva. No se relanza: la operación del finalize se reutiliza por
  // hashes y un fallo aquí la dejaría fallida para siempre, y la migración de
  // la protección tiene que correr igual. Se reintenta una vez, se registra
  // como error y se devuelve en el resultado; además, preparar otro mint,
  // abandonar o el vencimiento miran la cadena antes y lo cierran como
  // terminado, así que nunca se mintea dos veces ni se cierra la cobertura.
  let redeploy = null;
  if (version === 'v3' && (action === 'modify-range' || action === 'rebalance') && mintedPositionIdentifier) {
    // Perezoso: redeploy.service usa helpers que también carga este módulo.
    const { markDoneFromFinalize } = require('../redeploy.service');
    const args = { userId, txHashes, newPositionIdentifier: mintedPositionIdentifier };
    let lastError = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const finished = await markDoneFromFinalize(args);
        redeploy = finished ? { closed: true } : null;
        lastError = null;
        break;
      } catch (err) {
        lastError = err;
      }
    }
    if (lastError) {
      logger.error('uniswap_redeploy_mark_done_failed', { action, userId, network, error: lastError.message });
      redeploy = { closed: false, error: lastError.message };
    }
  }

  onProgress?.('migrating_protection', {
    oldPositionIdentifier: positionIdentifier ? String(positionIdentifier) : null,
    newPositionIdentifier: mintedPositionIdentifier || null,
  });
  const protectionMigration = await updateProtectionRecords({
    userId,
    action,
    network,
    version,
    walletAddress: normalizedWallet,
    oldPositionIdentifier: positionIdentifier ? String(positionIdentifier) : null,
    newPositionIdentifier: mintedPositionIdentifier || null,
    txHashes,
    refreshedSnapshot,
  });

  const finalResult = {
    action,
    txHashes,
    receipts: receipts.map((receipt) => ({
      transactionHash: receipt.hash,
      blockNumber: receipt.blockNumber,
      gasUsed: receipt.gasUsed?.toString() || null,
      status: receipt.status,
      to: receipt.to || null,
    })),
    positionChanges: {
      oldPositionIdentifier: positionIdentifier ? String(positionIdentifier) : null,
      newPositionIdentifier: mintedPositionIdentifier || null,
    },
    protectionMigration,
    refreshedSnapshot,
    redeploy,
  };
  _finalizeCache.set(_finalizeCacheKey, { result: finalResult, ts: Date.now() });
  return finalResult;
}

async function finalizePositionAction({
  userId,
  action,
  network,
  version,
  walletAddress,
  positionIdentifier,
  txHashes,
  onProgress,
}) {
  const { receipts } = await collectFinalizeReceipts({
    action,
    network,
    version,
    walletAddress,
    txHashes,
    onProgress,
  });

  return finalizePositionActionAfterReceipts({
    userId,
    action,
    network,
    version,
    walletAddress,
    positionIdentifier,
    txHashes,
    receipts,
    onProgress,
  });
}

/**
 * Resuelve el plan de fondeo (preview) para un increase-liquidity smart
 * sobre una posicion existente. El cliente lo llama desde el paso FUNDING
 * del modal para iterar selecciones de assets sin construir el txPlan
 * completo cada vez. Carga la posicion, deriva rango/tokens/fee y delega
 * en `smartPoolCreatorService.buildIncreaseLiquidityFundingPlan`.
 */
async function buildIncreaseLiquidityFundingPlanFromPosition(payload) {
  const version = String(payload.version || 'v3').toLowerCase();
  if (version === 'v4') {
    const ctx = await loadV4PositionContext(payload);
    const rangeLowerPrice = uniswapService.tickToPrice(ctx.tickLower, ctx.token0.decimals, ctx.token1.decimals);
    const rangeUpperPrice = uniswapService.tickToPrice(ctx.tickUpper, ctx.token0.decimals, ctx.token1.decimals);
    return smartPoolCreatorService.buildIncreaseLiquidityFundingPlan({
      network: payload.network,
      version: 'v4',
      walletAddress: payload.walletAddress,
      token0Address: ctx.token0.address,
      token1Address: ctx.token1.address,
      fee: Number(ctx.poolKey.fee),
      tickSpacing: Number(ctx.poolKey.tickSpacing),
      hooks: ctx.poolKey.hooks,
      poolId: ctx.poolId,
      rangeLowerPrice,
      rangeUpperPrice,
      currentPrice: ctx.priceCurrent,
      totalUsdTarget: Number(payload.totalUsdTarget),
      fundingSelections: payload.fundingSelections,
      importTokenAddresses: payload.importTokenAddresses || [],
      maxSlippageBps: payload.maxSlippageBps ?? DEFAULT_SLIPPAGE_BPS,
    });
  }

  const ctx = await loadV3PositionContext(payload);
  const rangeLowerPrice = uniswapService.tickToPrice(
    Number(ctx.position.tickLower),
    ctx.token0.decimals,
    ctx.token1.decimals,
  );
  const rangeUpperPrice = uniswapService.tickToPrice(
    Number(ctx.position.tickUpper),
    ctx.token0.decimals,
    ctx.token1.decimals,
  );
  return smartPoolCreatorService.buildIncreaseLiquidityFundingPlan({
    network: payload.network,
    version: 'v3',
    walletAddress: payload.walletAddress,
    token0Address: ctx.token0.address,
    token1Address: ctx.token1.address,
    fee: Number(ctx.position.fee),
    rangeLowerPrice,
    rangeUpperPrice,
    currentPrice: ctx.priceCurrent,
    totalUsdTarget: Number(payload.totalUsdTarget),
    fundingSelections: payload.fundingSelections,
    importTokenAddresses: payload.importTokenAddresses || [],
    maxSlippageBps: payload.maxSlippageBps ?? DEFAULT_SLIPPAGE_BPS,
  });
}

module.exports = {
  preparePositionAction,
  finalizePositionAction,
  collectFinalizeReceipts,
  finalizePositionActionAfterReceipts,
  buildIncreaseLiquidityFundingPlanFromPosition,
  // Expuesto para los tests de la migracion de identidad.
  updateProtectionRecords,
};

/**
 * Redespliegue v3 en dos fases (modify-range / rebalance).
 *
 * Fase 1 (la prepara prepare-v3): retiro (decrease+collect) y, si hace falta,
 * el swap. Cuando se minó, el cliente la registra aquí: se validan los
 * receipts y se guarda lo que liberó (tabla lp_redeploys). Entre las dos fases
 * el LP no existe y los fondos están en la wallet.
 *
 * Fase 2 (prepareMint): aprobaciones y mint, preparados con el precio de ese
 * momento. Mintea como mucho lo liberado y lo que siga en la wallet. Sus
 * mínimos son los de la banda ±slippage (mintMinimums), así que un mint
 * fallido se reintenta recalculándolos.
 *
 * Salidas: el finalize del mint lo cierra como 'done'; la persona puede dejar
 * los fondos en la wallet ('abandoned', motivo 'user'); y si nadie vuelve en
 * REDEPLOY_ABANDON_MS, abandonExpired lo cierra con motivo 'timeout'. Cada
 * cambio se avisa con onEvent({ type, redeploy }) para que el orquestador (y,
 * a través suyo, la cobertura) sepa en qué estado está el LP.
 */
const { ValidationError, NotFoundError } = require('../../errors/app-error');
const { getV3SwapRouterAddress } = require('./constants');
const { buildApprovalRequirement, maybeBuildApprovalTx } = require('./tx-encoders');
const { buildV3MintTx } = require('./tx-builders-v3');
const { mintMinimums, normalizeSlippageBps } = require('./liquidity-amounts');
const { releasedFromWithdrawReceipts } = require('./redeploy-receipts');
const {
  getBalancesAndAllowancesBatch,
  getNetworkConfig,
  getProvider,
  loadV3PositionContext,
  normalizeAddress,
} = require('./actions/helpers');
const onChainManager = require('../onchain-manager.service');

// DECISIÓN (pendiente de confirmar por la persona): si nadie prepara la fase 2
// en 24 h, el redespliegue se da por abandonado. Los fondos no se tocan (nada
// firma por la persona); el orquestador cierra el tramo y pasa a idle, y la
// cobertura recibe clearRedeploying({ outcome: 'abandoned' }).
const REDEPLOY_ABANDON_MS = 24 * 60 * 60 * 1000;

async function loadReceiptsFromChain(network, txHashes) {
  const networkConfig = getNetworkConfig(network);
  const receipts = [];
  for (const txHash of txHashes) {
    const receipt = await onChainManager.waitForReceipt({
      networkConfig, txHash, confirmations: 1, timeoutMs: 90_000, scope: 'uniswap-redeploy',
    });
    if (!receipt) throw new ValidationError(`No hay receipt de ${txHash}`);
    receipts.push(receipt);
  }
  return receipts;
}

function serialize(row) {
  if (!row) return null;
  return {
    ...row,
    released: { amount0Raw: row.released.amount0Raw.toString(), amount1Raw: row.released.amount1Raw.toString() },
  };
}

const minBig = (a, b) => (a < b ? a : b);

function createRedeployService({
  repo = require('../../repositories/lp-redeploy.repository'),
  loadReceipts = loadReceiptsFromChain,
  now = () => Date.now(),
  onEvent = () => {},
} = {}) {
  const listeners = [onEvent];
  const emit = (type, row) => {
    for (const listener of listeners) {
      try {
        Promise.resolve(listener({ type, redeploy: serialize(row) })).catch(() => {});
      } catch {
        // Un aviso que falla no deshace el cambio de estado.
      }
    }
  };

  async function recordWithdrawn({
    userId, action, network, walletAddress, positionIdentifier, tickLower, tickUpper, slippageBps, txHashes,
  }) {
    if (!['modify-range', 'rebalance'].includes(action)) throw new ValidationError(`Acción sin redespliegue: ${action}`);
    if (!Array.isArray(txHashes) || txHashes.length === 0) throw new ValidationError('Faltan los hashes de la fase 1');
    if (!Number.isInteger(tickLower) || !Number.isInteger(tickUpper) || tickLower >= tickUpper) {
      throw new ValidationError('Rango de ticks inválido');
    }
    const bps = Number(normalizeSlippageBps(slippageBps, 100));
    const ctx = await loadV3PositionContext({ network, walletAddress, positionIdentifier });
    const receipts = await loadReceipts(ctx.networkConfig.id, txHashes);
    const released = releasedFromWithdrawReceipts({
      receipts,
      walletAddress: ctx.normalizedWallet,
      positionManagerAddress: ctx.positionManagerAddress,
      swapRouterAddress: getV3SwapRouterAddress(ctx.networkConfig),
      tokenId: ctx.tokenId,
      token0: ctx.token0,
      token1: ctx.token1,
    });
    const before = await repo.findByWithdrawTxHash(txHashes[0]);
    const row = await repo.createRedeploying({
      userId,
      action,
      network: ctx.networkConfig.id,
      walletAddress: ctx.normalizedWallet,
      positionIdentifier: ctx.tokenId,
      tickLower,
      tickUpper,
      slippageBps: bps,
      withdrawTxHashes: txHashes,
      released,
      now: now(),
    });
    if (!before) emit('withdrawn', row);
    return serialize(row);
  }

  async function loadLive(userId, id) {
    const row = await repo.getForUser(userId, id);
    if (!row) throw new NotFoundError('Redespliegue no encontrado');
    if (row.phase !== 'redeploying') throw new ValidationError(`Este redespliegue ya está ${row.phase === 'done' ? 'terminado' : 'abandonado'}`);
    return row;
  }

  // Tras un mint revertido la persona puede pedir otra banda: el slippage de
  // la fase 1 es solo el valor por defecto.
  function resolveSlippageBps(row, slippageBps) {
    if (slippageBps === undefined || slippageBps === null) return row.slippageBps;
    if (!Number.isInteger(slippageBps) || slippageBps < 1 || slippageBps > 5000) {
      throw new ValidationError('slippageBps debe ser un entero entre 1 y 5000');
    }
    return slippageBps;
  }

  async function prepareMint({ userId, id, slippageBps: slippageOverride }) {
    const row = await loadLive(userId, id);
    const slippageBps = resolveSlippageBps(row, slippageOverride);
    const ctx = await loadV3PositionContext({
      network: row.network, walletAddress: row.walletAddress, positionIdentifier: row.positionIdentifier,
    });
    const [balance0, balance1] = await getBalancesAndAllowancesBatch({
      provider: getProvider(ctx.networkConfig),
      networkConfig: ctx.networkConfig,
      tokens: [ctx.token0, ctx.token1],
      walletAddress: ctx.normalizedWallet,
      spender: ctx.positionManagerAddress,
    });
    const available = {
      amount0Raw: minBig(row.released.amount0Raw, BigInt(balance0.balance)),
      amount1Raw: minBig(row.released.amount1Raw, BigInt(balance1.balance)),
    };
    if (available.amount0Raw === 0n && available.amount1Raw === 0n) {
      throw new ValidationError('No quedan en la wallet fondos de este redespliegue para crear la posición nueva');
    }
    const minimums = mintMinimums({
      sqrtPriceX96: ctx.sqrtPriceX96,
      tickLower: row.tickLower,
      tickUpper: row.tickUpper,
      amount0Desired: available.amount0Raw,
      amount1Desired: available.amount1Raw,
      slippageBps: BigInt(slippageBps),
    });

    const txPlan = [];
    const requiresApproval = [];
    for (const [token, amount] of [[ctx.token0, minimums.amount0Desired], [ctx.token1, minimums.amount1Desired]]) {
      if (amount <= 0n) continue;
      requiresApproval.push(buildApprovalRequirement(token, ctx.positionManagerAddress, amount));
      txPlan.push(maybeBuildApprovalTx(token, ctx.positionManagerAddress, amount, ctx.networkConfig.chainId));
    }
    txPlan.push(buildV3MintTx(ctx, {
      tickLower: row.tickLower,
      tickUpper: row.tickUpper,
      amount0Desired: minimums.amount0Desired,
      amount1Desired: minimums.amount1Desired,
      amount0Min: minimums.amount0Min,
      amount1Min: minimums.amount1Min,
      recipient: ctx.normalizedWallet,
    }));
    const plan = txPlan.filter(Boolean);
    plan.forEach((tx, index) => { tx.sequence = index; });

    return {
      action: row.action,
      network: ctx.networkConfig.id,
      version: 'v3',
      positionIdentifier: row.positionIdentifier,
      walletAddress: ctx.normalizedWallet,
      priorTxHashes: row.withdrawTxHashes,
      quoteSummary: {
        token0: ctx.token0,
        token1: ctx.token1,
        newRange: { tickLower: row.tickLower, tickUpper: row.tickUpper },
        redeploy: {
          id: row.id,
          phase: 2,
          released: serialize(row).released,
          available: { amount0Raw: available.amount0Raw.toString(), amount1Raw: available.amount1Raw.toString() },
          minted: { amount0Raw: minimums.amount0Desired.toString(), amount1Raw: minimums.amount1Desired.toString() },
          // Lo que no cabe en el rango a este precio se queda en la wallet.
          leftover: {
            amount0Raw: (available.amount0Raw - minimums.amount0Desired).toString(),
            amount1Raw: (available.amount1Raw - minimums.amount1Desired).toString(),
          },
          slippageBps,
        },
      },
      requiresApproval,
      txPlan: plan,
      protectionImpact: { willDeactivateProtection: false, newPositionPending: true },
      preparedAt: now(),
      expiresAt: now() + 600_000,
    };
  }

  async function abandon({ userId, id, reason = 'user' }) {
    const row = await loadLive(userId, id);
    const finished = await repo.finish(row.id, { phase: 'abandoned', abandonReason: reason, now: now() });
    if (finished) emit('abandoned', finished);
    return serialize(finished || row);
  }

  /** El finalize de la fase 2 trae los hashes de la fase 1 delante (priorTxHashes). */
  async function markDoneFromFinalize({ txHashes, newPositionIdentifier }) {
    if (!Array.isArray(txHashes) || txHashes.length === 0 || !newPositionIdentifier) return null;
    const row = await repo.findByWithdrawTxHash(txHashes[0]);
    if (!row || row.phase !== 'redeploying') return null;
    const finished = await repo.finish(row.id, { phase: 'done', newPositionIdentifier: String(newPositionIdentifier), now: now() });
    if (finished) emit('done', finished);
    return serialize(finished);
  }

  async function listLive({ userId, walletAddress = null }) {
    const wallet = walletAddress ? normalizeAddress(walletAddress, 'walletAddress') : null;
    return (await repo.listLiveForUser(userId, { walletAddress: wallet })).map(serialize);
  }

  async function abandonExpired() {
    const expired = await repo.listLiveCreatedBefore(now() - REDEPLOY_ABANDON_MS);
    const closed = [];
    for (const row of expired) {
      const finished = await repo.finish(row.id, { phase: 'abandoned', abandonReason: 'timeout', now: now() });
      if (finished) {
        emit('abandoned', finished);
        closed.push(serialize(finished));
      }
    }
    return closed;
  }

  return {
    recordWithdrawn,
    prepareMint,
    abandon,
    markDoneFromFinalize,
    listLive,
    abandonExpired,
    /** El orquestador se suscribe aquí para seguir el estado del LP. */
    subscribe(listener) { listeners.push(listener); },
  };
}

module.exports = createRedeployService();
module.exports.createRedeployService = createRedeployService;
module.exports.REDEPLOY_ABANDON_MS = REDEPLOY_ABANDON_MS;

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
 * El hash del mint se guarda en cuanto se envía (markMintSent). Antes de armar
 * otro mint o de abandonar, se mira la cadena (findMint): si el LP nuevo ya
 * existe, el redespliegue se cierra como 'done' en vez de mintear dos veces o
 * de cerrar la cobertura con el LP nuevo vivo.
 *
 * Salidas: el finalize del mint lo cierra como 'done'; la persona puede dejar
 * los fondos en la wallet ('abandoned', motivo 'user'); y si nadie vuelve en
 * REDEPLOY_ABANDON_MS desde la última actividad, abandonExpired lo cierra con
 * motivo 'timeout'. Cada
 * cambio se avisa con onEvent({ type, redeploy }) para que el orquestador (y,
 * a través suyo, la cobertura) sepa en qué estado está el LP.
 */
const { ValidationError, NotFoundError, ForbiddenError, ConflictError } = require('../../errors/app-error');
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
const { findRedeployMint, readMintTokenFloor } = require('./redeploy-mint-detector');
const logger = require('../logger.service');

// El plazo y si el vencimiento abandona (y así cierra el hedge) viven en
// redeploy-policy.js: es una decisión pendiente de la persona.
const { REDEPLOY_ABANDON_MS, REDEPLOY_TIMEOUT_ABANDONS, REDEPLOY_REMINDER_MS } = require('./redeploy-policy');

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

function serialize(row, { timeoutAbandons = REDEPLOY_TIMEOUT_ABANDONS } = {}) {
  if (!row) return null;
  return {
    ...row,
    // Cuándo se da por abandonado si nadie lo retoma (null: espera sin plazo).
    abandonsAt: row.phase === 'redeploying' && timeoutAbandons && Number.isFinite(Number(row.updatedAt))
      ? Number(row.updatedAt) + REDEPLOY_ABANDON_MS
      : null,
    released: { amount0Raw: row.released.amount0Raw.toString(), amount1Raw: row.released.amount1Raw.toString() },
  };
}

const minBig = (a, b) => (a < b ? a : b);

function createRedeployService({
  repo = require('../../repositories/lp-redeploy.repository'),
  loadReceipts = loadReceiptsFromChain,
  now = () => Date.now(),
  onEvent = () => {},
  findMint = findRedeployMint,
  readFloor = readMintTokenFloor,
  // Perezoso: finalize carga helpers que también usa este módulo.
  migrateProtection = (args) => require('./actions/finalize').updateProtectionRecords(args),
  timeoutAbandons = REDEPLOY_TIMEOUT_ABANDONS,
} = {}) {
  const toDto = (row) => serialize(row, { timeoutAbandons });
  // Para los textos de la app: qué hace dejar los fondos con la cobertura de
  // este LP. Si no se puede saber, se avisa de lo peor (que cierra el hedge).
  const withAbandonEffect = async (row) => {
    if (!row) return row;
    let effect = 'closes_hedge';
    try {
      effect = await repo.abandonEffect({
        userId: row.userId, network: row.network, walletAddress: row.walletAddress, positionIdentifier: row.positionIdentifier,
      });
    } catch (err) {
      logger.warn('uniswap_redeploy_abandon_effect_failed', { redeployId: row.id, error: err.message });
    }
    return { ...row, abandonEffect: effect };
  };
  const listeners = [onEvent];
  const emit = (type, row) => {
    for (const listener of listeners) {
      try {
        Promise.resolve(listener({ type, redeploy: toDto(row) })).catch(() => {});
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
    const spacing = Number(ctx.tickSpacing) || 1;
    if (tickLower % spacing !== 0 || tickUpper % spacing !== 0 || tickLower < -887272 || tickUpper > 887272) {
      throw new ValidationError(`Rango de ticks inválido para este pool (tick spacing ${spacing})`);
    }
    // La wallet no está firmada por la cuenta: si otra cuenta orquesta o
    // protege esta posición, esta no puede registrar su retiro (ni bloquear su
    // fase 2 ni hacer que su orquestador espere).
    if (await repo.hasOtherOwner({
      userId, network: ctx.networkConfig.id, walletAddress: ctx.normalizedWallet, positionIdentifier: ctx.tokenId,
    })) {
      throw new ForbiddenError('Esta posición la gestiona otra cuenta de la app: no se puede registrar su redespliegue desde aquí');
    }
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
    const before = await repo.findByWithdrawTxHash(userId, txHashes[0]);
    // Piso del mint (ver redeploy-mint-detector): se lee aquí, después de
    // minada la fase 1 y antes de que exista la fila, así que el mint de la
    // fase 2 (que necesita la fila) siempre queda por encima. Un LP creado a
    // mano entre el retiro y este registro queda por debajo: nunca se toma por
    // el nuevo. Sin piso no se registra: la fila no podría distinguirlos.
    let mintTokenFloor = before?.mintTokenFloor ?? null;
    if (!before) {
      try {
        mintTokenFloor = await readFloor({
          network: ctx.networkConfig.id, walletAddress: ctx.normalizedWallet, positionIdentifier: ctx.tokenId,
        });
      } catch (err) {
        throw new ConflictError('No se pudieron leer las posiciones de la wallet para registrar el redespliegue. Reintentá en un momento: los fondos siguen en tu wallet.', {
          code: 'REDEPLOY_WALLET_UNREAD', details: { error: err.message },
        });
      }
    }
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
      withdrawBlock: receipts[0]?.blockNumber ?? null,
      mintTokenFloor,
      now: now(),
    });
    if (!before) emit('withdrawn', row);
    return withAbandonEffect(toDto(row));
  }

  async function loadLive(userId, id) {
    const row = await repo.getForUser(userId, id);
    if (!row) throw new NotFoundError('Redespliegue no encontrado');
    if (row.phase !== 'redeploying') throw new ValidationError(`Este redespliegue ya está ${row.phase === 'done' ? 'terminado' : 'abandonado'}`);
    return row;
  }

  async function checkChain(row) {
    try {
      return await findMint(row);
    } catch (err) {
      logger.warn('uniswap_redeploy_mint_check_failed', { redeployId: row.id, error: err.message });
      return { status: 'unknown', error: err };
    }
  }

  /**
   * Cierra como 'done' un redespliegue cuyo LP nuevo se encontró en cadena y
   * mueve la protección del LP viejo (vacío) al nuevo con el mismo código que
   * el finalize. Es idempotente: busca las protecciones por el tokenId viejo,
   * así que un finalize posterior del cliente ya no encuentra nada que mover.
   * Si falla, el redespliegue queda cerrado igual y se avisa (protectionMigrated
   * false); con el hash, el finalize del cliente lo vuelve a intentar.
   */
  async function closeAsDone(row, { tokenId, txHash, burned = false }) {
    if (txHash && !row.mintTxHash) await repo.setMintTxHash(row.id, txHash, { now: now() });
    const finished = await repo.finish(row.id, { phase: 'done', newPositionIdentifier: String(tokenId), now: now() });
    if (!finished) return { row, protectionMigrated: null };
    // NFT nuevo ya quemado: no hay LP al que mover la protección (queda en el
    // viejo, vacío, como cualquier LP cerrado fuera de la app).
    if (burned) {
      emit('done', finished);
      return { row: finished, protectionMigrated: null };
    }
    let protectionMigrated = true;
    try {
      await migrateProtection({
        userId: row.userId,
        action: row.action,
        network: row.network,
        version: 'v3',
        walletAddress: row.walletAddress,
        oldPositionIdentifier: String(row.positionIdentifier),
        newPositionIdentifier: String(tokenId),
        txHashes: txHash ? [...row.withdrawTxHashes, txHash] : [...row.withdrawTxHashes],
        refreshedSnapshot: null,
      });
    } catch (err) {
      protectionMigrated = false;
      logger.error('uniswap_redeploy_protection_migration_failed', { redeployId: row.id, error: err.message });
    }
    emit('done', finished);
    return { row: finished, protectionMigrated };
  }

  /**
   * Antes de armar otro mint o de abandonar: si el LP nuevo ya está en cadena
   * lo cierra como 'done' y lo devuelve; si hay un mint en vuelo o no se pudo
   * mirar la cadena, 409. Con 'none', null.
   */
  async function settleFromChain(row) {
    const found = await checkChain(row);
    if (found.status === 'minted') {
      const closed = await closeAsDone(row, found);
      return {
        row: closed.row,
        protectionMigrated: closed.protectionMigrated,
        tokenId: String(found.tokenId),
        txHash: found.txHash || row.mintTxHash || null,
        burned: found.burned === true,
        // NFT nuevo quemado: la protección (si la hay) quedó en el LP viejo.
        protectionOnOldLp: found.burned === true ? (await withAbandonEffect(row)).abandonEffect !== 'none' : null,
      };
    }
    if (found.status === 'pending') {
      throw new ConflictError('El mint de la posición nueva está enviado y todavía no se confirmó. Esperá a que se mine antes de volver a intentarlo.', {
        code: 'REDEPLOY_MINT_PENDING', details: { redeployId: row.id, mintTxHash: found.txHash },
      });
    }
    if (found.status === 'unknown') {
      throw new ConflictError('No se pudo comprobar en la red si la posición nueva ya existe. Probá de nuevo en un momento.', {
        code: 'REDEPLOY_CHAIN_UNCHECKED', details: { redeployId: row.id },
      });
    }
    return null;
  }

  function alreadyMintedResult(row, settled) {
    return {
      alreadyMinted: true,
      action: row.action,
      network: row.network,
      version: 'v3',
      positionIdentifier: row.positionIdentifier,
      walletAddress: row.walletAddress,
      newPositionIdentifier: settled.tokenId,
      redeploy: toDto(settled.row),
      // false: la protección sigue en el LP viejo y hay que volver a protegerla.
      protectionMigrated: settled.protectionMigrated,
      // Con el hash del mint, el finalize normal migra la protección.
      // Sin finalize si el NFT nuevo ya no existe: migraría la protección a él.
      finalize: settled.txHash && !settled.burned ? { txHashes: [...row.withdrawTxHashes, settled.txHash] } : null,
      burned: settled.burned,
      protectionOnOldLp: settled.protectionOnOldLp,
    };
  }

  async function markMintSent({ userId, id, txHash }) {
    if (typeof txHash !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(txHash)) throw new ValidationError('Hash de transacción inválido');
    const row = await loadLive(userId, id);
    const updated = await repo.setMintTxHash(row.id, txHash, { now: now() });
    return toDto(updated || row);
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
    const settled = await settleFromChain(row);
    if (settled) return alreadyMintedResult(row, settled);
    // Preparar es actividad: el plazo de abandono cuenta desde aquí.
    await repo.touch(row.id, { now: now() });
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
    if (minimums.liquidity === 0n) {
      throw new ValidationError('Con el precio de ahora, lo que hay no alcanza para crear liquidez en este rango. Probá con otro rango o dejá los fondos en la wallet.');
    }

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
          released: toDto(row).released,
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
    const settled = await settleFromChain(row);
    if (settled) return { ...alreadyMintedResult(row, settled), ...toDto(settled.row) };
    const finished = await repo.finish(row.id, { phase: 'abandoned', abandonReason: reason, now: now() });
    if (finished) emit('abandoned', finished);
    return toDto(finished || row);
  }

  /** El finalize de la fase 2 trae los hashes de la fase 1 delante (priorTxHashes). */
  async function markDoneFromFinalize({ userId, txHashes, newPositionIdentifier }) {
    if (!Array.isArray(txHashes) || txHashes.length === 0 || !newPositionIdentifier) return null;
    const row = await repo.findByWithdrawTxHash(userId, txHashes[0]);
    if (!row || row.phase !== 'redeploying') return null;
    const finished = await repo.finish(row.id, { phase: 'done', newPositionIdentifier: String(newPositionIdentifier), now: now() });
    if (finished) emit('done', finished);
    return toDto(finished);
  }

  async function listLive({ userId, walletAddress = null }) {
    const wallet = walletAddress ? normalizeAddress(walletAddress, 'walletAddress') : null;
    const rows = (await repo.listLiveForUser(userId, { walletAddress: wallet })).map(toDto);
    return Promise.all(rows.map(withAbandonEffect));
  }

  async function abandonExpired() {
    if (!timeoutAbandons) return [];
    const expired = await repo.listLiveIdleBefore(now() - REDEPLOY_ABANDON_MS);
    const closed = [];
    for (const row of expired) {
      // Nunca se abandona sin mirar la cadena: con el LP nuevo vivo se cierra
      // como terminado; con un mint en vuelo o la red caída, a la próxima vuelta.
      const found = await checkChain(row);
      if (found.status === 'minted') {
        closed.push(toDto((await closeAsDone(row, found)).row));
        continue;
      }
      if (found.status !== 'none') continue;
      const finished = await repo.finish(row.id, { phase: 'abandoned', abandonReason: 'timeout', now: now() });
      if (finished) {
        emit('abandoned', finished);
        closed.push(toDto(finished));
      }
    }
    return closed;
  }

  /**
   * Recordatorio (decisión de la persona: el hedge sigue abierto). Regla: un
   * redespliegue vivo con REDEPLOY_ABANDON_MS sin actividad se recuerda si el
   * último recordatorio fue hace REDEPLOY_REMINDER_MS o más (o nunca). Antes se
   * mira la cadena: con el LP nuevo minado se cierra como terminado; con un
   * mint en vuelo o la red caída, se deja para la próxima vuelta. El
   * recordatorio se reserva en la base antes de avisar (claimReminder), así que
   * un reinicio o dos procesos no lo repiten.
   */
  async function remindIdle() {
    const idle = await repo.listLiveIdleBefore(now() - REDEPLOY_ABANDON_MS);
    const reminded = [];
    for (const row of idle) {
      if (row.lastRemindedAt != null && now() - row.lastRemindedAt < REDEPLOY_REMINDER_MS) continue;
      const found = await checkChain(row);
      if (found.status === 'minted') {
        await closeAsDone(row, found);
        continue;
      }
      if (found.status !== 'none') continue;
      const claimed = await repo.claimReminder(row.id, { now: now(), minIntervalMs: REDEPLOY_REMINDER_MS });
      if (!claimed) continue;
      emit('reminder', claimed);
      reminded.push(toDto(claimed));
    }
    return reminded;
  }

  /** Lo que el orquestador corre en cada vuelta para los redespliegues sin actividad. */
  async function sweepIdle() {
    return timeoutAbandons ? abandonExpired() : remindIdle();
  }

  return {
    recordWithdrawn,
    prepareMint,
    markMintSent,
    abandon,
    markDoneFromFinalize,
    listLive,
    abandonExpired,
    remindIdle,
    sweepIdle,
    /** El orquestador se suscribe aquí para seguir el estado del LP. */
    subscribe(listener) { listeners.push(listener); },
  };
}

module.exports = createRedeployService();
module.exports.createRedeployService = createRedeployService;
module.exports.REDEPLOY_ABANDON_MS = REDEPLOY_ABANDON_MS;
module.exports.REDEPLOY_TIMEOUT_ABANDONS = REDEPLOY_TIMEOUT_ABANDONS;

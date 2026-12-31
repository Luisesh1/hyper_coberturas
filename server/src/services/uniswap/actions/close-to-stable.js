/**
 * Conversión a estable del cierre `close-to-usdc` (v3 y v4).
 *
 * El plan que se revisa lleva el retiro y una estimación de los swaps. Lo que
 * de verdad devuelve el retiro solo se sabe cuando se mina: en un LP en rango
 * basta un movimiento pequeño del precio para que cambie el reparto. Por eso,
 * minado el retiro, el cliente pide otra vez `close-to-usdc` con
 * `withdrawTxHashes` y aquí se arma la conversión con lo recibido y una
 * cotización fresca: se cambia todo, no una estimación recortada.
 *
 * Reintentar es seguro: siempre se parte de lo neto que han dejado en la wallet
 * las txs de este cierre (retiro y swaps ya minados), así que nunca se convierte
 * dos veces ni se tocan tokens que la persona ya tenía.
 */
const { ethers } = require('ethers');
const { ValidationError, ExternalServiceError } = require('../../../errors/app-error');
const { ERC20_ABI } = require('../abis');
const { DEFAULT_SLIPPAGE_BPS, getV3SwapRouterAddress } = require('../constants');
const { buildApprovalRequirement, maybeBuildApprovalTx, buildUnwrapNativeTx } = require('../tx-encoders');
const { buildV3SwapPathTx } = require('../tx-builders-v3');
const { buildProtectionImpact } = require('../position-presenters');
const { isZeroAddress } = require('../position-math');
const { withdrewFromPosition, netTokenTransfers } = require('../redeploy-receipts');
const { isStableSymbol } = require('../../delta-neutral-math.service');
const smartPoolCreatorService = require('../../smart-pool-creator.service');
const onChainManager = require('../../onchain-manager.service');
const { amountOutMin } = require('../../../domains/uniswap/pools/domain/position-action-math');
const {
  applyCloseBuffer,
  buildClosedPositionPreview,
  getBalanceAndAllowance,
  getGasReserveRaw,
  getNativeUsdPrice,
  getWrappedNativeTokenForNetwork,
  loadV3PositionContext,
  loadV4PositionContext,
  resolveCloseTargetStable,
} = require('./helpers');

// Por debajo de esto un resto no se cambia: el gas cuesta más que lo que vale.
const DUST_VALUE_USD = 0.01;
// Pérdida máxima del swap frente al precio de referencia. Los mínimos firmados
// salen de la cotización, así que no protegen de un pool sin liquidez.
const MAX_ROUTE_LOSS_BPS = 300;
const READ_ATTEMPTS = 5;
const READ_DELAY_MS = 1500;
const MODIFY_LIQUIDITY_IFACE = new ethers.Interface([
  'event ModifyLiquidity(bytes32 indexed id, address indexed sender, int24 tickLower, int24 tickUpper, int256 liquidityDelta, bytes32 salt)',
]);
const WITHDRAWAL_TOPIC = ethers.id('Withdrawal(address,uint256)');

const lower = (value) => String(value || '').toLowerCase();
const sameToken = (a, b) => lower(a?.address) === lower(b?.address);
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Estables por unidad de `token`, o null si no hay con qué valorarlo. */
async function referencePrice(ctx, token) {
  const isToken0 = sameToken(token, ctx.token0);
  const other = isToken0 ? ctx.token1 : ctx.token0;
  const poolPrice = Number(ctx.priceCurrent);
  const inOther = poolPrice > 0 ? (isToken0 ? poolPrice : 1 / poolPrice) : null;
  if (isStableSymbol(other.symbol)) return inOther;

  const wrapped = getWrappedNativeTokenForNetwork(ctx.networkConfig.id);
  const isNative = (t) => isZeroAddress(t.address) || (wrapped && sameToken(t, wrapped));
  if (!isNative(token) && !isNative(other)) return null;
  const nativeUsd = await getNativeUsdPrice(ctx.networkConfig);
  if (!nativeUsd) return null;
  if (isNative(token)) return nativeUsd;
  return inOther ? inOther * nativeUsd : null;
}

/** Mejor ruta v3 a `stable`: directa y, si no hay o sale cara, vía nativo envuelto. */
async function resolveStableRoute(ctx, { tokenIn, stable, amountIn, acceptable }) {
  const quote = (from, to, amountInRaw) => smartPoolCreatorService.resolveBestDirectRoute({
    provider: ctx.provider, networkConfig: ctx.networkConfig, tokenIn: from, tokenOut: to, amountInRaw,
  });
  const direct = await quote(tokenIn, stable, amountIn);
  const best = direct && {
    tokens: [tokenIn, stable], fees: [Number(direct.fee)], pools: [direct.poolAddress], expectedOutRaw: direct.expectedOutRaw,
  };
  if (best && acceptable(best.expectedOutRaw)) return best;

  const pivot = getWrappedNativeTokenForNetwork(ctx.networkConfig.id);
  if (!pivot || sameToken(pivot, tokenIn) || sameToken(pivot, stable)) return best;
  const leg1 = await quote(tokenIn, pivot, amountIn);
  const leg2 = leg1 && await quote(pivot, stable, leg1.expectedOutRaw);
  if (!leg2 || (best && best.expectedOutRaw >= leg2.expectedOutRaw)) return best;
  return {
    tokens: [tokenIn, pivot, stable],
    fees: [Number(leg1.fee), Number(leg2.fee)],
    pools: [leg1.poolAddress, leg2.poolAddress],
    expectedOutRaw: leg2.expectedOutRaw,
  };
}

/** Añade al plan el swap de `token` a `stable`. Null si es polvo. */
async function appendSwapToStable(ctx, { token, stable, amountIn, slippageBps, txPlan, requiresApproval, warnings }) {
  const isNative = isZeroAddress(token.address);
  const tokenIn = isNative ? getWrappedNativeTokenForNetwork(ctx.networkConfig.id) : token;
  if (!tokenIn) throw new ValidationError(`No hay token envuelto configurado para convertir ${token.symbol}.`);

  const price = await referencePrice(ctx, token);
  const referenceOut = price == null ? null : Number(ethers.formatUnits(amountIn, token.decimals)) * price;
  if (referenceOut != null && referenceOut < DUST_VALUE_USD) return null;

  const lossBps = (outRaw) => (referenceOut == null
    ? null
    : (1 - Number(ethers.formatUnits(outRaw, stable.decimals)) / referenceOut) * 10_000);
  const maxLossBps = Math.max(MAX_ROUTE_LOSS_BPS, Number(slippageBps));
  const route = await resolveStableRoute(ctx, {
    tokenIn, stable, amountIn, acceptable: (outRaw) => referenceOut == null || lossBps(outRaw) <= maxLossBps,
  });
  if (!route || route.expectedOutRaw <= 0n) {
    throw new ValidationError(`No se encontró una ruta para convertir ${token.symbol} a ${stable.symbol}.`);
  }
  const loss = lossBps(route.expectedOutRaw);
  if (loss != null && loss > maxLossBps) {
    throw new ValidationError(
      `Convertir ${token.symbol} a ${stable.symbol} perdería ~${(loss / 100).toFixed(1)}% por falta de liquidez. `
      + 'Subí el slippage si querés aceptarlo.'
    );
  }
  if (loss == null) warnings.push(`No hay precio de referencia de ${token.symbol}: revisá el mínimo antes de firmar.`);

  // El router envuelve él mismo el nativo que llega como `value`: ni wrap ni
  // aprobación, y si el swap falla el nativo no sale de la wallet.
  if (!isNative) {
    const router = getV3SwapRouterAddress(ctx.networkConfig);
    const { allowance } = await getBalanceAndAllowance(ctx.provider, tokenIn, ctx.normalizedWallet, router);
    if (allowance < amountIn) {
      requiresApproval.push(buildApprovalRequirement(tokenIn, router, amountIn));
      txPlan.push(maybeBuildApprovalTx(tokenIn, router, amountIn, ctx.networkConfig.chainId));
    }
  }
  const amountOutMinimum = amountOutMin(route.expectedOutRaw, slippageBps);
  txPlan.push(buildV3SwapPathTx(ctx, {
    ...route, amountIn, amountOutMinimum, nativeValue: isNative ? amountIn : 0n, symbolIn: token.symbol,
  }));
  return {
    amountOutMinimum,
    summary: {
      tokenIn: token.symbol,
      tokenOut: stable.symbol,
      amountIn: ethers.formatUnits(amountIn, token.decimals),
      minAmountOut: ethers.formatUnits(amountOutMinimum, stable.decimals),
      routePoolAddress: route.pools[0],
      ...(route.pools.length > 1 ? { via: route.tokens[1].symbol } : {}),
    },
  };
}

/**
 * Pasa `amounts` a `stable`: reserva de gas y swaps. `nativeAfterRaw` es el
 * nativo que habrá en la wallet con el retiro ya hecho.
 */
async function planStableConversion(ctx, {
  stable, amounts, nativeAfterRaw, slippageBps, txPlan, estimated,
}) {
  const wrapped = getWrappedNativeTokenForNetwork(ctx.networkConfig.id);
  const reserveRaw = getGasReserveRaw(ctx.networkConfig.id);
  const requiresApproval = [];
  const warnings = [];
  const expectedReceipts = [];
  const swapPlan = [];
  let expectedStableRaw = 0n;
  let unwrapRaw = 0n;

  const sides = [
    { token: ctx.token0, amount: amounts.amount0 },
    { token: ctx.token1, amount: amounts.amount1 },
  ].map((side) => ({ ...side, received: side.amount }));

  // Reserva de gas: sale del lado nativo o, si no, desenvolviendo.
  let deficit = nativeAfterRaw >= reserveRaw ? 0n : reserveRaw - nativeAfterRaw;
  const nativeSide = sides.find((side) => isZeroAddress(side.token.address));
  if (nativeSide) {
    const spendable = nativeAfterRaw > reserveRaw ? nativeAfterRaw - reserveRaw : 0n;
    if (nativeSide.amount > spendable) nativeSide.amount = spendable;
  } else if (deficit > 0n) {
    const wrappedSide = wrapped && sides.find((side) => sameToken(side.token, wrapped) && side.amount > 0n);
    if (wrappedSide) {
      unwrapRaw = deficit > wrappedSide.amount ? wrappedSide.amount : deficit;
      wrappedSide.amount -= unwrapRaw;
      deficit -= unwrapRaw;
      txPlan.push(buildUnwrapNativeTx(wrappedSide.token, unwrapRaw, ctx.networkConfig.chainId));
    }
  }
  if (deficit > 0n) {
    const message = `No hay ${ctx.networkConfig.nativeSymbol} suficiente para conservar la reserva de gas requerida.`;
    // Con el retiro ya hecho no se bloquea: los fondos están fuera del LP.
    if (estimated) throw new ValidationError(message);
    warnings.push(message);
  }

  for (const { token, amount, received } of sides) {
    if (received <= 0n) continue;
    const receipt = { symbol: token.symbol, amount: ethers.formatUnits(received, token.decimals) };
    if (sameToken(token, stable)) {
      expectedStableRaw += amount;
      expectedReceipts.push({ ...receipt, conversion: 'direct_usdc' });
      continue;
    }
    const amountIn = estimated ? applyCloseBuffer(amount) : amount;
    const swap = amountIn > 0n
      ? await appendSwapToStable(ctx, { token, stable, amountIn, slippageBps, txPlan, requiresApproval, warnings })
      : null;
    if (!swap) {
      expectedReceipts.push({ ...receipt, conversion: 'kept' });
      continue;
    }
    expectedStableRaw += swap.amountOutMinimum;
    swapPlan.push(swap.summary);
    expectedReceipts.push({ ...receipt, conversion: 'swap_to_usdc' });
  }

  return {
    requiresApproval,
    warnings,
    summary: {
      closeMode: 'to_usdc',
      targetStableSymbol: stable.symbol,
      token0: ctx.token0,
      token1: ctx.token1,
      expectedReceipts,
      expectedUsdcOut: ethers.formatUnits(expectedStableRaw, stable.decimals),
      gasReserve: {
        symbol: ctx.networkConfig.nativeSymbol,
        reservedAmount: ethers.formatUnits(reserveRaw, 18),
        nativeBalance: ethers.formatUnits(nativeAfterRaw, 18),
      },
      unwrapNative: unwrapRaw > 0n
        ? { tokenSymbol: wrapped.symbol, amount: ethers.formatUnits(unwrapRaw, 18) }
        : null,
      swapPlan,
      txCount: txPlan.length,
    },
    reservedNative: ethers.formatUnits(reserveRaw, 18),
  };
}

function buildClosePlanResult(ctx, version, { txPlan, conversion, extra = {}, quoteExtra = {} }) {
  return {
    action: 'close-to-usdc',
    network: ctx.networkConfig.id,
    version,
    positionIdentifier: ctx.tokenId,
    walletAddress: ctx.normalizedWallet,
    ...extra,
    quoteSummary: { ...conversion.summary, ...quoteExtra },
    requiresApproval: conversion.requiresApproval,
    txPlan,
    warnings: conversion.warnings,
    postActionPositionPreview: buildClosedPositionPreview(ctx.networkConfig.id, version, ctx.token0, ctx.token1, {
      targetStableSymbol: conversion.summary.targetStableSymbol,
      expectedUsdcOut: conversion.summary.expectedUsdcOut,
      reservedNative: conversion.reservedNative,
    }),
    protectionImpact: { ...buildProtectionImpact(ctx.tokenId), willDeactivateProtection: true },
  };
}

/** Plan completo que se revisa: retiro más conversión estimada. */
async function buildCloseToStablePlan(ctx, version, { withdrawTxs, amounts, slippageBps, quoteExtra }) {
  const stable = resolveCloseTargetStable(ctx, ctx.networkConfig.id);
  const nativeBalance = BigInt(await ctx.provider.getBalance(ctx.normalizedWallet).catch(() => 0n));
  const nativeReceived = isZeroAddress(ctx.token0.address) ? amounts.amount0
    : isZeroAddress(ctx.token1.address) ? amounts.amount1 : 0n;
  const txPlan = withdrawTxs.filter(Boolean);
  const conversionAfterTx = txPlan.length - 1;
  const conversion = await planStableConversion(ctx, {
    stable, amounts, nativeAfterRaw: nativeBalance + nativeReceived, slippageBps: slippageBps ?? DEFAULT_SLIPPAGE_BPS, txPlan, estimated: true,
  });
  // `conversionAfterTx`: minada esa tx, el cliente pide la conversión exacta.
  return buildClosePlanResult(ctx, version, { txPlan, conversion, extra: { conversionAfterTx }, quoteExtra });
}

// ─── Conversión con lo realmente recibido ─────────────────────────────

async function loadMinedReceipts(ctx, hashes) {
  const receipts = await Promise.all(hashes.map(async (txHash, index) => {
    let receipt = null;
    try {
      receipt = await onChainManager.waitForReceipt({
        networkConfig: ctx.networkConfig, txHash, confirmations: 1, timeoutMs: 45_000, scope: 'uniswap-position-actions',
      });
    } catch { /* se distingue abajo entre pendiente y descartada */ }
    if (receipt) return receipt;
    const known = await ctx.provider.getTransaction(txHash);
    if (known || index === 0) {
      throw new ExternalServiceError(`La transacción ${txHash.slice(0, 10)}… sigue pendiente. Reintentá cuando se confirme.`);
    }
    return null;
  }));
  if (Number(receipts[0].status) !== 1 || lower(receipts[0].from) !== lower(ctx.normalizedWallet)) {
    throw new ValidationError('El retiro del LP no se minó bien: cerrá esta ventana y volvé a empezar el cierre.');
  }
  // Una tx posterior revertida o descartada no movió tokens.
  return receipts.filter((receipt) => receipt && Number(receipt.status) === 1
    && lower(receipt.from) === lower(ctx.normalizedWallet));
}

function assertWithdrawal(ctx, version, receipt) {
  const wallet = lower(ctx.normalizedWallet);
  const poolManager = lower(ctx.networkConfig.deployments.v4?.eventSource);
  const withdrew = version === 'v3'
    ? withdrewFromPosition(receipt, lower(ctx.positionManagerAddress), ctx.tokenId, wallet)
    : (receipt.logs || []).some((log) => {
      if (lower(log.address) !== poolManager) return false;
      const parsed = MODIFY_LIQUIDITY_IFACE.parseLog(log);
      return parsed && parsed.args.liquidityDelta < 0n && BigInt(parsed.args.salt) === BigInt(ctx.tokenId);
    });
  if (!withdrew) throw new ValidationError('La primera transacción no retira esta posición hacia esta wallet');
}

async function withRetries(read, sleep, isDone = () => true) {
  let value;
  for (let attempt = 1; ; attempt += 1) {
    try {
      value = await read();
      if (isDone(value) || attempt >= READ_ATTEMPTS) return value;
    } catch (err) {
      if (attempt >= READ_ATTEMPTS || err instanceof ValidationError) throw err;
    }
    await sleep(READ_DELAY_MS);
  }
}

/** Nativo neto que dejaron las txs: diferencia de saldo por bloque más su gas. */
async function netNative(ctx, receipts, sleep) {
  const balanceAt = (block) => withRetries(() => ctx.provider.getBalance(ctx.normalizedWallet, block), sleep);
  let net = 0n;
  for (const block of new Set(receipts.map((receipt) => Number(receipt.blockNumber)))) {
    const [before, after] = await Promise.all([balanceAt(block - 1), balanceAt(block)]);
    net += BigInt(after) - BigInt(before);
  }
  for (const receipt of receipts) {
    net += BigInt(receipt.gasUsed ?? 0) * BigInt(receipt.gasPrice ?? receipt.effectiveGasPrice ?? 0);
  }
  return net;
}

async function netReceived(ctx, receipts, sleep) {
  const tokens = [ctx.token0, ctx.token1];
  const net = netTokenTransfers(receipts, tokens.map((token) => token.address), ctx.normalizedWallet);
  for (let slot = 0; slot < 2; slot += 1) {
    if (isZeroAddress(tokens[slot].address)) {
      net[slot] = await netNative(ctx, receipts, sleep);
      continue;
    }
    // WETH9 desenvuelve con `Withdrawal`, sin `Transfer`.
    for (const log of receipts.flatMap((receipt) => receipt.logs || [])) {
      if (!sameToken(log, tokens[slot]) || log.topics?.[0] !== WITHDRAWAL_TOPIC) continue;
      if (lower(ethers.dataSlice(log.topics[1], 12)) === lower(ctx.normalizedWallet)) net[slot] -= BigInt(log.data);
    }
  }
  return net.map((value) => (value > 0n ? value : 0n));
}

/** Nunca más que el saldo: la persona pudo mover los fondos entre medias. */
async function capToBalance(ctx, token, received, sleep) {
  if (received <= 0n || isZeroAddress(token.address)) return received;
  const contract = onChainManager.getContract({ runner: ctx.provider, address: token.address, abi: ERC20_ABI });
  const balance = BigInt(await withRetries(
    () => contract.balanceOf(ctx.normalizedWallet), sleep, (value) => BigInt(value) >= received
  ));
  return balance < received ? balance : received;
}

async function prepareCloseConversion(payload, { sleep = defaultSleep } = {}) {
  const version = String(payload.version).toLowerCase();
  const load = version === 'v4' ? loadV4PositionContext : loadV3PositionContext;
  const liquidityOf = (ctx) => BigInt(version === 'v4' ? ctx.positionLiquidity : ctx.position.liquidity);

  const ctx = await withRetries(() => load(payload), sleep, (loaded) => liquidityOf(loaded) === 0n);
  if (liquidityOf(ctx) > 0n) {
    throw new ValidationError('El LP todavía tiene liquidez: el retiro no se completó.');
  }
  const receipts = await loadMinedReceipts(ctx, payload.withdrawTxHashes);
  assertWithdrawal(ctx, version, receipts[0]);

  const stable = resolveCloseTargetStable(ctx, ctx.networkConfig.id);
  const [received0, received1] = await netReceived(ctx, receipts, sleep);
  const amounts = {
    amount0: await capToBalance(ctx, ctx.token0, received0, sleep),
    amount1: await capToBalance(ctx, ctx.token1, received1, sleep),
  };
  // Un saldo a cero donde el recibo dice que entraron fondos no es «nada que
  // convertir»: darlo por bueno archivaría sin haber convertido.
  for (const [token, received, amount] of [[ctx.token0, received0, amounts.amount0], [ctx.token1, received1, amounts.amount1]]) {
    if (received > 0n && amount === 0n && !sameToken(token, stable)) {
      throw new ValidationError(`La wallet ya no tiene el ${token.symbol} que devolvió el retiro: no hay nada que convertir.`);
    }
  }

  const txPlan = [];
  const conversion = await planStableConversion(ctx, {
    stable,
    amounts,
    nativeAfterRaw: BigInt(await withRetries(() => ctx.provider.getBalance(ctx.normalizedWallet), sleep)),
    slippageBps: payload.slippageBps ?? DEFAULT_SLIPPAGE_BPS,
    txPlan,
    estimated: false,
  });
  return buildClosePlanResult(ctx, version, {
    txPlan,
    conversion,
    // El finalize necesita todas las txs del cierre que se minaron bien.
    extra: { priorTxHashes: receipts.map((receipt) => receipt.hash || receipt.transactionHash) },
  });
}

module.exports = { buildCloseToStablePlan, prepareCloseConversion };

/**
 * Constructores de transacciones para Uniswap V3 (mint, increase, decrease, swap).
 *
 * Cada función recibe un `ctx` con la información del network/position manager
 * y retorna una transacción serializable lista para enviar al wallet.
 */

const { ethers } = require('ethers');
const { V3_POSITION_MANAGER_ABI, V3_SWAP_ROUTER_ABI } = require('./abis');
const { DEFAULT_SLIPPAGE_BPS, getV3SwapRouterAddress } = require('./constants');
const { encodeTx, deadlineFromNow } = require('./tx-encoders');
const { amountOutMin } = require('../../domains/uniswap/pools/domain/position-action-math');
const { decreaseMinimums, normalizeSlippageBps } = require('./liquidity-amounts');

const MAX_UINT128 = (1n << 128n) - 1n;

/**
 * Mínimos del principal que se retira (las fees van aparte, a tokensOwed): la
 * tx revierte si el precio sale de ±slippage alrededor del precio del pool que
 * trae `ctx` (slot0 leído al preparar). Sin ese precio no se firma.
 */
function v3DecreaseMinimums(ctx, liquidityDelta, slippageBps) {
  if (ctx.sqrtPriceX96 == null || ctx.currentTick == null || ctx.position?.tickLower == null || ctx.position?.tickUpper == null) {
    throw new Error('decreaseLiquidity v3 sin precio del pool ni rango de la posicion: no se pueden calcular sus minimos');
  }
  return decreaseMinimums({
    sqrtPriceX96: ctx.sqrtPriceX96,
    tickCurrent: ctx.currentTick,
    tickLower: ctx.position.tickLower,
    tickUpper: ctx.position.tickUpper,
    liquidity: liquidityDelta,
    slippageBps: normalizeSlippageBps(slippageBps, DEFAULT_SLIPPAGE_BPS),
  });
}

function encodeV3DecreaseData(ctx, liquidityDelta, slippageBps) {
  const { amount0Min, amount1Min } = v3DecreaseMinimums(ctx, liquidityDelta, slippageBps);
  const iface = new ethers.Interface(V3_POSITION_MANAGER_ABI);
  return iface.encodeFunctionData('decreaseLiquidity', [{
    tokenId: BigInt(ctx.tokenId),
    liquidity: liquidityDelta,
    amount0Min,
    amount1Min,
    deadline: deadlineFromNow(),
  }]);
}

function encodeV3CollectData(ctx, recipient, amount0Max = MAX_UINT128, amount1Max = MAX_UINT128) {
  const iface = new ethers.Interface(V3_POSITION_MANAGER_ABI);
  return iface.encodeFunctionData('collect', [{
    tokenId: BigInt(ctx.tokenId),
    recipient,
    amount0Max,
    amount1Max,
  }]);
}

function encodeV3IncreaseData(ctx, { amount0Desired, amount1Desired, slippageBps = DEFAULT_SLIPPAGE_BPS }) {
  const iface = new ethers.Interface(V3_POSITION_MANAGER_ABI);
  return iface.encodeFunctionData('increaseLiquidity', [{
    tokenId: BigInt(ctx.tokenId),
    amount0Desired,
    amount1Desired,
    amount0Min: amountOutMin(amount0Desired, slippageBps),
    amount1Min: amountOutMin(amount1Desired, slippageBps),
    deadline: deadlineFromNow(),
  }]);
}

function buildV3IncreaseTx(ctx, { amount0Desired, amount1Desired, slippageBps = DEFAULT_SLIPPAGE_BPS }) {
  const data = encodeV3IncreaseData(ctx, { amount0Desired, amount1Desired, slippageBps });

  return encodeTx(ctx.positionManagerAddress, data, {
    chainId: ctx.networkConfig.chainId,
    kind: 'increase_liquidity',
    label: 'Increase liquidity',
  });
}

function buildV3DecreaseTx(ctx, { liquidityDelta, slippageBps = DEFAULT_SLIPPAGE_BPS }) {
  const data = encodeV3DecreaseData(ctx, liquidityDelta, slippageBps);

  return encodeTx(ctx.positionManagerAddress, data, {
    chainId: ctx.networkConfig.chainId,
    kind: 'decrease_liquidity',
    label: 'Decrease liquidity',
  });
}

function buildV3CollectTx(ctx, { recipient, amount0Max = MAX_UINT128, amount1Max = MAX_UINT128 }) {
  const data = encodeV3CollectData(ctx, recipient, amount0Max, amount1Max);

  return encodeTx(ctx.positionManagerAddress, data, {
    chainId: ctx.networkConfig.chainId,
    kind: 'collect_fees',
    label: 'Collect to wallet',
    meta: {
      recipient,
    },
  });
}

function buildV3DecreaseAndCollectTx(ctx, {
  liquidityDelta,
  recipient,
  slippageBps = DEFAULT_SLIPPAGE_BPS,
  amount0Max = MAX_UINT128,
  amount1Max = MAX_UINT128,
}) {
  const iface = new ethers.Interface(V3_POSITION_MANAGER_ABI);
  const data = iface.encodeFunctionData('multicall', [[
    encodeV3DecreaseData(ctx, liquidityDelta, slippageBps),
    encodeV3CollectData(ctx, recipient, amount0Max, amount1Max),
  ]]);

  return encodeTx(ctx.positionManagerAddress, data, {
    chainId: ctx.networkConfig.chainId,
    kind: 'decrease_liquidity',
    label: 'Decrease liquidity',
    meta: {
      recipient,
      multicallActions: ['decreaseLiquidity', 'collect'],
    },
  });
}

function buildV3CollectAndIncreaseTx(ctx, {
  recipient,
  amount0Desired,
  amount1Desired,
}) {
  // slippage min = 0 because collect+increase is atomic inside a single
  // multicall — no MEV window between the two calls, and the amounts are
  // fees we already own.  A tight min here only causes unnecessary reverts
  // when the pool price moves between prepare and execute.
  const iface = new ethers.Interface(V3_POSITION_MANAGER_ABI);
  const data = iface.encodeFunctionData('multicall', [[
    encodeV3CollectData(ctx, recipient),
    encodeV3IncreaseData(ctx, { amount0Desired, amount1Desired, slippageBps: 0 }),
  ]]);

  return encodeTx(ctx.positionManagerAddress, data, {
    chainId: ctx.networkConfig.chainId,
    kind: 'reinvest_fees',
    label: 'Collect & reinvest fees',
    meta: {
      multicallActions: ['collect', 'increaseLiquidity'],
    },
  });
}

function buildV3MintTx(ctx, {
  tickLower,
  tickUpper,
  amount0Desired,
  amount1Desired,
  slippageBps = DEFAULT_SLIPPAGE_BPS,
  recipient,
  amount0Min: overrideAmount0Min,
  amount1Min: overrideAmount1Min,
  gasEstimate,
}) {
  const iface = new ethers.Interface(V3_POSITION_MANAGER_ABI);
  const data = iface.encodeFunctionData('mint', [{
    token0: ctx.token0.address,
    token1: ctx.token1.address,
    fee: ctx.position?.fee ?? ctx.fee,
    tickLower,
    tickUpper,
    amount0Desired,
    amount1Desired,
    amount0Min: overrideAmount0Min ?? amountOutMin(amount0Desired, slippageBps),
    amount1Min: overrideAmount1Min ?? amountOutMin(amount1Desired, slippageBps),
    recipient,
    deadline: deadlineFromNow(),
  }]);

  const txOpts = {
    chainId: ctx.networkConfig.chainId,
    kind: 'mint_position',
    label: 'Mint new position',
  };
  if (gasEstimate) txOpts.gas = gasEstimate;
  return encodeTx(ctx.positionManagerAddress, data, txOpts);
}

function buildV3SwapTx(ctx, swap) {
  if (!swap || swap.amountIn <= 0n) return null;
  const iface = new ethers.Interface(V3_SWAP_ROUTER_ABI);
  const data = iface.encodeFunctionData('exactInputSingle', [{
    tokenIn: swap.tokenIn.address,
    tokenOut: swap.tokenOut.address,
    fee: swap.fee ?? ctx.position?.fee ?? ctx.fee,
    recipient: ctx.normalizedWallet,
    amountIn: swap.amountIn,
    amountOutMinimum: swap.amountOutMinimum,
    sqrtPriceLimitX96: 0n,
  }]);

  return encodeTx(getV3SwapRouterAddress(ctx.networkConfig), data, {
    chainId: ctx.networkConfig.chainId,
    kind: 'swap',
    label: `Swap ${swap.tokenIn.symbol} -> ${swap.tokenOut.symbol}`,
  });
}

/**
 * Swap por una ruta de uno o más pools, en una sola tx. Con `nativeValue` el
 * router envuelve el nativo que recibe (`tokens[0]` es entonces el envuelto).
 */
function buildV3SwapPathTx(ctx, { tokens, fees, amountIn, amountOutMinimum, nativeValue = 0n, symbolIn }) {
  const tokenOut = tokens[tokens.length - 1];
  const opts = {
    chainId: ctx.networkConfig.chainId,
    kind: 'swap',
    label: `Swap ${symbolIn || tokens[0].symbol} -> ${tokenOut.symbol}`,
    ...(nativeValue > 0n ? { value: ethers.toQuantity(nativeValue) } : {}),
  };
  if (tokens.length === 2) {
    const single = buildV3SwapTx(ctx, { tokenIn: tokens[0], tokenOut, fee: fees[0], amountIn, amountOutMinimum });
    return encodeTx(single.to, single.data, opts);
  }
  const types = ['address'];
  const values = [tokens[0].address];
  fees.forEach((fee, i) => { types.push('uint24', 'address'); values.push(fee, tokens[i + 1].address); });
  const data = new ethers.Interface(V3_SWAP_ROUTER_ABI).encodeFunctionData('exactInput', [{
    path: ethers.solidityPacked(types, values), recipient: ctx.normalizedWallet, amountIn, amountOutMinimum,
  }]);
  return encodeTx(getV3SwapRouterAddress(ctx.networkConfig), data, opts);
}

module.exports = {
  buildV3IncreaseTx,
  buildV3DecreaseTx,
  buildV3DecreaseAndCollectTx,
  buildV3CollectAndIncreaseTx,
  buildV3CollectTx,
  buildV3MintTx,
  buildV3SwapTx,
  buildV3SwapPathTx,
};

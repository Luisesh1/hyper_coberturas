const { ethers } = require('ethers');
const { ValidationError } = require('../../../errors/app-error');
const {
  validatePriceRange,
  validateTickRange,
} = require('../position-validators');
const {
  MAX_UINT256,
  DEFAULT_SLIPPAGE_BPS,
} = require('../constants');
const {
  buildUnwrapNativeTx,
  buildWrapNativeTx,
} = require('../tx-encoders');
const {
  buildV4InitializePoolTx,
  buildV4ModifyTx,
  buildV4RouterTx,
} = require('../tx-builders-v4');
const {
  buildPostPreview,
  buildProtectionImpact,
} = require('../position-presenters');
const {
  priceToNearestTick,
  isZeroAddress,
  estimateLiquidityForAmounts,
} = require('../position-math');
const uniswapService = require('../../uniswap.service');
const smartPoolCreatorService = require('../../smart-pool-creator.service');
const onChainManager = require('../../onchain-manager.service');
const {
  V4_ACTIONS,
  V4_STATE_VIEW_ABI,
  computeV4PoolId,
  encodeV4CloseCurrencyParams,
  encodeV4MintParams,
  encodeV4ModifyLiquidityParams,
  encodeV4SettleAllParams,
  encodeV4SweepParams,
  encodeV4SwapExactInSingleParams,
  encodeV4TakeAllParams,
  hasHooks,
  normalizeHooksAddress,
} = require('../../uniswap-v4-helpers.service');
const {
  applyQuotedSwapOut,
  buildModifyRangeRedeployPlan,
  buildRebalanceSwap,
  estimateSwapValueUsd,
} = require('../../../domains/uniswap/pools/domain/position-action-math');
const { isLiquidityDeltaReturning } = require('../v4-hook-safety');
const { decreaseMinimums, normalizeSlippageBps } = require('../liquidity-amounts');

const ZERO_ADDRESS_V4 = '0x0000000000000000000000000000000000000000';
const MAXIMUM_AMOUNT_EXCEEDED_SELECTOR = ethers.id('MaximumAmountExceeded(uint128,uint128)').slice(0, 10);

function findRevertData(error, seen = new Set()) {
  if (!error || seen.has(error)) return null;
  if (typeof error === 'string') {
    return /^0x[0-9a-f]+$/i.test(error) ? error : null;
  }
  if (typeof error !== 'object') return null;
  seen.add(error);

  const direct = [
    error.data,
    error.info?.error?.data,
    error.error?.data,
    error.cause?.data,
  ];
  for (const value of direct) {
    const found = findRevertData(value, seen);
    if (found) return found;
  }
  return null;
}

function decodeMaximumAmountExceeded(error) {
  const data = findRevertData(error);
  if (!data || data.slice(0, 10).toLowerCase() !== MAXIMUM_AMOUNT_EXCEEDED_SELECTOR.toLowerCase()) {
    return null;
  }
  try {
    const [maximumAmount, amountRequested] = ethers.AbiCoder.defaultAbiCoder().decode(
      ['uint128', 'uint128'],
      `0x${data.slice(10)}`
    );
    return { maximumAmount: BigInt(maximumAmount), amountRequested: BigInt(amountRequested) };
  } catch {
    return null;
  }
}

/**
 * Simula el mint final durante el prepare para detectar un techo insuficiente
 * antes de que el usuario firme wraps, swaps o approvals previos. Otros
 * reverts pueden ser esperables porque esas transacciones todavia no cambiaron
 * el estado (por ejemplo, falta una approval del mismo plan); solo bloqueamos
 * el error que es independiente de ellas: MaximumAmountExceeded.
 */
async function assertV4MintAmountCeilings({
  provider,
  tx,
  walletAddress,
  token0,
  token1,
  amount0Max,
  amount1Max,
}) {
  try {
    await provider.call({
      from: walletAddress,
      to: tx.to,
      data: tx.data,
      value: BigInt(tx.value || 0n),
    });
    return { simulated: true };
  } catch (error) {
    const decoded = decodeMaximumAmountExceeded(error);
    if (!decoded) return { simulated: false, skippedReason: 'state_dependencies' };

    const isToken0 = decoded.maximumAmount === BigInt(amount0Max);
    const isToken1 = decoded.maximumAmount === BigInt(amount1Max);
    const token = isToken0 ? token0 : isToken1 ? token1 : null;
    const decimals = Number(token?.decimals ?? 18);
    const symbol = token?.symbol || 'tokens';
    throw new ValidationError(
      `El mint v4 requiere ${ethers.formatUnits(decoded.amountRequested, decimals)} ${symbol}, `
      + `por encima del maximo preparado de ${ethers.formatUnits(decoded.maximumAmount, decimals)} ${symbol}. `
      + 'Volve a preparar el plan con el precio actual o aumenta el slippage maximo.'
    );
  }
}

const {
  normalizeAddress,
  normalizeCreatePositionPoolOrder,
  getProvider,
  getNetworkConfig,
  getTokenInfo,
  toBigIntAmount,
  buildEstimatedCosts,
  applyCloseBuffer,
  resolveCloseTargetStable,
  getWrappedNativeTokenForNetwork,
  getGasReserveRaw,
  buildClosedPositionPreview,
  appendV3SwapToToken,
  appendPermit2Approvals,
  appendFundingSwapTransactions,
  planNativeRoundTrips,
  loadV4PositionContext,
  getBalancesAndAllowancesBatch,
  quoteV4SwapOutRaw,
} = require('./helpers');

/**
 * El rebalanceo v4 swapea dentro del propio pool de la posicion (via
 * UniversalRouter), asi que se cotiza contra ese mismo poolKey. Sin quoter
 * disponible el plan conserva la estimacion spot previa.
 */
async function withQuotedRebalanceSwapV4(ctx, swap, slippageBps) {
  const quotedOutRaw = await quoteV4SwapOutRaw({
    provider: ctx.provider,
    networkConfig: ctx.networkConfig,
    poolKey: ctx.poolKey,
    swap,
  });
  return applyQuotedSwapOut(swap, { quotedOutRaw, slippageBps });
}

/**
 * Tope de gasto para un MINT_POSITION de v4.
 *
 * El PositionManager calcula on-chain el monto EXACTO que requiere la
 * liquidez pedida y revierte con `MaximumAmountExceeded(max, requerido)` si
 * supera el tope. Nosotros derivamos la liquidez de los montos deseados con
 * `estimateLiquidityForAmounts`, asi que el requerido casi siempre difiere un
 * poco por redondeo (v4 redondea hacia arriba lo que cobra) y por el
 * movimiento de precio entre la cotizacion y la firma.
 *
 * Pasar `amountMax = amountDesired` deja CERO margen: cualquier desvio hacia
 * arriba revierte. Aplicamos la misma tolerancia de slippage que el resto del
 * flujo. Es un tope de gasto, no un monto a gastar: si el pool requiere
 * menos, se cobra menos.
 */
function applyMintSlippageCeiling(amountRaw, slippageBps) {
  const amount = BigInt(amountRaw || 0n);
  if (amount <= 0n) return amount;
  const bps = Number.isFinite(Number(slippageBps)) && Number(slippageBps) > 0
    ? BigInt(Math.round(Number(slippageBps)))
    : BigInt(DEFAULT_SLIPPAGE_BPS);
  return amount + (amount * bps) / 10_000n;
}

/**
 * Recorta la liquidez a reinvertir para que lo que pida el pool quepa en las
 * fees cobradas en la misma tx.
 *
 * Al reinvertir, el tope de INCREASE_LIQUIDITY no se puede inflar como en un
 * mint: las fees son lo unico acreditado en el PoolManager y el plan no lleva
 * `value` ni approvals, asi que cualquier exceso revierte con
 * `MaximumAmountExceeded`. La liquidez sale de las fees exactas, y basta el
 * redondeo hacia arriba de v4 o un tick de movimiento para pasarse. Se deja el
 * margen de slippage del lado de la liquidez; el sobrante vuelve a la wallet
 * con CLOSE_CURRENCY.
 */
function applyReinvestLiquidityHaircut(liquidity, slippageBps) {
  const value = BigInt(liquidity || 0n);
  if (value <= 0n) return value;
  const bps = Number.isFinite(Number(slippageBps)) && Number(slippageBps) > 0
    ? BigInt(Math.min(Math.round(Number(slippageBps)), 9_999))
    : BigInt(DEFAULT_SLIPPAGE_BPS);
  return (value * (10_000n - bps)) / 10_000n;
}

/**
 * Encoge los montos deseados para que el TECHO de gasto quepa en la wallet.
 *
 * `amountMax` es lo que el PositionManager puede llegar a tirar por Permit2.
 * Con `desired` = saldo entero de un token — el caso de quien aporta todo su
 * USDC — el techo queda 0.5% POR ENCIMA del saldo y el transferFrom revierte
 * con TRANSFER_FROM_FAILED, aunque el `desired` si cupiera.
 *
 * Rechazar el plan seria correcto pero inutil: el usuario no tiene forma de
 * saber que le sobra pedir un 0.5% menos. Se aporta ese pelin menos de ese
 * lado y el margen de slippage sigue existiendo, que es para lo que esta.
 *
 * Un `desired` que YA no cabe en el saldo no se toca: eso no es falta de
 * margen, es falta de fondos, y lo tiene que cazar el chequeo de balance.
 */
async function fitDesiredAmountsToBalance({
  provider, networkConfig, walletAddress, token0, token1,
  amount0Desired, amount1Desired, slippageBps, swapPlan = [],
}) {
  const erc20 = [
    { token: token0, desired: amount0Desired, key: 'amount0' },
    { token: token1, desired: amount1Desired, key: 'amount1' },
    // El lado nativo se paga con el `value` de la tx, no con transferFrom.
  ].filter((side) => !isZeroAddress(side.token?.address) && side.desired > 0n);

  const fitted = { amount0: amount0Desired, amount1: amount1Desired };
  if (erc20.length === 0) return fitted;

  const balances = await getBalancesAndAllowancesBatch({
    provider,
    networkConfig,
    tokens: erc20.map((side) => side.token),
    walletAddress,
  });

  // El fondeo inteligente puede traer parte del token de un swap del MISMO
  // plan, asi que el saldo de ahora no es el tope real. Se cuenta el minOut
  // (no el estimado) y se descuenta lo que los swaps gastan de ese token.
  const creditFromPlan = (address) => {
    const target = String(address).toLowerCase();
    let credit = 0n;
    for (const swap of (swapPlan || [])) {
      if (String(swap.tokenOut?.address || '').toLowerCase() === target) {
        credit += BigInt(swap.amountOutMinimumRaw || 0);
      }
      if (String(swap.tokenIn?.address || '').toLowerCase() === target) {
        credit -= BigInt(swap.amountInRaw || 0);
      }
    }
    return credit;
  };

  const bps = Number.isFinite(Number(slippageBps)) && Number(slippageBps) > 0
    ? BigInt(Math.round(Number(slippageBps)))
    : BigInt(DEFAULT_SLIPPAGE_BPS);

  erc20.forEach((side, i) => {
    const available = (balances[i]?.balance ?? 0n) + creditFromPlan(side.token.address);
    if (available <= 0n) return;
    // Falta de fondos, no de margen: que lo cace el chequeo de balance.
    if (side.desired > available) return;
    if (applyMintSlippageCeiling(side.desired, slippageBps) <= available) return;
    fitted[side.key] = (available * 10_000n) / (10_000n + bps);
  });

  return fitted;
}

/**
 * El lado nativo de un pool v4 es address(0): no se aprueba ni se mueve con
 * transferFrom. Se paga con el `value` de la tx cubriendo el techo con
 * slippage, y hace falta SWEEP para recuperar el sobrante — sin SWEEP queda
 * atrapado en el PositionManager.
 *
 * Lo necesita TODA accion que aporte liquidez: el mint de create-position, el
 * increase, y los redespliegues de modify-range y rebalance. Las tres ultimas
 * se quedaron sin el tratamiento cuando se arreglo create-position, asi que
 * sobre un pool con ETH nativo aprobaban address(0) —  la wallet lo anuncia
 * como "envio a la direccion de quema" — y minteaban con value 0.
 *
 * Muta `actionCodes`/`params`/`v4Actions` agregando el SWEEP y devuelve el
 * `value` que la tx debe mandar.
 */
function appendNativeSettlement({ poolKey, actionCodes, params, v4Actions, amount0Max, amount1Max, owner }) {
  const nativeIsCurrency0 = isZeroAddress(poolKey.currency0);
  const nativeIsCurrency1 = isZeroAddress(poolKey.currency1);
  if (!nativeIsCurrency0 && !nativeIsCurrency1) return 0n;

  actionCodes.push(V4_ACTIONS.SWEEP);
  params.push(encodeV4SweepParams(ZERO_ADDRESS_V4, owner));
  v4Actions.push('SWEEP');

  return nativeIsCurrency0 ? amount0Max : amount1Max;
}

/**
 * Acciones, params y `value` del mint v4, compartidos por las dos ramas de
 * `prepareCreatePositionV4` (con y sin smart funding) y por el redespliegue de
 * modify-range/rebalance.
 */
function buildV4MintActions({ poolKey, tickLower, tickUpper, liquidity, amount0Max, amount1Max, owner }) {
  const actionCodes = [
    V4_ACTIONS.MINT_POSITION,
    V4_ACTIONS.CLOSE_CURRENCY,
    V4_ACTIONS.CLOSE_CURRENCY,
  ];
  const params = [
    encodeV4MintParams({ poolKey, tickLower, tickUpper, liquidity, amount0Max, amount1Max, owner }),
    encodeV4CloseCurrencyParams(poolKey.currency0),
    encodeV4CloseCurrencyParams(poolKey.currency1),
  ];
  const v4Actions = ['MINT_POSITION', 'CLOSE_CURRENCY', 'CLOSE_CURRENCY'];
  const value = appendNativeSettlement({
    poolKey, actionCodes, params, v4Actions, amount0Max, amount1Max, owner,
  });
  return { actionCodes, params, v4Actions, value };
}

/**
 * Mismo tratamiento que el mint, pero agregando liquidez a un tokenId que ya
 * existe.
 */
function buildV4IncreaseActions({ poolKey, tokenId, liquidity, amount0Max, amount1Max, owner }) {
  const actionCodes = [
    V4_ACTIONS.INCREASE_LIQUIDITY,
    V4_ACTIONS.CLOSE_CURRENCY,
    V4_ACTIONS.CLOSE_CURRENCY,
  ];
  const params = [
    encodeV4ModifyLiquidityParams({
      tokenId,
      liquidity,
      amount0Limit: amount0Max,
      amount1Limit: amount1Max,
    }),
    encodeV4CloseCurrencyParams(poolKey.currency0),
    encodeV4CloseCurrencyParams(poolKey.currency1),
  ];
  const v4Actions = ['INCREASE_LIQUIDITY', 'CLOSE_CURRENCY', 'CLOSE_CURRENCY'];
  const value = appendNativeSettlement({
    poolKey, actionCodes, params, v4Actions, amount0Max, amount1Max, owner,
  });
  return { actionCodes, params, v4Actions, value };
}

/**
 * Permit2 sobre el lado nativo generaria una tx invalida: address(0) no es un
 * contrato ERC-20. Ese lado se paga con el `value` del mint.
 */
async function appendMintApprovalIfErc20(options) {
  if (isZeroAddress(options.token?.address)) return;
  await appendPermit2Approvals(options);
}

/**
 * Fondeo inteligente para el increase v4: el wizard "Agregar liquidez" manda
 * un objetivo en USD mas una seleccion de activos de la wallet, nunca montos
 * crudos. Se arma el mismo plan que el paso FONDEO ya previsualiza (wrap del
 * ETH directo -> swaps -> unwrap del lado nativo -> approvals) y recien
 * despues se aporta a la posicion.
 *
 * v3 y el mint v4 ya tenian esta rama; el increase v4 no. Como los amounts
 * crudos llegaban vacios, `toBigIntAmount` los volvia 0 y el prepare moria
 * estimando liquidez cero: "Los montos elegidos no generan liquidez util para
 * este rango", justo despues de que el paso FONDEO mostrara un plan valido.
 */
async function prepareIncreaseLiquiditySmartV4(ctx, payload, mintSlippageBps) {
  const rangeLowerPrice = uniswapService.tickToPrice(ctx.tickLower, ctx.token0.decimals, ctx.token1.decimals);
  const rangeUpperPrice = uniswapService.tickToPrice(ctx.tickUpper, ctx.token0.decimals, ctx.token1.decimals);

  const plan = await smartPoolCreatorService.buildIncreaseLiquidityFundingPlan({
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
    maxSlippageBps: mintSlippageBps,
  });

  // A diferencia de create-position, aca los tokens salen de la poolKey de la
  // posicion: ya vienen en el orden canonico del pool y no hay que reorientar
  // el par ni el rango.
  const { amount0: amount0Desired, amount1: amount1Desired } = await fitDesiredAmountsToBalance({
    provider: ctx.provider,
    networkConfig: ctx.networkConfig,
    walletAddress: ctx.normalizedWallet,
    token0: ctx.token0,
    token1: ctx.token1,
    amount0Desired: BigInt(plan.expectedPostSwapBalances.amount0Raw),
    amount1Desired: BigInt(plan.expectedPostSwapBalances.amount1Raw),
    slippageBps: mintSlippageBps,
    swapPlan: plan.swapPlan,
  });
  const liquidityDelta = estimateLiquidityForAmounts({
    amount0Raw: amount0Desired,
    amount1Raw: amount1Desired,
    tickCurrent: ctx.currentTick,
    // El funding plan acaba de releer slot0; es mas fresco que el contexto de
    // la posicion cargado antes de cotizar swaps.
    sqrtPriceX96: plan.sqrtPriceX96 || ctx.sqrtPriceX96,
    tickLower: ctx.tickLower,
    tickUpper: ctx.tickUpper,
  });

  const requiresApproval = [];
  const txPlan = [];

  // Los aportes nativos directos se envuelven en una sola tx: el planner
  // contabiliza el lado nativo como wrapped. Los wraps que necesitan los swaps
  // ya los agrega appendFundingSwapTransactions.
  // Si el pool tiene ETH nativo como currency, el fondeo dejo todo en wrapped
  // (el router nunca entrega nativo) y hay que desenvolverlo antes del
  // increase, que paga ese lado con el `value` de la tx. Los wraps del ETH
  // directo y de los swaps con origen ETH se netean contra ese unwrap.
  //
  // Se desenvuelve el monto planeado, no el techo con slippage: ese margen
  // sale del nativo libre que la reserva de gas deja en la wallet, y lo que el
  // increase no consuma vuelve por SWEEP.
  const { netWrapRaw, netUnwrapRaw, swapPlan: nettedSwapPlan } = planNativeRoundTrips({
    selectedFundingAssets: plan.selectedFundingAssets || [],
    swapPlan: plan.swapPlan || [],
    plannedUnwrapRaw: BigInt(plan.nativeSettlement?.unwrapRaw || 0),
    wrappedNativeAddress: plan.wrappedNativeAddress || plan.nativeSettlement?.wrappedAddress,
  });

  if (netWrapRaw > 0n && plan.wrappedNativeAddress) {
    txPlan.push(buildWrapNativeTx(
      { address: plan.wrappedNativeAddress, symbol: plan.nativeSettlement?.wrappedSymbol || 'WETH' },
      netWrapRaw,
      ctx.networkConfig.chainId
    ));
  }

  await appendFundingSwapTransactions({
    provider: ctx.provider,
    networkConfig: ctx.networkConfig,
    normalizedWallet: ctx.normalizedWallet,
    swapPlan: nettedSwapPlan,
    requiresApproval,
    txPlan,
  });

  if (netUnwrapRaw > 0n && plan.nativeSettlement) {
    txPlan.push(buildUnwrapNativeTx(
      { address: plan.nativeSettlement.wrappedAddress, symbol: plan.nativeSettlement.wrappedSymbol },
      netUnwrapRaw,
      ctx.networkConfig.chainId
    ));
  }

  const amount0Max = applyMintSlippageCeiling(amount0Desired, mintSlippageBps);
  const amount1Max = applyMintSlippageCeiling(amount1Desired, mintSlippageBps);
  // Sin chequeo de saldo: parte del capital todavia esta en los tokens fuente
  // y solo aterriza cuando se firmen los swaps de este mismo plan.
  await appendMintApprovalIfErc20({
    provider: ctx.provider,
    token: ctx.token0,
    walletAddress: ctx.normalizedWallet,
    spender: ctx.positionManagerAddress,
    amount: amount0Max,
    chainId: ctx.networkConfig.chainId,
    requiresApproval,
    txPlan,
    enforceBalance: false,
  });
  await appendMintApprovalIfErc20({
    provider: ctx.provider,
    token: ctx.token1,
    walletAddress: ctx.normalizedWallet,
    spender: ctx.positionManagerAddress,
    amount: amount1Max,
    chainId: ctx.networkConfig.chainId,
    requiresApproval,
    txPlan,
    enforceBalance: false,
  });

  const increase = buildV4IncreaseActions({
    poolKey: ctx.poolKey,
    tokenId: ctx.tokenId,
    liquidity: liquidityDelta,
    amount0Max,
    amount1Max,
    owner: ctx.normalizedWallet,
  });
  txPlan.push(buildV4ModifyTx(ctx, {
    actionCodes: increase.actionCodes,
    params: increase.params,
    value: increase.value,
    label: 'Increase liquidity (v4)',
    kind: 'increase_liquidity_v4',
    meta: {
      v4Actions: increase.v4Actions,
      poolId: ctx.poolId,
      tickSpacing: ctx.tickSpacing,
      hooks: ctx.poolKey.hooks,
      nativeValue: increase.value ? increase.value.toString() : null,
    },
  }));

  return {
    action: 'increase-liquidity',
    network: ctx.networkConfig.id,
    version: 'v4',
    positionIdentifier: ctx.tokenId,
    walletAddress: ctx.normalizedWallet,
    quoteSummary: {
      token0: ctx.token0,
      token1: ctx.token1,
      amount0Desired: ethers.formatUnits(amount0Desired, ctx.token0.decimals),
      amount1Desired: ethers.formatUnits(amount1Desired, ctx.token1.decimals),
      liquidityDelta: liquidityDelta.toString(),
      currentAmounts: ctx.currentAmounts,
      currentPrice: plan.currentPrice,
      rangeLowerPrice,
      rangeUpperPrice,
      poolId: ctx.poolId,
      tickSpacing: ctx.tickSpacing,
      hooks: ctx.poolKey.hooks,
      gasReserve: plan.gasReserve,
      fundingPlan: plan.fundingPlan,
      swapCount: plan.swapPlan.length,
      v4ActionPlan: increase.v4Actions,
    },
    requiresApproval,
    txPlan: txPlan.filter(Boolean),
    fundingPlan: {
      ...plan.fundingPlan,
      gasReserve: plan.gasReserve,
      selectedFundingAssets: plan.selectedFundingAssets,
    },
    swapPlan: plan.swapPlan,
    availableFundingAssets: plan.availableFundingAssets,
    warnings: plan.warnings,
    postActionPositionPreview: buildPostPreview({
      network: ctx.networkConfig.id,
      version: 'v4',
      positionIdentifier: ctx.tokenId,
      tickLower: ctx.tickLower,
      tickUpper: ctx.tickUpper,
      amount0Desired,
      amount1Desired,
      token0: ctx.token0,
      token1: ctx.token1,
      priceCurrent: ctx.priceCurrent,
    }),
    protectionImpact: buildProtectionImpact(ctx.tokenId),
  };
}

async function prepareIncreaseLiquidityV4(payload) {
  // Mismo margen que el mint: INCREASE_LIQUIDITY tambien revierte con
  // MaximumAmountExceeded si el limite no cubre lo que el pool requiere.
  const mintSlippageBps = payload.maxSlippageBps ?? payload.slippageBps ?? DEFAULT_SLIPPAGE_BPS;
  const ctx = await loadV4PositionContext(payload);

  const usingSmartFunding = payload.totalUsdTarget != null
    || Array.isArray(payload.fundingSelections)
    || Array.isArray(payload.importTokenAddresses);
  if (usingSmartFunding) {
    return prepareIncreaseLiquiditySmartV4(ctx, payload, mintSlippageBps);
  }

  const { amount0: amount0Desired, amount1: amount1Desired } = await fitDesiredAmountsToBalance({
    provider: ctx.provider,
    networkConfig: ctx.networkConfig,
    walletAddress: ctx.normalizedWallet,
    token0: ctx.token0,
    token1: ctx.token1,
    amount0Desired: toBigIntAmount(payload.amount0Desired, ctx.token0.decimals, 'amount0Desired'),
    amount1Desired: toBigIntAmount(payload.amount1Desired, ctx.token1.decimals, 'amount1Desired'),
    slippageBps: mintSlippageBps,
  });
  const liquidityDelta = estimateLiquidityForAmounts({
    amount0Raw: amount0Desired,
    amount1Raw: amount1Desired,
    tickCurrent: ctx.currentTick,
    sqrtPriceX96: ctx.sqrtPriceX96,
    tickLower: ctx.tickLower,
    tickUpper: ctx.tickUpper,
  });

  const requiresApproval = [];
  const txPlan = [];
  const amount0Max = applyMintSlippageCeiling(amount0Desired, mintSlippageBps);
  const amount1Max = applyMintSlippageCeiling(amount1Desired, mintSlippageBps);
  // Estos fondos SI salen de la wallet, asi que el saldo se exige de verdad.
  // Pero contra lo pedido, no contra el techo con slippage: ese margen es solo
  // cupo de allowance y exigirlo rechazaria a quien aporta su saldo exacto.
  await appendMintApprovalIfErc20({
    provider: ctx.provider,
    token: ctx.token0,
    walletAddress: ctx.normalizedWallet,
    spender: ctx.positionManagerAddress,
    amount: amount0Max,
    chainId: ctx.networkConfig.chainId,
    requiresApproval,
    txPlan,
    balanceRequirementRaw: amount0Desired,
  });
  await appendMintApprovalIfErc20({
    provider: ctx.provider,
    token: ctx.token1,
    walletAddress: ctx.normalizedWallet,
    spender: ctx.positionManagerAddress,
    amount: amount1Max,
    chainId: ctx.networkConfig.chainId,
    requiresApproval,
    txPlan,
    balanceRequirementRaw: amount1Desired,
  });

  const increase = buildV4IncreaseActions({
    poolKey: ctx.poolKey,
    tokenId: ctx.tokenId,
    liquidity: liquidityDelta,
    amount0Max,
    amount1Max,
    owner: ctx.normalizedWallet,
  });
  txPlan.push(buildV4ModifyTx(ctx, {
    actionCodes: increase.actionCodes,
    params: increase.params,
    value: increase.value,
    label: 'Increase liquidity (v4)',
    kind: 'increase_liquidity_v4',
    meta: {
      v4Actions: increase.v4Actions,
      poolId: ctx.poolId,
      tickSpacing: ctx.tickSpacing,
      hooks: ctx.poolKey.hooks,
    },
  }));

  return {
    action: 'increase-liquidity',
    network: ctx.networkConfig.id,
    version: 'v4',
    positionIdentifier: ctx.tokenId,
    walletAddress: ctx.normalizedWallet,
    quoteSummary: {
      token0: ctx.token0,
      token1: ctx.token1,
      amount0Desired: ethers.formatUnits(amount0Desired, ctx.token0.decimals),
      amount1Desired: ethers.formatUnits(amount1Desired, ctx.token1.decimals),
      liquidityDelta: liquidityDelta.toString(),
      poolId: ctx.poolId,
      tickSpacing: ctx.tickSpacing,
      hooks: ctx.poolKey.hooks,
      v4ActionPlan: increase.v4Actions,
    },
    requiresApproval,
    txPlan: txPlan.filter(Boolean),
    postActionPositionPreview: buildPostPreview({
      network: ctx.networkConfig.id,
      version: 'v4',
      positionIdentifier: ctx.tokenId,
      tickLower: ctx.tickLower,
      tickUpper: ctx.tickUpper,
      amount0Desired,
      amount1Desired,
      token0: ctx.token0,
      token1: ctx.token1,
      priceCurrent: ctx.priceCurrent,
    }),
    protectionImpact: buildProtectionImpact(ctx.tokenId),
  };
}

async function prepareDecreaseLiquidityV4(payload) {
  const ctx = await loadV4PositionContext(payload);
  const percent = Number(payload.liquidityPercent ?? 100);
  if (!Number.isFinite(percent) || percent <= 0 || percent > 100) {
    throw new ValidationError('liquidityPercent debe estar entre 0 y 100');
  }
  const liquidityDelta = (ctx.positionLiquidity * BigInt(Math.round(percent * 100))) / 10_000n;
  if (liquidityDelta <= 0n) {
    throw new ValidationError('La liquidez a retirar es demasiado pequena');
  }

  return {
    action: 'decrease-liquidity',
    network: ctx.networkConfig.id,
    version: 'v4',
    positionIdentifier: ctx.tokenId,
    walletAddress: ctx.normalizedWallet,
    quoteSummary: {
      token0: ctx.token0,
      token1: ctx.token1,
      liquidityPercent: percent,
      estimatedCurrentAmounts: ctx.currentAmounts,
      currentLiquidity: ctx.positionLiquidity.toString(),
      liquidityDelta: liquidityDelta.toString(),
      poolId: ctx.poolId,
      tickSpacing: ctx.tickSpacing,
      hooks: ctx.poolKey.hooks,
      v4ActionPlan: ['DECREASE_LIQUIDITY', 'CLOSE_CURRENCY', 'CLOSE_CURRENCY'],
    },
    requiresApproval: [],
    txPlan: [
      buildV4ModifyTx(ctx, {
        actionCodes: [
          V4_ACTIONS.DECREASE_LIQUIDITY,
          V4_ACTIONS.CLOSE_CURRENCY,
          V4_ACTIONS.CLOSE_CURRENCY,
        ],
        params: [
          encodeV4ModifyLiquidityParams({
            tokenId: ctx.tokenId,
            liquidity: liquidityDelta,
            ...v4DecreaseLimits(ctx, liquidityDelta, payload.slippageBps),
          }),
          encodeV4CloseCurrencyParams(ctx.poolKey.currency0),
          encodeV4CloseCurrencyParams(ctx.poolKey.currency1),
        ],
        label: 'Decrease liquidity (v4)',
        kind: 'decrease_liquidity_v4',
        meta: {
          v4Actions: ['DECREASE_LIQUIDITY', 'CLOSE_CURRENCY', 'CLOSE_CURRENCY'],
          poolId: ctx.poolId,
          tickSpacing: ctx.tickSpacing,
          hooks: ctx.poolKey.hooks,
        },
      }),
    ],
    postActionPositionPreview: {
      network: ctx.networkConfig.id,
      version: 'v4',
      positionIdentifier: ctx.tokenId,
      estimatedRemainingLiquidity: (ctx.positionLiquidity - liquidityDelta).toString(),
      poolId: ctx.poolId,
    },
    protectionImpact: buildProtectionImpact(ctx.tokenId),
  };
}

async function prepareReinvestFeesV4(payload) {
  const ctx = await loadV4PositionContext(payload);
  const amount0Fees = BigInt(ctx.unclaimedFeesRaw.fees0 || 0n);
  const amount1Fees = BigInt(ctx.unclaimedFeesRaw.fees1 || 0n);
  if (amount0Fees <= 0n && amount1Fees <= 0n) {
    throw new ValidationError('No hay fees pendientes para reinvertir');
  }

  const liquidityDelta = applyReinvestLiquidityHaircut(estimateLiquidityForAmounts({
    amount0Raw: amount0Fees,
    amount1Raw: amount1Fees,
    tickCurrent: ctx.currentTick,
    sqrtPriceX96: ctx.sqrtPriceX96,
    tickLower: ctx.tickLower,
    tickUpper: ctx.tickUpper,
  }), payload.maxSlippageBps ?? payload.slippageBps ?? DEFAULT_SLIPPAGE_BPS);
  if (liquidityDelta <= 0n) {
    throw new ValidationError('Las fees pendientes son demasiado chicas para reinvertir');
  }

  return {
    action: 'reinvest-fees',
    network: ctx.networkConfig.id,
    version: 'v4',
    positionIdentifier: ctx.tokenId,
    walletAddress: ctx.normalizedWallet,
    quoteSummary: {
      token0: ctx.token0,
      token1: ctx.token1,
      feesToReinvest: {
        amount0: ethers.formatUnits(amount0Fees, ctx.token0.decimals),
        amount1: ethers.formatUnits(amount1Fees, ctx.token1.decimals),
      },
      liquidityDelta: liquidityDelta.toString(),
      poolId: ctx.poolId,
      tickSpacing: ctx.tickSpacing,
      hooks: ctx.poolKey.hooks,
      v4ActionPlan: ['DECREASE_LIQUIDITY', 'INCREASE_LIQUIDITY', 'CLOSE_CURRENCY', 'CLOSE_CURRENCY'],
    },
    requiresApproval: [],
    txPlan: [
      buildV4ModifyTx(ctx, {
        actionCodes: [
          V4_ACTIONS.DECREASE_LIQUIDITY,
          V4_ACTIONS.INCREASE_LIQUIDITY,
          V4_ACTIONS.CLOSE_CURRENCY,
          V4_ACTIONS.CLOSE_CURRENCY,
        ],
        params: [
          // Liquidez 0: solo cobra fees, no retira principal; sus mínimos son 0.
          encodeV4ModifyLiquidityParams({
            tokenId: ctx.tokenId,
            liquidity: 0n,
            amount0Limit: 0n,
            amount1Limit: 0n,
          }),
          encodeV4ModifyLiquidityParams({
            tokenId: ctx.tokenId,
            liquidity: liquidityDelta,
            amount0Limit: amount0Fees,
            amount1Limit: amount1Fees,
          }),
          encodeV4CloseCurrencyParams(ctx.poolKey.currency0),
          encodeV4CloseCurrencyParams(ctx.poolKey.currency1),
        ],
        label: 'Reinvest fees (v4)',
        kind: 'reinvest_fees_v4',
        meta: {
          v4Actions: ['DECREASE_LIQUIDITY', 'INCREASE_LIQUIDITY', 'CLOSE_CURRENCY', 'CLOSE_CURRENCY'],
          poolId: ctx.poolId,
          tickSpacing: ctx.tickSpacing,
          hooks: ctx.poolKey.hooks,
        },
      }),
    ],
    postActionPositionPreview: buildPostPreview({
      network: ctx.networkConfig.id,
      version: 'v4',
      positionIdentifier: ctx.tokenId,
      tickLower: ctx.tickLower,
      tickUpper: ctx.tickUpper,
      amount0Desired: amount0Fees,
      amount1Desired: amount1Fees,
      token0: ctx.token0,
      token1: ctx.token1,
      priceCurrent: ctx.priceCurrent,
    }),
    protectionImpact: buildProtectionImpact(ctx.tokenId),
  };
}

/**
 * Reanudacion de un redespliegue (modify-range / rebalance) que se corto a la
 * mitad: el DECREASE de un intento anterior ya se mino, la posicion quedo
 * vacia y su capital esta en la wallet. Volver a preparar el plan entero
 * revertiria (no hay liquidez que retirar), asi que el cliente manda lo que
 * libero ese retiro y el plan arranca en el swap/mint con una cotizacion
 * fresca. Solo se redespliega ese capital, acotado al saldo real: el resto de
 * la wallet no se toca.
 */
function parseResumeFunding(resumeFunding) {
  const isRaw = (value) => /^\d+$/.test(String(value ?? ''));
  if (!isRaw(resumeFunding?.amount0Raw) || !isRaw(resumeFunding?.amount1Raw)) {
    throw new ValidationError('resumeFunding debe traer amount0Raw y amount1Raw como enteros');
  }
  return { amount0: BigInt(resumeFunding.amount0Raw), amount1: BigInt(resumeFunding.amount1Raw) };
}

async function capToWalletBalance(ctx, requested) {
  const sides = [[ctx.token0, 'amount0'], [ctx.token1, 'amount1']];
  const erc20 = sides.filter(([token]) => !isZeroAddress(token.address));
  const balances = erc20.length
    ? await getBalancesAndAllowancesBatch({
      provider: ctx.provider,
      networkConfig: ctx.networkConfig,
      tokens: erc20.map(([token]) => token),
      walletAddress: ctx.normalizedWallet,
    })
    : [];
  const available = {};
  erc20.forEach(([, key], i) => { available[key] = BigInt(balances[i]?.balance ?? 0n); });
  for (const [token, key] of sides) {
    if (!isZeroAddress(token.address)) continue;
    // El lado nativo tambien paga el gas del propio plan.
    const native = BigInt(await ctx.provider.getBalance(ctx.normalizedWallet));
    const reserve = getGasReserveRaw(ctx.networkConfig.id);
    available[key] = native > reserve ? native - reserve : 0n;
  }
  const min = (a, b) => (a < b ? a : b);
  return {
    amount0: min(requested.amount0, available.amount0),
    amount1: min(requested.amount1, available.amount1),
  };
}

/**
 * Capital del redespliegue: lo que libera el DECREASE que abre el plan o, si
 * ese DECREASE ya se mino en un intento anterior, lo que dejo en la wallet.
 */
async function resolveRedeployFunding(ctx, payload, emptyMessage) {
  const positionEmptied = BigInt(ctx.positionLiquidity || 0n) === 0n;

  if (!positionEmptied || !payload.resumeFunding) {
    const amount0Current = toBigIntAmount(ctx.currentAmounts.amount0 || 0, ctx.token0.decimals, 'amount0Current');
    const amount1Current = toBigIntAmount(ctx.currentAmounts.amount1 || 0, ctx.token1.decimals, 'amount1Current');
    const amount0Available = amount0Current + BigInt(ctx.unclaimedFeesRaw.fees0 || 0n);
    const amount1Available = amount1Current + BigInt(ctx.unclaimedFeesRaw.fees1 || 0n);
    // El capital del rango nuevo sale integramente del DECREASE que va primero
    // en el plan. Si la posicion no tiene nada que liberar el problema no es
    // el saldo de la wallet, y decirlo asi evita el diagnostico equivocado.
    if (amount0Available === 0n && amount1Available === 0n) {
      throw new ValidationError(emptyMessage);
    }
    return { amount0Available, amount1Available, resumed: false };
  }

  const capped = await capToWalletBalance(ctx, parseResumeFunding(payload.resumeFunding));
  if (capped.amount0 === 0n && capped.amount1 === 0n) {
    throw new ValidationError('La wallet ya no tiene los fondos que libero el retiro anterior: no hay nada que redesplegar.');
  }
  return { amount0Available: capped.amount0, amount1Available: capped.amount1, resumed: true };
}

// Al retomar, el capital ya esta en la wallet: el unico credito pendiente es
// lo que el swap del propio plan trae de ese token.
function resumedSwapCredit(token, swap) {
  if (!swap?.amountIn || swap.amountIn <= 0n) return 0n;
  return String(swap.tokenOut.address).toLowerCase() === String(token.address).toLowerCase()
    ? swap.amountOutMinimum
    : 0n;
}

/**
 * amount0Limit/amount1Limit de un DECREASE_LIQUIDITY v4 que retira
 * `liquidity`: la tx revierte si el precio sale de ±slippage alrededor del
 * precio del pool leído al preparar (StateView.getSlot0). Cubren solo el
 * principal: el PositionManager resta las fees antes de comprobarlos.
 */
function v4DecreaseLimits(ctx, liquidity, slippageBps) {
  if (ctx.sqrtPriceX96 == null || ctx.currentTick == null || ctx.tickLower == null || ctx.tickUpper == null) {
    throw new Error('DECREASE_LIQUIDITY v4 sin precio del pool ni rango de la posicion: no se pueden calcular sus minimos');
  }
  const { amount0Min, amount1Min } = decreaseMinimums({
    sqrtPriceX96: ctx.sqrtPriceX96,
    tickCurrent: ctx.currentTick,
    tickLower: ctx.tickLower,
    tickUpper: ctx.tickUpper,
    liquidity,
    slippageBps: normalizeSlippageBps(slippageBps, DEFAULT_SLIPPAGE_BPS),
  });
  return { amount0Limit: amount0Min, amount1Limit: amount1Min };
}

function buildDecreaseAllTxV4(ctx, slippageBps) {
  return buildV4ModifyTx(ctx, {
    actionCodes: [
      V4_ACTIONS.DECREASE_LIQUIDITY,
      V4_ACTIONS.CLOSE_CURRENCY,
      V4_ACTIONS.CLOSE_CURRENCY,
    ],
    params: [
      encodeV4ModifyLiquidityParams({
        tokenId: ctx.tokenId,
        liquidity: ctx.positionLiquidity,
        ...v4DecreaseLimits(ctx, ctx.positionLiquidity, slippageBps),
      }),
      encodeV4CloseCurrencyParams(ctx.poolKey.currency0),
      encodeV4CloseCurrencyParams(ctx.poolKey.currency1),
    ],
    label: 'Withdraw current v4 position',
    kind: 'decrease_liquidity_v4',
    meta: {
      v4Actions: ['DECREASE_LIQUIDITY', 'CLOSE_CURRENCY', 'CLOSE_CURRENCY'],
      poolId: ctx.poolId,
      tickSpacing: ctx.tickSpacing,
      hooks: ctx.poolKey.hooks,
    },
  });
}

async function prepareModifyRangeV4(payload) {
  const ctx = await loadV4PositionContext(payload);
  // Tolerancia aplicada al tope de gasto del mint (ver applyMintSlippageCeiling).
  const mintSlippageBps = payload.maxSlippageBps ?? payload.slippageBps ?? DEFAULT_SLIPPAGE_BPS;
  const { lowerPrice, upperPrice } = validatePriceRange(payload.rangeLowerPrice, payload.rangeUpperPrice);

  const { amount0Available, amount1Available, resumed } = await resolveRedeployFunding(
    ctx,
    payload,
    'La posicion no tiene liquidez ni fees que redesplegar en un rango nuevo.'
  );
  const tickLower = priceToNearestTick(lowerPrice, ctx.token0.decimals, ctx.token1.decimals, ctx.tickSpacing, 'down');
  const tickUpper = priceToNearestTick(upperPrice, ctx.token0.decimals, ctx.token1.decimals, ctx.tickSpacing, 'up');
  validateTickRange(tickLower, tickUpper);

  const redeployPlan = buildModifyRangeRedeployPlan(ctx, {
    amount0Available,
    amount1Available,
    lowerPrice,
    upperPrice,
    slippageBps: payload.slippageBps,
  });
  const { optimalWeight } = redeployPlan;
  const swap = await withQuotedRebalanceSwapV4(ctx, redeployPlan.swap, payload.slippageBps);
  // Los importes a mintear salen del post-swap, que la cotizacion acaba de
  // corregir: recalcularlos aqui evita mintear contra un saldo que no llega.
  const redeployAmount0 = swap?.postAmount0 ?? redeployPlan.amount0Desired;
  const redeployAmount1 = swap?.postAmount1 ?? redeployPlan.amount1Desired;
  // Un intento anterior que ya mino el retiro arranca directamente en el swap.
  const txPlan = resumed ? [] : [buildDecreaseAllTxV4(ctx, payload.slippageBps)];
  const requiresApproval = [];

  let amount0Desired = redeployAmount0;
  let amount1Desired = redeployAmount1;
  if (swap?.amountIn > 0n) {
    await appendMintApprovalIfErc20({
      provider: ctx.provider,
      token: swap.tokenIn,
      walletAddress: ctx.normalizedWallet,
      spender: ctx.universalRouterAddress,
      amount: swap.amountIn,
      chainId: ctx.networkConfig.chainId,
      requiresApproval,
      txPlan,
      // El swap gasta lo que acaba de devolver el decrease, no saldo previo.
      // Al retomar, ese capital ya esta en la wallet.
      pendingCreditRaw: resumed ? 0n : (swap.direction === 'token0_to_token1'
        ? amount0Available
        : amount1Available),
    });
    txPlan.push(buildV4RouterTx(ctx, {
      value: isZeroAddress(swap.tokenIn.address) ? swap.amountIn : 0n,
      actionCodes: [
        V4_ACTIONS.SWAP_EXACT_IN_SINGLE,
        V4_ACTIONS.SETTLE_ALL,
        V4_ACTIONS.TAKE_ALL,
      ],
      params: [
        encodeV4SwapExactInSingleParams({
          poolKey: ctx.poolKey,
          zeroForOne: swap.direction === 'token0_to_token1',
          amountIn: swap.amountIn,
          amountOutMinimum: swap.amountOutMinimum,
        }),
        encodeV4SettleAllParams(swap.tokenIn.address, MAX_UINT256),
        encodeV4TakeAllParams(swap.tokenOut.address, swap.amountOutMinimum),
      ],
      label: `Swap ${swap.tokenIn.symbol} -> ${swap.tokenOut.symbol} (v4)`,
      kind: 'swap_v4',
      meta: {
        v4Actions: ['SWAP_EXACT_IN_SINGLE', 'SETTLE_ALL', 'TAKE_ALL'],
        routerAddress: ctx.universalRouterAddress,
        poolId: ctx.poolId,
      },
    }));
  }

  // `amount{0,1}Desired` ya es el saldo proyectado tras decrease + swap (el
  // planificador descuenta el amountIn y suma el amountOutMinimum), asi que el
  // chequeo valida coherencia del plan en vez del saldo suelto de ahora.
  const amount0Max = applyMintSlippageCeiling(amount0Desired, mintSlippageBps);
  const amount1Max = applyMintSlippageCeiling(amount1Desired, mintSlippageBps);
  await appendMintApprovalIfErc20({
    provider: ctx.provider,
    token: ctx.token0,
    walletAddress: ctx.normalizedWallet,
    spender: ctx.positionManagerAddress,
    amount: amount0Max,
    chainId: ctx.networkConfig.chainId,
    requiresApproval,
    txPlan,
    pendingCreditRaw: resumed ? resumedSwapCredit(ctx.token0, swap) : amount0Desired,
    balanceRequirementRaw: amount0Desired,
  });
  await appendMintApprovalIfErc20({
    provider: ctx.provider,
    token: ctx.token1,
    walletAddress: ctx.normalizedWallet,
    spender: ctx.positionManagerAddress,
    amount: amount1Max,
    chainId: ctx.networkConfig.chainId,
    requiresApproval,
    txPlan,
    pendingCreditRaw: resumed ? resumedSwapCredit(ctx.token1, swap) : amount1Desired,
    balanceRequirementRaw: amount1Desired,
  });

  const liquidityDelta = estimateLiquidityForAmounts({
    amount0Raw: amount0Desired,
    amount1Raw: amount1Desired,
    tickCurrent: ctx.currentTick,
    sqrtPriceX96: ctx.sqrtPriceX96,
    tickLower,
    tickUpper,
  });

  const redeploy = buildV4MintActions({
    poolKey: ctx.poolKey,
    tickLower,
    tickUpper,
    liquidity: liquidityDelta,
    amount0Max,
    amount1Max,
    owner: ctx.normalizedWallet,
  });
  txPlan.push(buildV4ModifyTx(ctx, {
    actionCodes: redeploy.actionCodes,
    params: redeploy.params,
    value: redeploy.value,
    label: 'Mint rebalanced v4 position',
    kind: 'mint_position_v4',
    meta: {
      v4Actions: redeploy.v4Actions,
      poolId: ctx.poolId,
      tickSpacing: ctx.tickSpacing,
      hooks: ctx.poolKey.hooks,
      createsNewPosition: true,
    },
  }));

  const slippageCostUsd = estimateSwapValueUsd(ctx, swap) * (Number(payload.slippageBps ?? DEFAULT_SLIPPAGE_BPS) / 10_000);
  const estimatedCosts = await buildEstimatedCosts(ctx, txPlan, { slippageCostUsd });

  return {
    action: 'modify-range',
    network: ctx.networkConfig.id,
    version: 'v4',
    positionIdentifier: ctx.tokenId,
    walletAddress: ctx.normalizedWallet,
    quoteSummary: {
      token0: ctx.token0,
      token1: ctx.token1,
      oldRange: {
        tickLower: ctx.tickLower,
        tickUpper: ctx.tickUpper,
      },
      newRange: {
        tickLower,
        tickUpper,
        rangeLowerPrice: lowerPrice,
        rangeUpperPrice: upperPrice,
      },
      optimalWeightToken0Pct: Number(optimalWeight.toFixed(2)),
      swap: swap ? {
        direction: swap.direction,
        amountIn: ethers.formatUnits(swap.amountIn, swap.tokenIn.decimals),
        tokenIn: swap.tokenIn.symbol,
        tokenOut: swap.tokenOut.symbol,
        minAmountOut: ethers.formatUnits(swap.amountOutMinimum, swap.tokenOut.decimals),
      } : null,
      expectedRedeployAmounts: {
        amount0: ethers.formatUnits(amount0Desired, ctx.token0.decimals),
        amount1: ethers.formatUnits(amount1Desired, ctx.token1.decimals),
      },
      estimatedCosts,
      poolId: ctx.poolId,
      tickSpacing: ctx.tickSpacing,
      hooks: ctx.poolKey.hooks,
      // El redespliegue agrega SWEEP cuando el pool tiene un lado nativo: el
      // resumen tiene que reflejar lo que realmente se firma.
      v4ActionPlan: [
        ...(resumed ? [] : ['DECREASE_LIQUIDITY', 'CLOSE_CURRENCY', 'CLOSE_CURRENCY']),
        ...(swap ? ['SWAP_EXACT_IN_SINGLE', 'SETTLE_ALL', 'TAKE_ALL'] : []),
        ...redeploy.v4Actions,
      ],
      // Lo que libera el retiro y lo que queda tras el swap: con esto el
      // cliente puede retomar el plan si se corta despues del retiro.
      resumed,
      redeployFunding: { amount0Raw: amount0Available.toString(), amount1Raw: amount1Available.toString() },
      postSwapFunding: { amount0Raw: amount0Desired.toString(), amount1Raw: amount1Desired.toString() },
    },
    requiresApproval,
    txPlan: txPlan.filter(Boolean),
    postActionPositionPreview: buildPostPreview({
      network: ctx.networkConfig.id,
      version: 'v4',
      tickLower,
      tickUpper,
      amount0Desired,
      amount1Desired,
      token0: ctx.token0,
      token1: ctx.token1,
      priceCurrent: ctx.priceCurrent,
    }),
    protectionImpact: buildProtectionImpact(ctx.tokenId, 'new_position_pending'),
  };
}

async function prepareCreatePositionV4(payload) {
  // Tolerancia aplicada al tope de gasto del mint (ver applyMintSlippageCeiling).
  const mintSlippageBps = payload.maxSlippageBps ?? payload.slippageBps ?? DEFAULT_SLIPPAGE_BPS;
  const usingSmartFunding = payload.totalUsdTarget != null
    || Array.isArray(payload.fundingSelections)
    || Array.isArray(payload.importTokenAddresses);
  if (usingSmartFunding) {
    const plan = await smartPoolCreatorService.buildFundingPlan({
      network: payload.network,
      version: 'v4',
      walletAddress: payload.walletAddress,
      token0Address: payload.token0Address,
      token1Address: payload.token1Address,
      fee: payload.fee,
      totalUsdTarget: Number(payload.totalUsdTarget),
      targetWeightToken0Pct: Number(payload.targetWeightToken0Pct),
      rangeLowerPrice: Number(payload.rangeLowerPrice),
      rangeUpperPrice: Number(payload.rangeUpperPrice),
      fundingSelections: payload.fundingSelections,
      importTokenAddresses: payload.importTokenAddresses || [],
      maxSlippageBps: payload.maxSlippageBps ?? payload.slippageBps ?? DEFAULT_SLIPPAGE_BPS,
      tickSpacing: payload.tickSpacing,
      hooks: payload.hooks,
      poolId: payload.poolId,
    });
    const networkConfig = getNetworkConfig(payload.network);
    const provider = getProvider(networkConfig);
    const normalizedWallet = normalizeAddress(payload.walletAddress, 'walletAddress');
    const canonicalPlan = normalizeCreatePositionPoolOrder({
      token0: plan.token0,
      token1: plan.token1,
      amount0Desired: BigInt(plan.expectedPostSwapBalances.amount0Raw),
      amount1Desired: BigInt(plan.expectedPostSwapBalances.amount1Raw),
      rangeLowerPrice: payload.rangeLowerPrice,
      rangeUpperPrice: payload.rangeUpperPrice,
      poolToken0Address: plan.poolToken0Address || plan.token0.address,
      poolToken1Address: plan.poolToken1Address || plan.token1.address,
    });
    const token0 = canonicalPlan.token0;
    const token1 = canonicalPlan.token1;
    const { amount0: amount0Desired, amount1: amount1Desired } = await fitDesiredAmountsToBalance({
      provider,
      networkConfig,
      walletAddress: normalizedWallet,
      token0,
      token1,
      amount0Desired: canonicalPlan.amount0Desired,
      amount1Desired: canonicalPlan.amount1Desired,
      slippageBps: mintSlippageBps,
      swapPlan: plan.swapPlan,
    });
    const tickLower = priceToNearestTick(canonicalPlan.rangeLowerPrice, token0.decimals, token1.decimals, Number(plan.tickSpacing), 'down');
    const tickUpper = priceToNearestTick(canonicalPlan.rangeUpperPrice, token0.decimals, token1.decimals, Number(plan.tickSpacing), 'up');
    validateTickRange(tickLower, tickUpper);
    const canonicalCurrentPrice = canonicalPlan.reversed ? (1 / Number(plan.currentPrice)) : Number(plan.currentPrice);
    const liquidityDelta = estimateLiquidityForAmounts({
      amount0Raw: amount0Desired,
      amount1Raw: amount1Desired,
      tickCurrent: Math.round(Math.log(canonicalCurrentPrice / (10 ** (token0.decimals - token1.decimals))) / Math.log(1.0001)),
      sqrtPriceX96: plan.sqrtPriceX96,
      tickLower,
      tickUpper,
    });
    const positionManagerAddress = normalizeAddress(networkConfig.deployments.v4.positionManager);
    const requiresApproval = [];
    const txPlan = [];

    // Los aportes nativos directos se envuelven en una sola tx; si el pool
    // tiene ETH nativo como currency, el fondeo deja ese lado en wrapped y
    // hay que desenvolverlo antes del mint, que lo paga con el `value`. Los
    // wraps del ETH directo y de los swaps con origen ETH se netean contra ese
    // unwrap: envolver para desenvolver dos pasos despues eran firmas y gas
    // para nada, con el mismo saldo final.
    //
    // Se desenvuelve el monto planeado, no el techo con slippage: ese margen
    // (~1% de un lado) sale del nativo libre que la reserva de gas ya deja en
    // la wallet, y lo que el mint no consuma vuelve por SWEEP.
    const { netWrapRaw, netUnwrapRaw, swapPlan: nettedSwapPlan } = planNativeRoundTrips({
      selectedFundingAssets: plan.selectedFundingAssets || [],
      swapPlan: plan.swapPlan || [],
      plannedUnwrapRaw: BigInt(plan.nativeSettlement?.unwrapRaw || 0),
      wrappedNativeAddress: plan.wrappedNativeAddress || plan.nativeSettlement?.wrappedAddress,
    });
    if (netWrapRaw > 0n && plan.wrappedNativeAddress) {
      txPlan.push(buildWrapNativeTx(
        { address: plan.wrappedNativeAddress, symbol: plan.nativeSettlement?.wrappedSymbol || 'WETH' },
        netWrapRaw,
        networkConfig.chainId
      ));
    }

    await appendFundingSwapTransactions({
      provider,
      networkConfig,
      normalizedWallet,
      swapPlan: nettedSwapPlan,
      requiresApproval,
      txPlan,
    });

    if (netUnwrapRaw > 0n && plan.nativeSettlement) {
      txPlan.push(buildUnwrapNativeTx(
        { address: plan.nativeSettlement.wrappedAddress, symbol: plan.nativeSettlement.wrappedSymbol },
        netUnwrapRaw,
        networkConfig.chainId
      ));
    }
    const amount0Max = applyMintSlippageCeiling(amount0Desired, mintSlippageBps);
    const amount1Max = applyMintSlippageCeiling(amount1Desired, mintSlippageBps);
    await appendMintApprovalIfErc20({
      provider,
      token: token0,
      walletAddress: normalizedWallet,
      spender: positionManagerAddress,
      amount: amount0Max,
      chainId: networkConfig.chainId,
      requiresApproval,
      txPlan,
      enforceBalance: false,
    });
    await appendMintApprovalIfErc20({
      provider,
      token: token1,
      walletAddress: normalizedWallet,
      spender: positionManagerAddress,
      amount: amount1Max,
      chainId: networkConfig.chainId,
      requiresApproval,
      txPlan,
      enforceBalance: false,
    });

    const dummyCtx = {
      networkConfig,
      normalizedWallet,
      positionManagerAddress,
      poolKey: {
        currency0: token0.address,
        currency1: token1.address,
        fee: Number(payload.fee),
        tickSpacing: Number(plan.tickSpacing),
        hooks: normalizeHooksAddress(plan.hooks),
      },
      poolId: plan.poolId,
      tickSpacing: Number(plan.tickSpacing),
    };
    const mint = buildV4MintActions({
      poolKey: dummyCtx.poolKey,
      tickLower,
      tickUpper,
      liquidity: liquidityDelta,
      amount0Max,
      amount1Max,
      owner: normalizedWallet,
    });
    // Una PoolKey dinámica nueva se inicializa antes de su primer mint. La
    // inicialización no se puede empacar dentro de modifyLiquidities porque
    // PoolManager todavía no conoce el pool; el cliente firma este paso en el
    // mismo plan, inmediatamente antes del mint.
    if (plan.poolExists === false) {
      txPlan.push(buildV4InitializePoolTx(dummyCtx, {
        poolKey: dummyCtx.poolKey,
        sqrtPriceX96: plan.sqrtPriceX96,
      }));
    }
    const mintTx = buildV4ModifyTx(dummyCtx, {
      actionCodes: mint.actionCodes,
      params: mint.params,
      value: mint.value,
      label: 'Create position (v4)',
      kind: 'create_position_v4',
      meta: {
        v4Actions: mint.v4Actions,
        poolId: plan.poolId,
        tickSpacing: Number(plan.tickSpacing),
        hooks: plan.hooks,
        createsNewPosition: true,
        nativeValue: mint.value ? mint.value.toString() : null,
      },
    });
    txPlan.push(mintTx);
    if (plan.poolExists !== false) {
      await assertV4MintAmountCeilings({
        provider,
        tx: mintTx,
        walletAddress: normalizedWallet,
        token0,
        token1,
        amount0Max,
        amount1Max,
      });
    }

    return {
      action: 'create-position',
      network: networkConfig.id,
      version: 'v4',
      positionIdentifier: null,
      walletAddress: normalizedWallet,
      quoteSummary: {
        token0,
        token1,
        fee: Number(payload.fee),
        poolId: plan.poolId,
        tickSpacing: Number(plan.tickSpacing),
        hooks: plan.hooks,
        amount0Desired: ethers.formatUnits(amount0Desired, token0.decimals),
        amount1Desired: ethers.formatUnits(amount1Desired, token1.decimals),
        currentPrice: plan.currentPrice,
        rangeLowerPrice: Number(payload.rangeLowerPrice),
        rangeUpperPrice: Number(payload.rangeUpperPrice),
        gasReserve: plan.gasReserve,
        fundingPlan: plan.fundingPlan,
        v4ActionPlan: [
          ...(plan.poolExists === false ? ['INITIALIZE_POOL'] : []),
          'MINT_POSITION', 'CLOSE_CURRENCY', 'CLOSE_CURRENCY',
        ],
      },
      requiresApproval,
      txPlan: txPlan.filter(Boolean),
      fundingPlan: {
        ...plan.fundingPlan,
        gasReserve: plan.gasReserve,
        selectedFundingAssets: plan.selectedFundingAssets,
      },
      swapPlan: plan.swapPlan,
      warnings: plan.warnings,
      postActionPositionPreview: buildPostPreview({
        network: networkConfig.id,
        version: 'v4',
        tickLower,
        tickUpper,
        amount0Desired,
        amount1Desired,
        token0,
        token1,
        priceCurrent: plan.currentPrice,
      }),
      protectionImpact: buildProtectionImpact(null, 'new_position_pending'),
    };
  }

  const networkConfig = getNetworkConfig(payload.network);
  const provider = getProvider(networkConfig);
  const normalizedWallet = normalizeAddress(payload.walletAddress, 'walletAddress');
  const token0 = await getTokenInfo(provider, payload.token0Address);
  const token1 = await getTokenInfo(provider, payload.token1Address);
  const fee = Number(payload.fee);
  const tickSpacing = Number(payload.tickSpacing);
  const hooks = normalizeHooksAddress(payload.hooks);
  if (!Number.isInteger(fee) || fee <= 0) throw new ValidationError('fee invalido');
  if (!Number.isInteger(tickSpacing) || tickSpacing <= 0) throw new ValidationError('tickSpacing es requerido para crear una posicion v4');
  if (hasHooks(hooks) && isLiquidityDeltaReturning(hooks)) {
    throw new ValidationError('Pool v4 con hook que modifica importes de liquidez: no modelable para cobertura');
  }

  const orderedPair = smartPoolCreatorService.sortTokensByAddress(token0, token1);
  const canonicalPlan = normalizeCreatePositionPoolOrder({
    token0,
    token1,
    amount0Desired: toBigIntAmount(payload.amount0Desired, token0.decimals, 'amount0Desired'),
    amount1Desired: toBigIntAmount(payload.amount1Desired, token1.decimals, 'amount1Desired'),
    rangeLowerPrice: payload.rangeLowerPrice,
    rangeUpperPrice: payload.rangeUpperPrice,
    poolToken0Address: orderedPair.token0.address,
    poolToken1Address: orderedPair.token1.address,
  });
  const canonicalToken0 = canonicalPlan.token0;
  const canonicalToken1 = canonicalPlan.token1;
  const { amount0: amount0Desired, amount1: amount1Desired } = await fitDesiredAmountsToBalance({
    provider,
    networkConfig,
    walletAddress: normalizedWallet,
    token0: canonicalToken0,
    token1: canonicalToken1,
    amount0Desired: canonicalPlan.amount0Desired,
    amount1Desired: canonicalPlan.amount1Desired,
    slippageBps: mintSlippageBps,
  });
  const poolKey = {
    currency0: canonicalToken0.address,
    currency1: canonicalToken1.address,
    fee,
    tickSpacing,
    hooks,
  };
  const poolId = payload.poolId || computeV4PoolId(poolKey);
  const stateView = onChainManager.getContract({
    runner: provider,
    address: normalizeAddress(networkConfig.deployments.v4.stateView),
    abi: V4_STATE_VIEW_ABI,
  });
  let slot0;
  try {
    slot0 = await stateView.getSlot0(poolId);
  } catch (err) {
    throw new ValidationError(`No se pudo cargar el pool v4: ${err.message}`);
  }
  if (!slot0?.sqrtPriceX96 || BigInt(slot0.sqrtPriceX96) <= 0n) {
    throw new ValidationError('Solo se soporta crear posicion sobre pools v4 existentes');
  }

  const tickLower = priceToNearestTick(canonicalPlan.rangeLowerPrice, canonicalToken0.decimals, canonicalToken1.decimals, tickSpacing, 'down');
  const tickUpper = priceToNearestTick(canonicalPlan.rangeUpperPrice, canonicalToken0.decimals, canonicalToken1.decimals, tickSpacing, 'up');
  validateTickRange(tickLower, tickUpper);
  const liquidityDelta = estimateLiquidityForAmounts({
    amount0Raw: amount0Desired,
    amount1Raw: amount1Desired,
    tickCurrent: Number(slot0.tick),
    sqrtPriceX96: String(slot0.sqrtPriceX96),
    tickLower,
    tickUpper,
  });

  const positionManagerAddress = normalizeAddress(networkConfig.deployments.v4.positionManager);
  const requiresApproval = [];
  const txPlan = [];
  // El ETH nativo no se aprueba: no es un ERC-20, se paga con el `value` de la
  // tx. Intentar aprobar address(0) generaria una tx invalida.
  if (!isZeroAddress(canonicalToken0.address)) {
    await appendPermit2Approvals({
      provider,
      token: canonicalToken0,
      walletAddress: normalizedWallet,
      spender: positionManagerAddress,
      amount: applyMintSlippageCeiling(amount0Desired, mintSlippageBps),
      chainId: networkConfig.chainId,
      requiresApproval,
      txPlan,
      balanceRequirementRaw: amount0Desired,
    });
  }
  if (!isZeroAddress(canonicalToken1.address)) {
    await appendPermit2Approvals({
      provider,
      token: canonicalToken1,
      walletAddress: normalizedWallet,
      spender: positionManagerAddress,
      amount: applyMintSlippageCeiling(amount1Desired, mintSlippageBps),
      chainId: networkConfig.chainId,
      requiresApproval,
      txPlan,
      balanceRequirementRaw: amount1Desired,
    });
  }

  const dummyCtx = {
    networkConfig,
    normalizedWallet,
    positionManagerAddress,
    poolKey,
    poolId,
    tickSpacing,
  };
  const amount0Max = applyMintSlippageCeiling(amount0Desired, mintSlippageBps);
  const amount1Max = applyMintSlippageCeiling(amount1Desired, mintSlippageBps);
  const mint = buildV4MintActions({
    poolKey,
    tickLower,
    tickUpper,
    liquidity: liquidityDelta,
    amount0Max,
    amount1Max,
    owner: normalizedWallet,
  });

  const mintTx = buildV4ModifyTx(dummyCtx, {
    actionCodes: mint.actionCodes,
    params: mint.params,
    value: mint.value,
    label: 'Create position (v4)',
    kind: 'create_position_v4',
    meta: {
      v4Actions: mint.v4Actions,
      poolId,
      tickSpacing,
      hooks,
      createsNewPosition: true,
      nativeValue: mint.value ? mint.value.toString() : null,
    },
  });
  txPlan.push(mintTx);
  await assertV4MintAmountCeilings({
    provider,
    tx: mintTx,
    walletAddress: normalizedWallet,
    token0: canonicalToken0,
    token1: canonicalToken1,
    amount0Max,
    amount1Max,
  });

  return {
    action: 'create-position',
    network: networkConfig.id,
    version: 'v4',
    positionIdentifier: null,
    walletAddress: normalizedWallet,
    quoteSummary: {
      token0: canonicalToken0,
      token1: canonicalToken1,
      fee,
      poolId,
      tickSpacing,
      hooks,
      amount0Desired: ethers.formatUnits(amount0Desired, canonicalToken0.decimals),
      amount1Desired: ethers.formatUnits(amount1Desired, canonicalToken1.decimals),
      currentPrice: smartPoolCreatorService.orientPriceToSelectedOrder(
        uniswapService.tickToPrice(Number(slot0.tick), canonicalToken0.decimals, canonicalToken1.decimals),
        canonicalPlan.reversed
      ),
      rangeLowerPrice: Number(payload.rangeLowerPrice),
      rangeUpperPrice: Number(payload.rangeUpperPrice),
      v4ActionPlan: ['MINT_POSITION', 'CLOSE_CURRENCY', 'CLOSE_CURRENCY'],
    },
    requiresApproval,
    txPlan: txPlan.filter(Boolean),
    postActionPositionPreview: buildPostPreview({
      network: networkConfig.id,
      version: 'v4',
      tickLower,
      tickUpper,
      amount0Desired,
      amount1Desired,
      token0: canonicalToken0,
      token1: canonicalToken1,
      priceCurrent: uniswapService.tickToPrice(Number(slot0.tick), canonicalToken0.decimals, canonicalToken1.decimals),
    }),
    protectionImpact: buildProtectionImpact(null, 'new_position_pending'),
  };
}

async function prepareRebalanceV4(payload) {
  const ctx = await loadV4PositionContext(payload);
  const lowerPrice = Number(payload.rangeLowerPrice || uniswapService.tickToPrice(ctx.tickLower, ctx.token0.decimals, ctx.token1.decimals));
  const upperPrice = Number(payload.rangeUpperPrice || uniswapService.tickToPrice(ctx.tickUpper, ctx.token0.decimals, ctx.token1.decimals));
  const tickLower = priceToNearestTick(lowerPrice, ctx.token0.decimals, ctx.token1.decimals, ctx.tickSpacing, 'down');
  const tickUpper = priceToNearestTick(upperPrice, ctx.token0.decimals, ctx.token1.decimals, ctx.tickSpacing, 'up');
  const { amount0Available, amount1Available, resumed } = await resolveRedeployFunding(
    ctx,
    payload,
    'La posicion no tiene liquidez ni fees que rebalancear.'
  );
  const swap = await withQuotedRebalanceSwapV4(ctx, buildRebalanceSwap(ctx, {
    amount0Available,
    amount1Available,
    targetWeightToken0Pct: payload.targetWeightToken0Pct,
    slippageBps: payload.slippageBps,
  }), payload.slippageBps);

  // Un intento anterior que ya mino el retiro arranca directamente en el swap.
  const txPlan = resumed ? [] : [buildDecreaseAllTxV4(ctx, payload.slippageBps)];
  const requiresApproval = [];

  let finalAmount0 = amount0Available;
  let finalAmount1 = amount1Available;
  if (swap?.amountIn > 0n) {
    await appendMintApprovalIfErc20({
      provider: ctx.provider,
      token: swap.tokenIn,
      walletAddress: ctx.normalizedWallet,
      spender: ctx.universalRouterAddress,
      amount: swap.amountIn,
      chainId: ctx.networkConfig.chainId,
      requiresApproval,
      txPlan,
      // El swap gasta lo que acaba de devolver el decrease, no saldo previo.
      // Al retomar, ese capital ya esta en la wallet.
      pendingCreditRaw: resumed ? 0n : (swap.direction === 'token0_to_token1'
        ? amount0Available
        : amount1Available),
    });
    txPlan.push(buildV4RouterTx(ctx, {
      value: isZeroAddress(swap.tokenIn.address) ? swap.amountIn : 0n,
      actionCodes: [
        V4_ACTIONS.SWAP_EXACT_IN_SINGLE,
        V4_ACTIONS.SETTLE_ALL,
        V4_ACTIONS.TAKE_ALL,
      ],
      params: [
        encodeV4SwapExactInSingleParams({
          poolKey: ctx.poolKey,
          zeroForOne: swap.direction === 'token0_to_token1',
          amountIn: swap.amountIn,
          amountOutMinimum: swap.amountOutMinimum,
        }),
        encodeV4SettleAllParams(swap.tokenIn.address, MAX_UINT256),
        encodeV4TakeAllParams(swap.tokenOut.address, swap.amountOutMinimum),
      ],
      label: `Swap ${swap.tokenIn.symbol} -> ${swap.tokenOut.symbol} (v4)`,
      kind: 'swap_v4',
      meta: {
        v4Actions: ['SWAP_EXACT_IN_SINGLE', 'SETTLE_ALL', 'TAKE_ALL'],
        routerAddress: ctx.universalRouterAddress,
        poolId: ctx.poolId,
      },
    }));
    finalAmount0 = swap.postAmount0;
    finalAmount1 = swap.postAmount1;
  }

  // `finalAmount{0,1}` es el saldo proyectado tras decrease + swap: el mint
  // gasta exactamente lo que el propio plan deja en la wallet.
  await appendMintApprovalIfErc20({
    provider: ctx.provider,
    token: ctx.token0,
    walletAddress: ctx.normalizedWallet,
    spender: ctx.positionManagerAddress,
    amount: finalAmount0,
    chainId: ctx.networkConfig.chainId,
    requiresApproval,
    txPlan,
    pendingCreditRaw: resumed ? resumedSwapCredit(ctx.token0, swap) : finalAmount0,
  });
  await appendMintApprovalIfErc20({
    provider: ctx.provider,
    token: ctx.token1,
    walletAddress: ctx.normalizedWallet,
    spender: ctx.positionManagerAddress,
    amount: finalAmount1,
    chainId: ctx.networkConfig.chainId,
    requiresApproval,
    txPlan,
    pendingCreditRaw: resumed ? resumedSwapCredit(ctx.token1, swap) : finalAmount1,
  });

  const liquidityDelta = estimateLiquidityForAmounts({
    amount0Raw: finalAmount0,
    amount1Raw: finalAmount1,
    tickCurrent: ctx.currentTick,
    sqrtPriceX96: ctx.sqrtPriceX96,
    tickLower,
    tickUpper,
  });
  const redeploy = buildV4MintActions({
    poolKey: ctx.poolKey,
    tickLower,
    tickUpper,
    liquidity: liquidityDelta,
    amount0Max: finalAmount0,
    amount1Max: finalAmount1,
    owner: ctx.normalizedWallet,
  });
  txPlan.push(buildV4ModifyTx(ctx, {
    actionCodes: redeploy.actionCodes,
    params: redeploy.params,
    value: redeploy.value,
    label: 'Mint rebalanced v4 position',
    kind: 'mint_position_v4',
    meta: {
      v4Actions: redeploy.v4Actions,
      poolId: ctx.poolId,
      tickSpacing: ctx.tickSpacing,
      hooks: ctx.poolKey.hooks,
      createsNewPosition: true,
    },
  }));

  return {
    action: 'rebalance',
    network: ctx.networkConfig.id,
    version: 'v4',
    positionIdentifier: ctx.tokenId,
    walletAddress: ctx.normalizedWallet,
    quoteSummary: {
      token0: ctx.token0,
      token1: ctx.token1,
      targetWeightToken0Pct: Number(payload.targetWeightToken0Pct),
      swap: swap ? {
        direction: swap.direction,
        amountIn: ethers.formatUnits(swap.amountIn, swap.tokenIn.decimals),
        tokenIn: swap.tokenIn.symbol,
        tokenOut: swap.tokenOut.symbol,
        minAmountOut: ethers.formatUnits(swap.amountOutMinimum, swap.tokenOut.decimals),
      } : null,
      newRange: {
        tickLower,
        tickUpper,
        rangeLowerPrice: lowerPrice,
        rangeUpperPrice: upperPrice,
      },
      poolId: ctx.poolId,
      tickSpacing: ctx.tickSpacing,
      hooks: ctx.poolKey.hooks,
      // El redespliegue agrega SWEEP cuando el pool tiene un lado nativo: el
      // resumen tiene que reflejar lo que realmente se firma.
      v4ActionPlan: [
        ...(resumed ? [] : ['DECREASE_LIQUIDITY', 'CLOSE_CURRENCY', 'CLOSE_CURRENCY']),
        ...(swap ? ['SWAP_EXACT_IN_SINGLE', 'SETTLE_ALL', 'TAKE_ALL'] : []),
        ...redeploy.v4Actions,
      ],
      resumed,
      redeployFunding: { amount0Raw: amount0Available.toString(), amount1Raw: amount1Available.toString() },
      postSwapFunding: { amount0Raw: finalAmount0.toString(), amount1Raw: finalAmount1.toString() },
    },
    requiresApproval,
    txPlan: txPlan.filter(Boolean),
    postActionPositionPreview: buildPostPreview({
      network: ctx.networkConfig.id,
      version: 'v4',
      tickLower,
      tickUpper,
      amount0Desired: finalAmount0,
      amount1Desired: finalAmount1,
      token0: ctx.token0,
      token1: ctx.token1,
      priceCurrent: ctx.priceCurrent,
    }),
    protectionImpact: buildProtectionImpact(ctx.tokenId, 'new_position_pending'),
  };
}

async function prepareCloseKeepAssetsV4(payload) {
  const ctx = await loadV4PositionContext(payload);
  const amount0Expected = toBigIntAmount(ctx.currentAmounts.amount0 || 0, ctx.token0.decimals, 'amount0Current') + BigInt(ctx.unclaimedFeesRaw.fees0 || 0n);
  const amount1Expected = toBigIntAmount(ctx.currentAmounts.amount1 || 0, ctx.token1.decimals, 'amount1Current') + BigInt(ctx.unclaimedFeesRaw.fees1 || 0n);

  if (ctx.positionLiquidity <= 0n && amount0Expected <= 0n && amount1Expected <= 0n) {
    throw new ValidationError('La posicion no tiene liquidez ni fondos pendientes por retirar');
  }

  return {
    action: 'close-keep-assets',
    network: ctx.networkConfig.id,
    version: 'v4',
    positionIdentifier: ctx.tokenId,
    walletAddress: ctx.normalizedWallet,
    quoteSummary: {
      closeMode: 'keep_assets',
      token0: ctx.token0,
      token1: ctx.token1,
      expectedReceipts: {
        amount0: ethers.formatUnits(amount0Expected, ctx.token0.decimals),
        amount1: ethers.formatUnits(amount1Expected, ctx.token1.decimals),
      },
      receivesDirectlyInWallet: true,
      v4ActionPlan: ['DECREASE_LIQUIDITY', 'CLOSE_CURRENCY', 'CLOSE_CURRENCY'],
    },
    requiresApproval: [],
    txPlan: [
      buildV4ModifyTx(ctx, {
        actionCodes: [
          V4_ACTIONS.DECREASE_LIQUIDITY,
          V4_ACTIONS.CLOSE_CURRENCY,
          V4_ACTIONS.CLOSE_CURRENCY,
        ],
        params: [
          encodeV4ModifyLiquidityParams({
            tokenId: ctx.tokenId,
            liquidity: ctx.positionLiquidity,
            ...v4DecreaseLimits(ctx, ctx.positionLiquidity, payload.slippageBps),
          }),
          encodeV4CloseCurrencyParams(ctx.poolKey.currency0),
          encodeV4CloseCurrencyParams(ctx.poolKey.currency1),
        ],
        label: 'Close LP and keep assets (v4)',
        kind: 'close_keep_assets_v4',
        meta: {
          v4Actions: ['DECREASE_LIQUIDITY', 'CLOSE_CURRENCY', 'CLOSE_CURRENCY'],
          poolId: ctx.poolId,
          tickSpacing: ctx.tickSpacing,
          hooks: ctx.poolKey.hooks,
        },
      }),
    ],
    postActionPositionPreview: buildClosedPositionPreview(ctx.networkConfig.id, 'v4', ctx.token0, ctx.token1, {
      expectedWalletReceipts: {
        amount0: ethers.formatUnits(amount0Expected, ctx.token0.decimals),
        amount1: ethers.formatUnits(amount1Expected, ctx.token1.decimals),
      },
    }),
    protectionImpact: {
      ...buildProtectionImpact(ctx.tokenId),
      willDeactivateProtection: true,
    },
  };
}

async function prepareCloseToUsdcV4(payload) {
  const ctx = await loadV4PositionContext(payload);
  const usdc = resolveCloseTargetStable(ctx, ctx.networkConfig.id);
  const wrappedNative = getWrappedNativeTokenForNetwork(ctx.networkConfig.id);
  const reserveRaw = getGasReserveRaw(ctx.networkConfig.id);
  const nativeBalanceRaw = await ctx.provider.getBalance(ctx.normalizedWallet).catch(() => 0n);
  const amount0Expected = toBigIntAmount(ctx.currentAmounts.amount0 || 0, ctx.token0.decimals, 'amount0Current') + BigInt(ctx.unclaimedFeesRaw.fees0 || 0n);
  const amount1Expected = toBigIntAmount(ctx.currentAmounts.amount1 || 0, ctx.token1.decimals, 'amount1Current') + BigInt(ctx.unclaimedFeesRaw.fees1 || 0n);

  if (ctx.positionLiquidity <= 0n && amount0Expected <= 0n && amount1Expected <= 0n) {
    throw new ValidationError('La posicion no tiene liquidez ni fondos pendientes por retirar');
  }

  const txPlan = [
    buildV4ModifyTx(ctx, {
      actionCodes: [
        V4_ACTIONS.DECREASE_LIQUIDITY,
        V4_ACTIONS.CLOSE_CURRENCY,
        V4_ACTIONS.CLOSE_CURRENCY,
      ],
      params: [
        encodeV4ModifyLiquidityParams({
          tokenId: ctx.tokenId,
          liquidity: ctx.positionLiquidity,
          ...v4DecreaseLimits(ctx, ctx.positionLiquidity, payload.slippageBps),
        }),
        encodeV4CloseCurrencyParams(ctx.poolKey.currency0),
        encodeV4CloseCurrencyParams(ctx.poolKey.currency1),
      ],
      label: 'Withdraw current v4 position',
      kind: 'close_to_usdc_v4_withdraw',
      meta: {
        v4Actions: ['DECREASE_LIQUIDITY', 'CLOSE_CURRENCY', 'CLOSE_CURRENCY'],
        poolId: ctx.poolId,
        tickSpacing: ctx.tickSpacing,
        hooks: ctx.poolKey.hooks,
      },
    }),
  ];
  const requiresApproval = [];
  const warnings = [];
  const expectedReceipts = [];
  const swapPlan = [];
  let expectedUsdcRaw = 0n;

  let token0SwapAmount = amount0Expected;
  let token1SwapAmount = amount1Expected;
  const reserveDeficitRaw = nativeBalanceRaw >= reserveRaw ? 0n : reserveRaw - nativeBalanceRaw;
  let unwrapAmountRaw = 0n;
  let unwrapToken = null;

  if (reserveDeficitRaw > 0n) {
    if (wrappedNative && ctx.token0.address.toLowerCase() === wrappedNative.address.toLowerCase() && token0SwapAmount > 0n) {
      unwrapAmountRaw = reserveDeficitRaw > token0SwapAmount ? token0SwapAmount : reserveDeficitRaw;
      token0SwapAmount -= unwrapAmountRaw;
      unwrapToken = ctx.token0;
    } else if (wrappedNative && ctx.token1.address.toLowerCase() === wrappedNative.address.toLowerCase() && token1SwapAmount > 0n) {
      unwrapAmountRaw = reserveDeficitRaw > token1SwapAmount ? token1SwapAmount : reserveDeficitRaw;
      token1SwapAmount -= unwrapAmountRaw;
      unwrapToken = ctx.token1;
    }

    if (unwrapAmountRaw > 0n && unwrapToken) {
      txPlan.push(buildUnwrapNativeTx(unwrapToken, unwrapAmountRaw, ctx.networkConfig.chainId));
    }

    const remainingDeficit = reserveDeficitRaw > unwrapAmountRaw ? reserveDeficitRaw - unwrapAmountRaw : 0n;
    if (remainingDeficit > 0n) {
      throw new ValidationError(`No hay ${ctx.networkConfig.nativeSymbol} suficiente para conservar la reserva de gas requerida.`);
    }
  }

  const assetsToConvert = [
    { token: ctx.token0, estimatedAmount: token0SwapAmount },
    { token: ctx.token1, estimatedAmount: token1SwapAmount },
  ];

  for (const entry of assetsToConvert) {
    if (entry.estimatedAmount <= 0n) continue;
    if (entry.token.address.toLowerCase() === usdc.address.toLowerCase()) {
      expectedUsdcRaw += entry.estimatedAmount;
      expectedReceipts.push({
        symbol: entry.token.symbol,
        amount: ethers.formatUnits(entry.estimatedAmount, entry.token.decimals),
        conversion: 'direct_usdc',
      });
      continue;
    }

    const amountIn = applyCloseBuffer(entry.estimatedAmount);
    // El router v3 opera con WETH, mientras que la posición v4 puede
    // devolver ETH nativo. Envolver sólo el monto que se va a cambiar deja
    // el remanente de ETH en la wallet para gas y redondeos.
    const swapTokenIn = isZeroAddress(entry.token.address) ? wrappedNative : entry.token;
    if (!swapTokenIn) {
      throw new ValidationError(`No hay token envuelto configurado para convertir ${entry.token.symbol}.`);
    }
    if (swapTokenIn !== entry.token) {
      txPlan.push(buildWrapNativeTx(swapTokenIn, amountIn, ctx.networkConfig.chainId));
    }
    const swap = await appendV3SwapToToken({
      provider: ctx.provider,
      networkConfig: ctx.networkConfig,
      normalizedWallet: ctx.normalizedWallet,
      tokenIn: swapTokenIn,
      tokenOut: usdc,
      amountIn,
      slippageBps: payload.slippageBps ?? DEFAULT_SLIPPAGE_BPS,
      txPlan,
      requiresApproval,
    });
    expectedUsdcRaw += swap.amountOutMinimum;
    swapPlan.push({
      tokenIn: entry.token.symbol,
      tokenOut: usdc.symbol,
      amountIn: ethers.formatUnits(amountIn, entry.token.decimals),
      minAmountOut: ethers.formatUnits(swap.amountOutMinimum, usdc.decimals),
      routePoolAddress: swap.routePoolAddress,
    });
    expectedReceipts.push({
      symbol: entry.token.symbol,
      amount: ethers.formatUnits(entry.estimatedAmount, entry.token.decimals),
      conversion: 'swap_to_usdc',
    });
    if (amountIn < entry.estimatedAmount) {
      warnings.push(`Se deja un pequeno remanente de ${entry.token.symbol} para evitar fallos por estimacion.`);
    }
  }

  return {
    action: 'close-to-usdc',
    network: ctx.networkConfig.id,
    version: 'v4',
    positionIdentifier: ctx.tokenId,
    walletAddress: ctx.normalizedWallet,
    quoteSummary: {
      closeMode: 'to_usdc',
      targetStableSymbol: usdc.symbol,
      token0: ctx.token0,
      token1: ctx.token1,
      expectedReceipts,
      expectedUsdcOut: ethers.formatUnits(expectedUsdcRaw, usdc.decimals),
      gasReserve: {
        symbol: ctx.networkConfig.nativeSymbol,
        reservedAmount: ethers.formatUnits(reserveRaw, 18),
        nativeBalance: ethers.formatUnits(nativeBalanceRaw, 18),
      },
      unwrapNative: unwrapAmountRaw > 0n ? {
        tokenSymbol: unwrapToken?.symbol || wrappedNative?.symbol || 'WRAPPED_NATIVE',
        amount: ethers.formatUnits(unwrapAmountRaw, unwrapToken?.decimals || 18),
      } : null,
      swapPlan,
      txCount: txPlan.filter(Boolean).length,
      v4ActionPlan: ['DECREASE_LIQUIDITY', 'CLOSE_CURRENCY', 'CLOSE_CURRENCY'],
    },
    requiresApproval,
    txPlan: txPlan.filter(Boolean),
    warnings,
    postActionPositionPreview: buildClosedPositionPreview(ctx.networkConfig.id, 'v4', ctx.token0, ctx.token1, {
      targetStableSymbol: usdc.symbol,
      expectedUsdcOut: ethers.formatUnits(expectedUsdcRaw, usdc.decimals),
      reservedNative: ethers.formatUnits(reserveRaw, 18),
    }),
    protectionImpact: {
      ...buildProtectionImpact(ctx.tokenId),
      willDeactivateProtection: true,
    },
  };
}

module.exports = {
  // Exportados para probar la traduccion del custom error que MetaMask muestra
  // como "execution reverted for an unknown reason".
  assertV4MintAmountCeilings,
  decodeMaximumAmountExceeded,
  // Exportado para test: sin margen, el mint v4 revierte con
  // MaximumAmountExceeded ante cualquier redondeo hacia arriba.
  applyMintSlippageCeiling,
  // Exportado para test: reinvertir las fees exactas revertia con
  // MaximumAmountExceeded por redondeo o un tick de movimiento.
  applyReinvestLiquidityHaircut,
  // Exportado para test: aportar el saldo entero de un token hacia que el
  // techo no cupiera y el mint reventaba con TRANSFER_FROM_FAILED.
  fitDesiredAmountsToBalance,
  // Exportado para test: el lado nativo se paga con el `value` del mint y se
  // barre con SWEEP, y las dos ramas de create-position deben coincidir.
  buildV4MintActions,
  prepareIncreaseLiquidityV4,
  prepareDecreaseLiquidityV4,
  prepareReinvestFeesV4,
  prepareModifyRangeV4,
  prepareCreatePositionV4,
  prepareRebalanceV4,
  prepareCloseKeepAssetsV4,
  prepareCloseToUsdcV4,
};

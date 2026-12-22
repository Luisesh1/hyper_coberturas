const { ethers } = require('ethers');
const logger = require('./logger.service');
const marketDataService = require('./market-data.service');
const marketService = require('./market.service');
const { atr } = require('./indicator-library');
const { normalizeSymbol, isStableSymbol } = require('./delta-neutral-math.service');
const { AppError, ValidationError } = require('../errors/app-error');
const uniswapService = require('./uniswap.service');
const onChainManager = require('./onchain-manager.service');
const { MULTICALL3_ADDRESS } = onChainManager;
const {
  computeV4PoolId,
  hasHooks,
  normalizeHooksAddress,
  ZERO_HOOKS_ADDRESS,
} = require('./uniswap-v4-helpers.service');
const { isLiquidityDeltaReturning } = require('./uniswap/v4-hook-safety');
const { discoverRobinhoodDynamicPools } = require('./uniswap/robinhood-dynamic-pools');
const { getSqrtPriceX96AtTick } = require('./uniswap/v4-tick-math');
const { priceToNearestTick } = require('./uniswap/position-math');
const { recommendEthUsdcHalfWidthPct } = require('./lp-orchestrator/range-recommender');

const { SUPPORTED_NETWORKS } = require('./uniswap/networks');
const {
  ERC20_ABI,
  V3_FACTORY_ABI,
  V3_POOL_ABI,
  V3_QUOTER_V2_ABI,
  V4_STATE_VIEW_ABI,
} = require('./uniswap/abis');
const { assertNativeCoversGas, resolveGasReserveRaw } = require('./uniswap/gas-reserve');

const DEFAULT_FEE_TIERS = [100, 500, 3000, 10000];
const DEFAULT_MAX_SLIPPAGE_BPS = 50;
const DEFAULT_POOL_VALUE_BUFFER = 1.05;
// Mínimo USD por swap. Por debajo de este umbral los costos de gas + slippage
// superan el valor del swap, así que es preferible aceptar ese sub-déficit y
// dejar el dust en la wallet en vez de generar una tx extra (approve + swap).
const MIN_SWAP_USD = 1.5;
// ETH nativo como currency de un pool v4 (address(0)).
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

function isZeroAddress(address) {
  return String(address || '').toLowerCase() === ZERO_ADDRESS;
}

const DEFAULT_V4_TICK_SPACING_BY_FEE = {
  100: 1,
  500: 10,
  3000: 60,
  10000: 200,
};
const KNOWN_TOKENS = {
  ethereum: [
    { symbol: 'WETH', address: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2', decimals: 18, isWrappedNative: true },
    { symbol: 'USDC', address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', decimals: 6 },
    { symbol: 'USDT', address: '0xdAC17F958D2ee523a2206206994597C13D831ec7', decimals: 6 },
    { symbol: 'WBTC', address: '0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599', decimals: 8 },
    { symbol: 'DAI', address: '0x6B175474E89094C44Da98b954EedeAC495271d0F', decimals: 18 },
  ],
  arbitrum: [
    { symbol: 'WETH', address: '0x82aF49447D8a07e3bd95BD0d56f35241523fBab1', decimals: 18, isWrappedNative: true },
    { symbol: 'USDC', address: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831', decimals: 6 },
    { symbol: 'USDT', address: '0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9', decimals: 6 },
    { symbol: 'ARB', address: '0x912CE59144191C1204E64559FE8253a0e49E6548', decimals: 18 },
    { symbol: 'WBTC', address: '0x2f2a2543B76A4166549F7aaB2e75Bef0aefC5B0f', decimals: 8 },
  ],
  robinhood: [
    { symbol: 'WETH', address: '0x0bd7d308f8e1639fab988df18a8011f41eacad73', decimals: 18, isWrappedNative: true },
    { symbol: 'USDG', address: '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168', decimals: 6 },
  ],
  // Testnet: solo el par que se usa para validar los flujos v3/v4.
  'base-sepolia': [
    { symbol: 'WETH', address: '0x4200000000000000000000000000000000000006', decimals: 18, isWrappedNative: true },
    { symbol: 'USDC', address: '0x036CbD53842c5426634e7929541eC2318f3dCF7e', decimals: 6 },
  ],
  base: [
    { symbol: 'WETH', address: '0x4200000000000000000000000000000000000006', decimals: 18, isWrappedNative: true },
    { symbol: 'USDC', address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', decimals: 6 },
    { symbol: 'USDbC', address: '0xd9aAEc86B65D86f6A7B5B1b0c42FFA531710b6CA', decimals: 6 },
    { symbol: 'WBTC', address: '0x0555E30da8f98308EdB960aa94C0Db47230d2B9c', decimals: 8 },
    { symbol: 'DAI', address: '0x50c5725949A6F0c72E6C4a641F24049A917DB0Cb', decimals: 18 },
  ],
  optimism: [
    { symbol: 'WETH', address: '0x4200000000000000000000000000000000000006', decimals: 18, isWrappedNative: true },
    { symbol: 'USDC', address: '0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85', decimals: 6 },
    { symbol: 'USDT', address: '0x94b008aA00579c1307B0EF2c499aD98a8ce58e58', decimals: 6 },
    { symbol: 'WBTC', address: '0x68f180fcCe6836688e9084f035309E29Bf0A2095', decimals: 8 },
    { symbol: 'DAI', address: '0xDA10009cBd5D07dd0CeCc66161FC93D7c9000da1', decimals: 18 },
  ],
  polygon: [
    { symbol: 'WPOL', address: '0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270', decimals: 18, isWrappedNative: true },
    { symbol: 'USDC', address: '0x3c499c542cef5e3811e1192ce70d8cc03d5c3359', decimals: 6 },
    { symbol: 'USDT', address: '0xc2132D05D31c914a87C6611C10748AEb04B58e8F', decimals: 6 },
    { symbol: 'WETH', address: '0x7ceB23fD6bC0adD59E62ac25578270cFf1b9f619', decimals: 18 },
    { symbol: 'WBTC', address: '0x1BFD67037B42Cf73acF2047067bd4F2C47D9BfD6', decimals: 8 },
  ],
};

const ATR_MULTIPLIERS = {
  conservative: { multiplier: 5, label: 'Conservador (±5× ATR)' },
  balanced: { multiplier: 3, label: 'Balanceado (±3× ATR)' },
  aggressive: { multiplier: 1.5, label: 'Agresivo (±1.5× ATR)' },
};

const FALLBACK_MULTIPLIERS = {
  conservative: { multiplier: 0.05, label: 'Conservador (±5%)' },
  balanced: { multiplier: 0.03, label: 'Balanceado (±3%)' },
  aggressive: { multiplier: 0.015, label: 'Agresivo (±1.5%)' },
};

/**
 * Catalogo de tokens seleccionables para una red.
 *
 * Con `version: 'v4'` el envuelto nativo se sustituye por el nativo: en v4 el
 * ETH es una currency de primera clase (address(0)) y el pool canonico es el
 * nativo, asi que ofrecer WETH parte la liquidez y obliga a un wrap que el
 * pool no necesita. En v3 no existe esa opcion y el catalogo va tal cual.
 *
 * Solo afecta a lo que se OFRECE en el selector: el resto del servicio sigue
 * llamando sin `version` porque el fondeo si necesita conocer el WETH (envuelve
 * y desenvuelve para pagar el lado nativo).
 */
function getKnownTokens(network, { version } = {}) {
  const normalized = String(network || '').toLowerCase();
  const tokens = KNOWN_TOKENS[normalized] || KNOWN_TOKENS.ethereum;
  if (String(version || '').toLowerCase() !== 'v4') return tokens;

  const nativeSymbol = SUPPORTED_NETWORKS[normalized]?.nativeSymbol || 'ETH';
  return tokens.map((token) => (token.isWrappedNative
    ? { symbol: nativeSymbol, address: ethers.ZeroAddress, decimals: 18, isNative: true }
    : token));
}

function getNetworkConfig(network) {
  const networkConfig = SUPPORTED_NETWORKS[String(network || '').toLowerCase()];
  if (!networkConfig) {
    throw new ValidationError(`network no soportada: ${network}`);
  }
  return networkConfig;
}

function getProvider(networkConfig) {
  return onChainManager.getProvider(networkConfig, { scope: 'smart-pool-creator' });
}

function normalizeTokenList(tokens = []) {
  const seen = new Map();
  for (const token of tokens) {
    if (!token?.address) continue;
    const key = String(token.address).toLowerCase();
    if (seen.has(key)) continue;
    seen.set(key, {
      ...token,
      address: ethers.getAddress(token.address),
      decimals: Number(token.decimals ?? 18),
      symbol: String(token.symbol || 'UNKNOWN').toUpperCase(),
    });
  }
  return [...seen.values()];
}

function sortTokensByAddress(tokenA, tokenB) {
  const addressA = ethers.getAddress(tokenA.address);
  const addressB = ethers.getAddress(tokenB.address);
  if (addressA.toLowerCase() <= addressB.toLowerCase()) {
    return {
      token0: { ...tokenA, address: addressA },
      token1: { ...tokenB, address: addressB },
      reversed: false,
    };
  }
  return {
    token0: { ...tokenB, address: addressB },
    token1: { ...tokenA, address: addressA },
    reversed: true,
  };
}

function orientPriceToSelectedOrder(priceInCanonicalOrder, reversed) {
  const numeric = Number(priceInCanonicalOrder);
  if (!Number.isFinite(numeric) || numeric <= 0) return 0;
  return reversed ? (1 / numeric) : numeric;
}

function orientRangeToCanonicalOrder(rangeLowerPrice, rangeUpperPrice, reversed) {
  const lower = Number(rangeLowerPrice);
  const upper = Number(rangeUpperPrice);
  if (!reversed) {
    return {
      rangeLowerPrice: lower,
      rangeUpperPrice: upper,
    };
  }
  return {
    rangeLowerPrice: 1 / upper,
    rangeUpperPrice: 1 / lower,
  };
}

function resolveVolatileAsset(token0Symbol, token1Symbol) {
  const norm0 = normalizeSymbol(token0Symbol);
  const norm1 = normalizeSymbol(token1Symbol);
  const is0Stable = isStableSymbol(norm0);
  const is1Stable = isStableSymbol(norm1);

  if (is0Stable && !is1Stable) return norm1;
  if (!is0Stable && is1Stable) return norm0;
  if (!is0Stable && !is1Stable) return norm1;
  throw new ValidationError('Both tokens are stables, cannot determine volatile asset');
}

// La recomendación especial debe viajar en la misma respuesta que el precio y
// el ATR que la originan. No se infiere en el cliente: así se conserva la
// fórmula versionada y el fallback de servidor para todos los wizard.
// USDG es el stable de Robinhood Chain: ETH/USDG es el mismo par económico.
const ETH_RANGE_RECOMMENDATION_QUOTES = ['USDC', 'USDG'];
function buildEthUsdcRangeRecommendation({ token0Symbol, token1Symbol, atr14, currentPrice } = {}) {
  const symbols = [token0Symbol, token1Symbol].map((symbol) => normalizeSymbol(symbol));
  const isEthStable = symbols.some((symbol) => ETH_RANGE_RECOMMENDATION_QUOTES.includes(symbol))
    && symbols.some((symbol) => symbol === 'ETH' || symbol === 'WETH');
  if (!isEthStable) return null;
  return recommendEthUsdcHalfWidthPct({ atr14h: atr14, price: currentPrice });
}

async function fetchAtr14(volatileAsset) {
  try {
    const candles = await marketDataService.getCandles(volatileAsset, '1h', { limit: 100 });
    if (!Array.isArray(candles) || candles.length < 14) {
      logger.warn('smart_pool_creator_insufficient_candles', {
        asset: volatileAsset,
        count: candles?.length || 0,
      });
      return null;
    }

    const atrSeries = atr(candles, { period: 14 });
    const lastAtr = atrSeries[atrSeries.length - 1];

    if (!Number.isFinite(lastAtr) || lastAtr <= 0) {
      logger.warn('smart_pool_creator_invalid_atr', {
        asset: volatileAsset,
        lastAtr,
      });
      return null;
    }

    return Number(lastAtr);
  } catch (err) {
    logger.warn('smart_pool_creator_atr_fetch_failed', {
      asset: volatileAsset,
      error: err.message,
    });
    return null;
  }
}

function computeRangeSuggestions(currentPrice, atr14, hasAtr) {
  const suggestions = [];
  const multipliers = hasAtr ? ATR_MULTIPLIERS : FALLBACK_MULTIPLIERS;

  Object.entries(multipliers).forEach(([preset, { multiplier, label }]) => {
    const offset = hasAtr ? atr14 * multiplier : currentPrice * multiplier;
    const lowerPrice = Math.max(currentPrice - offset, 0.0001);
    const upperPrice = currentPrice + offset;
    const widthPct = ((upperPrice - lowerPrice) / currentPrice) * 100;

    suggestions.push({
      preset,
      label,
      rangeLowerPrice: Number(lowerPrice.toFixed(2)),
      rangeUpperPrice: Number(upperPrice.toFixed(2)),
      widthPct: Number(widthPct.toFixed(1)),
    });
  });

  return suggestions;
}

function computeToken0Pct(currentPrice, lowerPrice, upperPrice) {
  if (currentPrice <= lowerPrice) return 100;
  if (currentPrice >= upperPrice) return 0;

  const sqrtP = Math.sqrt(currentPrice);
  const sqrtL = Math.sqrt(lowerPrice);
  const sqrtU = Math.sqrt(upperPrice);

  const a0Virtual = (sqrtU - sqrtP) / (sqrtP * sqrtU);
  const a1Virtual = sqrtP - sqrtL;
  const a0Usd = a0Virtual * currentPrice;
  const a1Usd = a1Virtual;

  if (a0Usd + a1Usd <= 0) return 50;
  return Math.max(0, Math.min(100, Number(((a0Usd / (a0Usd + a1Usd)) * 100).toFixed(1))));
}

function floorToDecimals(value, decimals, maxPrecision = 8) {
  const numeric = Number(value || 0);
  if (!Number.isFinite(numeric) || numeric <= 0) return '0';
  return numeric.toFixed(Math.min(Number(decimals || 18), maxPrecision));
}

function toRawAmount(value, decimals) {
  const normalized = floorToDecimals(value, decimals, 12);
  return ethers.parseUnits(normalized, decimals);
}

function rawToAmount(raw, decimals) {
  return Number(ethers.formatUnits(BigInt(raw || 0n), decimals));
}

function pickTargetTokenByUsdDeficit({
  remaining0Raw,
  remaining1Raw,
  token0,
  token1,
  token0UsdPrice,
  token1UsdPrice,
}) {
  const remaining0Usd = rawToAmount(remaining0Raw, token0.decimals) * Number(token0UsdPrice || 0);
  const remaining1Usd = rawToAmount(remaining1Raw, token1.decimals) * Number(token1UsdPrice || 0);

  if (remaining0Usd > remaining1Usd) return token0;
  if (remaining1Usd > remaining0Usd) return token1;
  return BigInt(remaining0Raw || 0n) >= BigInt(remaining1Raw || 0n) ? token0 : token1;
}

function buildNativeAsset(networkConfig, balanceRaw) {
  return {
    id: 'native',
    address: 'native',
    symbol: networkConfig.nativeSymbol,
    decimals: 18,
    balanceRaw: balanceRaw.toString(),
    balance: ethers.formatUnits(balanceRaw, 18),
    isNative: true,
    canUseForFunding: true,
  };
}

async function getTokenBalance(provider, tokenAddress, walletAddress) {
  const contract = onChainManager.getContract({ runner: provider, address: tokenAddress, abi: ERC20_ABI });
  return contract.balanceOf(walletAddress).catch(() => 0n);
}

async function getTokenInfoFromChain(provider, tokenAddress, { nativeSymbol = 'ETH' } = {}) {
  // En v4 el ETH nativo es una currency valida (address(0)). No es un
  // contrato: llamarle symbol()/decimals() devolveria 'UNKNOWN' y romperia la
  // valuacion en USD, que se resuelve por simbolo.
  if (isZeroAddress(tokenAddress)) {
    return {
      address: ZERO_ADDRESS,
      symbol: nativeSymbol,
      decimals: 18,
      isNative: true,
    };
  }
  const contract = onChainManager.getContract({ runner: provider, address: tokenAddress, abi: ERC20_ABI });
  const [symbol, decimals] = await Promise.all([
    contract.symbol().catch(() => 'UNKNOWN'),
    contract.decimals().catch(() => 18),
  ]);
  return {
    address: ethers.getAddress(tokenAddress),
    symbol: String(symbol).toUpperCase(),
    decimals: Number(decimals),
  };
}

function getWrappedNativeToken(network) {
  return getKnownTokens(network).find((token) => token.isWrappedNative) || null;
}

function getCanonicalUsdcToken(network) {
  return getKnownTokens(network).find((token) => token.symbol === 'USDC')
    || (network === 'robinhood' ? getKnownTokens(network).find((token) => token.symbol === 'USDG') : null);
}

function getUsdPriceForSymbol(symbol, allPrices = {}) {
  const normalized = normalizeSymbol(symbol);
  if (!normalized) return null;
  if (isStableSymbol(normalized)) return 1;
  const price = allPrices[normalized];
  const numeric = Number(price);
  return Number.isFinite(numeric) && numeric > 0 ? numeric : null;
}

function computeTargetUsdPrices({
  token0,
  token1,
  currentPrice,
  allPrices,
}) {
  let token0UsdPrice = getUsdPriceForSymbol(token0.symbol, allPrices);
  let token1UsdPrice = getUsdPriceForSymbol(token1.symbol, allPrices);

  if (!token0UsdPrice && token1UsdPrice) {
    token0UsdPrice = token1UsdPrice * Number(currentPrice);
  }
  if (!token1UsdPrice && token0UsdPrice) {
    token1UsdPrice = token0UsdPrice / Number(currentPrice);
  }

  if (!Number.isFinite(token0UsdPrice) || token0UsdPrice <= 0 || !Number.isFinite(token1UsdPrice) || token1UsdPrice <= 0) {
    throw new ValidationError('No se pudo valorar el par seleccionado en USD para crear la posicion');
  }

  return { token0UsdPrice, token1UsdPrice };
}

function resolveInitialPairPrice(token0, token1, allPrices) {
  const token0UsdPrice = getUsdPriceForSymbol(token0.symbol, allPrices);
  const token1UsdPrice = getUsdPriceForSymbol(token1.symbol, allPrices);
  if (!Number.isFinite(token0UsdPrice) || token0UsdPrice <= 0 || !Number.isFinite(token1UsdPrice) || token1UsdPrice <= 0) {
    throw new ValidationError('No se pudo obtener un precio USD confiable para inicializar la nueva pool V4');
  }
  return token0UsdPrice / token1UsdPrice;
}

function computeAmountsFromWeight(token0PctWeight, totalUsd, token0UsdPrice, token1UsdPrice, token0Decimals, token1Decimals) {
  const amount0Usd = totalUsd * (token0PctWeight / 100);
  const amount1Usd = totalUsd * ((100 - token0PctWeight) / 100);
  const amount0 = amount0Usd > 0 ? amount0Usd / token0UsdPrice : 0;
  const amount1 = amount1Usd > 0 ? amount1Usd / token1UsdPrice : 0;

  const amount0Raw = toRawAmount(amount0, token0Decimals);
  const amount1Raw = toRawAmount(amount1, token1Decimals);

  return {
    amount0Desired: ethers.formatUnits(amount0Raw, token0Decimals),
    amount1Desired: ethers.formatUnits(amount1Raw, token1Decimals),
    amount0DesiredRaw: amount0Raw.toString(),
    amount1DesiredRaw: amount1Raw.toString(),
  };
}

function buildFundingDomainError(code, message, details = {}) {
  return new AppError(message, {
    status: 400,
    code,
    details,
  });
}

function logFundingFailure(code, payload = {}) {
  logger.warn('smart_pool_creator_funding_plan_rejected', {
    code,
    ...payload,
  });
}

/**
 * Valor en USD de lo que el usuario dejó seleccionado para fondear, que puede
 * ser un subconjunto de lo que tiene en la wallet. `usdValue` del asset cubre
 * el balance entero, asi que se prorratea por la porcion pedida.
 */
/**
 * Valor que el plan reparte entre token0 y token1. Si lo seleccionado no
 * llega al objetivo, se reparte lo seleccionado: con el objetivo entero cada
 * lado pide su parte del total, el primer lado se lleva todo su activo
 * directo y al otro le falta sin nada que swapear. El plan pasaba el umbral
 * del 93 % desbalanceado y el mint usaba sólo lo que permitía el lado corto.
 */
function resolveEffectiveFundingTargetUsd({ totalUsdTarget, selectedUsd }) {
  const target = Number(totalUsdTarget);
  const selected = Number(selectedUsd);
  if (!Number.isFinite(selected) || selected <= 0) return target;
  return Math.min(target, selected);
}

function sumSelectedFundingUsd(selectedAssets = []) {
  return selectedAssets.reduce((sum, entry) => {
    const asset = entry?.asset;
    const usdValue = Number(asset?.usdValue || 0);
    if (!Number.isFinite(usdValue) || usdValue <= 0) return sum;
    const balanceRaw = BigInt(asset.usableBalanceRaw || asset.balanceRaw || '0');
    if (balanceRaw <= 0n) return sum;
    const requestedRaw = BigInt(entry.requestedRaw || '0');
    const portion = requestedRaw >= balanceRaw ? 1 : Number(requestedRaw) / Number(balanceRaw);
    return sum + (usdValue * portion);
  }, 0);
}

/**
 * USD total de los activos de fondeo disponibles en la red. Es el «Total
 * disponible» del paso de fondeo, así que va tanto en la respuesta del plan
 * como en los diagnósticos de uno fallido.
 */
function sumUsableFundingUsd(availableFundingAssets) {
  const total = (availableFundingAssets || []).reduce((sum, asset) => {
    const usdValue = Number(asset?.usdValue || 0);
    if (!Number.isFinite(usdValue)) return sum;
    return sum + usdValue;
  }, 0);
  return Number(total.toFixed(2));
}

function summarizeFundingDiagnostics({
  network,
  fundingUniverse,
  availableFundingAssets,
  totalUsdTarget,
  deployableUsd = 0,
  selectedUsd = null,
  warnings = [],
}) {
  const totalTarget = Number(totalUsdTarget || 0);
  const nativeAsset = (availableFundingAssets || []).find((asset) => asset.isNative) || null;
  const gasReserve = fundingUniverse?.gasReserve || null;
  const usableFundingUsd = sumUsableFundingUsd(availableFundingAssets);

  return {
    network,
    gasReserve,
    nativeBalance: gasReserve
      ? {
          symbol: gasReserve.symbol,
          balance: gasReserve.nativeBalance,
          balanceRaw: gasReserve.nativeBalanceRaw,
        }
      : null,
    usableNative: gasReserve
      ? {
          symbol: gasReserve.symbol,
          balance: gasReserve.usableNative,
          balanceRaw: gasReserve.usableNativeRaw,
        }
      : null,
    availableFundingAssets,
    totalUsdTarget: totalTarget,
    deployableUsd: Number(Number(deployableUsd || 0).toFixed(2)),
    missingUsd: Number(Math.max(totalTarget - Number(deployableUsd || 0), 0).toFixed(2)),
    usableFundingUsd,
    selectedUsd: selectedUsd == null ? null : Number(Number(selectedUsd).toFixed(2)),
    warnings,
    sameNetworkOnly: true,
    nativeAsset,
  };
}

async function getV3PoolContext({
  provider,
  networkConfig,
  token0,
  token1,
  fee,
}) {
  const ordered = sortTokensByAddress(token0, token1);
  const factoryAddress = ethers.getAddress(networkConfig.deployments.v3.eventSource);
  const factory = onChainManager.getContract({
    runner: provider,
    address: factoryAddress,
    abi: V3_FACTORY_ABI,
  });
  const poolAddress = await factory.getPool(ordered.token0.address, ordered.token1.address, fee);
  if (!poolAddress || poolAddress === ethers.ZeroAddress) {
    throw new ValidationError('Solo se soporta crear posicion sobre pools existentes');
  }

  // Multicall3: 4 reads del pool en 1 sola RPC. Fallback a Promise.all
  // si Multicall3 no está disponible.
  let slot0;
  let tickSpacing;
  let actualToken0;
  let actualToken1;
  try {
    const results = await onChainManager.aggregate({
      networkConfig,
      scope: 'smart-pool-creator',
      calls: [
        { target: poolAddress, abi: V3_POOL_ABI, method: 'slot0' },
        { target: poolAddress, abi: V3_POOL_ABI, method: 'tickSpacing' },
        { target: poolAddress, abi: V3_POOL_ABI, method: 'token0' },
        { target: poolAddress, abi: V3_POOL_ABI, method: 'token1' },
      ],
    });
    slot0 = results[0].value;
    tickSpacing = results[1].value;
    actualToken0 = results[2].value;
    actualToken1 = results[3].value;
  } catch (mcErr) {
    logger.warn('get_v3_pool_context_multicall_fallback', {
      poolAddress,
      network: networkConfig?.id,
      error: mcErr?.message,
      code: mcErr?.code,
    });
    const pool = onChainManager.getContract({ runner: provider, address: poolAddress, abi: V3_POOL_ABI });
    [slot0, tickSpacing, actualToken0, actualToken1] = await Promise.all([
      pool.slot0(),
      pool.tickSpacing(),
      pool.token0(),
      pool.token1(),
    ]);
  }
  const actualReversed = actualToken0.toLowerCase() !== token0.address.toLowerCase();
  const canonicalPrice = uniswapService.tickToPrice(
    Number(slot0.tick),
    ordered.token0.decimals,
    ordered.token1.decimals
  );

  return {
    poolExists: true,
    poolAddress: ethers.getAddress(poolAddress),
    // Centro de la banda de mínimos del mint de crear pool (prepare-v3).
    sqrtPriceX96: String(slot0.sqrtPriceX96 ?? slot0[0]),
    tickSpacing: Number(tickSpacing),
    hooks: null,
    poolId: null,
    currentPrice: Number(orientPriceToSelectedOrder(canonicalPrice, actualReversed).toFixed(6)),
    poolToken0Address: ethers.getAddress(actualToken0),
    poolToken1Address: ethers.getAddress(actualToken1),
    requestedTokenOrderReversed: actualReversed,
  };
}

async function getV4PoolContext({
  provider,
  networkConfig,
  token0,
  token1,
  fee,
  tickSpacing,
  hooks,
  poolId,
  initialPrice,
}) {
  const ordered = sortTokensByAddress(token0, token1);
  const resolvedTickSpacing = Number(tickSpacing || DEFAULT_V4_TICK_SPACING_BY_FEE[fee]);
  if (!Number.isInteger(resolvedTickSpacing) || resolvedTickSpacing <= 0) {
    throw new ValidationError('No se pudo resolver tickSpacing para el pool v4');
  }

  const resolvedHooks = normalizeHooksAddress(hooks);
  if (hasHooks(resolvedHooks)) {
    // Los deltas de liquidez alteran los importes de la posición; los deltas
    // exclusivos de swaps se evalúan según la política de cobertura elegida.
    if (isLiquidityDeltaReturning(resolvedHooks)) {
      throw new ValidationError('Pool v4 con hook que modifica importes de liquidez: no modelable para cobertura');
    }
  }

  const canonicalPoolId = computeV4PoolId({
    currency0: ordered.token0.address,
    currency1: ordered.token1.address,
    fee,
    tickSpacing: resolvedTickSpacing,
    hooks: resolvedHooks,
  });
  if (poolId && String(poolId).toLowerCase() !== canonicalPoolId.toLowerCase()) {
    throw new ValidationError('El poolId no coincide con los parámetros del pool v4');
  }
  const resolvedPoolId = canonicalPoolId;

  const stateView = onChainManager.getContract({
    runner: provider,
    address: ethers.getAddress(networkConfig.deployments.v4.stateView),
    abi: V4_STATE_VIEW_ABI,
  });
  let slot0;
  try {
    slot0 = await stateView.getSlot0(resolvedPoolId);
  } catch (err) {
    throw new ValidationError(`Solo se soporta crear posicion sobre pools v4 existentes: ${err.message}`);
  }

  if (!slot0?.sqrtPriceX96 || BigInt(slot0.sqrtPriceX96) <= 0n) {
    if (!hasHooks(resolvedHooks) || !Number.isFinite(Number(initialPrice)) || Number(initialPrice) <= 0) {
      throw new ValidationError('Solo se soporta crear posicion sobre pools v4 existentes');
    }
    const canonicalInitialPrice = ordered.reversed ? (1 / Number(initialPrice)) : Number(initialPrice);
    const initialTick = priceToNearestTick(
      canonicalInitialPrice,
      ordered.token0.decimals,
      ordered.token1.decimals,
      resolvedTickSpacing
    );
    return {
      poolExists: false,
      poolAddress: null,
      tickSpacing: resolvedTickSpacing,
      hooks: resolvedHooks,
      poolId: resolvedPoolId,
      sqrtPriceX96: getSqrtPriceX96AtTick(initialTick).toString(),
      currentPrice: Number(Number(initialPrice).toFixed(6)),
      poolToken0Address: ordered.token0.address,
      poolToken1Address: ordered.token1.address,
      requestedTokenOrderReversed: ordered.reversed,
      initialTick,
    };
  }

  return {
    poolExists: true,
    poolAddress: null,
    tickSpacing: resolvedTickSpacing,
    hooks: resolvedHooks,
    poolId: resolvedPoolId,
    // No reducir el precio v4 al tick entero: el mint necesita la posicion
    // exacta dentro del tick para calcular correctamente la liquidez.
    sqrtPriceX96: String(slot0.sqrtPriceX96),
    currentPrice: Number(orientPriceToSelectedOrder(
      uniswapService.tickToPrice(Number(slot0.tick), ordered.token0.decimals, ordered.token1.decimals),
      ordered.reversed
    ).toFixed(6)),
    poolToken0Address: ordered.token0.address,
    poolToken1Address: ordered.token1.address,
    requestedTokenOrderReversed: ordered.reversed,
  };
}

async function resolvePoolContext({
  network,
  version,
  token0,
  token1,
  fee,
  tickSpacing,
  hooks,
  poolId,
  initialPrice,
}) {
  const networkConfig = getNetworkConfig(network);
  const provider = getProvider(networkConfig);
  const normalizedVersion = String(version || 'v3').toLowerCase();

  if (normalizedVersion === 'v4') {
    const ctx = await getV4PoolContext({
      provider,
      networkConfig,
      token0,
      token1,
      fee,
      tickSpacing,
      hooks,
      poolId,
      initialPrice,
    });
    return { ...ctx, networkConfig, provider, version: 'v4' };
  }

  const ctx = await getV3PoolContext({
    provider,
    networkConfig,
    token0,
    token1,
    fee,
  });
  return { ...ctx, networkConfig, provider, version: 'v3' };
}

async function enrichWalletAssets({
  network,
  walletAddress,
  includeTokenAddresses = [],
}) {
  const networkConfig = getNetworkConfig(network);
  const provider = getProvider(networkConfig);
  const normalizedWallet = ethers.getAddress(walletAddress);
  const knownTokens = normalizeTokenList([
    ...getKnownTokens(network),
    ...await Promise.all(
      (includeTokenAddresses || []).map(async (address) => {
        try {
          return await getTokenInfoFromChain(provider, address);
        } catch {
          return null;
        }
      })
    ).then((items) => items.filter(Boolean)),
  ]);
  const allPrices = await marketService.getAllPrices().catch(() => ({}));

  // Multicall3: leemos el balance nativo + N balances ERC20 en UNA sola
  // RPC call. Antes esto eran ~21 calls secuenciales (1 getBalance + 20
  // balanceOf), ahora es 1 sola. Si Multicall3 no está deployed o falla,
  // caemos al path legacy con un warning.
  const MULTICALL3_ETH_BALANCE_ABI = [
    'function getEthBalance(address addr) view returns (uint256 balance)',
  ];
  const ERC20_BAL_ABI = [
    'function balanceOf(address account) external view returns (uint256)',
  ];
  let nativeBalanceRaw = 0n;
  let erc20Balances = [];
  try {
    const calls = [
      {
        target: MULTICALL3_ADDRESS,
        abi: MULTICALL3_ETH_BALANCE_ABI,
        method: 'getEthBalance',
        args: [normalizedWallet],
        allowFailure: true,
      },
      ...knownTokens.map((token) => ({
        target: token.address,
        abi: ERC20_BAL_ABI,
        method: 'balanceOf',
        args: [normalizedWallet],
        allowFailure: true,
      })),
    ];
    const results = await onChainManager.aggregate({
      networkConfig,
      calls,
      scope: 'smart-pool-creator',
    });
    nativeBalanceRaw = results[0]?.success ? BigInt(results[0].value) : 0n;
    erc20Balances = knownTokens.map((token, idx) => {
      const r = results[idx + 1];
      return {
        token,
        balanceRaw: r?.success ? BigInt(r.value) : 0n,
      };
    });
  } catch (multicallErr) {
    logger.warn('enrich_wallet_assets_multicall_fallback', {
      network,
      walletAddress: normalizedWallet,
      error: multicallErr?.message,
    });
    nativeBalanceRaw = await provider.getBalance(normalizedWallet).catch(() => 0n);
    erc20Balances = await Promise.all(
      knownTokens.map(async (token) => {
        const balanceRaw = await getTokenBalance(provider, token.address, normalizedWallet);
        return { token, balanceRaw };
      })
    );
  }
  const nativeAsset = buildNativeAsset(networkConfig, nativeBalanceRaw);

  const assets = [nativeAsset];
  for (const { token, balanceRaw } of erc20Balances) {
    const balance = ethers.formatUnits(balanceRaw, token.decimals);
    const usdPrice = getUsdPriceForSymbol(token.symbol, allPrices);
    const usdValue = usdPrice != null ? Number(balance) * usdPrice : null;
    assets.push({
      id: token.address.toLowerCase(),
      address: token.address,
      symbol: token.symbol,
      decimals: token.decimals,
      balance,
      balanceRaw: balanceRaw.toString(),
      usdPrice,
      usdValue,
      isNative: false,
      isWrappedNative: token.isWrappedNative === true,
      isStable: isStableSymbol(normalizeSymbol(token.symbol)),
      canUseForFunding: Number(balanceRaw) > 0,
    });
  }

  const reserveRaw = await resolveGasReserveRaw({ provider, network });
  const hydrated = assets
    .map((asset) => {
      const balanceRaw = BigInt(asset.balanceRaw || 0n);
      if (!asset.isNative) {
        return {
          ...asset,
          balanceRaw: balanceRaw.toString(),
          balance: ethers.formatUnits(balanceRaw, asset.decimals),
          usableBalanceRaw: balanceRaw.toString(),
          usableBalance: ethers.formatUnits(balanceRaw, asset.decimals),
        };
      }
      const usable = balanceRaw > reserveRaw ? balanceRaw - reserveRaw : 0n;
      const usdPrice = getUsdPriceForSymbol(asset.symbol, allPrices);
      return {
        ...asset,
        usdPrice,
        usdValue: usdPrice != null ? Number(asset.balance) * usdPrice : null,
        usableBalanceRaw: usable.toString(),
        usableBalance: ethers.formatUnits(usable, asset.decimals),
      };
    })
    .filter((asset) => BigInt(asset.balanceRaw || 0n) > 0n);

  hydrated.sort((left, right) => Number(right.usdValue || 0) - Number(left.usdValue || 0));

  return {
    network: networkConfig.id,
    walletAddress: normalizedWallet,
    gasReserve: {
      symbol: networkConfig.nativeSymbol,
      // Derivado de `reserveRaw`, no de la tabla: con gas caro la reserva real
      // es mayor que el piso y el mensaje de error que la cita debe coincidir.
      reservedAmount: ethers.formatUnits(reserveRaw, 18),
      reservedRaw: reserveRaw.toString(),
      nativeBalanceRaw: nativeBalanceRaw.toString(),
      nativeBalance: ethers.formatUnits(nativeBalanceRaw, 18),
      usableNativeRaw: nativeBalanceRaw > reserveRaw ? (nativeBalanceRaw - reserveRaw).toString() : '0',
      usableNative: nativeBalanceRaw > reserveRaw ? ethers.formatUnits(nativeBalanceRaw - reserveRaw, 18) : '0',
    },
    assets: hydrated,
  };
}

function isAssetDirectFor(asset, targetAddress, wrappedNativeAddress) {
  if (!targetAddress) return false;
  const target = String(targetAddress).toLowerCase();
  if (asset.address && asset.address.toLowerCase() === target) return true;
  if (asset.isNative && wrappedNativeAddress && wrappedNativeAddress.toLowerCase() === target) return true;
  return false;
}

function _buildFundingPriority(asset, { token0Address, token1Address, wrappedNativeAddress }) {
  if (isAssetDirectFor(asset, token0Address, wrappedNativeAddress)) return 0;
  if (isAssetDirectFor(asset, token1Address, wrappedNativeAddress)) return 0;
  if (asset.isNative && asset.isWrappedNative) return 1;
  if (asset.isStable) return 2;
  if (asset.usdValue != null) return 3;
  return 4;
}

/**
 * Selección óptima de assets para fondear un LP minimizando swaps.
 *
 * Algoritmo:
 *   1. Calcula la deuda por lado a partir de `totalUsdTarget` + weight.
 *   2. Asigna primero los assets directos (token0/token1, o native si el
 *      wrapped es uno de los lados) hasta cubrir su lado correspondiente.
 *   3. Si queda déficit en algún lado, agrega assets no-directos del MAYOR
 *      USD value primero, hasta cubrir todo el déficit. Un solo asset puede
 *      cubrir ambos lados en 2 swaps (drenado secuencial); preferimos eso
 *      antes que usar varios assets pequeños con 1 swap cada uno.
 *   4. Solo agrega lo NECESARIO. No infla la selección con assets que no
 *      van a aportar valor al LP.
 *
 * Devuelve `{ selection, estimatedSwapCount, uncoveredUsd }` donde:
 *   - selection: array `{ assetId, enabled }` listo para `fundingSelections`
 *   - estimatedSwapCount: cuántos swaps generará este subset (best-effort)
 *   - uncoveredUsd: cuánto del target no se llegaría a cubrir con este subset
 */
function buildOptimalFundingSelection({
  assets,
  token0Address,
  token1Address,
  totalUsdTarget,
  targetWeightToken0Pct,
  wrappedNativeAddress = null,
}) {
  const target = Number(totalUsdTarget || 0);
  const weight = Number(targetWeightToken0Pct);
  if (target <= 0 || !Number.isFinite(weight)) {
    return { selection: [], estimatedSwapCount: 0, uncoveredUsd: target };
  }

  // 5% buffer sobre cada lado para absorber slippage + fees del DEX. Un
  // 5% es suficiente porque después la lógica de swap también escala los
  // mínimos por slippageBps.
  const SLIPPAGE_BUFFER = DEFAULT_POOL_VALUE_BUFFER;
  let need0 = target * (weight / 100) * SLIPPAGE_BUFFER;
  let need1 = target * (1 - weight / 100) * SLIPPAGE_BUFFER;

  const usable = (assets || []).filter((asset) => {
    if (asset.canUseForFunding === false) return false;
    if (BigInt(asset.usableBalanceRaw || asset.balanceRaw || 0n) <= 0n) return false;
    return Number(asset.usdValue || 0) > 0;
  });

  // Pool de trabajo: cada asset con `remainingUsd` para drenar.
  const pool = usable.map((asset) => ({
    asset,
    remainingUsd: Number(asset.usdValue || 0),
    isDirect0: isAssetDirectFor(asset, token0Address, wrappedNativeAddress),
    isDirect1: isAssetDirectFor(asset, token1Address, wrappedNativeAddress),
  }));

  // Orden: directs primero, después largest USD desc.
  //
  // CRÍTICO: dentro de los directs preferimos NON-NATIVE sobre native.
  // Razón: si el usuario tiene WETH ya en wallet, usarlo es 0 swaps + 0
  // wraps. Usar ETH nativo agrega un wrap tx (con riesgo de OOG por L1
  // calldata fee spikes en Arbitrum) Y reduce el balance ETH disponible
  // para gas en las txs subsiguientes. ETH solo se usa si el WETH no
  // alcanza a cubrir el side completo.
  //
  // Esto previene la falla "Deposit -0.00138 ETH Fallida" que reportó el
  // usuario: el planner estaba wrappeando $3 de ETH cuando ya tenía $27
  // de WETH suficientes para cubrir el side, generando una tx fallida
  // que dejaba al wallet sin ETH para gas del resto del plan.
  pool.sort((a, b) => {
    const aDirect = a.isDirect0 || a.isDirect1;
    const bDirect = b.isDirect0 || b.isDirect1;
    if (aDirect && !bDirect) return -1;
    if (!aDirect && bDirect) return 1;
    if (aDirect && bDirect) {
      // Dentro de los directs: ERC20 antes que native (evita wraps).
      if (!a.asset.isNative && b.asset.isNative) return -1;
      if (a.asset.isNative && !b.asset.isNative) return 1;
    }
    return b.remainingUsd - a.remainingUsd;
  });

  const selection = [];
  let estimatedSwapCount = 0;
  const taken = new Set();
  const take = (assetId) => {
    if (taken.has(assetId)) return;
    taken.add(assetId);
    selection.push({ assetId, enabled: true });
  };

  // Helper: aplica una asignación non-direct (con swap) sobre un item.
  const applyNonDirect = (item) => {
    const helps0 = need0 > 0;
    const helps1 = need1 > 0;
    const totalDeficit = Math.max(0, need0) + Math.max(0, need1);
    if (totalDeficit <= 0 || item.remainingUsd < MIN_SWAP_USD) return;
    const used = Math.min(item.remainingUsd, totalDeficit);

    if (helps0 && helps1) {
      const ratio0 = need0 / (need0 + need1);
      const used0 = used * ratio0;
      const used1 = used - used0;
      need0 -= used0;
      need1 -= used1;
      item.remainingUsd -= used;
      const swapsForThis =
        (used0 >= MIN_SWAP_USD ? 1 : 0) + (used1 >= MIN_SWAP_USD ? 1 : 0);
      estimatedSwapCount += swapsForThis;
    } else if (helps0) {
      const used0 = Math.min(used, need0);
      need0 -= used0;
      item.remainingUsd -= used0;
      estimatedSwapCount += 1;
    } else if (helps1) {
      const used1 = Math.min(used, need1);
      need1 -= used1;
      item.remainingUsd -= used1;
      estimatedSwapCount += 1;
    }
    take(item.asset.id);
  };

  // ── Fase 1: aporte DIRECTO desde NON-NATIVE assets ──
  // Cubre los lados con tokens ERC20 que ya tiene el usuario, sin wraps.
  // Wraps de native se posponen porque agregan una tx extra y, en
  // Arbitrum, son propensos a OOG por L1 calldata fee spikes.
  for (const item of pool) {
    if (need0 <= 0 && need1 <= 0) break;
    if (item.asset.isNative) continue;
    if (item.isDirect0 && need0 > 0) {
      const used = Math.min(item.remainingUsd, need0);
      if (used > 0) {
        need0 -= used;
        item.remainingUsd -= used;
        take(item.asset.id);
      }
    }
    if (item.isDirect1 && need1 > 0 && item.remainingUsd > 0) {
      const used = Math.min(item.remainingUsd, need1);
      if (used > 0) {
        need1 -= used;
        item.remainingUsd -= used;
        take(item.asset.id);
      }
    }
  }

  // ── Fase 2: leftover de directs NON-NATIVE como swap source ──
  // Ej: si WETH cubrió token0 y todavía sobra balance, lo usamos para
  // swappear hacia token1 en 1 sola tx (mejor que traer otro asset).
  for (const item of pool) {
    if (need0 <= 0 && need1 <= 0) break;
    if (item.asset.isNative) continue;
    if (item.remainingUsd < MIN_SWAP_USD) continue;
    if (!(item.isDirect0 || item.isDirect1)) continue;

    if (item.isDirect0 && need1 > 0) {
      const used = Math.min(item.remainingUsd, need1);
      if (used >= MIN_SWAP_USD) {
        need1 -= used;
        item.remainingUsd -= used;
        estimatedSwapCount += 1;
        take(item.asset.id);
      }
    }
    if (item.isDirect1 && need0 > 0) {
      const used = Math.min(item.remainingUsd, need0);
      if (used >= MIN_SWAP_USD) {
        need0 -= used;
        item.remainingUsd -= used;
        estimatedSwapCount += 1;
        take(item.asset.id);
      }
    }
  }

  // ── Fase 3: fillers NON-DIRECT NON-NATIVE (mayor USD primero) ──
  // Greedy: el asset ERC20 más grande primero. Un solo asset puede cubrir
  // ambos sides en 2 swaps (preferimos esto sobre 2 assets pequeños).
  for (const item of pool) {
    if (need0 <= 0 && need1 <= 0) break;
    if (item.asset.isNative) continue;
    if (item.isDirect0 || item.isDirect1) continue;
    applyNonDirect(item);
  }

  // ── Fase 4 (LAST RESORT): native ETH ──
  // Solo se usa si todos los pasos anteriores no alcanzaron a cubrir el
  // target. Wrappear ETH agrega una tx más + riesgo de OOG/L1 fee spikes
  // en Arbitrum, así que es preferible evitarlo cuando sea posible.
  //
  // SKIP Phase 4 si el plan actual YA cumple con el threshold mínimo de
  // cobertura del post-validation (0.93). En ese caso pulleár native solo
  // serviría para satisfacer el buffer de slippage 5%, pero a costa de
  // un wrap tx adicional + riesgo. Mejor aceptar la cobertura actual.
  const projectedCoveredUsd = (target * SLIPPAGE_BUFFER)
    - (Math.max(0, need0) + Math.max(0, need1));
  const POST_VALIDATION_THRESHOLD = 0.93;
  if (projectedCoveredUsd >= target * POST_VALIDATION_THRESHOLD) {
    return {
      selection,
      estimatedSwapCount,
      uncoveredUsd: Math.max(0, need0) + Math.max(0, need1),
    };
  }

  for (const item of pool) {
    if (need0 <= 0 && need1 <= 0) break;
    if (!item.asset.isNative) continue;

    if (item.isDirect0 && need0 > 0) {
      const used = Math.min(item.remainingUsd, need0);
      if (used > 0) {
        need0 -= used;
        item.remainingUsd -= used;
        take(item.asset.id);
      }
    }
    if (item.isDirect1 && need1 > 0 && item.remainingUsd > 0) {
      const used = Math.min(item.remainingUsd, need1);
      if (used > 0) {
        need1 -= used;
        item.remainingUsd -= used;
        take(item.asset.id);
      }
    }
    // Native como swap source para el lado opuesto (last resort de last
    // resort): solo si todavía hay déficit Y el native tiene leftover.
    if (item.isDirect0 && need1 > 0 && item.remainingUsd >= MIN_SWAP_USD) {
      const used = Math.min(item.remainingUsd, need1);
      if (used >= MIN_SWAP_USD) {
        need1 -= used;
        item.remainingUsd -= used;
        estimatedSwapCount += 1;
        take(item.asset.id);
      }
    }
    if (item.isDirect1 && need0 > 0 && item.remainingUsd >= MIN_SWAP_USD) {
      const used = Math.min(item.remainingUsd, need0);
      if (used >= MIN_SWAP_USD) {
        need0 -= used;
        item.remainingUsd -= used;
        estimatedSwapCount += 1;
        take(item.asset.id);
      }
    }
    // Native non-direct (ej: ETH en pool BTC/USDT) → fallback final.
    if (!item.isDirect0 && !item.isDirect1) {
      applyNonDirect(item);
    }
  }

  return {
    selection,
    estimatedSwapCount,
    uncoveredUsd: Math.max(0, need0) + Math.max(0, need1),
  };
}

// Wrapper legacy: mantiene la firma vieja `(assets, token0Address, ...)
// → selectionArray` para los call sites que solo necesitan la selección.
function buildAutoFundingSelection({
  assets,
  token0Address,
  token1Address,
  totalUsdTarget,
  targetWeightToken0Pct = 50,
  wrappedNativeAddress = null,
}) {
  const { selection } = buildOptimalFundingSelection({
    assets,
    token0Address,
    token1Address,
    totalUsdTarget,
    targetWeightToken0Pct,
    wrappedNativeAddress,
  });
  // Agregamos `amount` para preservar la API previa que algunos call sites
  // (tests) pueden depender de.
  return selection.map((s) => {
    const asset = (assets || []).find((a) => a.id === s.assetId);
    return {
      assetId: s.assetId,
      enabled: true,
      amount: asset?.usableBalance || asset?.balance || undefined,
    };
  });
}

/**
 * Precio spot del pool orientado tokenOut/tokenIn, leyendo slot0.
 * Solo sirve para diagnósticos y como fallback: es el precio marginal de un
 * swap infinitesimal, así que ignora el price impact del tamaño real.
 */
async function readPoolSpotPrice({ provider, poolAddress, tokenIn, tokenOut }) {
  const pool = onChainManager.getContract({ runner: provider, address: poolAddress, abi: V3_POOL_ABI });
  const [slot0, poolToken0, poolToken1] = await Promise.all([
    pool.slot0(),
    pool.token0(),
    pool.token1(),
  ]);
  const zeroForOne = String(poolToken0).toLowerCase() === String(tokenIn.address).toLowerCase();
  const poolPrice = uniswapService.tickToPrice(
    Number(slot0.tick),
    zeroForOne ? tokenIn.decimals : tokenOut.decimals,
    String(poolToken1).toLowerCase() === String(tokenOut.address).toLowerCase() ? tokenOut.decimals : tokenIn.decimals
  );
  if (!Number.isFinite(poolPrice) || poolPrice <= 0) return null;
  return { poolPrice, zeroForOne };
}

/**
 * Evalúa un fee tier concreto y devuelve la salida esperada del swap.
 *
 * Prioriza la cotización real del QuoterV2 (`quoteExactInputSingle`), que
 * simula el swap completo e incorpora fee del pool + price impact del tamaño.
 * Si la red no tiene quoter configurado o la cotización falla, cae al precio
 * spot de slot0 — una estimación optimista que ignora el impact, marcada como
 * tal en `quoteSource` para que el consumidor sepa que el margen es frágil.
 */
async function quoteFeeTier({ provider, quoter, poolAddress, tokenIn, tokenOut, fee, amountInRaw }) {
  if (quoter) {
    const quoted = await quoter.quoteExactInputSingle.staticCall({
      tokenIn: tokenIn.address,
      tokenOut: tokenOut.address,
      amountIn: BigInt(amountInRaw),
      fee,
      sqrtPriceLimitX96: 0n,
    });
    const expectedOutRaw = BigInt(quoted?.amountOut ?? quoted?.[0] ?? 0n);
    // Dónde queda el precio del pool tras este swap: el mint que va detrás,
    // si es en este mismo pool, centra en él la banda de sus mínimos.
    const after = quoted?.sqrtPriceX96After ?? quoted?.[1] ?? null;
    if (expectedOutRaw > 0n) {
      return { expectedOutRaw, quoteSource: 'quoter', sqrtPriceX96After: after != null ? BigInt(after) : null };
    }
  }

  const spot = await readPoolSpotPrice({ provider, poolAddress, tokenIn, tokenOut });
  if (!spot) return null;
  const amountIn = rawToAmount(amountInRaw, tokenIn.decimals);
  const feeRate = 1 - (fee / 1_000_000);
  const expectedOutValue = spot.zeroForOne
    ? amountIn * spot.poolPrice * feeRate
    : (amountIn / spot.poolPrice) * feeRate;
  if (!Number.isFinite(expectedOutValue) || expectedOutValue <= 0) return null;
  return { expectedOutRaw: toRawAmount(expectedOutValue, tokenOut.decimals), quoteSource: 'spot', sqrtPriceX96After: null };
}

/**
 * Elige el mejor pool V3 directo para un swap tokenIn → tokenOut.
 *
 * El tier se elige por la salida *cotizada*, no por el precio spot: como el
 * spot es prácticamente idéntico entre tiers, ordenar por spot equivalía a
 * elegir siempre el fee más bajo, que a menudo es el pool sin liquidez. Con la
 * cotización real gana el pool con profundidad suficiente para el tamaño.
 */
async function resolveBestDirectRoute({
  provider,
  networkConfig,
  tokenIn,
  tokenOut,
  amountInRaw,
}) {
  if (!tokenIn?.address || !tokenOut?.address) return null;
  if (String(tokenIn.address).toLowerCase() === String(tokenOut.address).toLowerCase()) return null;
  // La búsqueda de rutas de fondeo actual usa v3. En redes sólo v4 no hay
  // factory v3 configurada; se informa ausencia de ruta en vez de fallar.
  if (!networkConfig.deployments?.v3?.eventSource) return null;

  const factory = onChainManager.getContract({
    runner: provider,
    address: ethers.getAddress(networkConfig.deployments.v3.eventSource),
    abi: V3_FACTORY_ABI,
  });
  const quoterAddress = networkConfig.deployments?.v3?.quoter;
  const quoter = quoterAddress
    ? onChainManager.getContract({
      runner: provider,
      address: ethers.getAddress(quoterAddress),
      abi: V3_QUOTER_V2_ABI,
    })
    : null;

  const candidates = await Promise.all(DEFAULT_FEE_TIERS.map(async (fee) => {
    try {
      const poolAddress = await factory.getPool(tokenIn.address, tokenOut.address, fee);
      if (!poolAddress || poolAddress === ethers.ZeroAddress) return null;
      const quote = await quoteFeeTier({
        provider,
        quoter,
        poolAddress,
        tokenIn,
        tokenOut,
        fee,
        amountInRaw,
      });
      if (!quote) return null;
      return { fee, poolAddress: ethers.getAddress(poolAddress), ...quote };
    } catch (err) {
      // Un tier que revierte (sin liquidez para el tamaño, pool sin
      // inicializar) no invalida la ruta: se descarta y se sigue con el resto.
      logger.debug?.('smart_pool_creator_direct_route_failed', {
        network: networkConfig.id,
        fee,
        tokenIn: tokenIn.symbol,
        tokenOut: tokenOut.symbol,
        error: err.message,
      });
      return null;
    }
  }));

  let bestRoute = null;
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (!bestRoute || candidate.expectedOutRaw > bestRoute.expectedOutRaw) bestRoute = candidate;
  }
  if (!bestRoute) return null;

  const spot = await readPoolSpotPrice({
    provider,
    poolAddress: bestRoute.poolAddress,
    tokenIn,
    tokenOut,
  }).catch(() => null);

  return {
    fee: bestRoute.fee,
    poolAddress: bestRoute.poolAddress,
    expectedOutRaw: bestRoute.expectedOutRaw,
    expectedOut: ethers.formatUnits(bestRoute.expectedOutRaw, tokenOut.decimals),
    currentPrice: spot ? Number(spot.poolPrice.toFixed(6)) : null,
    quoteSource: bestRoute.quoteSource,
    sqrtPriceX96After: bestRoute.sqrtPriceX96After ?? null,
  };
}

/**
 * Resuelve una ruta de swap tokenIn → tokenOut. Primero intenta un pool V3
 * directo (hop único). Si no encuentra ruta directa, intenta un hop por un
 * pivot (típicamente WETH) para desbloquear casos comunes como USDC → USD₮0
 * donde no hay pool directo V3 pero sí existen USDC/WETH y WETH/USD₮0.
 *
 * Devuelve siempre una ruta con la forma:
 *   {
 *     hops: [
 *       { tokenIn, tokenOut, fee, poolAddress, expectedOutRaw, expectedOut, currentPrice, amountInRaw, amountInMinimumRaw }
 *     ],
 *     expectedOutRaw,          // output del último hop, valuación sin slippage
 *     amountOutMinimumRaw,     // output mínimo del último hop tras slippage por hop
 *     expectedOut,
 *     currentPrice,            // del último hop (legacy, para diagnósticos)
 *   }
 *
 * El consumidor debe hacer push de un swap por cada hop al `swapPlan`.
 */
async function resolveBestRoute({
  provider,
  networkConfig,
  tokenIn,
  tokenOut,
  amountInRaw,
  maxSlippageBps = DEFAULT_MAX_SLIPPAGE_BPS,
  pivotTokens = [],
}) {
  if (!tokenIn?.address || !tokenOut?.address) return null;
  if (String(tokenIn.address).toLowerCase() === String(tokenOut.address).toLowerCase()) return null;

  const slippageBps = BigInt(Number(maxSlippageBps || DEFAULT_MAX_SLIPPAGE_BPS));

  // 1) Intento directo.
  const direct = await resolveBestDirectRoute({ provider, networkConfig, tokenIn, tokenOut, amountInRaw });
  if (direct) {
    const amountOutMinimumRaw = direct.expectedOutRaw - ((direct.expectedOutRaw * slippageBps) / 10_000n);
    return {
      hops: [{
        tokenIn,
        tokenOut,
        fee: direct.fee,
        poolAddress: direct.poolAddress,
        amountInRaw: BigInt(amountInRaw),
        expectedOutRaw: direct.expectedOutRaw,
        expectedOut: direct.expectedOut,
        amountOutMinimumRaw,
        currentPrice: direct.currentPrice,
        quoteSource: direct.quoteSource,
        sqrtPriceX96After: direct.sqrtPriceX96After ?? null,
      }],
      expectedOutRaw: direct.expectedOutRaw,
      expectedOut: direct.expectedOut,
      amountOutMinimumRaw,
      currentPrice: direct.currentPrice,
      quoteSource: direct.quoteSource,
    };
  }

  // 2) Fallback multi-hop por cada pivot configurado.
  const tokenInAddr = String(tokenIn.address).toLowerCase();
  const tokenOutAddr = String(tokenOut.address).toLowerCase();
  let bestComposite = null;
  for (const pivot of pivotTokens || []) {
    if (!pivot?.address) continue;
    const pivotAddr = String(pivot.address).toLowerCase();
    if (pivotAddr === tokenInAddr || pivotAddr === tokenOutAddr) continue;

    const leg1 = await resolveBestDirectRoute({
      provider,
      networkConfig,
      tokenIn,
      tokenOut: pivot,
      amountInRaw,
    });
    if (!leg1) continue;
    // Para el segundo hop, usamos el mínimo garantizado del primero como
    // entrada conservadora — cualquier sobrante del leg1 queda en la wallet.
    const leg1MinOutRaw = leg1.expectedOutRaw - ((leg1.expectedOutRaw * slippageBps) / 10_000n);
    if (leg1MinOutRaw <= 0n) continue;

    const leg2 = await resolveBestDirectRoute({
      provider,
      networkConfig,
      tokenIn: pivot,
      tokenOut,
      amountInRaw: leg1MinOutRaw,
    });
    if (!leg2) continue;
    const leg2MinOutRaw = leg2.expectedOutRaw - ((leg2.expectedOutRaw * slippageBps) / 10_000n);

    if (!bestComposite || leg2.expectedOutRaw > bestComposite.expectedOutRaw) {
      bestComposite = {
        hops: [
          {
            tokenIn,
            tokenOut: pivot,
            fee: leg1.fee,
            poolAddress: leg1.poolAddress,
            amountInRaw: BigInt(amountInRaw),
            expectedOutRaw: leg1.expectedOutRaw,
            expectedOut: leg1.expectedOut,
            amountOutMinimumRaw: leg1MinOutRaw,
            currentPrice: leg1.currentPrice,
            sqrtPriceX96After: leg1.sqrtPriceX96After ?? null,
          },
          {
            tokenIn: pivot,
            tokenOut,
            fee: leg2.fee,
            poolAddress: leg2.poolAddress,
            amountInRaw: leg1MinOutRaw,
            expectedOutRaw: leg2.expectedOutRaw,
            expectedOut: leg2.expectedOut,
            amountOutMinimumRaw: leg2MinOutRaw,
            currentPrice: leg2.currentPrice,
            sqrtPriceX96After: leg2.sqrtPriceX96After ?? null,
          },
        ],
        expectedOutRaw: leg2.expectedOutRaw,
        expectedOut: leg2.expectedOut,
        amountOutMinimumRaw: leg2MinOutRaw,
        currentPrice: leg2.currentPrice,
      };
    }
  }

  return bestComposite;
}

function buildSelectedFundingAssetsMap(assets, fundingSelections = []) {
  const assetMap = new Map(assets.map((asset) => [asset.id, asset]));
  const result = (fundingSelections || [])
    .filter((selection) => selection && selection.enabled !== false)
    .map((selection) => {
      const asset = assetMap.get(String(selection.assetId || '').toLowerCase());
      if (!asset) return null;
      const maxRaw = BigInt(asset.usableBalanceRaw || asset.balanceRaw || 0n);
      if (maxRaw <= 0n) return null;
      const requestedRaw = selection.amount != null && selection.amount !== ''
        ? ethers.parseUnits(String(selection.amount), asset.decimals)
        : maxRaw;
      const useRaw = requestedRaw > maxRaw ? maxRaw : requestedRaw;
      if (useRaw <= 0n) return null;
      return {
        asset,
        requestedRaw: useRaw,
      };
    })
    .filter(Boolean);

  // Reordenar: NON-NATIVE primero, NATIVE al final. Esto asegura que el
  // direct loop de buildFundingPlan agote primero los ERC20 y solo dipee
  // en native (con su wrap tx asociado) si los ERC20 no alcanzan.
  // Mantiene el orden relativo dentro de cada grupo (estabilidad).
  result.sort((a, b) => {
    const aNative = a.asset.isNative === true ? 1 : 0;
    const bNative = b.asset.isNative === true ? 1 : 0;
    return aNative - bNative;
  });

  return result;
}

/**
 * Lo que aporta un activo de la wallet al plan: directo a un lado del LP o
 * como fuente de un swap.
 */
function fundingAssetUse(asset, amountRaw, usdValueUsed, fundingRole) {
  return {
    assetId: asset.id,
    address: asset.address,
    symbol: asset.symbol,
    isNative: asset.isNative === true,
    balance: asset.balance,
    balanceRaw: asset.balanceRaw,
    useAmount: ethers.formatUnits(amountRaw, asset.decimals),
    useAmountRaw: amountRaw.toString(),
    usdValueUsed,
    fundingRole,
  };
}

/**
 * Primera pasada: lo que ya es token0 o token1 (o el nativo cuando su wrapped
 * es uno de los lados) va directo al LP hasta cubrir el objetivo de ese lado.
 * Deja en cada entrada `remainingRaw`, lo que sobra para usar en swaps.
 */
function allocateDirectFunding(ledger, selectedAssets, { planToken0, planToken1, wrappedNative, token0, token1, token0UsdPrice, token1UsdPrice }) {
  for (const entry of selectedAssets) {
    const { asset } = entry;
    let availableRaw = BigInt(entry.requestedRaw);
    if (availableRaw <= 0n) continue;

    const directToken0 = asset.address.toLowerCase() === planToken0.address.toLowerCase()
      || (asset.isNative && wrappedNative && wrappedNative.address.toLowerCase() === planToken0.address.toLowerCase());
    const directToken1 = asset.address.toLowerCase() === planToken1.address.toLowerCase()
      || (asset.isNative && wrappedNative && wrappedNative.address.toLowerCase() === planToken1.address.toLowerCase());

    if (directToken0 && ledger.remaining0 > 0n) {
      const directRaw = availableRaw > ledger.remaining0 ? ledger.remaining0 : availableRaw;
      const usdValue = rawToAmount(directRaw, token0.decimals) * token0UsdPrice;
      ledger.finalAmount0Raw += directRaw;
      ledger.remaining0 -= directRaw;
      availableRaw -= directRaw;
      ledger.directValueUsd += usdValue;
      ledger.selectedFundingAssets.push(fundingAssetUse(asset, directRaw, usdValue, 'direct_token0'));
    }

    if (directToken1 && availableRaw > 0n && ledger.remaining1 > 0n) {
      const directRaw = availableRaw > ledger.remaining1 ? ledger.remaining1 : availableRaw;
      const usdValue = rawToAmount(directRaw, token1.decimals) * token1UsdPrice;
      ledger.finalAmount1Raw += directRaw;
      ledger.remaining1 -= directRaw;
      availableRaw -= directRaw;
      ledger.directValueUsd += usdValue;
      ledger.selectedFundingAssets.push(fundingAssetUse(asset, directRaw, usdValue, 'direct_token1'));
    }

    entry.remainingRaw = availableRaw;
  }
}

/**
 * Cada hop es una tx exactInputSingle independiente. El primer hop arranca
 * con el amountIn del asset y los siguientes usan el minOut del anterior
 * como input (conservador: cualquier excedente queda en la wallet).
 */
function buildSwapPlanEntries({ route, asset, targetToken, planToken0, wrappedNative, maxSlippageBps }) {
  return route.hops.map((hop, hopIndex) => {
    const isFirstHop = hopIndex === 0;
    const isLastHop = hopIndex === route.hops.length - 1;
    return {
      sourceAssetId: asset.id,
      sourceSymbol: asset.symbol,
      requiresWrapNative: isFirstHop && asset.isNative === true,
      tokenIn: {
        address: hop.tokenIn.address,
        symbol: hop.tokenIn.symbol,
        decimals: hop.tokenIn.decimals,
      },
      tokenOut: {
        address: hop.tokenOut.address,
        symbol: hop.tokenOut.symbol,
        decimals: hop.tokenOut.decimals,
      },
      fee: hop.fee,
      routePoolAddress: hop.poolAddress,
      amountIn: ethers.formatUnits(hop.amountInRaw, hop.tokenIn.decimals),
      amountInRaw: hop.amountInRaw.toString(),
      estimatedAmountOut: hop.expectedOut,
      estimatedAmountOutRaw: hop.expectedOutRaw.toString(),
      amountOutMinimum: ethers.formatUnits(hop.amountOutMinimumRaw, hop.tokenOut.decimals),
      amountOutMinimumRaw: hop.amountOutMinimumRaw.toString(),
      estimatedSlippageBps: Number(maxSlippageBps),
      direction: isLastHop && targetToken.address.toLowerCase() === planToken0.address.toLowerCase() ? 'to_token0' : isLastHop ? 'to_token1' : 'hop',
      currentPrice: hop.currentPrice,
      sqrtPriceX96AfterRaw: hop.sqrtPriceX96After != null ? hop.sqrtPriceX96After.toString() : null,
      wrapToken: isFirstHop && asset.isNative && wrappedNative ? wrappedNative : null,
      hopIndex,
      hopCount: route.hops.length,
    };
  });
}

/**
 * Segunda pasada: con lo que sobró de cada activo se cubre el déficit de cada
 * lado con swaps. Las rutas las da `findRoute`; el resto es aritmética.
 */
async function planDeficitSwaps(ledger, selectedAssets, { planToken0, planToken1, wrappedNative, token0UsdPrice, token1UsdPrice, maxSlippageBps, findRoute }) {
  // Iteración del swap planner: para CADA asset, intentamos drenarlo
  // mientras quede balance Y haya deficit en algún lado. Antes hacíamos
  // una sola pasada por asset (un swap target por iteración), lo cual
  // causaba que un asset con balance grande (ej. USDT $43) solo cubriera
  // UN lado del LP y dejara el otro sin fuente. Ahora el mismo asset
  // puede generar dos swaps: USDT → WETH (token0) + USDT → USDT0 (token1)
  // en secuencia, hasta agotar el balance o cubrir ambos lados.
  //
  // Límite de seguridad: máximo 4 iteraciones por asset (cubre el caso
  // más complejo: 2 sides × 2 hops cada uno). Más que eso indicaría un
  // bug de bookkeeping y queremos detectarlo.
  const MAX_ITERATIONS_PER_ASSET = 4;
  for (const entry of selectedAssets) {
    if (ledger.remaining0 <= 0n && ledger.remaining1 <= 0n) break;
    const { asset } = entry;

    const sourceToken = asset.isNative ? wrappedNative : asset;
    if (!sourceToken?.address) {
      if (BigInt(entry.remainingRaw || 0n) > 0n) {
        ledger.warnings.push(`No se pudo usar ${asset.symbol} como fuente de capital`);
      }
      continue;
    }

    const sourceUsdPrice = asset.address.toLowerCase() === planToken0.address.toLowerCase()
      ? token0UsdPrice
      : asset.address.toLowerCase() === planToken1.address.toLowerCase()
        ? token1UsdPrice
        : asset.usdPrice;
    if (!Number.isFinite(sourceUsdPrice) || sourceUsdPrice <= 0) {
      if (BigInt(entry.remainingRaw || 0n) > 0n) {
        ledger.warnings.push(`No se pudo valorar ${asset.symbol} en USD para planear swaps`);
      }
      continue;
    }

    const exhaustedTargets = new Set();
    let iterations = 0;
    while (iterations < MAX_ITERATIONS_PER_ASSET) {
      iterations += 1;
      const availableRaw = BigInt(entry.remainingRaw || 0n);
      if (availableRaw <= 0n) break;
      if (ledger.remaining0 <= 0n && ledger.remaining1 <= 0n) break;

      // Elegimos el lado con mayor déficit que NO hayamos descartado
      // antes (ej. una ruta no encontrada para este asset → ese target
      // queda fuera para los próximos intentos del mismo asset).
      const candidateTarget = pickTargetTokenByUsdDeficit({
        remaining0Raw: exhaustedTargets.has(planToken0.address.toLowerCase()) ? 0n : ledger.remaining0,
        remaining1Raw: exhaustedTargets.has(planToken1.address.toLowerCase()) ? 0n : ledger.remaining1,
        token0: planToken0,
        token1: planToken1,
        token0UsdPrice,
        token1UsdPrice,
      });
      const candidateRemainingRaw = candidateTarget.address.toLowerCase() === planToken0.address.toLowerCase() ? ledger.remaining0 : ledger.remaining1;
      // Si el candidato elegido tiene deficit 0 (porque el otro lado está
      // lleno y este lado fue marcado exhausted), salimos.
      if (candidateRemainingRaw <= 0n || exhaustedTargets.has(candidateTarget.address.toLowerCase())) break;

      const targetToken = candidateTarget;
      const targetUsdPrice = targetToken.address.toLowerCase() === planToken0.address.toLowerCase() ? token0UsdPrice : token1UsdPrice;
      const deficitRaw = candidateRemainingRaw;
      const deficitUsd = rawToAmount(deficitRaw, targetToken.decimals) * targetUsdPrice;
      const availableUsd = rawToAmount(availableRaw, asset.decimals) * sourceUsdPrice;
      const useUsd = Math.min(deficitUsd, availableUsd);
      // Skip dust swaps: si el valor del swap es menor que MIN_SWAP_USD,
      // los costos de gas + slippage del approve+swap superan el beneficio.
      // Aceptamos el sub-déficit y dejamos el dust en la wallet para que
      // el txPlan tenga menos firmas manuales.
      if (useUsd < MIN_SWAP_USD) {
        // Marcamos este target como exhausted para que la próxima
        // iteración intente con el otro lado en vez de quedarse loopeando.
        exhaustedTargets.add(targetToken.address.toLowerCase());
        if (exhaustedTargets.size >= 2) break;
        continue;
      }
      const amountInRaw = toRawAmount(useUsd / sourceUsdPrice, asset.decimals);
      if (amountInRaw <= 0n) break;

      const pivotTokens = wrappedNative ? [wrappedNative] : [];
      const route = await findRoute({
        tokenIn: sourceToken,
        tokenOut: targetToken,
        amountInRaw,
        pivotTokens,
      });
      if (!route || !route.hops?.length) {
        // Este asset no tiene ruta a ESTE target. Marcamos el target
        // como exhausted PARA ESTE ASSET y reintentamos con el otro
        // lado (si todavía tiene déficit). NO incrementamos
        // missingRouteCount inmediatamente — solo lo hacemos si después
        // de agotar todos los targets el asset no aportó nada.
        exhaustedTargets.add(targetToken.address.toLowerCase());
        if (exhaustedTargets.size >= 2) {
          // Ambos targets fallaron para este asset. Solo entonces
          // reportamos missingRoute.
          ledger.missingRouteCount += 1;
          ledger.warnings.push(`No se encontro ruta de ${sourceToken.symbol} a ${targetToken.symbol} (probamos directo${pivotTokens.length ? ' y por ' + pivotTokens.map((p) => p.symbol).join('/') : ''})`);
          break;
        }
        continue;
      }

      ledger.swapPlan.push(...buildSwapPlanEntries({ route, asset, targetToken, planToken0, wrappedNative, maxSlippageBps }));

      // Creditamos sólo el minOut del último hop al lado correspondiente del LP.
      const lastHop = route.hops[route.hops.length - 1];
      const creditedOutRaw = lastHop.amountOutMinimumRaw > 0n ? lastHop.amountOutMinimumRaw : lastHop.expectedOutRaw;

      if (targetToken.address.toLowerCase() === planToken0.address.toLowerCase()) {
        ledger.finalAmount0Raw += creditedOutRaw;
        ledger.remaining0 = ledger.remaining0 > creditedOutRaw ? ledger.remaining0 - creditedOutRaw : 0n;
      } else {
        ledger.finalAmount1Raw += creditedOutRaw;
        ledger.remaining1 = ledger.remaining1 > creditedOutRaw ? ledger.remaining1 - creditedOutRaw : 0n;
      }
      ledger.swapValueUsd += useUsd;
      entry.remainingRaw = availableRaw > amountInRaw ? availableRaw - amountInRaw : 0n;
      ledger.selectedFundingAssets.push(fundingAssetUse(asset, amountInRaw, useUsd, 'swap_source'));
      // Si este asset todavía tiene balance Y todavía hay deficit en
      // algún lado, el while loop hace una iteración más para drenarlo.
      // El target del próximo iter se elige con pickTargetTokenByUsdDeficit
      // teniendo en cuenta los `exhaustedTargets` de este asset.
    }
  }
}

/**
 * Por qué un plan que no llega al objetivo no se puede firmar, del motivo más
 * de fondo (no hay capital) al más concreto. `null` si el plan alcanza.
 *
 * Threshold de aceptación del plan: 0.93 (= aceptamos hasta 7% bajo el
 * target). Esto da margen para que el dust skipping (MIN_SWAP_USD) +
 * slippage real durante los swaps no haga fallar el plan en wallets
 * donde el balance es solo marginalmente superior al target.
 * Antes era 0.98 que era demasiado estricto y throwaba en casos válidos.
 */
function diagnoseFundingShortfall({
  networkConfig,
  walletAddress,
  fundingUniverse,
  selectedAssets,
  totalUsdTarget,
  finalValueUsd,
  finalAmount0Raw,
  finalAmount1Raw,
  missingRouteCount,
  warnings,
}) {
  if (!(finalValueUsd < (Number(totalUsdTarget) * 0.93) || finalAmount0Raw <= 0n || finalAmount1Raw <= 0n)) return null;

  const diagnostics = summarizeFundingDiagnostics({
    network: networkConfig.id,
    fundingUniverse,
    availableFundingAssets: fundingUniverse.assets,
    totalUsdTarget,
    deployableUsd: finalValueUsd,
    selectedUsd: sumSelectedFundingUsd(selectedAssets),
    warnings,
  });
  const hasFundingAssets = (fundingUniverse.assets || []).some((asset) => BigInt(asset.usableBalanceRaw || asset.balanceRaw || '0') > 0n);
  const hasUsableNative = BigInt(fundingUniverse.gasReserve?.usableNativeRaw || '0') > 0n;
  const hasAnyDirectFunding = finalAmount0Raw > 0n || finalAmount1Raw > 0n;
  const log = {
    network: networkConfig.id,
    walletAddress,
    totalUsdTarget: Number(totalUsdTarget),
    deployableUsd: Number(finalValueUsd.toFixed(2)),
  };

  if (!hasFundingAssets) {
    return {
      code: 'INSUFFICIENT_SAME_NETWORK_BALANCE',
      message: `No hay capital suficiente en ${networkConfig.label} para fondear esta posición.`,
      diagnostics,
      log,
    };
  }

  if (!hasUsableNative && (fundingUniverse.assets || []).filter((asset) => asset.isNative).length > 0 && (fundingUniverse.assets || []).length <= 1) {
    return {
      code: 'INSUFFICIENT_BALANCE_AFTER_GAS_RESERVE',
      message: `No hay capital suficiente en ${networkConfig.label} después de reservar ${fundingUniverse.gasReserve?.reservedAmount || '0'} ${fundingUniverse.gasReserve?.symbol || ''} para gas.`,
      diagnostics,
      log,
    };
  }

  if (missingRouteCount > 0 && !hasAnyDirectFunding) {
    return {
      code: 'NO_SUPPORTED_SWAP_ROUTE',
      message: `No se encontró una ruta de swap soportada para completar el fondeo en ${networkConfig.label}.`,
      diagnostics,
      log: { ...log, missingRouteCount },
    };
  }

  // El planner solo puede usar los activos que vinieron seleccionados. Si la
  // wallet tiene de sobra pero lo seleccionado no llega, el problema es la
  // seleccion y no el capital: decirlo con ese nombre evita mandar al
  // usuario a buscar fondos que ya tiene.
  const minimoAceptable = Number(totalUsdTarget) * 0.93;
  if (diagnostics.selectedUsd != null
    && diagnostics.selectedUsd < minimoAceptable
    && diagnostics.usableFundingUsd >= minimoAceptable) {
    return {
      code: 'INSUFFICIENT_SELECTED_FUNDING',
      message: `Seleccionaste $${diagnostics.selectedUsd.toFixed(2)} de los `
        + `$${diagnostics.usableFundingUsd.toFixed(2)} que tenés en ${networkConfig.label}. `
        + `Habilitá más activos en la lista de fondeo o bajá el objetivo a $${diagnostics.selectedUsd.toFixed(2)}.`,
      diagnostics,
      log: { ...log, selectedUsd: diagnostics.selectedUsd, usableFundingUsd: diagnostics.usableFundingUsd },
    };
  }

  return {
    code: 'INSUFFICIENT_DIRECT_OR_SWAP_OUTPUT',
    message: `No se pudo fondear el LP en ${networkConfig.label} respetando la reserva de gas, el slippage y las rutas soportadas.`,
    diagnostics,
    log: { ...log, selectedUsd: diagnostics.selectedUsd, missingRouteCount },
  };
}

/**
 * Planner del fondeo de un LP. Con el pool, los precios y los activos de la
 * wallet ya leídos, decide cuánto va directo a cada lado y qué swaps hacen
 * falta. No lee la cadena: las rutas se las pide a `findRoute` (en producción
 * `resolveBestRoute`). Si el plan no alcanza devuelve `shortfall` con el
 * motivo, para que quien lo llama lo registre y lo lance.
 */
async function planFunding({
  fundingUniverse,
  selectedAssets,
  token0,
  token1,
  planToken0,
  planToken1,
  wrappedNative,
  nativeSide,
  nativeSymbol,
  token0UsdPrice,
  token1UsdPrice,
  totalUsdTarget,
  targetWeightToken0Pct,
  maxSlippageBps,
  networkConfig,
  walletAddress,
  findRoute,
}) {
  const targetAmounts = computeAmountsFromWeight(
    Number(targetWeightToken0Pct),
    resolveEffectiveFundingTargetUsd({
      totalUsdTarget,
      selectedUsd: sumSelectedFundingUsd(selectedAssets),
    }),
    token0UsdPrice,
    token1UsdPrice,
    token0.decimals,
    token1.decimals
  );

  const ledger = {
    warnings: [],
    swapPlan: [],
    selectedFundingAssets: [],
    remaining0: BigInt(targetAmounts.amount0DesiredRaw),
    remaining1: BigInt(targetAmounts.amount1DesiredRaw),
    finalAmount0Raw: 0n,
    finalAmount1Raw: 0n,
    directValueUsd: 0,
    swapValueUsd: 0,
    missingRouteCount: 0,
  };
  const sides = { planToken0, planToken1, wrappedNative, token0, token1, token0UsdPrice, token1UsdPrice };
  allocateDirectFunding(ledger, selectedAssets, sides);
  await planDeficitSwaps(ledger, selectedAssets, { ...sides, maxSlippageBps, findRoute });

  const finalValueUsd =
    (rawToAmount(ledger.finalAmount0Raw, token0.decimals) * token0UsdPrice)
    + (rawToAmount(ledger.finalAmount1Raw, token1.decimals) * token1UsdPrice);

  // Todo lo que aterriza en el lado nativo aterriza como wrapped: el aporte
  // directo del ETH de la wallet se envuelve junto con el resto (lo hace el
  // prepare, igual que para un pool WETH), y despues se desenvuelve el total
  // de una sola vez. Un solo wrap y un solo unwrap en vez de uno por fuente.
  const nativeSettlement = nativeSide
    ? {
      side: nativeSide,
      symbol: nativeSymbol,
      wrappedAddress: wrappedNative.address,
      wrappedSymbol: wrappedNative.symbol,
      unwrapRaw: (nativeSide === 'token0' ? ledger.finalAmount0Raw : ledger.finalAmount1Raw).toString(),
    }
    : null;

  const shortfall = diagnoseFundingShortfall({
    networkConfig,
    walletAddress,
    fundingUniverse,
    selectedAssets,
    totalUsdTarget,
    finalValueUsd,
    finalAmount0Raw: ledger.finalAmount0Raw,
    finalAmount1Raw: ledger.finalAmount1Raw,
    missingRouteCount: ledger.missingRouteCount,
    warnings: ledger.warnings,
  });

  return { ...ledger, finalValueUsd, nativeSettlement, shortfall };
}

async function buildFundingPlan({
  network,
  version,
  walletAddress,
  token0Address,
  token1Address,
  fee,
  totalUsdTarget,
  targetWeightToken0Pct,
  rangeLowerPrice,
  rangeUpperPrice,
  fundingSelections,
  importTokenAddresses = [],
  maxSlippageBps = DEFAULT_MAX_SLIPPAGE_BPS,
  tickSpacing,
  hooks,
  poolId,
}) {
  const normalizedWallet = ethers.getAddress(walletAddress);
  const fundingUniverse = await enrichWalletAssets({
    network,
    walletAddress: normalizedWallet,
    includeTokenAddresses: importTokenAddresses,
  });
  const networkConfigForTokens = getNetworkConfig(network);
  const provider = getProvider(networkConfigForTokens);
  const [token0, token1] = await Promise.all([
    getTokenInfoFromChain(provider, token0Address, { nativeSymbol: networkConfigForTokens.nativeSymbol }),
    getTokenInfoFromChain(provider, token1Address, { nativeSymbol: networkConfigForTokens.nativeSymbol }),
  ]);
  const allPrices = await marketService.getAllPrices().catch(() => ({}));
  const poolContext = await resolvePoolContext({
    network,
    version,
    token0,
    token1,
    fee: Number(fee),
    tickSpacing,
    hooks,
    poolId,
    initialPrice: String(version).toLowerCase() === 'v4'
      ? resolveInitialPairPrice(token0, token1, allPrices)
      : null,
  });
  const currentPrice = poolContext.currentPrice;
  const { token0UsdPrice, token1UsdPrice } = computeTargetUsdPrices({
    token0,
    token1,
    currentPrice,
    allPrices,
  });

  const wrappedNative = getWrappedNativeToken(network);

  // Un pool v4 puede tener ETH nativo (address(0)) como currency. Para PLANEAR
  // — matchear activos de la wallet, buscar rutas, valuar — lo representamos
  // con su wrapped: son 1:1 y el router nunca entrega nativo, siempre WETH.
  // Al final del plan se agrega el unwrap de lo que haya que devolver a nativo.
  // Sin esto el lado nativo no lo puede fondear NADA (ni el ETH de la wallet,
  // cuyo id es 'native' y nunca matchea contra 0x000…0) y el plan queda
  // siempre a medio fondear.
  const nativeSide = isZeroAddress(token0.address)
    ? 'token0'
    : (isZeroAddress(token1.address) ? 'token1' : null);
  if (nativeSide && !wrappedNative) {
    throw buildFundingDomainError(
      'NATIVE_POOL_UNSUPPORTED_NETWORK',
      `No hay wrapped native configurado en ${networkConfigForTokens.label} para fondear un pool con ${networkConfigForTokens.nativeSymbol} nativo.`,
      { network }
    );
  }
  const planToken0 = nativeSide === 'token0' ? { ...wrappedNative, decimals: token0.decimals } : token0;
  const planToken1 = nativeSide === 'token1' ? { ...wrappedNative, decimals: token1.decimals } : token1;

  // El optimizador necesita conocer el wrapped native para tratar a `ETH`
  // como direct cuando WETH es uno de los lados del par.
  const optimalSelectionResult = buildOptimalFundingSelection({
    assets: fundingUniverse.assets,
    token0Address: planToken0.address,
    token1Address: planToken1.address,
    totalUsdTarget,
    targetWeightToken0Pct,
    wrappedNativeAddress: wrappedNative?.address || null,
  });

  const selectedAssets = buildSelectedFundingAssetsMap(
    fundingUniverse.assets,
    fundingSelections?.length
      ? fundingSelections
      : optimalSelectionResult.selection
  );

  const planned = await planFunding({
    fundingUniverse,
    selectedAssets,
    token0,
    token1,
    planToken0,
    planToken1,
    wrappedNative,
    nativeSide,
    nativeSymbol: networkConfigForTokens.nativeSymbol,
    token0UsdPrice,
    token1UsdPrice,
    totalUsdTarget,
    targetWeightToken0Pct,
    maxSlippageBps,
    networkConfig: poolContext.networkConfig,
    walletAddress: normalizedWallet,
    findRoute: ({ tokenIn, tokenOut, amountInRaw, pivotTokens }) => resolveBestRoute({
      provider,
      networkConfig: poolContext.networkConfig,
      tokenIn,
      tokenOut,
      amountInRaw,
      maxSlippageBps,
      pivotTokens,
    }),
  });
  if (planned.shortfall) {
    const { code, message, diagnostics, log } = planned.shortfall;
    logFundingFailure(code, log);
    throw buildFundingDomainError(code, message, diagnostics);
  }
  const {
    selectedFundingAssets,
    swapPlan,
    warnings,
    finalAmount0Raw,
    finalAmount1Raw,
    directValueUsd,
    swapValueUsd,
    finalValueUsd,
    nativeSettlement,
  } = planned;

  // Antes de devolver un plan firmable: lo que queda de nativo después del
  // fondeo tiene que cubrir el gas de las txs. Falla acá, con el usuario
  // todavía sin firmar nada, en vez de a mitad del plan con el swap ya pagado.
  assertNativeCoversGas({
    network: poolContext.networkConfig.id,
    nativeSymbol: poolContext.networkConfig.nativeSymbol,
    nativeBalanceRaw: fundingUniverse.gasReserve?.nativeBalanceRaw || 0n,
    selectedFundingAssets,
    gasReserveRaw: fundingUniverse.gasReserve?.reservedRaw || 0n,
  });

  return {
    network: poolContext.networkConfig.id,
    version: poolContext.version,
    walletAddress: normalizedWallet,
    token0,
    token1,
    currentPrice,
    sqrtPriceX96: poolContext.sqrtPriceX96 || null,
    poolExists: poolContext.poolExists !== false,
    initialTick: poolContext.initialTick ?? null,
    poolAddress: poolContext.poolAddress,
    poolId: poolContext.poolId,
    poolToken0Address: poolContext.poolToken0Address,
    poolToken1Address: poolContext.poolToken1Address,
    requestedTokenOrderReversed: poolContext.requestedTokenOrderReversed === true,
    tickSpacing: poolContext.tickSpacing,
    hooks: poolContext.hooks || ZERO_HOOKS_ADDRESS,
    fee: Number(fee),
    rangeLowerPrice: Number(rangeLowerPrice),
    rangeUpperPrice: Number(rangeUpperPrice),
    targetWeightToken0Pct: Number(targetWeightToken0Pct),
    gasReserve: fundingUniverse.gasReserve,
    availableFundingAssets: fundingUniverse.assets,
    usableFundingUsd: sumUsableFundingUsd(fundingUniverse.assets),
    selectedFundingAssets,
    fundingPlan: {
      totalUsdTarget: Number(totalUsdTarget),
      deployableUsd: Number(finalValueUsd.toFixed(2)),
      directValueUsd: Number(directValueUsd.toFixed(2)),
      swapValueUsd: Number(swapValueUsd.toFixed(2)),
      estimatedPoolValueUsd: Number(finalValueUsd.toFixed(2)),
      swapCount: swapPlan.length,
    },
    // El planner devuelve la selección óptima (calculada con
    // `buildOptimalFundingSelection`) por separado. Si el usuario manualmente
    // eligió un subset diferente, el cliente puede comparar ambos y mostrar
    // un botón "Usar recomendado" cuando minimice swaps.
    recommendedFundingSelection: optimalSelectionResult.selection,
    recommendedSwapCount: optimalSelectionResult.estimatedSwapCount,
    wrappedNativeAddress: wrappedNative?.address || null,
    nativeSettlement,
    swapPlan,
    expectedPostSwapBalances: {
      amount0: ethers.formatUnits(finalAmount0Raw, token0.decimals),
      amount0Raw: finalAmount0Raw.toString(),
      amount1: ethers.formatUnits(finalAmount1Raw, token1.decimals),
      amount1Raw: finalAmount1Raw.toString(),
    },
    warnings,
  };
}

async function getSuggestions({
  network,
  version,
  walletAddress,
  token0Address,
  token1Address,
  fee,
  totalUsdTarget,
  totalUsdHint,
  tickSpacing,
  hooks,
  poolId,
}) {
  try {
    const networkConfig = getNetworkConfig(network);
    const provider = getProvider(networkConfig);
    const knownTokens = getKnownTokens(network);
    const token0Info = knownTokens.find((t) => t.address.toLowerCase() === token0Address.toLowerCase())
      || await getTokenInfoFromChain(provider, token0Address);
    const token1Info = knownTokens.find((t) => t.address.toLowerCase() === token1Address.toLowerCase())
      || await getTokenInfoFromChain(provider, token1Address);
    const allPrices = await marketService.getAllPrices().catch(() => ({}));
    const poolContext = await resolvePoolContext({
      network,
      version,
      token0: token0Info,
      token1: token1Info,
      fee: Number(fee),
      tickSpacing,
      hooks,
      poolId,
      initialPrice: String(version).toLowerCase() === 'v4'
        ? resolveInitialPairPrice(token0Info, token1Info, allPrices)
        : null,
    });
    const balances = await enrichWalletAssets({
      network,
      walletAddress,
      includeTokenAddresses: [token0Info.address, token1Info.address],
    });

    const totalUsd = Number(totalUsdTarget ?? totalUsdHint ?? 0);
    const currentPrice = Number(poolContext.currentPrice);
    const volatileAsset = resolveVolatileAsset(token0Info.symbol, token1Info.symbol);
    const atr14 = await fetchAtr14(volatileAsset);
    const hasAtr = atr14 != null && atr14 > 0;
    const rangeSuggestions = computeRangeSuggestions(currentPrice, atr14, hasAtr);
    const ethUsdcRangeRecommendation = buildEthUsdcRangeRecommendation({
      token0Symbol: token0Info.symbol,
      token1Symbol: token1Info.symbol,
      atr14,
      currentPrice,
    });
    const { token0UsdPrice, token1UsdPrice } = computeTargetUsdPrices({
      token0: token0Info,
      token1: token1Info,
      currentPrice,
      allPrices,
    });
    const suggestions = rangeSuggestions.map((item) => {
      const token0Pct = computeToken0Pct(currentPrice, item.rangeLowerPrice, item.rangeUpperPrice);
      const amounts = totalUsd > 0
        ? computeAmountsFromWeight(
            token0Pct,
            totalUsd,
            token0UsdPrice,
            token1UsdPrice,
            token0Info.decimals,
            token1Info.decimals
          )
        : {
            amount0Desired: '0',
            amount1Desired: '0',
            amount0DesiredRaw: '0',
            amount1DesiredRaw: '0',
          };

      return {
        ...item,
        targetWeightToken0Pct: token0Pct,
        amount0Desired: amounts.amount0Desired,
        amount1Desired: amounts.amount1Desired,
      };
    });

    const token0Balance = balances.assets.find((asset) => asset.address?.toLowerCase() === token0Info.address.toLowerCase());
    const token1Balance = balances.assets.find((asset) => asset.address?.toLowerCase() === token1Info.address.toLowerCase());

    return {
      token0: {
        address: token0Info.address,
        symbol: token0Info.symbol,
        decimals: token0Info.decimals,
        balance: token0Balance?.balance || '0',
        balanceRaw: token0Balance?.balanceRaw || '0',
        usdPrice: token0UsdPrice,
      },
      token1: {
        address: token1Info.address,
        symbol: token1Info.symbol,
        decimals: token1Info.decimals,
        balance: token1Balance?.balance || '0',
        balanceRaw: token1Balance?.balanceRaw || '0',
        usdPrice: token1UsdPrice,
      },
      currentPrice: Number(currentPrice.toFixed(6)),
      volatileAsset,
      atr14: hasAtr ? Number(atr14.toFixed(4)) : null,
      ethUsdcRangeRecommendation,
      tickSpacing: poolContext.tickSpacing,
      hooks: poolContext.hooks || ZERO_HOOKS_ADDRESS,
      poolAddress: poolContext.poolAddress,
      poolId: poolContext.poolId,
      poolToken0Address: poolContext.poolToken0Address,
      poolToken1Address: poolContext.poolToken1Address,
      requestedTokenOrderReversed: poolContext.requestedTokenOrderReversed === true,
      validation: {
        poolExists: poolContext.poolExists !== false,
        // La política elegida decide si un delta exclusivo de swaps es viable.
        hooksSupported: !isLiquidityDeltaReturning(poolContext.hooks || ZERO_HOOKS_ADDRESS),
      },
      gasReserve: balances.gasReserve,
      suggestions,
    };
  } catch (err) {
    logger.error('smart_pool_creator_get_suggestions_failed', {
      walletAddress,
      token0Address,
      token1Address,
      error: err.message,
    });
    throw err;
  }
}

async function getWalletAssets({ network, walletAddress, importTokenAddresses = [] }) {
  const result = await enrichWalletAssets({
    network,
    walletAddress,
    includeTokenAddresses: importTokenAddresses,
  });
  return {
    network: result.network,
    walletAddress: result.walletAddress,
    gasReserve: result.gasReserve,
    assets: result.assets,
  };
}

/**
 * Wrapper delgado que reusa `buildFundingPlan` para el flujo de
 * increase-liquidity sobre una posición existente. La diferencia clave con
 * el flujo de create-position es que aquí el `targetWeightToken0Pct` NO lo
 * elige el usuario: lo derivamos del rango ya fijo de la posición y del
 * precio actual via `computeToken0Pct`.
 *
 * Si el precio está fuera del rango (rawWeight = 0 o 100), clampeamos a
 * 0.1/99.9 para que `buildFundingPlan` no rechace single-side y agregamos
 * un warning para que el modal informe al usuario.
 */
async function buildIncreaseLiquidityFundingPlan({
  network,
  version,
  walletAddress,
  token0Address,
  token1Address,
  fee,
  tickSpacing,
  hooks,
  poolId,
  rangeLowerPrice,
  rangeUpperPrice,
  currentPrice,
  totalUsdTarget,
  fundingSelections,
  importTokenAddresses = [],
  maxSlippageBps,
}) {
  const rawWeight = computeToken0Pct(
    Number(currentPrice || 0),
    Number(rangeLowerPrice),
    Number(rangeUpperPrice),
  );
  const targetWeightToken0Pct = Math.max(0.1, Math.min(99.9, rawWeight));

  const plan = await buildFundingPlan({
    network,
    version,
    walletAddress,
    token0Address,
    token1Address,
    fee,
    tickSpacing,
    hooks,
    poolId,
    totalUsdTarget,
    targetWeightToken0Pct,
    rangeLowerPrice,
    rangeUpperPrice,
    fundingSelections,
    importTokenAddresses,
    maxSlippageBps,
  });

  if (targetWeightToken0Pct !== rawWeight) {
    plan.warnings.push(
      'El precio actual está fuera del rango de la posición; el fondeo será de un solo lado.'
    );
  }
  return plan;
}

/**
 * Descubre que pools EXISTEN realmente on-chain para una red + version,
 * combinando los tokens conocidos con los fee tiers soportados.
 *
 * Existe porque hasta ahora el wizard dejaba elegir cualquier par + fee y el
 * usuario recien se enteraba de que el pool no existia al intentar crear la
 * posicion (el creador solo opera sobre pools existentes, tanto en v3 como
 * en v4). Ahora la UI puede ofrecer solo lo seleccionable.
 *
 * v3: se resuelve con `factory.getPool(t0, t1, fee)`; direccion cero = no existe.
 * v4: no hay factory — el poolId se computa determinsticamente y se comprueba
 *     que este inicializado mirando `slot0.sqrtPriceX96 > 0` en el StateView.
 *
 * Devuelve siempre los pools existentes, con `hasLiquidity` para que la UI
 * pueda advertir sobre los que estan vacios (crear ahi es valido pero el
 * swap de fondeo puede fallar por falta de profundidad).
 */
// Concurrencia acotada local: `mapConcurrent` vive en uniswap.service, que
// importar desde aca crearia un ciclo. Con 5 tokens son hasta 40 sondeos.
async function _probeConcurrent(items, limit, worker) {
  const out = new Array(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      out[index] = await worker(items[index]);
    }
  });
  await Promise.all(runners);
  return out;
}

async function discoverAvailablePools({ network, version }) {
  const networkConfig = getNetworkConfig(network);
  if (!networkConfig.versions.includes(version)) {
    throw new ValidationError(`La red ${networkConfig.label} no soporta ${version}`);
  }
  if (version !== 'v3' && version !== 'v4') {
    throw new ValidationError('Solo se pueden descubrir pools v3 o v4');
  }

  const provider = getProvider(networkConfig);
  const tokens = getKnownTokens(network);
  const fees = Object.keys(DEFAULT_V4_TICK_SPACING_BY_FEE).map(Number);

  // Todas las combinaciones par x fee. Con 5 tokens son 10 pares x 4 fees.
  const combos = [];
  for (let i = 0; i < tokens.length; i += 1) {
    for (let j = i + 1; j < tokens.length; j += 1) {
      for (const fee of fees) combos.push({ tokenA: tokens[i], tokenB: tokens[j], fee });
    }
  }

  // En v4 el ETH nativo es una currency valida, y el pool NATIVO/X es distinto
  // del WRAPPED/X: en Arbitrum el nativo tiene ~80x mas liquidez. Sondeamos
  // ambos y que el usuario elija con el dato a la vista.
  if (version === 'v4') {
    const wrapped = tokens.find((t) => t.isWrappedNative);
    if (wrapped) {
      const nativo = {
        symbol: networkConfig.nativeSymbol,
        address: ZERO_ADDRESS,
        decimals: 18,
        isNative: true,
      };
      for (const token of tokens) {
        if (token.address.toLowerCase() === wrapped.address.toLowerCase()) continue;
        for (const fee of fees) combos.push({ tokenA: nativo, tokenB: token, fee });
      }
    }
  }

  const factory = version === 'v3'
    ? onChainManager.getContract({
      runner: provider,
      address: ethers.getAddress(networkConfig.deployments.v3.eventSource),
      abi: V3_FACTORY_ABI,
    })
    : null;
  const stateView = version === 'v4'
    ? onChainManager.getContract({
      runner: provider,
      address: ethers.getAddress(networkConfig.deployments.v4.stateView),
      abi: V4_STATE_VIEW_ABI,
    })
    : null;

  const found = await _probeConcurrent(combos, 6, async ({ tokenA, tokenB, fee }) => {
    const ordered = sortTokensByAddress(tokenA, tokenB);
    const tickSpacing = DEFAULT_V4_TICK_SPACING_BY_FEE[fee];
    const base = {
      version,
      network: networkConfig.id,
      fee,
      tickSpacing,
      token0: { symbol: ordered.token0.symbol, address: ordered.token0.address, decimals: ordered.token0.decimals },
      token1: { symbol: ordered.token1.symbol, address: ordered.token1.address, decimals: ordered.token1.decimals },
      label: `${ordered.token0.symbol}/${ordered.token1.symbol}`,
      isNative: Boolean(tokenA.isNative || tokenB.isNative),
    };

    try {
      if (version === 'v3') {
        const poolAddress = await factory.getPool(ordered.token0.address, ordered.token1.address, fee);
        if (!poolAddress || poolAddress === ethers.ZeroAddress) return null;
        const pool = onChainManager.getContract({ runner: provider, address: poolAddress, abi: V3_POOL_ABI });
        const [slot0, liquidity] = await Promise.all([
          pool.slot0(),
          pool.liquidity().catch(() => 0n),
        ]);
        if (!slot0?.sqrtPriceX96 || BigInt(slot0.sqrtPriceX96) <= 0n) return null;
        return { ...base, poolAddress, poolId: null, hasLiquidity: BigInt(liquidity) > 0n };
      }

      const poolId = computeV4PoolId({
        currency0: ordered.token0.address,
        currency1: ordered.token1.address,
        fee,
        tickSpacing,
        hooks: normalizeHooksAddress(null),
      });
      const slot0 = await stateView.getSlot0(poolId);
      if (!slot0?.sqrtPriceX96 || BigInt(slot0.sqrtPriceX96) <= 0n) return null;
      const liquidity = await stateView.getLiquidity(poolId).catch(() => 0n);
      return { ...base, poolAddress: null, poolId, hasLiquidity: BigInt(liquidity) > 0n };
    } catch (err) {
      // Un pool inexistente hace revert en getSlot0; no es un error a propagar.
      logger.debug?.('discover_pools_probe_failed', {
        network: networkConfig.id, version, fee, pair: base.label, error: err.message,
      });
      return null;
    }
  });

  const dynamicPools = networkConfig.id === 'robinhood' && version === 'v4'
    ? await discoverRobinhoodDynamicPools(stateView)
    : [];
  const pools = [...found.filter(Boolean), ...dynamicPools]
    .sort((a, b) => (Number(b.hasLiquidity) - Number(a.hasLiquidity)) || (a.fee - b.fee));

  logger.info('discover_pools_completed', {
    network: networkConfig.id, version, probed: combos.length, found: pools.length,
  });
  return { network: networkConfig.id, version, pools };
}

module.exports = {
  DEFAULT_MAX_SLIPPAGE_BPS,
  DEFAULT_V4_TICK_SPACING_BY_FEE,
  MIN_SWAP_USD,
  buildAutoFundingSelection,
  buildEthUsdcRangeRecommendation,
  buildOptimalFundingSelection,
  buildFundingPlan,
  buildIncreaseLiquidityFundingPlan,
  computeAmountsFromWeight,
  computeRangeSuggestions,
  discoverAvailablePools,
  computeToken0Pct,
  getCanonicalUsdcToken,
  getKnownTokens,
  getSuggestions,
  getWrappedNativeToken,
  getWalletAssets,
  orientPriceToSelectedOrder,
  orientRangeToCanonicalOrder,
  pickTargetTokenByUsdDeficit,
  resolveBestDirectRoute,
  resolveEffectiveFundingTargetUsd,
  resolveBestRoute,
  sortTokensByAddress,
  sumSelectedFundingUsd,
  sumUsableFundingUsd,
};

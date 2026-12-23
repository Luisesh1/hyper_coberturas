import { clearSession, getToken } from './sessionStore';
import { createHttpClient } from '../shared/api/httpClient';

const BASE_URL = import.meta.env.VITE_API_URL || '/api';

function buildQueryString(params) {
  const qs = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value != null && value !== '') qs.set(key, String(value));
  }
  return qs.size ? `?${qs.toString()}` : '';
}

// Sólo en dev: forwardea errores HTTP del cliente al buffer del DevLogPanel
// para que aparezcan correlacionados con los del server vía requestId.
// En build de producción este import lo elimina Vite por tree-shaking.
let _devOnHttpError = null;
if (import.meta.env.DEV) {
  // Carga dinámica para no bloquear el bundle si el módulo no existe.
  import('../dev/devLogBuffer').then(({ devLogBuffer }) => {
    _devOnHttpError = (err, ctx) => {
      const status = Number(err?.status ?? ctx?.status ?? 0);
      devLogBuffer.enqueue({
        level: status >= 500 ? 'error' : 'warn',
        source: 'client_http',
        message: `${ctx?.method || 'REQ'} ${ctx?.path || ''} → ${status || err?.code || 'ERR'}`,
        status,
        code: err?.code || null,
        requestId: err?.requestId || null,
        detailMessage: err?.message || null,
        details: err?.details || null,
      });
    };
  }).catch(() => { /* noop si el módulo no está disponible */ });
}

// Exportado para los clientes de API por módulo (p. ej. Opciones ›
// Estrategias/Backtesting en `pages/Options/optionsAutomationApi.js`).
export const request = createHttpClient({
  baseUrl: BASE_URL,
  getToken,
  onUnauthorized: clearSession,
  onHttpError: (err, ctx) => { if (_devOnHttpError) _devOnHttpError(err, ctx); },
});

// ------------------------------------------------------------------
// Auth
// ------------------------------------------------------------------
export const authApi = {
  login: ({ username, password }) => request('POST', '/auth/login', { username, password }),
  me:    ()                       => request('GET',  '/auth/me'),
};

// ------------------------------------------------------------------
// Permiso a un agente (pantalla de consentimiento)
// ------------------------------------------------------------------
export const agentConsentApi = {
  preview: (authRequest, options)            => request('POST', '/agent-access/consent', { request: authRequest }, options),
  decide:  (authRequest, ticket, decision)   => request('POST', '/agent-access/consent/decision', { request: authRequest, ticket, decision }),
};

// Ajustes › Acceso de agentes
export const agentAccessApi = {
  status: ()   => request('GET', '/agent-access/status'),
  grants: ()   => request('GET', '/agent-access/grants'),
  revoke: (id) => request('DELETE', `/agent-access/grants/${encodeURIComponent(id)}`),
};

// ------------------------------------------------------------------
// Usuarios (gestión por superuser)
// ------------------------------------------------------------------
export const usersApi = {
  getAll:    ()               => request('GET',  '/users'),
  create:    (data)           => request('POST', '/users', data),
  getById:   (id)             => request('GET',  `/users/${id}`),
  update:    (id, data)       => request('PUT',  `/users/${id}`, data),
  setActive: (id, active)     => request('PUT',  `/users/${id}/active`, { active }),
  setRole:   (id, role)       => request('PUT',  `/users/${id}/role`, { role }),
};

// ------------------------------------------------------------------
// Market
// ------------------------------------------------------------------
export const marketApi = {
  getContexts: () => request('GET', '/market/contexts'),
  getCandles: ({ asset, timeframe = '15m', limit = 300, datasource = 'hyperliquid', startTime, endTime } = {}) =>
    request('GET', `/market/candles${buildQueryString({ asset, timeframe, limit, datasource, startTime, endTime })}`),
  getOptionExpiries: (underlying) =>
    request('GET', `/market/options/expiries${buildQueryString({ underlying })}`),
  getOptionStrikes: (underlying, expiry, { retry } = {}) =>
    request('GET', `/market/options/strikes${buildQueryString({ underlying, expiry, retry: retry ? '1' : null })}`),
  getOptionCandles: ({ instrument, timeframe, startTime, endTime } = {}) =>
    request('GET', `/market/options/candles${buildQueryString({ instrument, timeframe, startTime, endTime })}`),
  getCatalog: () => request('GET', '/market/catalog'),
  getTopByVolume: ({ datasource = 'binance', window = '1d', limit = 20 } = {}) =>
    request('GET', `/market/top-volume${buildQueryString({ datasource, window, limit })}`),
};

// ------------------------------------------------------------------
// Trading
// ------------------------------------------------------------------
export const tradingApi = {
  getAccount:    ({ accountId, refresh } = {}) =>
    request('GET', `/trading/account${buildQueryString({ accountId, refresh: refresh ? '1' : null })}`),
  getOpenOrders: ({ accountId, refresh } = {}) =>
    request('GET', `/trading/orders${buildQueryString({ accountId, refresh: refresh ? '1' : null })}`),

  openPosition: ({ accountId, asset, side, size, leverage, marginMode, limitPrice }) =>
    request('POST', '/trading/open', { accountId, asset, side, size, leverage, marginMode, limitPrice }),

  closePosition: ({ accountId, asset, size }) =>
    request('POST', '/trading/close', { accountId, asset, size }),

  cancelOrder: (asset, oid, { accountId } = {}) =>
    request('DELETE', `/trading/orders/${asset}/${oid}${buildQueryString({ accountId })}`),

  setSLTP: ({ accountId, asset, side, size, slPrice, tpPrice }) =>
    request('POST', '/trading/sltp', { accountId, asset, side, size, slPrice, tpPrice }),
};

// ------------------------------------------------------------------
// Hedge
// ------------------------------------------------------------------
export const hedgeApi = {
  getAll:  ({ accountId } = {}) =>
    request('GET', `/hedge${buildQueryString({ accountId })}`),
  getById: (id) => request('GET', `/hedge/${id}`),

  create: ({ accountId, asset, entryPrice, exitPrice, size, leverage, label, direction }) =>
    request('POST', '/hedge', { accountId, asset, entryPrice, exitPrice, size, leverage, label, direction }),

  cancel: (id) => request('DELETE', `/hedge/${id}`),
};

// ------------------------------------------------------------------
// Settings
// ------------------------------------------------------------------
export const settingsApi = {
  get:          ()                  => request('GET',  '/settings'),
  saveTelegram: ({ token, chatId }) => request('PUT',  '/settings/telegram', { token, chatId }),
  testTelegram: ()                  => request('POST', '/settings/telegram/test'),
  getWallet:    ()                  => request('GET',  '/settings/wallet'),
  getEtherscan: ()                  => request('GET',  '/settings/etherscan'),
  saveWallet:   ({ privateKey, address }) =>
    request('PUT', '/settings/wallet', { privateKey, address }),
  getHyperliquidAccounts: (refreshAccountId) =>
    request('GET', `/settings/hyperliquid-accounts${buildQueryString({ refreshAccountId })}`),
  getHyperliquidAccountSummary: (accountId, { refresh = false } = {}) =>
    request('GET', `/settings/hyperliquid-accounts/${accountId}/summary${buildQueryString({ refresh: refresh ? '1' : null })}`),
  createHyperliquidAccount: ({ alias, address, privateKey, isDefault, purpose }) =>
    request('POST', '/settings/hyperliquid-accounts', { alias, address, privateKey, isDefault, purpose }),
  // 'hedge', 'bots' o null (sin asignar).
  setHyperliquidAccountPurpose: (id, purpose) =>
    request('PUT', `/settings/hyperliquid-accounts/${id}/purpose`, { purpose }),
  updateHyperliquidAccount: (id, { alias, address, privateKey, isDefault }) =>
    request('PUT', `/settings/hyperliquid-accounts/${id}`, { alias, address, privateKey, isDefault }),
  setDefaultHyperliquidAccount: (id) =>
    request('PUT', `/settings/hyperliquid-accounts/${id}/default`, {}),
  deleteHyperliquidAccount: (id) =>
    request('DELETE', `/settings/hyperliquid-accounts/${id}`),
  saveEtherscan: ({ apiKey })       => request('PUT', '/settings/etherscan', { apiKey }),
  testEtherscan: ()                 => request('POST', '/settings/etherscan/test'),
  getAlchemy:    ()                 => request('GET',  '/settings/alchemy'),
  saveAlchemy:   ({ apiKey })       => request('PUT',  '/settings/alchemy', { apiKey }),
  testAlchemy:   ()                 => request('POST', '/settings/alchemy/test'),
  getDrpc:       ()                 => request('GET',  '/settings/drpc'),
  saveDrpc:      ({ apiKey })       => request('PUT',  '/settings/drpc', { apiKey }),
  deleteDrpc:    ()                 => request('DELETE', '/settings/drpc'),
  testDrpc:      ()                 => request('POST', '/settings/drpc/test', {}, { timeoutMs: 60_000 }),
  getDeltaNeutralRiskControls: ()   => request('GET',  '/settings/delta-neutral-risk-controls'),
  saveDeltaNeutralRiskControls: ({
    riskPauseLiqDistancePct,
    marginTopUpLiqDistancePct,
    maxAutoTopUpsPer24h,
    minAutoTopUpCapUsd,
    autoTopUpCapPctOfInitial,
    minAutoTopUpFloorUsd,
  }) =>
    request('PUT', '/settings/delta-neutral-risk-controls', {
      riskPauseLiqDistancePct,
      marginTopUpLiqDistancePct,
      maxAutoTopUpsPer24h,
      minAutoTopUpCapUsd,
      autoTopUpCapPctOfInitial,
      minAutoTopUpFloorUsd,
    }),
  getDeltaNeutralTopUpCounters: () =>
    request('GET', '/settings/delta-neutral-top-up-counters'),
  resetDeltaNeutralTopUpCounter: (protectionId) =>
    request('POST', `/settings/delta-neutral-top-up-counters/${protectionId}/reset`, {}),
  getChartIndicators: () =>
    request('GET', '/settings/chart-indicators'),
  saveChartIndicators: (config) =>
    request('PUT', '/settings/chart-indicators', config),
  getChartAlertMarkers: () =>
    request('GET', '/settings/chart-alert-markers'),
  saveChartAlertMarkers: ({ items }) =>
    request('PUT', '/settings/chart-alert-markers', { items }),
  getChartDrawings: (symbol) =>
    request('GET', `/settings/chart-drawings/${encodeURIComponent(symbol)}`),
  saveChartDrawings: (symbol, drawings) =>
    request('PUT', `/settings/chart-drawings/${encodeURIComponent(symbol)}`, { drawings }),
  // Binance Opciones: una cuenta por usuario. El secret nunca vuelve al
  // navegador; enviarlo vacío al editar conserva el guardado.
  getBinanceOptions:    ()  => request('GET',    '/settings/binance-options'),
  saveBinanceOptions:   ({ alias, apiKey, apiSecret }) =>
    request('PUT', '/settings/binance-options', { alias, apiKey, apiSecret }),
  deleteBinanceOptions: ()  => request('DELETE', '/settings/binance-options'),
  testBinanceOptions:   ()  => request('POST',   '/settings/binance-options/test'),
  getOptionsLimits:     ()  => request('GET',    '/settings/options-limits'),
  saveOptionsLimits:    ({ maxMarginUsdt, maxDailyLossUsdt, maxLiveStrategies, notifyTelegram }) =>
    request('PUT', '/settings/options-limits', { maxMarginUsdt, maxDailyLossUsdt, maxLiveStrategies, notifyTelegram }),
};

// ------------------------------------------------------------------
// Opciones (Binance European Options): mercado público y trading manual
// ------------------------------------------------------------------
export const optionsApi = {
  getUnderlyings: ()                       => request('GET', '/options/underlyings'),
  getChain:       ({ underlying, expiry } = {}) =>
    request('GET', `/options/chain${buildQueryString({ underlying, expiry })}`),
  getAccount:     ()                       => request('GET', '/options/account'),
  getPositions:   ()                       => request('GET', '/options/positions'),
  getOpenOrders:  ()                       => request('GET', '/options/orders/open'),
  placeOrder:     ({ symbol, side, quantity, price, postOnly, reduceOnly }) =>
    request('POST', '/options/orders', { symbol, side, quantity, price, postOnly, reduceOnly }),
  cancelOrder:    (symbol, orderId)        =>
    request('DELETE', `/options/orders/${encodeURIComponent(symbol)}/${encodeURIComponent(orderId)}`),
  getTrades:      ({ days = 30 } = {})     => request('GET', `/options/trades${buildQueryString({ days })}`),
  // Quita el bloqueo de un subyacente de un bot por alertas. → bot actualizado
  unblockAutoBot: (id, underlying)         =>
    request('POST', `/options/auto-bots/${encodeURIComponent(id)}/unblock`, { underlying }),
};

// ------------------------------------------------------------------
// Uniswap
// ------------------------------------------------------------------
export const uniswapApi = {
  getMeta: () => request('GET', '/uniswap/meta'),
  scanPools: ({ wallet, network, version }) =>
    request('POST', '/uniswap/pools/scan', { wallet, network, version }),
  listProtectedPools: () => request('GET', '/uniswap/protected-pools'),
  refreshProtectedPools: () => request('POST', '/uniswap/protected-pools/refresh', {}),
  createProtectedPool: ({
    pool,
    accountId,
    leverage,
    configuredNotionalUsd,
    valueMultiplier,
    stopLossDifferencePct,
    protectionMode,
    reentryBufferPct,
    flipCooldownSec,
    maxSequentialFlips,
    breakoutConfirmDistancePct,
    breakoutConfirmDurationSec,
    bandMode,
    baseRebalancePriceMovePct,
    rebalanceIntervalSec,
    targetHedgeRatio,
    minRebalanceNotionalPct,
    maxSlippageBps,
    twapMinNotionalUsd,
  }) =>
    request('POST', '/uniswap/protected-pools', {
      pool,
      accountId,
      leverage,
      configuredNotionalUsd,
      valueMultiplier,
      stopLossDifferencePct,
      protectionMode,
      reentryBufferPct,
      flipCooldownSec,
      maxSequentialFlips,
      breakoutConfirmDistancePct,
      breakoutConfirmDurationSec,
      bandMode,
      baseRebalancePriceMovePct,
      rebalanceIntervalSec,
      targetHedgeRatio,
      minRebalanceNotionalPct,
      maxSlippageBps,
      twapMinNotionalUsd,
    }),
  deactivateProtectedPool: (id) =>
    request('POST', `/uniswap/protected-pools/${id}/deactivate`, {}),
  prepareClaimFees: ({ network, version, positionIdentifier, walletAddress }) =>
    request('POST', '/uniswap/claim-fees/prepare', { network, version, positionIdentifier, walletAddress }),
  finalizeClaimFees: ({ network, version, positionIdentifier, walletAddress, txHash }) =>
    request('POST', '/uniswap/claim-fees/finalize', { network, version, positionIdentifier, walletAddress, txHash }),
  preparePositionAction: (action, payload) =>
    request('POST', `/uniswap/${action}/prepare`, payload, { timeoutMs: 120_000 }),
  finalizePositionAction: (action, payload) =>
    request('POST', `/uniswap/${action}/finalize`, payload, { timeoutMs: 30_000 }),
  // Redespliegue v3 en dos fases: la fase 1 minada se registra, la fase 2
  // (mint) se prepara con el precio de ese momento, o se abandona.
  recordRedeployWithdrawn: (payload) => request('POST', '/uniswap/redeploys', payload, { timeoutMs: 120_000 }),
  listRedeploys: ({ walletAddress } = {}) => request(
    'GET',
    `/uniswap/redeploys${walletAddress ? `?walletAddress=${encodeURIComponent(walletAddress)}` : ''}`
  ),
  prepareRedeployMint: (id, { slippageBps } = {}) => request(
    'POST',
    `/uniswap/redeploys/${id}/prepare-mint`,
    slippageBps ? { slippageBps } : {},
    { timeoutMs: 120_000 }
  ),
  abandonRedeploy: (id) => request('POST', `/uniswap/redeploys/${id}/abandon`, {}),
  // En cuanto la wallet devuelve el hash del mint: así un reintento nunca
  // prepara un segundo mint.
  markRedeployMintSent: (id, txHash) => request('POST', `/uniswap/redeploys/${id}/mint-sent`, { txHash }),
  prepareIncreaseLiquidity: (payload) => request('POST', '/uniswap/increase-liquidity/prepare', payload),
  finalizeIncreaseLiquidity: (payload) => request('POST', '/uniswap/increase-liquidity/finalize', payload, { timeoutMs: 240_000 }),
  prepareDecreaseLiquidity: (payload) => request('POST', '/uniswap/decrease-liquidity/prepare', payload),
  finalizeDecreaseLiquidity: (payload) => request('POST', '/uniswap/decrease-liquidity/finalize', payload, { timeoutMs: 240_000 }),
  prepareCollectFees: (payload) => request('POST', '/uniswap/collect-fees/prepare', payload),
  finalizeCollectFees: (payload) => request('POST', '/uniswap/collect-fees/finalize', payload, { timeoutMs: 240_000 }),
  prepareReinvestFees: (payload) => request('POST', '/uniswap/reinvest-fees/prepare', payload),
  finalizeReinvestFees: (payload) => request('POST', '/uniswap/reinvest-fees/finalize', payload, { timeoutMs: 240_000 }),
  prepareModifyRange: (payload) => request('POST', '/uniswap/modify-range/prepare', payload),
  finalizeModifyRange: (payload) => request('POST', '/uniswap/modify-range/finalize', payload, { timeoutMs: 240_000 }),
  prepareRebalance: (payload) => request('POST', '/uniswap/rebalance/prepare', payload),
  finalizeRebalance: (payload) => request('POST', '/uniswap/rebalance/finalize', payload, { timeoutMs: 240_000 }),
  prepareCreatePosition: (payload) => request('POST', '/uniswap/create-position/prepare', payload),
  finalizeCreatePosition: (payload) => request('POST', '/uniswap/create-position/finalize', payload, { timeoutMs: 240_000 }),
  smartCreateSuggest: ({
    network,
    version,
    walletAddress,
    token0Address,
    token1Address,
    fee,
    totalUsdHint,
    totalUsdTarget,
    tickSpacing,
    hooks,
    poolId,
    v4DynamicFeeHookVersionId,
  }) =>
    request('POST', '/uniswap/smart-create/suggest', {
      network,
      version,
      walletAddress,
      token0Address,
      token1Address,
      fee,
      ...(totalUsdHint != null ? { totalUsdHint } : {}),
      ...(totalUsdTarget != null ? { totalUsdTarget } : {}),
      ...(tickSpacing != null ? { tickSpacing } : {}),
      ...(hooks ? { hooks } : {}),
      ...(poolId ? { poolId } : {}),
      ...(v4DynamicFeeHookVersionId != null ? { v4DynamicFeeHookVersionId } : {}),
    }),
  // `version` importa: en v4 el catalogo ofrece ETH nativo en vez de WETH.
  getSmartCreateTokenList: (network, version = 'v3') =>
    request('GET', `/uniswap/smart-create/token-list?network=${encodeURIComponent(network)}&version=${encodeURIComponent(version)}`),
  // Pools que existen on-chain para esa red + version.
  getSmartCreatePools: ({ network, version }) =>
    request('GET', `/uniswap/smart-create/pools?network=${encodeURIComponent(network)}&version=${encodeURIComponent(version)}`),
  getSmartCreateAssets: ({ network, walletAddress, importTokenAddresses = [] }) => {
    const params = new URLSearchParams();
    params.set('network', network);
    params.set('walletAddress', walletAddress);
    if (importTokenAddresses.length) {
      params.set('importTokenAddresses', importTokenAddresses.join(','));
    }
    return request('GET', `/uniswap/smart-create/assets?${params.toString()}`);
  },
  smartCreateFundingPlan: (payload) =>
    request('POST', '/uniswap/smart-create/funding-plan', payload),
  smartIncreaseLiquidityFundingPlan: (payload) =>
    request('POST', '/uniswap/increase-liquidity/funding-plan', payload),
  getOperation: (id) => request('GET', `/uniswap/operations/${id}`),
};

// ------------------------------------------------------------------
// LP Orchestrator
// ------------------------------------------------------------------
export const lpOrchestratorApi = {
  list: ({ includeArchived = false } = {}) => {
    const qs = includeArchived ? '?includeArchived=true' : '';
    return request('GET', `/lp-orchestrators${qs}`);
  },
  getById: (id) => request('GET', `/lp-orchestrators/${id}`),
  create: (payload) => request('POST', '/lp-orchestrators', payload),
  // Wizard unificado: dry-run de la cobertura, intención previa a la firma y
  // commit idempotente de la saga.
  preflightProtection: (payload) =>
    request('POST', '/lp-orchestrators/preflight-protection', payload, { timeoutMs: 30_000 }),
  createIntent: (plan) => request('POST', '/lp-orchestrators/create-intent', { plan }),
  commitIntent: (payload) =>
    request('POST', '/lp-orchestrators/commit-intent', payload, { timeoutMs: 120_000 }),
  // Reintenta cobertura + orquestador sobre el LP de una creación compensada.
  retryCommit: (operationKey, protection = null) =>
    request('POST', '/lp-orchestrators/retry-commit', {
      operationKey,
      ...(protection ? { protection } : {}),
    }, { timeoutMs: 120_000 }),
  // Adopción de un LP existente por un orquestador nuevo (sin firmas).
  listAdoptionCandidates: ({ network, walletAddress }) => {
    const params = new URLSearchParams({ network, walletAddress });
    return request('GET', `/lp-orchestrators/adoption-candidates?${params.toString()}`, null, { timeoutMs: 90_000 });
  },
  adoptExistingLp: (payload) =>
    request('POST', '/lp-orchestrators/adopt', payload, { timeoutMs: 120_000 }),
  listSegments: (id) => request('GET', `/lp-orchestrators/${id}/segments`),
  getSegment: (id, segmentId) => request('GET', `/lp-orchestrators/${id}/segments/${segmentId}`),
  evaluate: (id) => request('POST', `/lp-orchestrators/${id}/evaluate`, {}),
  reconcile: (id) => request('POST', `/lp-orchestrators/${id}/reconcile`, {}, { timeoutMs: 60_000 }),
  attachLp: (id, payload) => request('POST', `/lp-orchestrators/${id}/attach-lp`, payload),
  listAdoptableLps: (id) => request('GET', `/lp-orchestrators/${id}/adoptable-lps`, null, { timeoutMs: 60_000 }),
  adoptLp: (id, { positionIdentifier, protectionConfig } = {}) =>
    request('POST', `/lp-orchestrators/${id}/adopt-lp`, { positionIdentifier, protectionConfig }),
  // kill-lp / record-tx-finalized escanean la wallet on-chain y pueden
  // apagar la cobertura: con un RPC lento superan holgadamente 30s.
  recordTxFinalized: (id, payload) =>
    request('POST', `/lp-orchestrators/${id}/record-tx-finalized`, payload, { timeoutMs: 180_000 }),
  actionStarted: (id, action) =>
    request('POST', `/lp-orchestrators/${id}/action-started`, { action }),
  killLp: (id, { mode = 'auto', archiveAfter = false } = {}) =>
    request('POST', `/lp-orchestrators/${id}/kill-lp`, { mode, archiveAfter }, { timeoutMs: 180_000 }),
  archive: (id) => request('POST', `/lp-orchestrators/${id}/archive`, {}, { timeoutMs: 90_000 }),
  updateConfig: (id, { strategyConfig, protectionConfig } = {}) =>
    request('PATCH', `/lp-orchestrators/${id}/config`, { strategyConfig, protectionConfig }),
  getActionLog: (id, { limit } = {}) => {
    const qs = limit ? `?limit=${limit}` : '';
    return request('GET', `/lp-orchestrators/${id}/action-log${qs}`);
  },
  getProtectionOps: (id, { limit } = {}) => {
    const qs = limit ? `?limit=${limit}` : '';
    return request('GET', `/lp-orchestrators/${id}/protection-ops${qs}`);
  },
};

// ------------------------------------------------------------------
// Smart Contract Registry
// ------------------------------------------------------------------
export const smartContractRegistryApi = {
  list: () => request('GET', '/smart-contracts'),
  listVerifiedHooks: (network) => request(
    'GET',
    `/smart-contracts/verified-hooks?network=${encodeURIComponent(network)}`
  ),
  listCatalog: (network) => request(
    'GET',
    `/smart-contracts/catalog?network=${encodeURIComponent(network)}`
  ),
  planDeployment: (name, network) => request('POST', `/smart-contracts/catalog/${encodeURIComponent(name)}/plan`, { network }),
  adoptDeployment: (name, network, txHash) => request(
    'POST',
    `/smart-contracts/catalog/${encodeURIComponent(name)}/adopt`,
    txHash ? { network, txHash } : { network }
  ),
  createContract: (payload) => request('POST', '/smart-contracts', payload),
  createVersion: (contractId, payload) => request('POST', `/smart-contracts/${contractId}/versions`, payload),
  recordDeployment: (versionId, payload) => request('POST', `/smart-contracts/versions/${versionId}/deployments`, payload),
  verifyVersion: (versionId, network) => request('POST', `/smart-contracts/versions/${versionId}/verify`, { network }),
};

// ------------------------------------------------------------------
// Metricas por wallet (pagina /metricas)
// ------------------------------------------------------------------
export const walletMetricsApi = {
  list: ({ includeArchived = false } = {}) =>
    request('GET', `/wallet-metrics${buildQueryString({ includeArchived: includeArchived ? 1 : undefined })}`),
  getSnapshots: ({ ids, startAt } = {}) =>
    request('GET', `/wallet-metrics/snapshots${buildQueryString({ ids: ids?.join(','), startAt })}`),
  get: (id) => request('GET', `/wallet-metrics/${id}`),
  // Lee todas las redes al momento: puede tardar.
  refresh: (id) => request('POST', `/wallet-metrics/${id}/refresh`, null, { timeoutMs: 240_000 }),
  archive: (id) => request('POST', `/wallet-metrics/${id}/archive`),
  unarchive: (id) => request('POST', `/wallet-metrics/${id}/unarchive`),
};

// ------------------------------------------------------------------
// Strategies / Indicators / Bots
// ------------------------------------------------------------------
export const strategiesApi = {
  list: () => request('GET', '/strategies'),
  getById: (id) => request('GET', `/strategies/${id}`),
  create: (payload) => request('POST', '/strategies', payload),
  update: (id, payload) => request('PUT', `/strategies/${id}`, payload),
  remove: (id) => request('DELETE', `/strategies/${id}`),
  validateDraft: (payload = {}) => request('POST', '/strategies/validate-draft', payload),
  validate: (id, payload = {}) => request('POST', `/strategies/${id}/validate`, payload),
  backtest: (id, payload = {}) => request('POST', `/strategies/${id}/backtest`, payload),
  listVersions: (id) => request('GET', `/strategies/${id}/versions`),
  saveVersion: (id, payload = {}) => request('POST', `/strategies/${id}/versions`, payload),
  getVersion: (versionId) => request('GET', `/strategies/versions/${versionId}`),
  diffVersions: (a, b) => request('GET', `/strategies/versions/${a}/diff/${b}`),
};

// La guía del contrato v2 con sus plantillas, y lo que declara un código (para el formulario de parámetros).
export const strategyGuideApi = {
  get: ({ signal } = {}) => request('GET', '/strategy-guide', null, { signal }),
  describe: (scriptSource, { signal } = {}) => request('POST', '/strategy-guide/describe', { scriptSource }, { signal }),
};

export const indicatorsApi = {
  list: () => request('GET', '/indicators'),
  create: (payload) => request('POST', '/indicators', payload),
  update: (id, payload) => request('PUT', `/indicators/${id}`, payload),
  remove: (id) => request('DELETE', `/indicators/${id}`),
};

export const botsApi = {
  list: () => request('GET', '/bots'),
  getById: (id) => request('GET', `/bots/${id}`),
  // { parityEnabled }: si el servidor tiene encendida la ejecución nueva (BOTS_PARITY_ENABLED).
  getConfig: () => request('GET', '/bots/config'),
  create: (payload) => request('POST', '/bots', payload),
  update: (id, payload) => request('PUT', `/bots/${id}`, payload),
  remove: (id) => request('DELETE', `/bots/${id}`),
  duplicate: (id) => request('POST', `/bots/${id}/duplicate`, {}),
  // Le asigna `strategyVersionId`; sin ella, guarda antes el borrador actual de su estrategia
  // como versión. `acceptParity`: la persona ha visto lo que cambia al pasar a la ejecución nueva.
  updateVersion: (id, { strategyVersionId, acceptParity = false } = {}) => request('POST', `/bots/${id}/update-version`, { strategyVersionId, acceptParity }),
  // `updatedAt`: el del bot que se le enseñó al usuario; si ya cambió, el servidor lo rechaza.
  // `waiverReason`: sin cumplir los requisitos para operar en real, por qué se activa igualmente.
  // `password`: la de la persona, otra vez (activar pone dinero real a operar).
  activate: (id, updatedAt, { waiverReason, password } = {}) => request('POST', `/bots/${id}/activate`, {
    updatedAt, ...(waiverReason && { waiverReason }), ...(password && { password }),
  }),
  pause: (id) => request('POST', `/bots/${id}/pause`, {}),
  stop: (id) => request('POST', `/bots/${id}/stop`, {}),
  getRuns: (id) => request('GET', `/bots/${id}/runs`),
  // Para la gráfica, de un bot real o una sombra: las `limit` más recientes antes de `before`.
  getOperations: (id, { limit, before, beforeId, signal } = {}) => request('GET', `/bots/${id}/operations${buildQueryString({ limit, before, beforeId })}`, null, { signal }),
};

export const backtestingApi = {
  // Solo: 10 s de espera por memoria, las velas y 3 simulaciones de 8 s. El resto
  // del plazo es para esperar a otros tres que también estén en pantalla.
  simulate: (payload, { signal } = {}) => request('POST', '/backtesting/simulate', payload, {
    signal,
    timeoutMs: 120_000,
    timeoutMessage: 'Sin respuesta en 2 minutos. El resultado no se guarda: vuelve a ejecutarlo en un momento.',
  }),
};

// ------------------------------------------------------------------
// Laboratorio: pruebas, decisiones y simulación en la gráfica
// ------------------------------------------------------------------
export const labApi = {
  // { versionId | strategyId, config, hypothesis, params, repeat }. Con strategyId guarda antes el borrador.
  // Barrido: kind 'sweep' y ranges; walk-forward: kind 'walk_forward', ranges, windows y trainPct.
  createExperiment: (payload) => request('POST', '/lab/experiments', payload),
  // { items, nextCursor, queue }. Los cambios llegan por WebSocket (lab_event): no hace falta sondear.
  listExperiments: ({ strategyId, status, cursor } = {}) =>
    request('GET', `/lab/experiments${buildQueryString({ strategyId, status, cursor })}`),
  getExperiment: (id) => request('GET', `/lab/experiments/${id}`),
  cancelExperiment: (id) => request('POST', `/lab/experiments/${id}/cancel`, {}),
  // Cartera con todos sus activos terminados: la combina otra vez sin repetir ninguna prueba.
  // 409 PORTFOLIO_LEGS_INCOMPLETE si falta alguno. Devuelve la prueba, ya combinada.
  // Combina en la misma petición hasta 12 activos y un detalle de hasta 16 MB: como getPortfolio, 2 min.
  recombineExperiment: (id) => request('POST', `/lab/experiments/${id}/recombine`, {}, { timeoutMs: 120_000 }),
  // Con operaciones y curva: hasta 16 MB. El servidor corta el envío a los 2 minutos.
  getRun: (id, { signal } = {}) => request('GET', `/lab/runs/${id}`, null, { signal, timeoutMs: 120_000 }),
  compareRuns: (runIds) => request('POST', '/lab/runs/compare', { runIds }),
  // Cartera: la curva de la cuenta, sus caídas, lo que aportó cada activo y sus operaciones.
  getPortfolio: (id, { signal } = {}) => request('GET', `/lab/experiments/${id}/portfolio`, null, { signal, timeoutMs: 120_000 }),
  // { contract, params, maxCombinations, reservedPct }: lo que se puede barrer de una versión.
  getSweepParams: (versionId) => request('GET', `/lab/versions/${versionId}/sweep`),
  // «Crear versión»: congela como versión la combinación de esa prueba de un barrido o walk-forward.
  createVersionFromRun: (runId) => request('POST', `/lab/runs/${runId}/version`, {}),
  listDecisions: (strategyId, { cursor } = {}) =>
    request('GET', `/lab/strategies/${strategyId}/decisions${buildQueryString({ cursor })}`),
  recordDecision: (strategyId, { versionId, decision, reason, experimentIds }) =>
    request('POST', `/lab/strategies/${strategyId}/decisions`, { versionId, decision, reason, experimentIds }),
  // Requisitos para operar en real: { ready, gates: [backtest, shadow, account] }.
  getGates: ({ versionId, asset, timeframe, accountId }) =>
    request('GET', `/lab/gates${buildQueryString({ versionId, asset, timeframe, accountId })}`),
  // Sombras: precios en vivo y dinero simulado, sin cuenta.
  // { items, nextCursor, activeCount }: de la más nueva a la más antigua, por páginas.
  listShadows: ({ strategyId, cursor, limit } = {}) => request('GET', `/lab/shadows${buildQueryString({ strategyId, cursor, limit })}`),
  // Los requisitos para pasar a real y el máximo de sombras a la vez: los lee cualquiera.
  getPolicy: () => request('GET', '/lab/policy'),
  startShadow: ({ versionId, config, equityUsd }) => request('POST', '/lab/shadows', { versionId, config, equityUsd }),
  stopShadow: (id) => request('POST', `/lab/shadows/${id}/stop`, {}),
  // Solo una detenida y sin solicitud pendiente: deja de verse; no se borra.
  archiveShadow: (id) => request('POST', `/lab/shadows/${id}/archive`, {}),
  // Paso a real: pedirlo (de una sombra) y que la persona lo apruebe o lo rechace.
  listLiveRequests: () => request('GET', '/lab/live-requests'),
  proposeLive: ({ shadowId, config, note }) => request('POST', '/lab/live-requests', { shadowId, ...(config && { config }), ...(note && { note }) }),
  // Crea el bot real en borrador. `confirm: true` siempre: lo confirma la persona en la pantalla.
  // Margen, stop loss y take profit los confirma la persona; sin stop loss, `acceptNoStopLoss`.
  // `password`: la de la persona, otra vez.
  approveLive: (id, { accountId, sizeUsd, leverage, maxDailyLossUsd, marginMode, stopLossPct, takeProfitPct, acceptNoStopLoss, waiverReason, password }) => request('POST', `/lab/live-requests/${id}/approve`, {
    accountId, sizeUsd, leverage, maxDailyLossUsd, marginMode, stopLossPct, takeProfitPct,
    ...(acceptNoStopLoss === true && { acceptNoStopLoss }), ...(waiverReason && { waiverReason }), ...(password && { password }), confirm: true,
  }),
  rejectLive: (id, reason) => request('POST', `/lab/live-requests/${id}/reject`, { reason }),
  // «Pedir más»: los máximos nuevos de un bot real, y aprobarlos con la contraseña.
  proposeRaise: (botId, { sizeUsd, leverage, maxDailyLossUsd }) => request('POST', `/lab/bots/${botId}/raise-requests`, { sizeUsd, leverage, maxDailyLossUsd }),
  approveRaise: (id, password) => request('POST', `/lab/live-requests/${id}/approve-raise`, { confirm: true, password }),
  // { versionId, config, params, overlays }. Una a la vez: al abortar `signal`, el servidor la para.
  simulate: (payload, { signal } = {}) => request('POST', '/lab/simulate', payload, {
    signal,
    timeoutMs: 120_000,
    timeoutMessage: 'Sin respuesta en 2 minutos. La simulación no se guarda: vuelve a lanzarla en un momento.',
  }),
};

// ------------------------------------------------------------------
// Alertas
// ------------------------------------------------------------------
export const alertsApi = {
  list:    ()              => request('GET',    '/alerts'),
  get:     (id)            => request('GET',    `/alerts/${id}`),
  create:  (payload)       => request('POST',   '/alerts', payload),
  update:  (id, payload)   => request('PUT',    `/alerts/${id}`, payload),
  remove:  (id)            => request('DELETE', `/alerts/${id}`),
  test:    (id, { dryRun = true } = {}) =>
                              request('POST',   `/alerts/${id}/test`, { dryRun }),
  backtest: (id, body)     => request('POST',   `/alerts/${id}/backtest`, body),
  events:  (id, { limit = 50 } = {}) =>
                              request('GET',    `/alerts/${id}/events${buildQueryString({ limit })}`),
};

// ------------------------------------------------------------------
// Fondeo cross-chain del asistente LP
// ------------------------------------------------------------------
export const crossChainApi = {
  getConfig: () => request('GET', '/cross-chain/config'),
  getBalances: (walletAddress) =>
    request('GET', `/cross-chain/balances?walletAddress=${encodeURIComponent(walletAddress)}`),
  analyze: (payload) => request('POST', '/cross-chain/funding-analysis', payload),
  createPlan: (payload) => request('POST', '/cross-chain/plans', payload),
  getActivePlan: (walletAddress) =>
    request('GET', `/cross-chain/plans/active?walletAddress=${encodeURIComponent(walletAddress)}`),
  getPlan: (planId) => request('GET', `/cross-chain/plans/${planId}`),
  prepareStep: (planId, order, { speedUp = false } = {}) =>
    request('POST', `/cross-chain/plans/${planId}/steps/${order}/prepare`, { speedUp }),
  submitStep: (planId, order, payload) =>
    request('POST', `/cross-chain/plans/${planId}/steps/${order}/submitted`, payload),
  skipStep: (planId, order) => request('POST', `/cross-chain/plans/${planId}/steps/${order}/skip`, {}),
  continueWithArrived: (planId) => request('POST', `/cross-chain/plans/${planId}/continue`, {}),
  discardPlan: (planId) => request('POST', `/cross-chain/plans/${planId}/discard`, {}),
};

// ------------------------------------------------------------------
// Dev (sólo en NODE_ENV=development en el server)
// ------------------------------------------------------------------
export const devApi = {
  getInfo: () => request('GET', '/dev/info'),
  getLogsSnapshot: (limit) => request('GET', `/dev/logs/snapshot${limit ? `?limit=${limit}` : ''}`),
  clearLogs: () => request('POST', '/dev/logs/clear', {}),
  // Recovery endpoint para fondos atascados en posiciones V3 (liquidity=0
  // pero tokensOwed > 0). Devuelve una tx ready-to-sign que llama collect().
  recoverPositionFees: ({ network, tokenId, walletAddress, recipient }) =>
    request('POST', '/dev/recover-position-fees', { network, tokenId, walletAddress, recipient }),
};

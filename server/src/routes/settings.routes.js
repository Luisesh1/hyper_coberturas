/**
 * settings.routes.js
 *
 * Configuración persistente por usuario — almacenada en PostgreSQL.
 *
 * GET  /api/settings              → config actual del usuario autenticado
 * PUT  /api/settings/telegram     → guarda token/chatId del usuario
 * POST /api/settings/telegram/test→ envía mensaje de prueba
 * GET  /api/settings/wallet       → address del usuario (privateKey no se devuelve)
 * PUT  /api/settings/wallet       → guarda privateKey + address del usuario
 * GET|PUT|DELETE /api/settings/binance-options → credenciales de Binance Opciones (enmascaradas)
 * POST /api/settings/binance-options/test      → comprueba firma, cuenta y restricciones de la key
 * GET|PUT /api/settings/options-limits         → límites globales del módulo de opciones
 */

const { Router } = require('express');
const asyncHandler    = require('../middleware/async-handler');
const tgRegistry      = require('../services/telegram.registry');
const telegramCommandService = require('../services/telegram-command.service');
const hlRegistry      = require('../services/hyperliquid.registry');
const hedgeRegistry   = require('../services/hedge.registry');
const balanceCacheService = require('../services/balance-cache.service');
const hyperliquidAccountsService = require('../services/hyperliquid-accounts.service');
const walletPurpose = require('../services/wallet-purpose/wallet-purpose.service');
const protectedPoolRepository = require('../repositories/protected-uniswap-pool.repository');
const settingsService = require('../services/settings.service');
const rpcRuntime = require('../services/rpc-runtime.service');
const optionsCredentials = require('../services/options/options-credentials.service');
const uniswapService  = require('../services/uniswap.service');
const logger = require('../services/logger.service');
const { authenticate } = require('../middleware/auth.middleware');
const { validate } = require('../middleware/validate.middleware');
const { ValidationError } = require('../errors/app-error');
const schemas = require('../schemas/settings.schema');

const router = Router();
router.use(authenticate);

function maskToken(token) {
  if (!token || token.length < 8) return token ? '***' : '';
  return token.slice(0, 6) + '***';
}

// ------------------------------------------------------------------
// Rutas
// ------------------------------------------------------------------

router.get('/', asyncHandler(async (req, res) => {
  const userId = req.user.userId;
  const tg     = await settingsService.getTelegram(userId);
  const wallet = await settingsService.getWallet(userId);
  const accounts = await hyperliquidAccountsService.listAccounts(userId);
  const deltaNeutralRiskControls = await settingsService.getDeltaNeutralRiskControls(userId);
  const binanceOptions = await optionsCredentials.get(userId);
  res.json({
    success: true,
    data: {
      telegram: {
        token:   maskToken(tg.token),
        chatId:  tg.chatId || '',
        enabled: !!(tg.token && tg.chatId),
      },
      wallet: {
        id: wallet.id || null,
        alias: wallet.alias || '',
        address:       wallet.address || '',
        hasPrivateKey: !!wallet.hasPrivateKey,
      },
      etherscan: {
        hasApiKey: !!(await settingsService.getEtherscan(userId)).apiKey,
      },
      alchemy: {
        hasApiKey: !!(await settingsService.getAlchemy(userId)).apiKey,
      },
      drpc: {
        hasApiKey: !!(await settingsService.getDrpc(userId)).apiKey,
      },
      deltaNeutralRiskControls,
      binanceOptions: {
        configured: binanceOptions.configured,
        alias: binanceOptions.alias,
      },
      hyperliquidAccounts: {
        count: accounts.length,
        hasDefault: accounts.some((account) => account.isDefault),
      },
    },
  });
}));

router.put('/telegram', validate(schemas.telegramSchema), asyncHandler(async (req, res) => {
  const userId = req.user.userId;
  const { token, chatId } = req.body;
  await settingsService.setTelegram(userId, { token, chatId });
  await tgRegistry.reload(userId);
  await telegramCommandService.refreshConfigs().catch((err) => logger.warn('telegram config refresh failed', { error: err.message }));
  res.json({ success: true, data: { enabled: true } });
}));

router.post('/telegram/test', asyncHandler(async (req, res) => {
  const tg = tgRegistry.get(req.user.userId);
  if (!tg?.enabled) {
    throw new ValidationError('Telegram no está configurado');
  }
  await tg.send('🔔 <b>Mensaje de prueba</b>\nHyperCover configurado correctamente.');
  res.json({ success: true, data: { sent: true } });
}));

router.get('/wallet', asyncHandler(async (req, res) => {
  const userId = req.user.userId;
  const wallet = await settingsService.getWallet(userId);
  res.json({
    success: true,
    data: {
      id: wallet.id || null,
      alias: wallet.alias || '',
      address: wallet.address || '',
      hasPrivateKey: !!wallet.hasPrivateKey,
      isDefault: true,
    },
  });
}));

router.put('/wallet', validate(schemas.walletSchema), asyncHandler(async (req, res) => {
  const userId = req.user.userId;
  const { privateKey, address, alias } = req.body;
  const account = await settingsService.setWallet(userId, { privateKey, address, alias });
  await hlRegistry.reload(userId, account.id);
  if (hedgeRegistry.get(userId, account.id)) {
    await hedgeRegistry.reload(userId, account.id);
  }
  balanceCacheService.invalidateAccount(userId, account.id);
  res.json({
    success: true,
    data: { id: account.id, alias: account.alias, address: account.address },
  });
}));

router.get('/hyperliquid-accounts', asyncHandler(async (req, res) => {
  const userId = req.user.userId;
  const refreshAccountId = req.query.refreshAccountId ? Number(req.query.refreshAccountId) : null;
  const accounts = await hyperliquidAccountsService.listAccounts(userId);
  const enriched = await balanceCacheService.enrichAccounts(userId, accounts, { forceAccountId: refreshAccountId });
  res.json({ success: true, data: await walletPurpose.attachPurposes(enriched) });
}));

router.get('/hyperliquid-accounts/:id/summary', asyncHandler(async (req, res) => {
  const userId = req.user.userId;
  const accountId = Number(req.params.id);
  const account = await hyperliquidAccountsService.getAccount(userId, accountId);
  const [balance] = await Promise.all([
    balanceCacheService.getBalance(userId, accountId, { force: req.query.refresh === '1' }),
  ]);
  res.json({
    success: true,
    data: {
      ...account,
      balanceUsd: balance.balanceUsd,
      lastBalanceUpdatedAt: balance.lastUpdatedAt,
    },
  });
}));

router.post('/hyperliquid-accounts', validate(schemas.createHyperliquidAccountSchema), asyncHandler(async (req, res) => {
  const userId = req.user.userId;
  const { alias, address, privateKey, isDefault, purpose } = req.body;
  const account = await hyperliquidAccountsService.createAccount(userId, {
    alias,
    address,
    privateKey,
    isDefault,
    purpose,
  });
  balanceCacheService.invalidateUser(userId);
  await hlRegistry.reload(userId, account.id).catch((err) => logger.warn('hlRegistry reload failed', { userId, accountId: account.id, error: err.message }));
  res.status(201).json({ success: true, data: account });
}));

router.put('/hyperliquid-accounts/:id', asyncHandler(async (req, res) => {
  const userId = req.user.userId;
  const accountId = Number(req.params.id);
  const { alias, address, privateKey, isDefault } = req.body;
  const account = await hyperliquidAccountsService.updateAccount(userId, accountId, {
    alias,
    address,
    privateKey,
    isDefault,
  });
  balanceCacheService.invalidateAccount(userId, accountId);
  await hlRegistry.reload(userId, accountId);
  if (hedgeRegistry.get(userId, accountId)) {
    await hedgeRegistry.reload(userId, accountId);
  }
  res.json({ success: true, data: account });
}));

/** Reserva la wallet para 'hedge' o 'bots', o la deja sin asignar (null). */
router.put('/hyperliquid-accounts/:id/purpose', validate(schemas.hyperliquidAccountPurposeSchema), asyncHandler(async (req, res) => {
  const { purpose } = req.body;
  await walletPurpose.setPurpose(req.user.userId, Number(req.params.id), purpose);
  res.json({ success: true, data: { id: Number(req.params.id), purpose } });
}));

router.put('/hyperliquid-accounts/:id/default', asyncHandler(async (req, res) => {
  const userId = req.user.userId;
  const accountId = Number(req.params.id);
  const account = await hyperliquidAccountsService.setDefaultAccount(userId, accountId);
  balanceCacheService.invalidateUser(userId);
  res.json({ success: true, data: account });
}));

router.delete('/hyperliquid-accounts/:id', asyncHandler(async (req, res) => {
  const userId = req.user.userId;
  const accountId = Number(req.params.id);
  const account = await hyperliquidAccountsService.deleteAccount(userId, accountId);
  balanceCacheService.invalidateAccount(userId, accountId);
  await Promise.all([
    hlRegistry.destroy(userId, accountId),
    hedgeRegistry.destroy(userId, accountId),
  ]);
  res.json({ success: true, data: account });
}));

router.get('/etherscan', asyncHandler(async (req, res) => {
  const userId = req.user.userId;
  const etherscan = await settingsService.getEtherscan(userId);
  res.json({
    success: true,
    data: { hasApiKey: !!etherscan.apiKey },
  });
}));

router.put('/etherscan', validate(schemas.apiKeySchema), asyncHandler(async (req, res) => {
  const userId = req.user.userId;
  await settingsService.setEtherscan(userId, { apiKey: req.body.apiKey });
  res.json({ success: true, data: { hasApiKey: true } });
}));

router.post('/etherscan/test', asyncHandler(async (req, res) => {
  const userId = req.user.userId;
  const result = await uniswapService.testUserEtherscanKey(userId);
  res.json({ success: true, data: result });
}));

// ------------------------------------------------------------------
// Alchemy
// ------------------------------------------------------------------

router.get('/alchemy', asyncHandler(async (req, res) => {
  const userId = req.user.userId;
  const alchemy = await settingsService.getAlchemy(userId);
  res.json({
    success: true,
    data: { hasApiKey: !!alchemy.apiKey },
  });
}));

router.put('/alchemy', validate(schemas.apiKeySchema), asyncHandler(async (req, res) => {
  const userId = req.user.userId;
  await settingsService.setAlchemy(userId, { apiKey: req.body.apiKey });
  res.json({ success: true, data: { hasApiKey: true } });
}));

router.post('/alchemy/test', asyncHandler(async (req, res) => {
  const userId = req.user.userId;
  const result = await uniswapService.testUserAlchemyKey(userId);
  res.json({ success: true, data: result });
}));

// ------------------------------------------------------------------
// dRPC (RPC extra balanceado junto a Alchemy en todas las redes)
// ------------------------------------------------------------------

router.get('/drpc', asyncHandler(async (req, res) => {
  const drpc = await settingsService.getDrpc(req.user.userId);
  res.json({ success: true, data: { hasApiKey: !!drpc.apiKey } });
}));

router.put('/drpc', validate(schemas.drpcSchema), asyncHandler(async (req, res) => {
  const { apiKey } = req.body;
  await settingsService.setDrpc(req.user.userId, { apiKey });
  rpcRuntime.applyDrpcApiKey(apiKey);
  res.json({ success: true, data: { hasApiKey: true } });
}));

router.delete('/drpc', asyncHandler(async (req, res) => {
  await settingsService.setDrpc(req.user.userId, { apiKey: '' });
  rpcRuntime.applyDrpcApiKey('');
  res.json({ success: true, data: { hasApiKey: false } });
}));

// Verifica red por red qué soporta la key (eth_chainId contra cada red).
router.post('/drpc/test', asyncHandler(async (req, res) => {
  const { apiKey } = await settingsService.getDrpc(req.user.userId);
  if (!apiKey) throw new ValidationError('No hay API key de dRPC configurada');
  const networks = await rpcRuntime.testDrpcKey(apiKey);
  res.json({ success: true, data: { networks } });
}));

// ------------------------------------------------------------------
// Binance Opciones (credenciales + límites globales)
// ------------------------------------------------------------------

router.get('/binance-options', asyncHandler(async (req, res) => {
  const data = await optionsCredentials.get(req.user.userId);
  res.json({ success: true, data });
}));

router.put('/binance-options', validate(schemas.binanceOptionsSchema), asyncHandler(async (req, res) => {
  const { alias, apiKey, apiSecret } = req.body;
  const data = await optionsCredentials.set(req.user.userId, { alias, apiKey, apiSecret });
  res.json({ success: true, data });
}));

router.delete('/binance-options', asyncHandler(async (req, res) => {
  const data = await optionsCredentials.remove(req.user.userId);
  res.json({ success: true, data });
}));

router.post('/binance-options/test', asyncHandler(async (req, res) => {
  const data = await optionsCredentials.test(req.user.userId);
  res.json({ success: true, data });
}));

router.get('/options-limits', asyncHandler(async (req, res) => {
  const data = await optionsCredentials.getLimits(req.user.userId);
  res.json({ success: true, data });
}));

router.put('/options-limits', validate(schemas.optionsLimitsSchema), asyncHandler(async (req, res) => {
  const data = await optionsCredentials.setLimits(req.user.userId, req.body);
  res.json({ success: true, data });
}));

router.get('/delta-neutral-risk-controls', asyncHandler(async (req, res) => {
  const userId = req.user.userId;
  const controls = await settingsService.getDeltaNeutralRiskControls(userId);
  res.json({ success: true, data: controls });
}));

router.put('/delta-neutral-risk-controls', validate(schemas.deltaNeutralRiskControlsSchema), asyncHandler(async (req, res) => {
  const controls = await settingsService.setDeltaNeutralRiskControls(req.user.userId, req.body);
  res.json({ success: true, data: controls });
}));

router.get('/delta-neutral-top-up-counters', asyncHandler(async (req, res) => {
  const userId = req.user.userId;
  const protections = await protectedPoolRepository.listActiveByUser(userId);
  const data = protections
    .filter((protection) => protection.protectionMode === 'delta_neutral')
    .map((protection) => {
      const state = protection.strategyState || {};
      return {
        protectionId: protection.id,
        pair: `${protection.token0Symbol}/${protection.token1Symbol}`,
        asset: protection.inferredAsset,
        status: protection.status,
        strategyStatus: state.status || null,
        topUpCount24h: Number(state.topUpCount24h || 0),
        topUpUsd24h: Number(state.topUpUsd24h || 0),
        topUpWindowStartedAt: state.topUpWindowStartedAt != null ? Number(state.topUpWindowStartedAt) : null,
        topUpCapUsd: Number(state.topUpCapUsd || 0),
        topUpMaxCount24h: Number(state.topUpMaxCount24h || 0),
        lastTopUpAt: state.lastTopUpAt != null ? Number(state.lastTopUpAt) : null,
        lastError: state.lastError || null,
      };
    });
  res.json({ success: true, data });
}));

router.post('/delta-neutral-top-up-counters/:id/reset', asyncHandler(async (req, res) => {
  const userId = req.user.userId;
  const id = Number(req.params.id);
  const protection = await protectedPoolRepository.getById(userId, id);
  if (!protection) {
    return res.status(404).json({ success: false, error: 'Proteccion no encontrada' });
  }
  if (protection.protectionMode !== 'delta_neutral') {
    throw new ValidationError('La proteccion indicada no usa delta-neutral');
  }
  const strategyState = {
    ...(protection.strategyState || {}),
    topUpCount24h: 0,
    topUpUsd24h: 0,
    topUpWindowStartedAt: Date.now(),
    lastTopUpAt: null,
    lastError: null,
  };
  await protectedPoolRepository.updateStrategyState(userId, id, {
    strategyState,
  });
  await protectedPoolRepository.clearCooldown(userId, id);
  const updated = await protectedPoolRepository.getById(userId, id);
  res.json({
    success: true,
    data: {
      protectionId: updated.id,
      topUpCount24h: Number(updated.strategyState?.topUpCount24h || 0),
      topUpUsd24h: Number(updated.strategyState?.topUpUsd24h || 0),
      topUpWindowStartedAt: updated.strategyState?.topUpWindowStartedAt != null
        ? Number(updated.strategyState.topUpWindowStartedAt)
        : null,
      lastError: updated.strategyState?.lastError || null,
      nextEligibleAttemptAt: updated.nextEligibleAttemptAt,
      cooldownReason: updated.cooldownReason,
    },
  });
}));

// ------------------------------------------------------------------
// Chart indicators (config del panel de TradingView por usuario)
// ------------------------------------------------------------------

router.get('/chart-indicators', asyncHandler(async (req, res) => {
  const userId = req.user.userId;
  const config = await settingsService.getChartIndicators(userId);
  res.json({ success: true, data: config });
}));

router.put('/chart-indicators', validate(schemas.chartIndicatorsSchema), asyncHandler(async (req, res) => {
  const saved = await settingsService.setChartIndicators(req.user.userId, req.body);
  res.json({ success: true, data: saved });
}));

// ------------------------------------------------------------------
// Chart alert markers (alertas seleccionadas para el gráfico)
// ------------------------------------------------------------------

router.get('/chart-alert-markers', asyncHandler(async (req, res) => {
  const data = await settingsService.getChartAlertMarkers(req.user.userId);
  res.json({ success: true, data });
}));

router.put('/chart-alert-markers', validate(schemas.chartAlertMarkersSchema), asyncHandler(async (req, res) => {
  const saved = await settingsService.setChartAlertMarkers(req.user.userId, req.body);
  res.json({ success: true, data: saved });
}));

// ------------------------------------------------------------------
// Chart drawings (por simbolo)
// ------------------------------------------------------------------

router.get('/chart-drawings/:symbol', asyncHandler(async (req, res) => {
  const userId = req.user.userId;
  const symbol = String(req.params.symbol || '').trim();
  if (!symbol) throw new ValidationError('symbol requerido');
  const drawings = await settingsService.getChartDrawingsForSymbol(userId, symbol);
  res.json({ success: true, data: { symbol, drawings } });
}));

router.put('/chart-drawings/:symbol', validate(schemas.chartDrawingsSchema), asyncHandler(async (req, res) => {
  const userId = req.user.userId;
  const symbol = String(req.params.symbol || '').trim();
  if (!symbol) throw new ValidationError('symbol requerido');
  try {
    const saved = await settingsService.setChartDrawingsForSymbol(userId, symbol, req.body.drawings);
    res.json({ success: true, data: { symbol, drawings: saved } });
  } catch (err) {
    throw new ValidationError(err.message || 'symbol invalido');
  }
}));

module.exports = router;

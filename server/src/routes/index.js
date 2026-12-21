const { Router } = require('express');
const config        = require('../config');
const authRoutes     = require('./auth.routes');
const usersRoutes    = require('./users.routes');
const marketRoutes   = require('./market.routes');
const tradingRoutes  = require('./trading.routes');
const hedgeRoutes    = require('./hedge.routes');
const settingsRoutes = require('./settings.routes');
const healthRoutes   = require('./health.routes');
const uniswapRoutes  = require('./uniswap.routes');
const lpOrchestratorRoutes = require('./lp-orchestrator.routes');
const walletMetricsRoutes = require('./wallet-metrics.routes');
const strategiesRoutes = require('./strategies.routes');
const strategyGuideRoutes = require('./strategy-guide.routes');
const indicatorsRoutes = require('./indicators.routes');
const botsRoutes = require('./bots.routes');
const backtestingRoutes = require('./backtesting.routes');
const labRoutes = require('./lab.routes');
const { accessRouter: agentAccessRoutes } = require('./agent-oauth.routes');
const alertsRoutes = require('./alerts.routes');
const smartContractsRoutes = require('./smart-contracts.routes');
const crossChainRoutes = require('./cross-chain.routes');
const optionsRoutes = require('./options.routes');
const optionsStrategiesRoutes = require('./options-strategies.routes');
const optionsBacktestsRoutes = require('./options-backtests.routes');
const optionsAutoBotsRoutes = require('./options-auto-bots.routes');

const router = Router();

router.use('/auth',     authRoutes);
router.use('/users',    usersRoutes);
router.use('/market',   marketRoutes);
router.use('/trading',  tradingRoutes);
router.use('/hedge',    hedgeRoutes);
router.use('/settings', settingsRoutes);
router.use('/health',   healthRoutes);
router.use('/uniswap',  uniswapRoutes);
router.use('/lp-orchestrators', lpOrchestratorRoutes);
router.use('/wallet-metrics', walletMetricsRoutes);
router.use('/strategies', strategiesRoutes);
router.use('/strategy-guide', strategyGuideRoutes);
router.use('/indicators', indicatorsRoutes);
router.use('/bots', botsRoutes);
router.use('/backtesting', backtestingRoutes);
router.use('/lab', labRoutes);
router.use('/agent-access', agentAccessRoutes);
router.use('/alerts', alertsRoutes);
router.use('/smart-contracts', smartContractsRoutes);
router.use('/cross-chain', crossChainRoutes);
// Opciones (Binance European Options). Las subrutas de automatización van
// antes del montaje general de /options para que no las capture ese router.
router.use('/options/strategies', optionsStrategiesRoutes);
router.use('/options/backtests', optionsBacktestsRoutes);
router.use('/options/auto-bots', optionsAutoBotsRoutes);
router.use('/options', optionsRoutes);

// Endpoints solo dev: snapshot/stream de logs y batch upload de errores
// del cliente. En producción la ruta literalmente no se monta para que
// devuelva 404 sin posibilidad de filtrar por header.
if (config.server.nodeEnv === 'development') {
  // eslint-disable-next-line global-require
  const devRoutes = require('./dev.routes');
  router.use('/dev', devRoutes);
}

module.exports = router;

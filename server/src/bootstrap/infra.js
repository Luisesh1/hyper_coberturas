const db = require('../db');
const { createWsServer, loadActiveUsers } = require('../websocket/wsServer');
const hlWsClient = require('../websocket/hyperliquidWs');
const runtimeStatus = require('../runtime/status');
const logger = require('../services/logger.service');
const protectedPoolRefreshService = require('../services/protected-pool-refresh.service');
const protectedPoolDynamicService = require('../services/protected-pool-dynamic.service');
const protectedPoolDeltaNeutralService = require('../services/protected-pool-delta-neutral.service');
const deltaNeutralIntegrityService = require('../services/delta-neutral-integrity.service');
const lpOrchestratorMonitorService = require('../services/lp-orchestrator-monitor.service');
const crossChainMonitorService = require('../services/cross-chain/cross-chain-monitor.service');
const config = require('../config');
const decisionLogRetentionService = require('../services/decision-log-retention.service');
const walletMetricsService = require('../services/wallet-metrics.service');
const uniswapOperationService = require('../services/uniswap-operation.service');
const telegramCommandService = require('../services/telegram-command.service');
const etherscanQueueService = require('../services/etherscan-queue.service');
const experimentWorker = require('../services/lab/experiment-worker.service');
const labRetentionService = require('../services/lab/lab-retention.service');
const shadowRuntime = require('../services/lab/shadow-runtime');
const alertsSchedulerService = require('../services/alerts/alerts-scheduler.service');
const hedgeRegistry = require('../services/hedge.registry');
const botRegistry = require('../services/bot.registry');
const walletPurposeNotices = require('../services/wallet-purpose/notices');
const optionsStrategyRunner = require('../services/options/options-strategy-runner.service');
const optionsIvRecorder = require('../services/options/options-iv-recorder.service');
const optionsPremiumSampler = require('../services/options/options-premium-sampler.service');
const optionsBacktestService = require('../services/options/options-backtest.service');
const optionsAutoTradingService = require('../services/options/options-auto-trading.service');

// Hooks de proceso para capturar promesas/errores no manejados.
// Se instalan en todos los entornos: en prod un reject silencioso en un
// background task (monitor de hedge, orquestador delta-neutral) sin log
// es una caja negra durante incidentes.
let _processHooksInstalled = false;
function installProcessHooksOnce() {
  if (_processHooksInstalled) return;
  _processHooksInstalled = true;
  process.on('unhandledRejection', (reason) => {
    const err = reason instanceof Error ? reason : new Error(String(reason));
    logger.error('process_unhandled_rejection', {
      message: err.message,
      stack: err.stack || null,
    });
  });
  process.on('uncaughtException', (err) => {
    logger.error('process_uncaught_exception', {
      message: err?.message || String(err),
      stack: err?.stack || null,
    });
  });
}

async function bootstrapInfra(httpServer) {
  installProcessHooksOnce();
  await db.ensureConnection();
  await db.initSchema();

  const wss = createWsServer(httpServer);

  try {
    hlWsClient.connect();
  } catch (err) {
    logger.warn('hl_ws_connect_failed', { error: err.message });
  }

  let bootstrapOk = true;
  try {
    await loadActiveUsers(wss);
  } catch (err) {
    bootstrapOk = false;
    runtimeStatus.markBootstrapError(err);
    logger.error('load_active_users_failed', { error: err.message });
  }

  if (bootstrapOk) runtimeStatus.markBootstrapped();
  protectedPoolRefreshService.start();
  protectedPoolDynamicService.start();
  // El auditor fail-closed arranca antes que cualquier loop capaz de enviar
  // órdenes. Su primer barrido etiqueta vínculos rotos sin tocar posiciones.
  deltaNeutralIntegrityService.start();
  protectedPoolDeltaNeutralService.start();
  lpOrchestratorMonitorService.start();
  // Poda diaria del log de decisiones (acotada, en lotes).
  decisionLogRetentionService.start();
  // Los envíos ya firmados se siguen vigilando aunque el modo sea solo lectura.
  if (config.crossChainFunding.mode !== 'off') crossChainMonitorService.start();
  walletMetricsService.start();
  uniswapOperationService.start();
  telegramCommandService.start();
  walletPurposeNotices.sendPendingNotices(); // sin esperar: no lanza
  alertsSchedulerService.start().catch((err) =>
    logger.warn('alerts_scheduler_start_failed', { error: err.message })
  );
  // Opciones: runner de estrategias (sombra/real), grabador horario de IV,
  // muestreo por minuto de la prima de las posiciones abiertas y limpieza
  // de backtests que murieron con el proceso anterior.
  optionsStrategyRunner.start();
  optionsIvRecorder.start();
  optionsPremiumSampler.start();
  optionsAutoTradingService.start();
  optionsBacktestService.start().catch((err) =>
    logger.warn('options_backtests_start_failed', { error: err.message })
  );
  // Lo último, y con su propia espera: las coberturas ya están en marcha.
  try {
    experimentWorker.start();
    labRetentionService.start();
  } catch (err) {
    logger.error('lab_worker_start_failed', { error: err.message });
  }
  // Aparte: que no arranque uno no deja sin el otro.
  try {
    shadowRuntime.start();
  } catch (err) {
    logger.error('shadow_runtime_start_failed', { error: err.message });
  }

  let experimentsReturned = null;
  /** Para el trabajador y devuelve sus pruebas a la cola. Acotado (experiment-worker) y no lanza. */
  const returnExperiments = () => {
    experimentsReturned ??= experimentWorker.stop().catch((err) =>
      logger.warn('lab_worker_stop_failed', { error: err.message })
    );
    return experimentsReturned;
  };

  return {
    wss,
    /** Al empezar el apagado: da tiempo a devolver las pruebas mientras acaban las peticiones. */
    beforeDrain() { returnExperiments(); },
    async shutdown() {
      // Acotado y a la vez que el resto: una pausa sin guardar dejaría el bot activo al volver.
      const stopsSaved = botRegistry.flushPendingStops();
      returnExperiments();
      protectedPoolRefreshService.stop();
      protectedPoolDynamicService.stop();
      deltaNeutralIntegrityService.stop();
      protectedPoolDeltaNeutralService.stop();
      await protectedPoolDeltaNeutralService.drain().catch(() => {});
      decisionLogRetentionService.stop();
      lpOrchestratorMonitorService.stop();
      crossChainMonitorService.stop();
      walletMetricsService.stop();
      uniswapOperationService.stop();
      telegramCommandService.stop();
      etherscanQueueService.shutdown();
      labRetentionService.stop();
      const shadowsStopped = shadowRuntime.stop().catch((err) =>
        logger.warn('shadow_runtime_stop_failed', { error: err.message })
      );
      alertsSchedulerService.stop();
      optionsStrategyRunner.stop();
      optionsIvRecorder.stop();
      optionsPremiumSampler.stop();
      optionsAutoTradingService.stop();
      optionsBacktestService.stop();
      await hedgeRegistry.destroyAll().catch((err) =>
        logger.warn('hedge_registry_shutdown_error', { error: err.message })
      );
      await stopsSaved;
      await botRegistry.destroyAll().catch((err) =>
        logger.warn('bot_registry_shutdown_error', { error: err.message })
      );
      await shadowsStopped;
      await returnExperiments();
    },
  };
}

module.exports = { bootstrapInfra };

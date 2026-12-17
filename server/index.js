require('dotenv').config();
const http = require('http');
const app  = require('./src/app');
const { bootstrapConfig } = require('./src/bootstrap/config');
const { startHttpServer } = require('./src/bootstrap/server');
const { bootstrapInfra } = require('./src/bootstrap/infra');
const config = require('./src/config');
const db   = require('./src/db');
const hlWsClient = require('./src/websocket/hyperliquidWs');
const logger = require('./src/services/logger.service');

async function start() {
  bootstrapConfig();
  const server = http.createServer(app);
  const infra = await bootstrapInfra(server);

  await startHttpServer({
    server,
    port: config.server.port,
    beforeDrain: () => infra.beforeDrain(),
    async onShutdown() {
      logger.info('server_shutdown_started');
      hlWsClient.disconnect();
      await infra?.shutdown?.().catch((err) => {
        logger.warn('infra_shutdown_failed', { error: err.message });
      });
      await db.pool.end().catch((err) => {
        logger.warn('db_pool_end_failed', { error: err.message });
      });
    },
  });

  logger.info('server_started', {
    nodeEnv: config.server.nodeEnv,
    port: config.server.port,
    clientUrl: config.server.clientUrl,
  });
  // Matriz de soporte RPC por red (qué proveedor sirve qué red). No bloquea:
  // cada provider además se verifica solo antes de su primer uso.
  require('./src/services/rpc-runtime.service').loadFromSettings()
    .catch((err) => logger.warn('rpc_runtime_load_failed', { error: err.message }))
    .then(() => verifyRpcSupport())
    .catch((err) => {
      logger.warn('rpc_support_check_failed', { error: err.message });
    });
  console.log(`
╔══════════════════════════════════════════════╗
║     Hyperliquid Trading Bot - Backend        ║
╠══════════════════════════════════════════════╣
║  Entorno : ${config.server.nodeEnv.padEnd(34)}║
║  HTTP    : http://localhost:${String(config.server.port).padEnd(17)}║
║  WS      : ws://localhost:${String(config.server.port).padEnd(18)}║
╚══════════════════════════════════════════════╝
    `);
}

async function verifyRpcSupport() {
  const onChainManager = require('./src/services/onchain-manager.service');
  const { SUPPORTED_NETWORKS } = require('./src/services/uniswap/networks');
  const status = await onChainManager.getRpcStatus(Object.values(SUPPORTED_NETWORKS));
  for (const [network, endpoints] of Object.entries(status)) {
    logger.info('rpc_support_matrix', {
      network,
      endpoints: endpoints.map((e) => ({ endpoint: e.endpoint, tier: e.tier, supported: e.supported })),
    });
  }
}

start().catch((err) => {
  logger.error('server_start_failed', { error: err.message, stack: err.stack });
  process.exit(1);
});

require('dotenv').config();
const { resolveHyperliquidNetwork } = require('./hyperliquid-network');
const { resolveAgentOauth } = require('./agent-oauth');

// ------------------------------------------------------------------
// Valores inseguros que NUNCA deben usarse en producción
// ------------------------------------------------------------------
const INSECURE_VALUES = new Set([
  'changeme-use-a-strong-secret-in-production',
  'dev-secret-change-in-production',
  'change-me-in-production',
  'change-me-too',
  'dev-settings-encryption-key-change-me',
]);

/** Entero >= 0 (el 0 vale); cualquier otra cosa, el valor por defecto. */
function parseNonNegativeInt(value, fallback) {
  const parsed = parseInt(value, 10);
  return parsed >= 0 ? parsed : fallback;
}

function getDefaultDevEncryptionKey() {
  return 'dev-settings-encryption-key-change-me';
}

const HL_API_URL = process.env.HL_API_URL || 'https://api.hyperliquid.xyz';
const HL_WS_URL = process.env.HL_WS_URL || 'wss://api.hyperliquid.xyz/ws';

const IS_PROD = process.env.NODE_ENV === 'production';

function getAlchemyApiKey() {
  const explicit = String(process.env.UNI_RPC_ALCHEMY_API_KEY || '').trim();
  if (explicit) return explicit;

  const ethereumUrl = String(process.env.UNI_RPC_ETHEREUM || '').trim();
  const match = ethereumUrl.match(/alchemy\.com\/v2\/([^/?#]+)/i);
  return match?.[1] || '';
}

function buildAlchemyRpcUrls(apiKey) {
  if (!apiKey) return {};
  return {
    ethereum: `https://eth-mainnet.g.alchemy.com/v2/${apiKey}`,
    arbitrum: `https://arb-mainnet.g.alchemy.com/v2/${apiKey}`,
    optimism: `https://opt-mainnet.g.alchemy.com/v2/${apiKey}`,
    base: `https://base-mainnet.g.alchemy.com/v2/${apiKey}`,
    polygon: `https://polygon-mainnet.g.alchemy.com/v2/${apiKey}`,
    // Testnet para validar flujos on-chain sin capital real.
    baseSepolia: `https://base-sepolia.g.alchemy.com/v2/${apiKey}`,
    robinhood: `https://robinhood-mainnet.g.alchemy.com/v2/${apiKey}`,
  };
}

// dRPC: un solo key sirve todas las redes. Si alguna red no la soporta
// (p.ej. Robinhood), el provider balanceado lo detecta con eth_chainId y la
// excluye solo para esa red.
const DRPC_NETWORK_SLUGS = {
  ethereum: 'ethereum',
  arbitrum: 'arbitrum',
  optimism: 'optimism',
  base: 'base',
  polygon: 'polygon',
  baseSepolia: 'base-sepolia',
  robinhood: 'robinhood',
};

function buildDrpcRpcUrls(apiKey) {
  if (!apiKey) return {};
  return Object.fromEntries(Object.entries(DRPC_NETWORK_SLUGS)
    .map(([net, slug]) => [net, `https://lb.drpc.org/ogrpc?network=${slug}&dkey=${apiKey}`]));
}

const EXTRA_RPC_ENV = {
  ethereum: 'UNI_EXTRA_RPC_ETHEREUM',
  arbitrum: 'UNI_EXTRA_RPC_ARBITRUM',
  optimism: 'UNI_EXTRA_RPC_OPTIMISM',
  base: 'UNI_EXTRA_RPC_BASE',
  polygon: 'UNI_EXTRA_RPC_POLYGON',
  baseSepolia: 'UNI_EXTRA_RPC_BASE_SEPOLIA',
  robinhood: 'UNI_EXTRA_RPC_ROBINHOOD',
};

/** RPC con key adicionales por red, balanceados junto al principal. */
function buildExtraRpcUrls(env = process.env) {
  const drpc = buildDrpcRpcUrls(String(env.DRPC_API_KEY || '').trim());
  return Object.fromEntries(Object.entries(EXTRA_RPC_ENV).map(([net, envName]) => {
    const manual = String(env[envName] || '').split(',').map((u) => u.trim()).filter(Boolean);
    const urls = [...manual, ...(drpc[net] ? [drpc[net]] : [])];
    return [net, [...new Set(urls)]];
  }));
}

const ALCHEMY_API_KEY = getAlchemyApiKey();
const ALCHEMY_RPC_URLS = buildAlchemyRpcUrls(ALCHEMY_API_KEY);
const PUBLIC_RPC_DEFAULTS = {
  ethereum: 'https://ethereum-rpc.publicnode.com',
  arbitrum: 'https://arb1.arbitrum.io/rpc',
  optimism: 'https://optimism-rpc.publicnode.com',
  base: 'https://base-rpc.publicnode.com',
  polygon: 'https://polygon-bor-rpc.publicnode.com',
  baseSepolia: 'https://base-sepolia-rpc.publicnode.com',
  robinhood: 'https://rpc.mainnet.chain.robinhood.com',
};

/** Entero del entorno entre `min` y `max`. Ausente, no numérico o fuera de rango: el valor por defecto. */
function intFromEnv(name, fallback, min, max) {
  const value = Number(process.env[name] || fallback);
  return Number.isInteger(value) && value >= min && value <= max ? value : fallback;
}

const config = {
  server: {
    port: parseInt(process.env.PORT, 10) || 3001,
    nodeEnv: process.env.NODE_ENV || 'development',
    clientUrl: process.env.CLIENT_URL || 'http://localhost:5174',
    publicBaseUrl: (() => {
      const explicit = String(process.env.PUBLIC_BASE_URL || '').trim();
      if (explicit) return explicit;
      const client = String(process.env.CLIENT_URL || '').trim();
      // CLIENT_URL='*' es valor de CORS, no una URL válida para deep-linking.
      if (client && client !== '*') return client;
      return 'http://localhost:5174';
    })(),
  },
  hyperliquid: {
    apiUrl: HL_API_URL,
    wsUrl: HL_WS_URL,
    // Red con la que se firman las órdenes ('a' mainnet / 'b' testnet).
    isTestnet: resolveHyperliquidNetwork({
      apiUrl: HL_API_URL,
      wsUrl: HL_WS_URL,
      network: process.env.HL_NETWORK,
    }).isTestnet,
    infoRetryMaxAttempts: parseInt(process.env.HL_INFO_RETRY_MAX_ATTEMPTS, 10) || 3,
    infoRetryBaseMs: parseInt(process.env.HL_INFO_RETRY_BASE_MS, 10) || 350,
  },
  uniswap: {
    rpcUrls: {
      ethereum: process.env.UNI_RPC_ETHEREUM || ALCHEMY_RPC_URLS.ethereum || PUBLIC_RPC_DEFAULTS.ethereum,
      arbitrum: process.env.UNI_RPC_ARBITRUM || ALCHEMY_RPC_URLS.arbitrum || PUBLIC_RPC_DEFAULTS.arbitrum,
      optimism: process.env.UNI_RPC_OPTIMISM || ALCHEMY_RPC_URLS.optimism || PUBLIC_RPC_DEFAULTS.optimism,
      base: process.env.UNI_RPC_BASE || ALCHEMY_RPC_URLS.base || PUBLIC_RPC_DEFAULTS.base,
      polygon: process.env.UNI_RPC_POLYGON || ALCHEMY_RPC_URLS.polygon || PUBLIC_RPC_DEFAULTS.polygon,
      baseSepolia: process.env.UNI_RPC_BASE_SEPOLIA || ALCHEMY_RPC_URLS.baseSepolia || PUBLIC_RPC_DEFAULTS.baseSepolia,
      robinhood: process.env.UNI_RPC_ROBINHOOD || ALCHEMY_RPC_URLS.robinhood || PUBLIC_RPC_DEFAULTS.robinhood,
    },
    fallbackRpcUrls: {
      ethereum: process.env.UNI_FALLBACK_RPC_ETHEREUM || PUBLIC_RPC_DEFAULTS.ethereum,
      arbitrum: process.env.UNI_FALLBACK_RPC_ARBITRUM || PUBLIC_RPC_DEFAULTS.arbitrum,
      optimism: process.env.UNI_FALLBACK_RPC_OPTIMISM || PUBLIC_RPC_DEFAULTS.optimism,
      base: process.env.UNI_FALLBACK_RPC_BASE || PUBLIC_RPC_DEFAULTS.base,
      polygon: process.env.UNI_FALLBACK_RPC_POLYGON || PUBLIC_RPC_DEFAULTS.polygon,
      baseSepolia: process.env.UNI_FALLBACK_RPC_BASE_SEPOLIA || PUBLIC_RPC_DEFAULTS.baseSepolia,
      robinhood: process.env.UNI_FALLBACK_RPC_ROBINHOOD || PUBLIC_RPC_DEFAULTS.robinhood,
    },
    extraRpcUrls: buildExtraRpcUrls(),
    scanTimeoutMs: parseInt(process.env.UNI_SCAN_TIMEOUT_MS, 10) || 20_000,
  },
  jwt: {
    secret: process.env.JWT_SECRET || 'changeme-use-a-strong-secret-in-production',
    expiresIn: process.env.JWT_EXPIRES_IN || '7d',
  },
  security: {
    settingsEncryptionKey:
      process.env.SETTINGS_ENCRYPTION_KEY ||
      (IS_PROD ? '' : getDefaultDevEncryptionKey()),
  },
  auth: {
    saltRounds: parseInt(process.env.AUTH_SALT_ROUNDS, 10) || 12,
  },
  trading: {
    defaultLeverage: parseInt(process.env.DEFAULT_LEVERAGE, 10) || 10,
    marginMode: process.env.MARGIN_MODE || 'cross',
    marketOrderSlippage: parseFloat(process.env.MARKET_ORDER_SLIPPAGE) || 0.002,
  },
  bots: {
    // Activar bots con dinero real (mainnet). Apagado salvo que valga exactamente `true`.
    // Solo frena al usuario al activar: los ya activos se cargan, protegen y cierran igual.
    liveActivationEnabled: process.env.BOTS_LIVE_ACTIVATION_ENABLED === 'true',
    // La ejecución nueva (paridad) de los bots. Apagada salvo que valga exactamente `true`:
    // se enciende solo después de pasar las comprobaciones de testnet
    // (src/scripts/lab-testnet-checks.js). Apagada, ningún bot pasa a paridad y uno que
    // ya lo esté no se puede activar; el laboratorio y sus pruebas v2 funcionan igual.
    parityEnabled: process.env.BOTS_PARITY_ENABLED === 'true',
    retryBaseMs: parseInt(process.env.BOT_RETRY_BASE_MS, 10) || 15_000,
    retryMaxMs: parseInt(process.env.BOT_RETRY_MAX_MS, 10) || 300_000,
    maxConsecutiveFailures: parseInt(process.env.BOT_MAX_CONSECUTIVE_FAILURES, 10) || 5,
    maxDegradedMs: parseInt(process.env.BOT_MAX_DEGRADED_MS, 10) || 900_000,
    maxStaleCandleMs: parseInt(process.env.BOT_MAX_STALE_CANDLE_MS, 10) || 120_000,
    maxStaleBalanceMs: parseInt(process.env.BOT_MAX_STALE_BALANCE_MS, 10) || 120_000,
  },
  // Fondeo cross-chain del asistente LP: off | read (solo análisis) | execute.
  crossChainFunding: {
    mode: ['off', 'read', 'execute'].includes(process.env.CROSS_CHAIN_FUNDING)
      ? process.env.CROSS_CHAIN_FUNDING
      : 'off',
    monitorIntervalMs: parseInt(process.env.CROSS_CHAIN_MONITOR_INTERVAL_MS, 10) || 20_000,
  },
  // Ejecutor de scripts de usuario. `embedded` lanza el proceso hijo desde este
  // servidor (desarrollo sin Docker y tests); en producción solo vale `socket`.
  strategyRunner: {
    mode: process.env.STRATEGY_RUNNER_MODE || (IS_PROD ? 'socket' : 'embedded'),
    socketPath: process.env.STRATEGY_RUNNER_SOCKET || '/run/strategy/runner.sock',
    // Los bots usan un ejecutor aparte, con CPU y memoria propias.
    liveSocketPath: process.env.STRATEGY_RUNNER_LIVE_SOCKET || '/run/strategy-live/runner.sock',
    // Solo `embedded`. Con `socket` manda el entorno del contenedor.
    batchSlots: process.env.STRATEGY_RUNNER_BATCH_SLOTS,
  },
  // Cola y registro de experimentos (services/lab).
  lab: {
    maxPendingPerUser: intFromEnv('LAB_MAX_PENDING_PER_USER', 20, 1, 1_000),
    maxCombinations: intFromEnv('LAB_MAX_COMBINATIONS', 200, 1, 10_000),
    maxCandles: intFromEnv('LAB_MAX_CANDLES', 20_000, 1, 20_000),
    // Más que los huecos `batch` del ejecutor no acelera nada y retiene memoria. Uno por
    // defecto: dos a la vez no están probados en el servidor.
    concurrency: intFromEnv('LAB_CONCURRENCY', 1, 1, 2),
    leaseMs: intFromEnv('LAB_LEASE_MS', 60_000, 15_000, 3_600_000),
    maxAttempts: intFromEnv('LAB_MAX_ATTEMPTS', 3, 1, 10),
    retentionDays: intFromEnv('LAB_RETENTION_DAYS', 180, 1, 36_500),
  },
  // Acceso de agentes por MCP (OAuth). Sin dirección pública válida, apagado.
  agentOauth: resolveAgentOauth(process.env, IS_PROD),
  intervals: {
    hedgeMonitorMs: parseInt(process.env.HEDGE_MONITOR_INTERVAL_MS, 10) || 10_000,
    // Tiempo mínimo entre una entrada de una cobertura y la del ciclo siguiente: 20 s
    // son unos 3 ciclos por minuto. Solo retrasa entradas; con 0 no hay espera.
    hedgeMinCycleMs: parseNonNegativeInt(process.env.HEDGE_MIN_CYCLE_MS, 20_000),
    hedgeClosingTimeoutMs: parseInt(process.env.HEDGE_CLOSING_TIMEOUT_MS, 10) || 90_000,
    hedgeCancelTimeoutMs: parseInt(process.env.HEDGE_CANCEL_TIMEOUT_MS, 10) || 300_000,
    protectedPoolRefreshMs: parseInt(process.env.PROTECTED_POOL_REFRESH_INTERVAL_MS, 10) || 600_000,
    uniswapOperationPollMs: parseInt(process.env.UNISWAP_OPERATION_POLL_INTERVAL_MS, 10) || 3_000,
    deltaNeutralLoopMs: parseInt(process.env.DELTA_NEUTRAL_LOOP_INTERVAL_MS, 10) || 2_000,
    deltaNeutralEvalMs: parseInt(process.env.DELTA_NEUTRAL_EVAL_INTERVAL_MS, 10) || 30_000,
    deltaNeutralIntegrityMs: parseInt(process.env.DELTA_NEUTRAL_INTEGRITY_INTERVAL_MS, 10) || 30_000,
    lpOrchestratorEvalMs: parseInt(process.env.LP_ORCHESTRATOR_EVAL_INTERVAL_MS, 10) || 600_000,
    telegramPollMs: parseInt(process.env.TELEGRAM_POLL_INTERVAL_MS, 10) || 3_000,
    telegramConfigRefreshMs: parseInt(process.env.TELEGRAM_CONFIG_REFRESH_INTERVAL_MS, 10) || 60_000,
    telegramLongPollTimeoutSec: parseInt(process.env.TELEGRAM_LONG_POLL_TIMEOUT_SEC, 10) || 20,
    botEvalMs: parseInt(process.env.BOT_EVAL_INTERVAL_MS, 10) || 15_000,
    balanceCacheTtlMs: parseInt(process.env.BALANCE_CACHE_TTL_MS, 10) || 60_000,
    balanceRefreshMs: parseInt(process.env.BALANCE_REFRESH_INTERVAL_MS, 10) || 60_000,
    wsReconnectDelayMs: parseInt(process.env.WS_RECONNECT_DELAY_MS, 10) || 5_000,
    wsPingIntervalMs: parseInt(process.env.WS_PING_INTERVAL_MS, 10) || 30_000,
    wsWatchdogIntervalMs: parseInt(process.env.WS_WATCHDOG_INTERVAL_MS, 10) || 60_000,
    wsWatchdogMaxSilenceMs: parseInt(process.env.WS_WATCHDOG_MAX_SILENCE_MS, 10) || 90_000,
  },
  services: {
    telegram: {
      sendMinIntervalMs: parseInt(process.env.TELEGRAM_SEND_MIN_INTERVAL_MS, 10) || 400,
      retryMaxAttempts: parseInt(process.env.TELEGRAM_RETRY_MAX_ATTEMPTS, 10) || 4,
    },
    alchemy: {
      maxConcurrent: parseInt(process.env.ALCHEMY_MAX_CONCURRENT_REQUESTS, 10) || 2,
      minIntervalMs: parseInt(process.env.ALCHEMY_MIN_INTERVAL_MS, 10) || 120,
      retryMaxAttempts: parseInt(process.env.ALCHEMY_RETRY_MAX_ATTEMPTS, 10) || 4,
      metadataCacheTtlMs: parseInt(process.env.ALCHEMY_METADATA_CACHE_TTL_MS, 10) || (6 * 60 * 60_000),
    },
    etherscan: {
      maxRequestsPerSecond: parseInt(process.env.ETHERSCAN_MAX_REQUESTS_PER_SECOND, 10) || 3,
    },
  },
  // Poda diaria de protection_decision_log (llegó a 6,49 M filas / 1,79 GB).
  // Acotada por ejecución: batchSize * maxBatches filas como máximo.
  decisionLogRetention: {
    enabled: process.env.DECISION_LOG_RETENTION_ENABLED !== 'false',
    // Inválido o <= 0 cae al default de 30 días.
    retentionDays: (() => {
      const d = parseInt(process.env.DECISION_LOG_RETENTION_DAYS, 10);
      return d > 0 ? d : 30;
    })(),
    intervalMs: 24 * 3_600_000,
    initialDelayMs: 10 * 60_000,
    batchSize: 5_000,
    maxBatches: 200,
    pauseMs: 200,
  },
  deltaNeutral: {
    trackingMode: process.env.DELTA_NEUTRAL_TRACKING_MODE || 'hybrid',
    hlWsEnabled: process.env.DELTA_NEUTRAL_HL_WS_ENABLED !== 'false',
    truthRefreshNormalMs: parseInt(process.env.DELTA_NEUTRAL_TRUTH_REFRESH_NORMAL_MS, 10) || (30 * 60_000),
    truthRefreshEdgeMs: parseInt(process.env.DELTA_NEUTRAL_TRUTH_REFRESH_EDGE_MS, 10) || (5 * 60_000),
    fullScanTtlMs: parseInt(process.env.DELTA_NEUTRAL_FULL_SCAN_TTL_MS, 10) || (12 * 60 * 60_000),
    basisGuardBps: parseInt(process.env.DELTA_NEUTRAL_BASIS_GUARD_BPS, 10) || 40,
    lowConfidenceBasisBps: parseInt(process.env.DELTA_NEUTRAL_LOW_CONF_BASIS_BPS, 10) || 75,
    minDwellMs: parseInt(process.env.DELTA_NEUTRAL_MIN_DWELL_MS, 10) || 60_000,
    // Evaluaciones completas en paralelo (cada una puede retener una conexion
    // del pool de Postgres para su lock). Siempre en serie por cuenta de Hyperliquid.
    maxConcurrentEvals: parseInt(process.env.DELTA_NEUTRAL_MAX_CONCURRENT_EVALS, 10) || 3,
    // Banda de no-trade (% del valor vivo del LP) para las rutas urgentes
    // `boundary_cross` / `price_band`, que antes disparaban sin piso economico.
    // Subirlo frena mas churn pero deja mas delta sin cubrir: es el dial que
    // arbitra entre costo de ejecucion y residual de cobertura.
    urgentMinRebalanceNotionalPct:
      parseFloat(process.env.DELTA_NEUTRAL_URGENT_MIN_NOTIONAL_PCT) || 3,
    // Zona central del rango (% del ancho total, centrada en el medio
    // geometrico) donde la cobertura NO rebalancea. Default de la casa para
    // las protecciones que no traen valor propio; 0 la desactiva. Ojo con el
    // `||`: aca hace falta distinguir el 0 explicito del valor ausente.
    centerDeadZonePct: Number.isFinite(parseFloat(process.env.DELTA_NEUTRAL_CENTER_DEAD_ZONE_PCT))
      ? parseFloat(process.env.DELTA_NEUTRAL_CENTER_DEAD_ZONE_PCT)
      : 40,
    // Multiplicadores del hedge ratio por zona del precio respecto al rango LP.
    // `center` < 1 sub-cubre deliberadamente cuando el precio está profundo en
    // rango (apuesta a reversión a la media). El análisis histórico mostró que
    // en mercados tendenciales ese 40% sin cubrir es el mayor componente de
    // pérdida, por eso es configurable para poder subirlo hacia 1.0.
    zoneHedgeMultiplierCenter: parseFloat(process.env.DELTA_NEUTRAL_ZONE_MULT_CENTER) || 0.6,
    zoneHedgeMultiplierTransition: parseFloat(process.env.DELTA_NEUTRAL_ZONE_MULT_TRANSITION) || 0.85,
    zoneHedgeMultiplierEdge: parseFloat(process.env.DELTA_NEUTRAL_ZONE_MULT_EDGE) || 1,
    // Allowlist de hooks v4 auditados: addresses (coma-separadas) de hooks que
    // devuelven deltas (normalmente UNSAFE) pero que se revisaron a mano y se
    // habilitan para cobertura. Default vacío = sólo se cubren pools cuya
    // matemática CLAMM es modelable. Ver services/uniswap/v4-hook-safety.js.
    v4HookAllowlist: String(process.env.DELTA_NEUTRAL_V4_HOOK_ALLOWLIST || '')
      .split(',')
      .map((a) => a.trim().toLowerCase())
      .filter(Boolean),
    // Endurecimiento (config-gated) de la cadencia de rebalanceo del hedge en
    // modo adaptativo. Factor < 1 acelera (intervalo y banda más chicos) para
    // seguir mejor el delta cuando el LP cruza su rango seguido. Default 1 =
    // presets históricos sin cambio. Ver buildBandPreset/deriveBandSettings.
    bandIntervalTightenFactor: parseFloat(process.env.DELTA_NEUTRAL_BAND_INTERVAL_TIGHTEN) || 1,
    bandPriceTightenFactor: parseFloat(process.env.DELTA_NEUTRAL_BAND_PRICE_TIGHTEN) || 1,
    rpcBudgetHourly: parseInt(process.env.DELTA_NEUTRAL_RPC_BUDGET_HOURLY, 10) || 1_000,
    rpcBudgetDaily: parseInt(process.env.DELTA_NEUTRAL_RPC_BUDGET_DAILY, 10) || 10_000,
    positionMissingConfirmations: parseInt(process.env.LP_ORCH_MISSING_CONFIRMATIONS, 10) || 2,
    positionMissingConfirmationGapMs: parseInt(process.env.LP_ORCH_MISSING_CONFIRMATION_GAP_MS, 10) || (3 * 60_000),
  },
};

// ------------------------------------------------------------------
// Validación de seguridad al arranque
// ------------------------------------------------------------------
function validateConfig() {
  const errors = [];

  if (!['socket', 'embedded'].includes(config.strategyRunner.mode)) {
    errors.push('STRATEGY_RUNNER_MODE debe ser socket o embedded');
  }

  if (IS_PROD) {
    if (config.strategyRunner.mode !== 'socket') {
      errors.push('STRATEGY_RUNNER_MODE debe ser socket en producción: los scripts no pueden ejecutarse junto a las claves');
    }
    if (!process.env.JWT_SECRET || INSECURE_VALUES.has(process.env.JWT_SECRET)) {
      errors.push('JWT_SECRET debe ser un valor seguro y único en producción');
    }
    if (!process.env.SETTINGS_ENCRYPTION_KEY || INSECURE_VALUES.has(process.env.SETTINGS_ENCRYPTION_KEY)) {
      errors.push('SETTINGS_ENCRYPTION_KEY debe ser un valor seguro y único en producción');
    }
    const hasPgVars = process.env.PGHOST && process.env.PGUSER && process.env.PGPASSWORD && process.env.PGDATABASE;
    if (!process.env.DATABASE_URL && !hasPgVars) {
      errors.push('DATABASE_URL (o PGHOST/PGUSER/PGPASSWORD/PGDATABASE) es requerido en producción');
    }
    if (config.server.clientUrl === '*') {
      errors.push('CLIENT_URL=* no está permitido en producción (configura un origen concreto)');
    }
  } else {
    if (!process.env.JWT_SECRET) {
      console.warn('[Config] JWT_SECRET no definido — usando valor por defecto (inseguro en producción)');
    }
    if (!process.env.SETTINGS_ENCRYPTION_KEY) {
      console.warn('[Config] SETTINGS_ENCRYPTION_KEY no definido — usando valor de desarrollo');
    }
  }

  if (errors.length > 0) {
    const msg = `[Config] Errores de configuración:\n  - ${errors.join('\n  - ')}`;
    throw new Error(msg);
  }
}

validateConfig();

module.exports = config;
module.exports.IS_PROD = IS_PROD;
module.exports.buildAlchemyRpcUrls = buildAlchemyRpcUrls;
module.exports.buildExtraRpcUrls = buildExtraRpcUrls;

const { runJob } = require('../strategy-runner/client');
const { withBacktestBudget } = require('./backtest-budget');
const { ValidationError } = require('../errors/app-error');

const DEFAULT_TIMEOUT_MS = 1_500;

/**
 * Sin `lease`, la reserva de memoria solo dura hasta devolver el resultado:
 * quien lo conserve o lance varios a la vez debe pedir la suya con
 * withBacktestBudget.
 */
function runBacktestJob(job, lease) {
  if (lease) return runJob({ ...job, type: 'backtest', lease });
  return withBacktestBudget(job.payload.baseContext?.market?.candles, {}, (own) => runBacktestJob(job, own));
}

async function validateStrategy({ source, context, customIndicators = [], lane = 'interactive' }) {
  return runJob({
    type: 'validate',
    lane,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    payload: { source, context, customIndicators },
  });
}

async function backtestStrategy({ source, baseContext, customIndicators = [], tradeSize, lane = 'batch', lease }) {
  return runBacktestJob({
    lane,
    timeoutMs: 5_000,
    payload: { source, baseContext, customIndicators, tradeSize },
  }, lease);
}

async function simulateBacktest({
  source,
  baseContext,
  customIndicators = [],
  sizingMode = 'usd',
  sizeUsd,
  pctEquity,
  tradeSize,
  leverage,
  marginMode,
  stopLossPct,
  takeProfitPct,
  feeBps,
  slippageBps,
  overlayRequests = [],
  timeoutMs = 8_000,
  lane = 'batch',
  lease,
}) {
  return runBacktestJob({
    lane,
    timeoutMs,
    payload: {
      source,
      baseContext,
      customIndicators,
      sizingMode,
      sizeUsd,
      pctEquity,
      tradeSize,
      leverage,
      marginMode,
      stopLossPct,
      takeProfitPct,
      feeBps,
      slippageBps,
      overlayRequests,
    },
  }, lease);
}

async function validateIndicator({ slug, source, input, params, lane = 'interactive' }) {
  return runJob({
    type: 'indicator',
    lane,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    payload: { slug, source, input, params },
  });
}

/**
 * Slugs literales de indicadores propios que usa `source`, o null si el propio
 * código no deja saberlo. Lee el código sin ejecutarlo, y nunca en el ejecutor de
 * los bots. Si no se puede analizar, lanza: devolver null haría que el mismo
 * código diera un resultado u otro según la carga.
 */
async function analyzeIndicatorUsage(source, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  try {
    const { slugs } = await runJob({
      type: 'analyze', lane: 'interactive', timeoutMs, payload: { source },
    });
    return slugs;
  } catch (error) {
    if (error.code === 'RUNNER_UNAVAILABLE' && error.reason !== 'killed') throw error;
    throw new ValidationError('No se pudo analizar el código de la estrategia. Vuelve a intentarlo o simplifícalo.', { cause: error.message });
  }
}

module.exports = {
  analyzeIndicatorUsage,
  backtestStrategy,
  simulateBacktest,
  validateIndicator,
  validateStrategy,
};

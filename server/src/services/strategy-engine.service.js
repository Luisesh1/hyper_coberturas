const { runJob } = require('../strategy-runner/client');
const { withBacktestBudget } = require('./backtest-budget');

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

module.exports = {
  backtestStrategy,
  simulateBacktest,
  validateIndicator,
  validateStrategy,
};

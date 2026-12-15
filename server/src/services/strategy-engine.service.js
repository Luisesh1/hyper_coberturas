const { runJob } = require('../strategy-runner/client');

const DEFAULT_TIMEOUT_MS = 1_500;

async function validateStrategy({ source, context, customIndicators = [], lane = 'interactive' }) {
  return runJob({
    type: 'validate',
    lane,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    payload: { source, context, customIndicators },
  });
}

async function backtestStrategy({ source, baseContext, customIndicators = [], tradeSize, lane = 'batch' }) {
  return runJob({
    type: 'backtest',
    lane,
    timeoutMs: 5_000,
    payload: { source, baseContext, customIndicators, tradeSize },
  });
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
}) {
  return runJob({
    type: 'backtest',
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
  });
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

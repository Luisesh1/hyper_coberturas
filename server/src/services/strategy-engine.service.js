const { runJob } = require('../strategy-runner/client');
const { withBacktestBudget } = require('./backtest-budget');
const { AppError, JobAbortedError, ValidationError } = require('../errors/app-error');
const { currentAgent } = require('./agent-work');

const DEFAULT_TIMEOUT_MS = 1_500;

/** Lo que pide un agente no usa el hueco de lo que la persona tiene en pantalla. */
const laneFor = (lane) => (lane === 'interactive' && currentAgent() ? 'agent' : lane);

/**
 * Sin `lease`, la reserva de memoria solo dura hasta devolver el resultado:
 * quien lo conserve o lance varios a la vez debe pedir la suya con
 * withBacktestBudget.
 */
function runBacktestJob(job, lease) {
  if (lease) return runJob({ ...job, type: 'backtest', lease });
  return withBacktestBudget(job.payload.baseContext?.market?.candles, { warmupBars: job.payload.warmupBars, signal: job.signal }, (own) => runBacktestJob(job, own));
}

/** `contract: 'v2'`: `context` es el de runV2Validation en strategy-engine.core.js. */
async function validateStrategy({ source, context, customIndicators = [], contract, lane = 'interactive', signal }) {
  return runJob({
    type: 'validate',
    lane: laneFor(lane),
    timeoutMs: DEFAULT_TIMEOUT_MS,
    payload: { source, context, customIndicators, contract },
    ...(signal && { signal }),
  });
}

/** Contrato de un código y lo que declara: { contract, data, params, plots }. No lo evalúa. */
async function describeStrategy({ source, customIndicators = [], lane = 'interactive', signal }) {
  return runJob({
    type: 'describe', lane: laneFor(lane), timeoutMs: DEFAULT_TIMEOUT_MS, payload: { source, customIndicators }, ...(signal && { signal }),
  });
}

async function backtestStrategy({ source, baseContext, customIndicators = [], tradeSize, lane = 'batch', lease }) {
  return runBacktestJob({
    lane,
    timeoutMs: 5_000,
    payload: { source, baseContext, customIndicators, tradeSize },
  }, lease);
}

/**
 * El ejecutor se despliega aparte. Uno que no dice su versión es anterior al
 * calentamiento: lo evaluaría también. Antes que dar ese resultado por bueno, se
 * reintenta. Un script no puede causarlo: no corre en el proceso del motor.
 */
function assertWarmupApplied(result, candleCount, warmupBars) {
  if (!result.engineVersion || result.candles.length !== candleCount - warmupBars) {
    throw new AppError(
      'El ejecutor de estrategias está desactualizado. Vuelve a intentarlo en unos minutos.',
      { status: 503, code: 'RUNNER_OUTDATED' },
    );
  }
}

/** `warmupBars`, `deterministic`, `liveWindowCheck`, `contract`, `extraSeries`, `market` y `funding`: ver runBacktest en strategy-engine.core.js. `signal` y `onState`: ver runJob. */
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
  warmupBars = 0,
  deterministic = false,
  liveWindowCheck = false,
  contract,
  extraSeries,
  market,
  funding,
  timeoutMs = 8_000,
  lane = 'batch',
  lease,
  signal,
  onState,
}) {
  const result = await runBacktestJob({
    lane,
    timeoutMs,
    signal,
    ...(onState && { onState }),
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
      ...(warmupBars ? { warmupBars } : {}),
      ...(deterministic ? { deterministic } : {}),
      ...(liveWindowCheck ? { liveWindowCheck } : {}),
      contract,
      extraSeries,
      market,
      funding,
    },
  }, lease);
  if (deterministic) assertWarmupApplied(result, baseContext.market.candles.length, warmupBars);
  return result;
}

async function validateIndicator({ slug, source, input, params, lane = 'interactive' }) {
  return runJob({
    type: 'indicator',
    lane: laneFor(lane),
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
async function analyzeIndicatorUsage(source, { timeoutMs = DEFAULT_TIMEOUT_MS, signal } = {}) {
  try {
    const { slugs } = await runJob({
      type: 'analyze', lane: laneFor('interactive'), timeoutMs, payload: { source }, ...(signal && { signal }),
    });
    return slugs;
  } catch (error) {
    if (error instanceof JobAbortedError) throw error;
    if (error.code === 'RUNNER_UNAVAILABLE' && error.reason !== 'killed') throw error;
    throw new ValidationError('No se pudo analizar el código de la estrategia. Vuelve a intentarlo o simplifícalo.', { cause: error.message });
  }
}

/** Si el ejecutor atiende trabajos: le pide uno mínimo. No lanza; si se aborta `signal` antes de que conteste, false. */
async function isRunnerUp({ signal } = {}) {
  try {
    await analyzeIndicatorUsage('', { signal });
    return true;
  } catch (error) {
    return !['RUNNER_UNAVAILABLE', 'JOB_ABORTED'].includes(error.code);
  }
}

module.exports = {
  analyzeIndicatorUsage,
  assertWarmupApplied,
  backtestStrategy,
  describeStrategy,
  isRunnerUp,
  simulateBacktest,
  validateIndicator,
  validateStrategy,
};

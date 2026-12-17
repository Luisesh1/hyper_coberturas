/**
 * Simulación de una versión sobre un conjunto de velas. El código corre en el
 * ejecutor aislado. Con la misma huella, versión y configuración, el resultado es
 * idéntico byte a byte.
 */
const strategyEngine = require('../strategy-engine.service');
const { withBacktestBudget } = require('../backtest-budget');
const { normalizeOverlayRequests, resolveExecution } = require('../backtest-execution');
const { operationsFromBacktest } = require('./operations');
const { AppError, ValidationError } = require('../../errors/app-error');

// Motor con el que se hizo un resultado. Cambiarla si strategy-engine.core.js o
// indicator-library.js pasan a dar otros números con las mismas velas.
const ENGINE_VERSION = 'legacy-1';

// Como las dos vías de la pantalla de backtesting: alguien espera, o va en cola.
const LANES = {
  interactive: { onScreen: true, timeoutMs: 8_000 },
  batch: { onScreen: false, timeoutMs: 5 * 60_000, waitMs: 5 * 60_000 },
};

// Con calentamiento, la primera evaluación no es la primera vela que se ve.
const BUY_AND_HOLD_SOURCE = `module.exports.evaluate = async function evaluate(ctx) {
  if (ctx.market.currentCandle().time === ctx.params.startTime) return signal.long({ tag: 'buy_hold_entry' });
  return signal.hold();
};`;

/**
 * Métricas de un resultado que se guarda y se compara. Las que no tienen valor van
 * a null, nunca a 0 ni a infinito (JSON no lo admite), y `undefinedMetrics` dice
 * por qué: 'no_trades' (no operó), 'no_losses' (operó y no perdió en ninguna) o
 * 'not_finite' (el cálculo no dio un número). Vacío si todas tienen valor.
 *
 * El motor pone en profitFactor la ganancia bruta cuando no hay pérdidas: parece
 * un ratio y no lo es. La pantalla de backtesting lo sigue mostrando así.
 */
function describeMetrics(engineMetrics) {
  const metrics = { ...engineMetrics };
  const undefinedMetrics = {};
  for (const [key, value] of Object.entries(metrics)) {
    if (Number.isFinite(value)) continue;
    metrics[key] = null;
    undefinedMetrics[key] = 'not_finite';
  }
  if (metrics.trades === 0 || metrics.grossLoss === 0) {
    metrics.profitFactor = null;
    undefinedMetrics.profitFactor = metrics.trades === 0 ? 'no_trades' : 'no_losses';
  }
  return { ...metrics, undefinedMetrics };
}

/**
 * Comparativas, de una en una. Que falle una no invalida la prueba ni la otra:
 * queda en `error`, el primer fallo. Si lo que falla es el ejecutor, lanza: repetir
 * la prueba dará las dos. Un script que muere a mitad ('killed') no es ese caso.
 */
async function runBenchmarks(run, { version, params, actualFrom, signal }) {
  const inputs = {
    buyHold: { source: BUY_AND_HOLD_SOURCE, params: { startTime: actualFrom }, customIndicators: [] },
    noCosts: { source: version.scriptSource, params, feeBps: 0, slippageBps: 0 },
  };
  const benchmarks = {};
  for (const [key, input] of Object.entries(inputs)) {
    try {
      const { metrics, equitySeries } = await run(input);
      benchmarks[key] = { metrics: describeMetrics(metrics), equitySeries };
    } catch (error) {
      const isOutage = error instanceof AppError && error.status >= 500 && error.reason !== 'killed';
      if (signal?.aborted || isOutage) throw error;
      benchmarks.error ??= { code: error.code || 'INTERNAL_ERROR', message: error.message };
    }
  }
  return benchmarks;
}

/**
 * `version`: StrategyVersion; sus `params` son los que recibe la estrategia, así
 * que un barrido pasa la versión con los de cada combinación. `config`: RunConfig;
 * el periodo no se lee de ahí, lo fija `candleSet` (loadCandleSet o getCandleSet).
 * `lane`: 'interactive' o 'batch'. `withBenchmarks: false` ahorra dos ejecuciones.
 *
 * `signal`: al abortarlo, el ejecutor mata la ejecución en marcha (JobAbortedError).
 * `onLease`: recibe la reserva de memoria al acabar bien (ver withBacktestBudget).
 *
 * `operations` tiene la forma común (ver operations.js).
 *
 * Si no hay memoria, BacktestBusyError; si el ejecutor no responde,
 * RunnerUnavailableError: se pueden reintentar. ValidationError es un fallo de la
 * estrategia o de los datos.
 */
async function simulate({
  version, config, candleSet, lane, overlayRequests = [], withBenchmarks = true, timeoutMs, signal, onLease,
}) {
  if (!Object.hasOwn(LANES, lane)) throw new ValidationError('Una simulación usa el carril interactive o batch');
  const { onScreen, waitMs, timeoutMs: laneTimeoutMs } = LANES[lane];
  const { candles, warmupBars, actualFrom, actualTo } = candleSet;
  // El motor fecha entradas y salidas en closeTime: sin él, saldrían antes de ocurrir.
  if (candles.some(({ time, closeTime }) => !(closeTime > time))) {
    throw new ValidationError('Hay velas sin hora de cierre: usa las de loadCandleSet');
  }
  const params = version.params || {};
  // Un null es un valor sin definir: Number(null) lo convertiría en 0.
  const defined = Object.fromEntries(Object.entries(config).filter(([, value]) => value != null));
  const execution = resolveExecution(defined, params);

  return withBacktestBudget(candles, { onScreen, waitMs, warmupBars, signal, onLease }, async (lease) => {
    const run = ({ params: runParams, ...input }) => strategyEngine.simulateBacktest({
      customIndicators: version.indicators,
      ...execution,
      ...input,
      baseContext: { market: { candles }, account: { position: null }, params: runParams },
      warmupBars,
      deterministic: true,
      timeoutMs: timeoutMs ?? laneTimeoutMs,
      lane,
      lease,
      signal,
    });
    const result = await run({
      source: version.scriptSource, params, overlayRequests: normalizeOverlayRequests(overlayRequests),
    });
    return {
      metrics: describeMetrics(result.metrics),
      operations: operationsFromBacktest(result),
      equitySeries: result.equitySeries,
      overlays: result.overlays,
      engineVersion: ENGINE_VERSION,
      actualFrom,
      actualTo,
      ...(withBenchmarks && { benchmarks: await runBenchmarks(run, { version, params, actualFrom, signal }) }),
    };
  });
}

module.exports = { ENGINE_VERSION, simulate };

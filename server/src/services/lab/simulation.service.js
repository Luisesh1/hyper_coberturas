/**
 * Simulación de una versión sobre un conjunto de velas. El código corre en el
 * ejecutor aislado. Con la misma huella, versión y configuración, el resultado es
 * idéntico byte a byte.
 */
const strategyEngine = require('../strategy-engine.service');
const { withBacktestBudget } = require('../backtest-budget');
const { normalizeOverlayRequests, resolveExecution } = require('../backtest-execution');
const { operationsFromBacktest } = require('./operations');
const { WARMUP_BARS, assertCandleCount } = require('./candle-sets.service');
const runInputs = require('./run-inputs.service');
const { describeVersion } = require('./strategy-definition');
const { getEngineVersion } = require('../../strategy-runner/client');
const { AppError, JobAbortedError, ValidationError } = require('../../errors/app-error');

// Como las dos vías de la pantalla de backtesting: alguien espera, o va en cola.
// Los 8 s no suben: el carril interactive tiene un solo hueco, el de validar código.
// De ahí el máximo de CANDLE_LIMITS. Segundos medidos (equipo de 8 hilos, carga 7):
//   velas evaluadas                          4.000   5.000   20.000
//   candles({ limit: 200 }) y una EMA            -     1,3      3,5
//   candles() entero                             -     1,6       29
//   candles() entero y una EMA de todo         5,4     8,4        -
// Un código más pesado puede agotar los 8 s con menos velas: entonces falla.
const LANES = {
  interactive: { onScreen: true, timeoutMs: 8_000 },
  batch: { onScreen: false, timeoutMs: 5 * 60_000, waitMs: 5 * 60_000 },
};

// Con calentamiento, la primera evaluación no es la primera vela que se ve.
const BUY_AND_HOLD_SOURCE = `module.exports.evaluate = async function evaluate(ctx) {
  if (ctx.market.currentCandle().time === ctx.params.startTime) return signal.long({ tag: 'buy_hold_entry' });
  return signal.hold();
};`;

// Medias y ratios sin nada que medir. Cuenta la primera razón que se cumpla.
const UNDEFINED_WHEN = [
  ['no_trades', ({ trades }) => trades === 0, [
    'profitFactor', 'winRate', 'winRateLong', 'winRateShort', 'expectancy', 'avgTrade', 'avgWin', 'avgLoss', 'bestTrade', 'worstTrade', 'avgBarsInTrade',
  ]],
  ['no_losses', ({ winRate, grossLoss }) => winRate === 100 || grossLoss === 0, ['profitFactor', 'avgLoss']],
  ['no_wins', ({ winRate }) => winRate === 0, ['avgWin']],
  ['no_long_trades', ({ longTrades }) => longTrades === 0, ['winRateLong']],
  ['no_short_trades', ({ shortTrades }) => shortTrades === 0, ['winRateShort']],
];

/**
 * Métricas de un resultado que se guarda y se compara. Las que no tienen valor van
 * a null, nunca a 0 ni a infinito (JSON no lo admite), y `undefinedMetrics` dice
 * por qué: 'no_trades' (no operó), 'no_losses' (operó y no perdió en ninguna) o
 * 'not_finite' (el cálculo no dio un número); también 'no_wins', 'no_long_trades' y
 * 'no_short_trades'. Vacío si todas tienen valor.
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
  for (const [reason, isTrue, keys] of UNDEFINED_WHEN) {
    if (!isTrue(metrics)) continue;
    for (const key of keys) {
      if (!(key in metrics) || undefinedMetrics[key]) continue;
      metrics[key] = null;
      undefinedMetrics[key] = reason;
    }
  }
  return { ...metrics, undefinedMetrics };
}

/**
 * Comparativas, de una en una. Que falle una no invalida la prueba ni la otra:
 * queda en `error`, el primer fallo. Si lo que falla es el ejecutor, lanza: repetir
 * la prueba dará las dos. Un script que muere a mitad ('killed') no es ese caso.
 * Lo que compara cada una: `buyHold` (comprar y mantener) paga comisión,
 * deslizamiento y funding, como la estrategia; `noCosts` (la misma estrategia sin
 * costes) no lleva ninguno de los tres, tampoco el funding.
 */
async function runBenchmarks(run, { strategy, actualFrom, signal }) {
  const inputs = {
    buyHold: { source: BUY_AND_HOLD_SOURCE, params: { startTime: actualFrom }, customIndicators: [] },
    noCosts: { ...strategy, feeBps: 0, slippageBps: 0, funding: undefined },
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

/** Velas de calentamiento con las que hay que cargar el conjunto de esta versión. */
async function getWarmupBars(version) {
  const { contract, data } = await describeVersion(version);
  return contract === 'v2' ? Math.max(WARMUP_BARS, data.warmup) : WARMUP_BARS;
}

/**
 * `version`: StrategyVersion; sus `params` son los que recibe la estrategia, así
 * que un barrido pasa la versión con los de cada combinación. `config`: RunConfig;
 * el periodo no se lee de ahí, lo fija `candleSet` (loadCandleSet o getCandleSet).
 * `lane`: 'interactive' o 'batch'. `withBenchmarks: false` ahorra dos ejecuciones.
 *
 * `signal`: al abortarlo, el ejecutor mata la ejecución en marcha (JobAbortedError).
 * `onLease`: recibe la reserva de memoria al acabar bien (ver withBacktestBudget).
 * `onState`: avisos del ejecutor de cada ejecución ('started', 'frozen', 'resumed'; ver runJob).
 *
 * `userId`: en pantalla, para repartir el cupo de Hyperliquid entre usuarios.
 * `findPrevious(huella, { needsWindowCheck })`: si devuelve algo, no se ejecuta nada y
 * el resultado es { previous }. La huella es la de los datos que no están en `candleSet`.
 * `liveWindowCheck`: en legacy, repite unas velas con la ventana que tendrá un bot y
 * avisa en `warnings` si decide otra cosa; `liveWindowChecked` dice que se hizo. Solo la
 * cola lo pide: lo guarda. `needsWindowCheck`: entonces solo vale un resultado comprobado.
 *
 * `operations` tiene la forma común (ver operations.js). `funding`: { total, complete },
 * con `complete` false si falta alguna hora: entonces la prueba no vale como evidencia
 * para pasar a real. `inputs`: esa huella, y los límites y series con que se hizo.
 *
 * Si no hay memoria, BacktestBusyError; si el ejecutor no responde,
 * RunnerUnavailableError: se pueden reintentar. ValidationError es un fallo de la
 * estrategia o de los datos.
 */
async function simulate({
  version, config, candleSet, lane, overlayRequests = [], withBenchmarks = true, timeoutMs, signal, onLease, onState, userId, findPrevious,
  liveWindowCheck = false,
}) {
  if (!Object.hasOwn(LANES, lane)) throw new ValidationError('Una simulación usa el carril interactive o batch');
  const { onScreen, waitMs, timeoutMs: laneTimeoutMs } = LANES[lane];
  const { candles, warmupBars, actualFrom, actualTo } = candleSet;
  // El motor fecha entradas y salidas en closeTime: sin él, saldrían antes de ocurrir.
  if (candles.some(({ time, closeTime }) => !(closeTime > time))) {
    throw new ValidationError('Hay velas sin hora de cierre: usa las de loadCandleSet');
  }
  assertCandleCount(candles.length - warmupBars, lane);
  const definition = await describeVersion(version);
  const isV2 = definition.contract === 'v2';
  const params = version.params || {};
  // Un null es un valor sin definir: Number(null) lo convertiría en 0.
  const defined = Object.fromEntries(Object.entries(config).filter(([, value]) => value != null));
  // En v2 los parámetros son solo de la estrategia: ninguno es el tamaño ni un coste.
  const execution = resolveExecution(defined, isV2 ? {} : params);

  const turn = { lane, userId, signal };
  const extraCandles = runInputs.countExtraCandles(definition, candleSet);
  // Antes de reservar memoria: esperar el cupo puede llevar minutos.
  const market = isV2 ? await runInputs.loadMarketLimits(config, turn) : undefined;
  const funding = await runInputs.loadRunFunding(config, candleSet, turn);
  if (signal?.aborted) throw new JobAbortedError();

  return withBacktestBudget(candles, { onScreen, waitMs, warmupBars, extraCandles, signal, onLease }, async (lease) => {
    const extraSets = await runInputs.loadExtraSeries(definition, config, candleSet, turn, { save: lane === 'batch' });
    const inputs = {
      fingerprint: runInputs.fingerprintInputs({ market, funding, extraSets }),
      ...(market && { market }),
      ...(extraSets.length && { extra: extraSets.map(({ candles: _candles, ...set }) => set) }),
    };
    const previous = await findPrevious?.(inputs.fingerprint, { needsWindowCheck: !isV2 && liveWindowCheck });
    if (previous) return { previous };

    const strategy = {
      source: version.scriptSource,
      params,
      customIndicators: version.indicators,
      ...(isV2 && { contract: 'v2', market, extraSeries: extraSets.map(({ asset, timeframe, candles: series }) => ({ asset, timeframe, candles: series })) }),
    };
    const run = ({ params: runParams, ...input }) => strategyEngine.simulateBacktest({
      ...execution,
      funding,
      ...input,
      baseContext: { market: { candles }, account: { position: null }, params: runParams },
      warmupBars,
      deterministic: true,
      timeoutMs: timeoutMs ?? laneTimeoutMs,
      lane,
      lease,
      signal,
      onState,
    });
    // Solo la estrategia, no las comparativas: avisa si en vivo, con menos velas, decidiría otra cosa.
    const result = await run({ ...strategy, overlayRequests: normalizeOverlayRequests(overlayRequests), liveWindowCheck });
    return {
      metrics: describeMetrics(result.metrics),
      operations: operationsFromBacktest(result),
      equitySeries: result.equitySeries,
      overlays: result.overlays,
      funding: result.funding ?? { total: 0, complete: false }, // un ejecutor anterior no lo da
      ...(result.plots && { plots: result.plots }),
      ...(result.warnings && { warnings: result.warnings }),
      ...(result.liveWindowChecked && { liveWindowChecked: true }),
      inputs,
      engineVersion: result.engineVersion,
      actualFrom,
      actualTo,
      ...(withBenchmarks && { benchmarks: await runBenchmarks(run, { strategy, actualFrom, signal }) }),
    };
  });
}

module.exports = { getEngineVersion, getWarmupBars, simulate };

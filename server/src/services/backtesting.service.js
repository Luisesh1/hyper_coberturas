const backtestsRepository = require('../repositories/strategy-backtests.repository');
const strategyEngine = require('./strategy-engine.service');
const strategiesService = require('./strategies.service');
const marketDataService = require('./market-data.service');
const runInputs = require('./lab/run-inputs.service');
const { withBacktestBudget } = require('./backtest-budget');
const {
  normalizeNumber, normalizeOverlayRequests, parseJsonObject, resolveExecution,
} = require('./backtest-execution');
const { JobAbortedError, ValidationError } = require('../errors/app-error');

const BUY_AND_HOLD_SOURCE = `module.exports.evaluate = async function evaluate(ctx) {
  const position = ctx.account.position();
  const candles = ctx.market.candles({ limit: 2 });
  if (!position && candles.length === 1) return signal.long({ tag: 'buy_hold_entry' });
  return signal.hold();
};`;
// Lo que puede esperar la carga de velas a que haya cupo en Hyperliquid, y lo máximo
// aunque `waitMs` sea mayor: si no cabe, mientras espera retiene a las gráficas.
const LOAD_WAIT_MS = 30_000;
const MAX_LOAD_WAIT_MS = 60_000;

function normalizeTimestamp(value) {
  if (value == null || value === '') return null;
  const timestamp = Number(new Date(value).getTime());
  return Number.isFinite(timestamp) ? timestamp : null;
}

async function resolveStrategyForSimulation(userId, input = {}) {
  return strategiesService.resolveRuntimeStrategy(userId, {
    strategyId: input.strategyId,
    draftStrategy: input.draftStrategy,
  });
}

function buildConfig({
  strategy,
  strategyId,
  strategyMode,
  asset,
  datasource,
  timeframe,
  params,
  sizeUsd,
  sizingMode,
  pctEquity,
  leverage,
  marginMode,
  stopLossPct,
  takeProfitPct,
  feeBps,
  slippageBps,
  limit,
  from,
  to,
  overlayRequests,
  benchmark,
}) {
  return {
    strategyId,
    strategyName: strategy?.name || null,
    strategyMode,
    asset,
    datasource,
    timeframe,
    params,
    sizeUsd,
    sizingMode,
    pctEquity,
    leverage,
    marginMode,
    stopLossPct: stopLossPct > 0 ? stopLossPct : null,
    takeProfitPct: takeProfitPct > 0 ? takeProfitPct : null,
    feeBps,
    slippageBps,
    limit: from && to ? null : limit,
    from,
    to,
    overlayRequests,
    benchmark: benchmark || null,
  };
}

async function buildBenchmarks({
  strategy,
  validationContext,
  sizingMode,
  sizeUsd,
  pctEquity,
  leverage,
  marginMode,
  stopLossPct,
  takeProfitPct,
  feeBps,
  slippageBps,
  overlayRequests,
  asset,
  datasource,
  timeframe,
  limit,
  from,
  to,
  timeoutMs,
  lane,
  lease,
  signal,
  v2 = null,
}) {
  // Comprar y mantener es del contrato anterior: en una v2 ve las mismas velas como tal.
  const { market, params } = validationContext.context;
  const legacyContext = v2 ? { market, account: { position: null }, params } : validationContext.context;
  const benchmarkInputs = [
    {
      key: 'buyHold',
      label: 'Buy & Hold',
      source: BUY_AND_HOLD_SOURCE,
      baseContext: legacyContext,
      feeBps,
      slippageBps,
    },
    {
      key: 'noCosts',
      label: 'Misma estrategia sin costos',
      source: strategy.scriptSource,
      baseContext: validationContext.context,
      ...v2,
      feeBps: 0,
      slippageBps: 0,
    },
  ];

  // De una en una: juntas, la segunda ocuparía un hueco y memoria sin acabar antes.
  const benchmarks = {};
  for (const benchmark of benchmarkInputs) {
    const { key: _key, label: _label, ...run } = benchmark;
    const result = await strategyEngine.simulateBacktest({
      ...run,
      customIndicators: validationContext.customIndicators,
      sizingMode,
      sizeUsd,
      pctEquity,
      leverage,
      marginMode,
      stopLossPct,
      takeProfitPct,
      // Las comparativas no muestran indicadores: pedirlos solo gasta memoria.
      overlayRequests: [],
      lane,
      lease,
      signal,
      ...(timeoutMs ? { timeoutMs } : {}),
    });

    benchmarks[benchmark.key] = {
      key: benchmark.key,
      label: benchmark.label,
      config: buildConfig({
        strategy,
        strategyId: null,
        strategyMode: 'benchmark',
        asset,
        datasource,
        timeframe,
        params: validationContext.context.params,
        sizeUsd,
        sizingMode,
        pctEquity,
        leverage,
        marginMode,
        stopLossPct,
        takeProfitPct,
        feeBps: benchmark.feeBps,
        slippageBps: benchmark.slippageBps,
        limit,
        from,
        to,
        overlayRequests,
        benchmark: benchmark.key,
      }),
      metrics: result.metrics,
      equitySeries: result.equitySeries,
      drawdownSeries: result.drawdownSeries,
      assumptions: result.assumptions,
      trades: result.trades,
      signals: result.signals,
    };
  }

  return benchmarks;
}

/**
 * `waitMs`: espera máxima si no hay memoria para otro backtest. `onLease`: ver
 * withBacktestBudget. `onScreen`: alguien espera la respuesta. Va por el carril
 * del editor, con más CPU, y no espera a los backtests de la cola. Al abortar
 * `signal` se para (JobAbortedError); las velas que ya se estén recibiendo conservan
 * su reserva hasta que llegan.
 */
async function simulateBacktest(userId, input = {}, { timeoutMs, waitMs, onLease, onScreen = false, signal } = {}) {
  const lane = onScreen ? 'interactive' : 'batch';
  const { strategy, strategyId, mode: strategyMode, shouldPersist } = await resolveStrategyForSimulation(userId, input);
  if (!strategy) {
    throw new ValidationError('strategyId o draftStrategy es requerido');
  }

  const asset = strategiesService.resolveStrategyAsset(strategy.assetUniverse, input.asset);
  const datasource = marketDataService.normalizeDatasource(input.datasource);
  const timeframe = marketDataService.normalizeTimeframe(input.timeframe || strategy.timeframe || '15m');
  const limit = Math.max(50, Math.min(1000, normalizeNumber(input.limit, 500)));
  const from = normalizeTimestamp(input.from);
  const to = normalizeTimestamp(input.to);
  if ((from && !to) || (!from && to)) {
    throw new ValidationError('from y to deben enviarse juntos');
  }
  if (from && to && from >= to) {
    throw new ValidationError('from debe ser menor que to');
  }

  const overlayRequests = normalizeOverlayRequests(input.overlayRequests);
  const expectedCandles = marketDataService.estimateCandles(timeframe, {
    datasource, limit, startTime: from || undefined, endTime: to || undefined,
  });
  return withBacktestBudget(expectedCandles, { waitMs, onLease, onScreen, userId, signal }, async (lease) => {
    // También los de la cola: quien los pidió los está esperando.
    const turn = { lane: 'interactive', userId, deadline: Date.now() + Math.min(waitMs ?? LOAD_WAIT_MS, MAX_LOAD_WAIT_MS), signal };
    const validationContext = await strategiesService.buildValidationContext(userId, strategy, {
      asset,
      datasource,
      timeframe,
      params: parseJsonObject(input.params, {}),
      limit,
      from,
      to,
      turn,
    });
    if (signal?.aborted) throw new JobAbortedError();
    const { candles } = validationContext.context.market;
    lease.fit(candles.length);
    // Una v2 se ensaya con onBar, como en el Laboratorio: con los límites del mercado y
    // sus series de `data.extra`. Sus parámetros son solo de la estrategia: ninguno es
    // el tamaño ni un coste.
    const isV2 = validationContext.contract === 'v2';
    const v2 = isV2 ? {
      contract: 'v2',
      market: await runInputs.loadMarketLimits({ asset, datasource }, turn),
      extraSeries: validationContext.context.extraSeries ?? [],
    } : null;
    if (signal?.aborted) throw new JobAbortedError();
    const {
      sizingMode, sizeUsd, pctEquity, leverage, marginMode, stopLossPct, takeProfitPct, feeBps, slippageBps,
    } = resolveExecution(input, isV2 ? {} : validationContext.context.params);
    const result = await strategyEngine.simulateBacktest({
      source: strategy.scriptSource,
      baseContext: validationContext.context,
      customIndicators: validationContext.customIndicators,
      ...v2,
      sizingMode,
      sizeUsd,
      pctEquity,
      leverage,
      marginMode,
      stopLossPct,
      takeProfitPct,
      feeBps,
      slippageBps,
      overlayRequests,
      lane,
      lease,
      signal,
      ...(timeoutMs ? { timeoutMs } : {}),
    });

    if (shouldPersist && strategyId) {
      await backtestsRepository.upsert(userId, strategyId, {
        summaryJson: JSON.stringify(result.metrics),
        rangeStart: candles[0]?.time || null,
        rangeEnd: candles[candles.length - 1]?.closeTime || null,
        now: Date.now(),
      });
    }

    const benchmarks = await buildBenchmarks({
      strategy,
      validationContext,
      sizingMode,
      sizeUsd,
      pctEquity,
      leverage,
      marginMode,
      stopLossPct,
      takeProfitPct,
      feeBps,
      slippageBps,
      overlayRequests,
      asset,
      datasource,
      timeframe,
      limit,
      from,
      to,
      timeoutMs,
      lane,
      lease,
      signal,
      v2,
    });

    return {
      config: buildConfig({
        strategy,
        strategyId,
        strategyMode,
        asset,
        datasource,
        timeframe,
        params: validationContext.context.params,
        sizeUsd,
        sizingMode,
        pctEquity,
        leverage,
        marginMode,
        stopLossPct,
        takeProfitPct,
        feeBps,
        slippageBps,
        limit,
        from,
        to,
        overlayRequests,
      }),
      ...result,
      benchmarks,
    };
  });
}

module.exports = {
  simulateBacktest,
};

const backtestsRepository = require('../repositories/strategy-backtests.repository');
const strategyEngine = require('./strategy-engine.service');
const strategiesService = require('./strategies.service');
const marketDataService = require('./market-data.service');
const { withBacktestBudget } = require('./backtest-budget');
const { ValidationError } = require('../errors/app-error');

const BUY_AND_HOLD_SOURCE = `module.exports.evaluate = async function evaluate(ctx) {
  const position = ctx.account.position();
  const candles = ctx.market.candles({ limit: 2 });
  if (!position && candles.length === 1) return signal.long({ tag: 'buy_hold_entry' });
  return signal.hold();
};`;

function parseJsonObject(value, fallback = {}) {
  if (value == null || value === '') return fallback;
  if (typeof value === 'object' && !Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function normalizeTimestamp(value) {
  if (value == null || value === '') return null;
  const timestamp = Number(new Date(value).getTime());
  return Number.isFinite(timestamp) ? timestamp : null;
}

function normalizeOverlayRequests(value = []) {
  if (!Array.isArray(value)) return [];
  return value
    .map((item, index) => ({
      id: item?.id || `overlay-${index}`,
      kind: item?.kind === 'custom' ? 'custom' : 'builtin',
      slug: String(item?.slug || '').trim(),
      params: parseJsonObject(item?.params, {}),
      pane: item?.pane === 'separate' ? 'separate' : 'price',
    }))
    .filter((item) => item.slug);
}

function normalizeNumber(value, fallback = null) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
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
}) {
  const benchmarkInputs = [
    {
      key: 'buyHold',
      label: 'Buy & Hold',
      source: BUY_AND_HOLD_SOURCE,
      feeBps,
      slippageBps,
    },
    {
      key: 'noCosts',
      label: 'Misma estrategia sin costos',
      source: strategy.scriptSource,
      feeBps: 0,
      slippageBps: 0,
    },
  ];

  // De una en una: juntas, la segunda ocuparía un hueco y memoria sin acabar antes.
  const benchmarks = {};
  for (const benchmark of benchmarkInputs) {
    const result = await strategyEngine.simulateBacktest({
      source: benchmark.source,
      baseContext: validationContext.context,
      customIndicators: validationContext.customIndicators,
      sizingMode,
      sizeUsd,
      pctEquity,
      leverage,
      marginMode,
      stopLossPct,
      takeProfitPct,
      feeBps: benchmark.feeBps,
      slippageBps: benchmark.slippageBps,
      // Las comparativas no muestran indicadores: pedirlos solo gasta memoria.
      overlayRequests: [],
      lane,
      lease,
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
 * del editor, con más CPU, y no espera a los backtests de la cola.
 */
async function simulateBacktest(userId, input = {}, { timeoutMs, waitMs, onLease, onScreen = false } = {}) {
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

  const validationContext = await strategiesService.buildValidationContext(userId, strategy, {
    asset,
    datasource,
    timeframe,
    params: parseJsonObject(input.params, {}),
    limit,
    from,
    to,
    force: true,
  });

  const strategyUsesFullEquity = validationContext.context.params.useFullEquity === true;
  const sizeUsd = Math.max(1, normalizeNumber(
    strategyUsesFullEquity ? validationContext.context.params.sizeUsd : input.sizeUsd,
    validationContext.context.params.sizeUsd || validationContext.context.params.size || 100,
  ));
  const leverage = Math.max(1, normalizeNumber(input.leverage, 10));
  const marginMode = input.marginMode === 'isolated' ? 'isolated' : 'cross';
  const stopLossPct = normalizeNumber(input.stopLossPct);
  const takeProfitPct = normalizeNumber(input.takeProfitPct);
  const paramFeeBps = normalizeNumber(validationContext.context.params.feeBps, 0);
  const paramSlippageBps = normalizeNumber(validationContext.context.params.slippageBps, 0);
  const feeBps = Math.max(0, normalizeNumber(input.feeBps, paramFeeBps));
  const slippageBps = Math.max(0, normalizeNumber(input.slippageBps, paramSlippageBps));
  const overlayRequests = normalizeOverlayRequests(input.overlayRequests);

  const sizingMode = strategyUsesFullEquity
    ? 'pct_equity'
    : (['usd', 'qty', 'pct_equity'].includes(input.sizingMode) ? input.sizingMode : 'usd');
  const pctEquity = strategyUsesFullEquity ? 100 : normalizeNumber(input.pctEquity, 10);

  const { candles } = validationContext.context.market;
  return withBacktestBudget(candles, { waitMs, onLease, onScreen }, async (lease) => {
    const result = await strategyEngine.simulateBacktest({
      source: strategy.scriptSource,
      baseContext: validationContext.context,
      customIndicators: validationContext.customIndicators,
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

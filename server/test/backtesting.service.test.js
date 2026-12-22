const test = require('node:test');
const assert = require('node:assert/strict');

const backtestingService = require('../src/services/backtesting.service');
const strategiesService = require('../src/services/strategies.service');
const strategyEngine = require('../src/services/strategy-engine.service');
const backtestsRepository = require('../src/repositories/strategy-backtests.repository');

test('simulateBacktest valida strategyId o draftStrategy requerido', async () => {
  await assert.rejects(
    backtestingService.simulateBacktest(1, {}),
    /strategyId o draftStrategy es requerido/
  );
});

test('estrategias agnosticas normalizan asset comodin y aceptan override posterior', () => {
  assert.deepEqual(strategiesService.normalizeAssetUniverse(['ANY', 'BTC']), ['*']);
  assert.equal(strategiesService.resolveStrategyAsset(['*']), 'BTC');
  assert.equal(strategiesService.resolveStrategyAsset(['*'], 'ETH'), 'ETH');
});

test('simulateBacktest valida rango custom completo', async () => {
  const originalResolveRuntimeStrategy = strategiesService.resolveRuntimeStrategy;
  strategiesService.resolveRuntimeStrategy = async () => ({
    strategy: {
      id: 11,
      name: 'Trend Rider',
      assetUniverse: ['BTC'],
      timeframe: '15m',
      defaultParams: {},
      scriptSource: 'module.exports.evaluate = async () => signal.hold();',
    },
    strategyId: 11,
    mode: 'saved',
    shouldPersist: true,
  });

  try {
    await assert.rejects(
      backtestingService.simulateBacktest(1, {
        strategyId: 11,
        from: '2024-01-01T00:00:00.000Z',
      }),
      /from y to deben enviarse juntos/
    );
  } finally {
    strategiesService.resolveRuntimeStrategy = originalResolveRuntimeStrategy;
  }
});

test('simulateBacktest soporta draftStrategy sin persistir latestBacktest', async () => {
  const originalResolveRuntimeStrategy = strategiesService.resolveRuntimeStrategy;
  const originalBuildValidationContext = strategiesService.buildValidationContext;
  const originalSimulateBacktest = strategyEngine.simulateBacktest;
  const originalUpsert = backtestsRepository.upsert;

  strategiesService.resolveRuntimeStrategy = async () => ({
    strategy: {
      id: null,
      name: 'Draft Alpha',
      assetUniverse: ['BTC'],
      timeframe: '15m',
      defaultParams: { fastPeriod: 9 },
      scriptSource: 'module.exports.evaluate = async () => signal.hold();',
    },
    strategyId: null,
    mode: 'draft',
    shouldPersist: false,
  });
  strategiesService.buildValidationContext = async () => ({
    asset: 'BTC',
    timeframe: '15m',
    customIndicators: [],
    context: {
      market: {
        candles: [
          { time: 1000, closeTime: 2000, open: 100, high: 101, low: 99, close: 100 },
          { time: 2000, closeTime: 3000, open: 100, high: 102, low: 98, close: 101 },
        ],
      },
      account: { position: null },
      params: { fastPeriod: 9 },
    },
  });

  let calls = 0;
  strategyEngine.simulateBacktest = async () => {
    calls += 1;
    return {
      metrics: { trades: 2, netPnl: 10, expectancy: 5 },
      candles: [],
      trades: [],
      signals: [],
      positionSegments: [],
      equitySeries: [],
      drawdownSeries: [],
      overlays: [],
      assumptions: { entryMode: 'close_with_slippage' },
    };
  };

  let persisted = false;
  backtestsRepository.upsert = async () => {
    persisted = true;
  };

  try {
    const result = await backtestingService.simulateBacktest(1, {
      draftStrategy: {
        name: 'Draft Alpha',
        assetUniverse: ['BTC'],
        timeframe: '15m',
        defaultParams: { fastPeriod: 9 },
        scriptSource: 'module.exports.evaluate = async () => signal.hold();',
      },
    });

    assert.equal(result.config.strategyMode, 'draft');
    assert.equal(result.config.strategyId, null);
    assert.equal(result.config.strategyName, 'Draft Alpha');
    assert.equal(result.benchmarks.buyHold.label, 'Buy & Hold');
    assert.equal(result.benchmarks.noCosts.label, 'Misma estrategia sin costos');
    assert.equal(calls, 3);
    assert.equal(persisted, false);
  } finally {
    strategiesService.resolveRuntimeStrategy = originalResolveRuntimeStrategy;
    strategiesService.buildValidationContext = originalBuildValidationContext;
    strategyEngine.simulateBacktest = originalSimulateBacktest;
    backtestsRepository.upsert = originalUpsert;
  }
});

test('simulateBacktest normaliza config, añade benchmarks y persiste solo para estrategias guardadas', async () => {
  const originalResolveRuntimeStrategy = strategiesService.resolveRuntimeStrategy;
  const originalBuildValidationContext = strategiesService.buildValidationContext;
  const originalSimulateBacktest = strategyEngine.simulateBacktest;
  const originalUpsert = backtestsRepository.upsert;

  strategiesService.resolveRuntimeStrategy = async () => ({
    strategy: {
      id: 11,
      name: 'Trend Rider',
      assetUniverse: ['BTC'],
      timeframe: '15m',
      defaultParams: { fastPeriod: 9 },
      scriptSource: 'module.exports.evaluate = async () => signal.hold();',
    },
    strategyId: 11,
    mode: 'saved',
    shouldPersist: true,
  });
  strategiesService.buildValidationContext = async () => ({
    asset: 'BTC',
    timeframe: '15m',
    customIndicators: [],
    context: {
      market: {
        candles: [
          { time: 1000, closeTime: 2000, open: 100, high: 101, low: 99, close: 100 },
          { time: 2000, closeTime: 3000, open: 100, high: 102, low: 98, close: 101 },
        ],
      },
      account: { position: null },
      params: { fastPeriod: 9 },
    },
  });

  let callIndex = 0;
  strategyEngine.simulateBacktest = async () => {
    callIndex += 1;
    return {
      metrics: { trades: callIndex, netPnl: 10 * callIndex, expectancy: 5 * callIndex },
      candles: [],
      trades: [],
      signals: [],
      positionSegments: [],
      equitySeries: [],
      drawdownSeries: [],
      overlays: [],
      assumptions: { entryMode: 'close_with_slippage' },
    };
  };

  let persisted = null;
  backtestsRepository.upsert = async (_userId, _strategyId, payload) => {
    persisted = payload;
  };

  try {
    const result = await backtestingService.simulateBacktest(1, {
      strategyId: 11,
      sizeUsd: 250,
      leverage: 5,
      overlayRequests: [{ kind: 'builtin', slug: 'ema', pane: 'price' }],
    });

    assert.equal(result.config.sizeUsd, 250);
    assert.equal(result.config.leverage, 5);
    assert.equal(result.config.asset, 'BTC');
    assert.equal(result.config.datasource, 'hyperliquid');
    assert.equal(result.config.strategyMode, 'saved');
    assert.equal(result.metrics.trades, 1);
    assert.equal(result.config.overlayRequests.length, 1);
    assert.equal(result.benchmarks.buyHold.metrics.trades, 2);
    assert.equal(result.benchmarks.noCosts.metrics.trades, 3);
    assert.deepEqual(JSON.parse(persisted.summaryJson), { trades: 1, netPnl: 10, expectancy: 5 });
  } finally {
    strategiesService.resolveRuntimeStrategy = originalResolveRuntimeStrategy;
    strategiesService.buildValidationContext = originalBuildValidationContext;
    strategyEngine.simulateBacktest = originalSimulateBacktest;
    backtestsRepository.upsert = originalUpsert;
  }
});

test('simulateBacktest ejecuta estrategias agnosticas con asset y timeframe de la corrida', async () => {
  const originalResolveRuntimeStrategy = strategiesService.resolveRuntimeStrategy;
  const originalBuildValidationContext = strategiesService.buildValidationContext;
  const originalSimulateBacktest = strategyEngine.simulateBacktest;
  const originalUpsert = backtestsRepository.upsert;
  let validationOverrides = null;

  strategiesService.resolveRuntimeStrategy = async () => ({
    strategy: {
      id: 22,
      name: 'SQZMOM Agnostic',
      assetUniverse: ['*'],
      timeframe: '15m',
      defaultParams: { emaLen: 55 },
      scriptSource: 'module.exports.evaluate = async () => signal.hold();',
    },
    strategyId: 22,
    mode: 'saved',
    shouldPersist: true,
  });
  strategiesService.buildValidationContext = async (_userId, strategy, overrides) => {
    validationOverrides = overrides;
    return {
      asset: overrides.asset,
      timeframe: overrides.timeframe,
      customIndicators: [],
      context: {
        market: {
          candles: [
            { time: 1000, closeTime: 2000, open: 100, high: 101, low: 99, close: 100 },
            { time: 2000, closeTime: 3000, open: 100, high: 102, low: 98, close: 101 },
          ],
        },
        account: { position: null },
        params: { ...strategy.defaultParams, ...overrides.params },
      },
    };
  };
  strategyEngine.simulateBacktest = async () => ({
    metrics: { trades: 0, netPnl: 0 },
    candles: [],
    trades: [],
    signals: [],
    positionSegments: [],
    equitySeries: [],
    drawdownSeries: [],
    overlays: [],
    assumptions: {},
  });
  backtestsRepository.upsert = async () => {};

  try {
    const result = await backtestingService.simulateBacktest(1, {
      strategyId: 22,
      asset: 'ETH',
      datasource: 'binance',
      timeframe: '1h',
      params: { emaLen: 34 },
    });

    assert.equal(validationOverrides.asset, 'ETH');
    assert.equal(validationOverrides.datasource, 'binance');
    assert.equal(validationOverrides.timeframe, '1h');
    assert.deepEqual(validationOverrides.params, { emaLen: 34 });
    assert.equal(result.config.asset, 'ETH');
    assert.equal(result.config.datasource, 'binance');
    assert.equal(result.config.timeframe, '1h');
    assert.equal(result.config.params.emaLen, 34);
  } finally {
    strategiesService.resolveRuntimeStrategy = originalResolveRuntimeStrategy;
    strategiesService.buildValidationContext = originalBuildValidationContext;
    strategyEngine.simulateBacktest = originalSimulateBacktest;
    backtestsRepository.upsert = originalUpsert;
  }
});

test('simulateBacktest propaga timeoutMs a ambas simulaciones de benchmark', async () => {
  const originalResolveRuntimeStrategy = strategiesService.resolveRuntimeStrategy;
  const originalBuildValidationContext = strategiesService.buildValidationContext;
  const originalSimulateBacktest = strategyEngine.simulateBacktest;

  strategiesService.resolveRuntimeStrategy = async () => ({
    strategy: {
      id: null,
      name: 'Draft Alpha',
      assetUniverse: ['BTC'],
      timeframe: '15m',
      defaultParams: {},
      scriptSource: 'module.exports.evaluate = async () => signal.hold();',
    },
    strategyId: null,
    mode: 'draft',
    shouldPersist: false,
  });
  strategiesService.buildValidationContext = async () => ({
    asset: 'BTC',
    timeframe: '15m',
    customIndicators: [],
    context: {
      market: {
        candles: [
          { time: 1000, closeTime: 2000, open: 100, high: 101, low: 99, close: 100 },
          { time: 2000, closeTime: 3000, open: 100, high: 102, low: 98, close: 101 },
        ],
      },
      account: { position: null },
      params: {},
    },
  });

  const calls = [];
  strategyEngine.simulateBacktest = async (input) => {
    calls.push(input);
    return {
      metrics: {},
      candles: [],
      trades: [],
      signals: [],
      positionSegments: [],
      equitySeries: [],
      drawdownSeries: [],
      overlays: [],
      assumptions: {},
    };
  };

  try {
    await backtestingService.simulateBacktest(1, { draftStrategy: { name: 'Draft Alpha' } }, { timeoutMs: 300000 });
    assert.equal(calls.length, 3);
    assert.deepEqual(calls.map((call) => call.timeoutMs), [300000, 300000, 300000]);
  } finally {
    strategiesService.resolveRuntimeStrategy = originalResolveRuntimeStrategy;
    strategiesService.buildValidationContext = originalBuildValidationContext;
    strategyEngine.simulateBacktest = originalSimulateBacktest;
  }
});

test('las comparativas se calculan una tras otra, después del backtest principal', async (t) => {
  t.mock.method(strategiesService, 'resolveRuntimeStrategy', async () => ({
    strategy: { name: 'Draft', assetUniverse: ['BTC'], timeframe: '15m', scriptSource: 'propia' }, mode: 'draft',
  }));
  t.mock.method(strategiesService, 'buildValidationContext', async () => ({
    customIndicators: [], context: { market: { candles: [{ time: 1, closeTime: 2, close: 1 }] }, account: {}, params: {} },
  }));
  const events = [];
  t.mock.method(strategyEngine, 'simulateBacktest', async ({ source, feeBps }) => {
    const name = source === 'propia' ? `propia con comisión ${feeBps}` : 'comprar y mantener';
    events.push(`empieza ${name}`);
    await new Promise((resolve) => { setTimeout(resolve, 20); });
    events.push(`acaba ${name}`);
    return { metrics: { name } };
  });

  const result = await backtestingService.simulateBacktest(1, { draftStrategy: {}, feeBps: 5 });
  assert.deepEqual(events, ['propia con comisión 5', 'comprar y mantener', 'propia con comisión 0']
    .flatMap((name) => [`empieza ${name}`, `acaba ${name}`]));
  assert.deepEqual(Object.entries(result.benchmarks).map(([key, { metrics }]) => [key, metrics.name]), [
    ['buyHold', 'comprar y mantener'], ['noCosts', 'propia con comisión 0'],
  ]);
});

test('un backtest en pantalla no espera al de la cola, que termina con el mismo resultado', async (t) => {
  const candles = Array.from({ length: 40 }, (_, i) => ({ time: i, closeTime: i + 1, open: 100 + i, high: 102 + i, low: 99 + i, close: 101 + i, volume: 1 }));
  t.mock.method(strategiesService, 'resolveRuntimeStrategy', async (_userId, { draftStrategy }) => ({
    strategy: { name: 'Draft', assetUniverse: ['BTC'], timeframe: '15m', scriptSource: draftStrategy.source }, mode: 'draft',
  }));
  t.mock.method(strategiesService, 'buildValidationContext', async () => ({
    customIndicators: [], context: { market: { candles }, account: {}, params: {} },
  }));
  const source = (ms) => `module.exports.evaluate = async function evaluate(ctx) {
    if (ctx.market.candles().length === 40) { const end = Date.now() + ${ms}; while (Date.now() < end) {} }
    return ctx.account.position() ? signal.close() : signal.long();
  };`;
  const finished = [];
  const run = async (name, ms, options) => {
    const result = await backtestingService.simulateBacktest(1, { draftStrategy: { source: source(ms) }, feeBps: 5 }, options);
    finished.push(name);
    return result;
  };
  const alone = await run('sola', 0, {});
  const queued = run('cola', 1_500, { timeoutMs: 300_000 });
  await new Promise((resolve) => { setTimeout(resolve, 300); });
  const onScreen = await run('pantalla', 0, { onScreen: true });
  assert.deepEqual(finished, ['sola', 'pantalla']);
  assert.deepEqual(onScreen, alone);
  assert.deepEqual(await queued, alone);
});

test('«Ensayar» una estrategia v2: la ensaya con onBar, los límites del mercado y sus series; la de sin costes también', async (t) => {
  const runInputs = require('../src/services/lab/run-inputs.service');
  const HOUR = 3_600_000;
  const candles = Array.from({ length: 40 }, (_, i) => ({
    time: i * HOUR, closeTime: ((i + 1) * HOUR) - 1, open: 100 + i, high: 102 + i, low: 99 + i, close: 101 + i, volume: 1,
  }));
  const source = `module.exports.params = { size: { type: 'number', default: 7 } };
    module.exports.onBar = function onBar(ctx) { return ctx.position ? [] : [{ kind: 'open', side: 'long', reason: 'entrada' }]; };`;
  t.mock.method(strategiesService, 'resolveRuntimeStrategy', async () => ({
    strategy: { name: 'Draft v2', assetUniverse: ['BTC'], timeframe: '1h', scriptSource: source, defaultParams: { size: 7 } }, mode: 'draft',
  }));
  t.mock.method(strategiesService, 'buildValidationContext', async () => ({
    asset: 'BTC', timeframe: '1h', candles, customIndicators: [], contract: 'v2',
    context: { market: { candles }, position: null, params: { size: 7 }, extraSeries: [], equity: 10_000 },
  }));
  const limits = [];
  t.mock.method(runInputs, 'loadMarketLimits', async (input, turn) => {
    limits.push({ ...input, lane: turn?.lane });
    return { szDecimals: 5, minOrderUsd: 10 };
  });
  const calls = [];
  const real = strategyEngine.simulateBacktest;
  t.mock.method(strategyEngine, 'simulateBacktest', async (payload) => {
    calls.push({ source: payload.source, contract: payload.contract ?? null, market: payload.market ?? null, extraSeries: payload.extraSeries ?? null, sizeUsd: payload.sizeUsd });
    return real(payload);
  });

  const result = await backtestingService.simulateBacktest(1, { draftStrategy: {}, asset: 'BTC', datasource: 'hyperliquid', timeframe: '1h', sizeUsd: 100, feeBps: 5 }, { onScreen: true });
  assert.ok(result.metrics.trades >= 1, 'abre con onBar');
  assert.deepEqual(limits, [{ asset: 'BTC', datasource: 'hyperliquid', lane: 'interactive' }]);
  const [main, buyHold, noCosts] = calls;
  assert.deepEqual([main.contract, main.market, main.extraSeries], ['v2', { szDecimals: 5, minOrderUsd: 10 }, []]);
  // En v2 los parámetros son de la estrategia: `size` no es el tamaño.
  assert.equal(main.sizeUsd, 100);
  assert.equal(buyHold.contract, null, 'comprar y mantener es del contrato anterior');
  assert.equal(noCosts.contract, 'v2');
  assert.equal(noCosts.source, source);
  assert.ok(result.benchmarks.noCosts.metrics);
});

const test = require('node:test');
const assert = require('node:assert/strict');

const { BotRuntime } = require('../src/services/bot.service');
const botsService = require('../src/services/bots.service');
const botsRepository = require('../src/repositories/bots.repository');
const strategiesRepository = require('../src/repositories/strategies.repository');
const strategyIndicatorsRepository = require('../src/repositories/strategy-indicators.repository');
const marketDataService = require('../src/services/market-data.service');
const strategyEngine = require('../src/services/strategy-engine.service');
const { RunnerUnavailableError } = require('../src/errors/app-error');
const tradingFactory = require('../src/services/trading.factory');
const config = require('../src/config');
const balanceCacheService = require('../src/services/balance-cache.service');
const hyperliquidAccountsService = require('../src/services/hyperliquid-accounts.service');
const {
  STRATEGY_SOURCE: SQZMOM_EMA55_SOURCE,
  getDefaultParams: getSqzmomEma55Params,
} = require('../src/scripts/seed-sqzmom-ema55-strategy');

function withPatched(object, patches) {
  const originals = {};
  for (const [key, value] of Object.entries(patches)) {
    originals[key] = object[key];
    object[key] = value;
  }
  return () => {
    for (const [key, value] of Object.entries(originals)) {
      object[key] = value;
    }
  };
}

function createBotRow(overrides = {}) {
  return {
    id: 21,
    user_id: 1,
    strategy_id: 7,
    hyperliquid_account_id: 3,
    asset: 'BTC',
    timeframe: '15m',
    params_json: '{}',
    leverage: 10,
    margin_mode: 'cross',
    size: 100,
    stop_loss_pct: null,
    take_profit_pct: null,
    status: 'active',
    last_candle_at: null,
    last_signal_hash: null,
    last_error: null,
    last_evaluated_at: null,
    last_signal_json: null,
    runtime_state: 'healthy',
    consecutive_failures: 0,
    next_retry_at: null,
    last_recovery_at: null,
    last_recovery_action: null,
    system_pause_reason: null,
    runtime_context_json: '{}',
    created_at: Date.now(),
    updated_at: Date.now(),
    ...overrides,
  };
}

function createHarness(initialRow = createBotRow()) {
  let currentRow = initialRow;
  let runId = 1;
  const runs = [];

  const releaseRepo = withPatched(botsRepository, {
    getById: async () => currentRow,
    updateRuntime: async (_userId, _botId, payload) => {
      if (payload.onlyIfActive && currentRow.status !== 'active') return null;
      currentRow = createBotRow({
        ...currentRow,
        status: payload.status,
        last_candle_at: payload.lastCandleAt,
        last_signal_hash: payload.lastSignalHash,
        last_error: payload.lastError,
        last_evaluated_at: payload.lastEvaluatedAt,
        last_signal_json: payload.lastSignalJson,
        runtime_state: payload.runtimeState,
        consecutive_failures: payload.consecutiveFailures,
        next_retry_at: payload.nextRetryAt,
        last_recovery_at: payload.lastRecoveryAt,
        last_recovery_action: payload.lastRecoveryAction,
        system_pause_reason: payload.systemPauseReason,
        runtime_context_json: payload.runtimeContextJson,
        updated_at: payload.updatedAt,
      });
      return currentRow;
    },
    updatePendingProtection: async (_userId, _botId, marker, now) => {
      const { pendingProtection: _old, ...context } = JSON.parse(currentRow.runtime_context_json);
      currentRow = createBotRow({
        ...currentRow,
        runtime_context_json: JSON.stringify(marker ? { ...context, pendingProtection: marker } : context),
        updated_at: now,
      });
      return currentRow;
    },
    updateLastError: async (_userId, _botId, lastError, now) => {
      currentRow = createBotRow({ ...currentRow, last_error: lastError, updated_at: now });
      return currentRow;
    },
    appendRun: async (_userId, botId, payload) => {
      const row = {
        id: runId += 1,
        bot_instance_id: botId,
        user_id: 1,
        status: payload.status,
        action: payload.action,
        signal_json: payload.signalJson,
        candle_time: payload.candleTime,
        price: payload.price,
        details_json: payload.detailsJson,
        created_at: payload.createdAt,
      };
      runs.push(row);
      return row;
    },
  });

  return {
    get currentRow() {
      return currentRow;
    },
    runs,
    release: releaseRepo,
  };
}

function buildClosedCandles(length = 260) {
  const now = Date.now();
  const start = now - ((length + 2) * 60_000);
  return Array.from({ length }, (_item, index) => {
    const close = 100 + (Math.sin(index / 8) * 6) + (index * 0.03);
    return {
      time: start + (index * 60_000),
      closeTime: start + ((index + 1) * 60_000),
      open: close - 0.5,
      high: close + 1.2,
      low: close - 1.1,
      close: Number(close.toFixed(4)),
      volume: 100 + index,
      trades: 10,
    };
  });
}

function patchStaticDeps() {
  const releaseStrategies = withPatched(strategiesRepository, {
    getById: async () => ({
      id: 7,
      script_source: 'async function evaluate(){ return { signal: { type: "hold" } }; }',
      default_params_json: '{}',
    }),
  });
  const releaseIndicators = withPatched(strategyIndicatorsRepository, {
    listByUser: async () => [],
  });
  return () => {
    releaseStrategies();
    releaseIndicators();
  };
}

test('usa fallback cacheado, registra el error fechado y vuelve a healthy', async () => {
  const harness = createHarness();
  const releaseStatic = patchStaticDeps();
  const releaseMarket = withPatched(marketDataService, {
    getCandles: async () => {
      throw new Error('Market down');
    },
    getCachedCandles: () => [{
      time: Date.now() - 120000,
      closeTime: Date.now() - 60000,
      open: 100,
      high: 101,
      low: 99,
      close: 100,
      volume: 10,
      trades: 1,
    }],
  });
  const releaseBalance = withPatched(balanceCacheService, {
    getSnapshot: async () => ({
      positions: [],
      openOrders: [],
      lastUpdatedAt: Date.now(),
    }),
    getCachedSnapshot: () => null,
  });
  const releaseEngine = withPatched(strategyEngine, {
    validateStrategy: async () => ({ signal: { type: 'hold' } }),
  });

  try {
    const runtime = new BotRuntime(1, harness.currentRow, {
      tg: { notifyBotRuntimeEvent: () => {} },
    });

    const result = await runtime.evaluateLatest({ force: true });

    assert.equal(result.execution.action, 'hold');
    assert.equal(runtime.bot.runtime.state, 'healthy');
    assert.equal(runtime.bot.lastError, null);
    assert.equal(harness.runs.some((row) => row.status === 'warning' && row.action === 'fallback_cache_used'), true);
    assert.equal(harness.runs.some((row) => row.status === 'recovered' && row.action === 'runtime_recovered'), true);
    assert.equal(harness.runs.some((row) => row.status === 'success' && row.action === 'hold'), true);
    assert.equal(harness.runs.every((row) => Number.isFinite(Number(row.created_at))), true);
  } finally {
    harness.release();
    releaseStatic();
    releaseMarket();
    releaseBalance();
    releaseEngine();
  }
});

test('programa retry con backoff inicial y conserva el bot activo ante un error recuperable', async () => {
  const harness = createHarness();
  const releaseStatic = patchStaticDeps();
  const runtimeEvents = [];
  const releaseMarket = withPatched(marketDataService, {
    getCandles: async () => {
      throw new Error('Market down');
    },
    getCachedCandles: () => null,
  });
  const releaseBalance = withPatched(balanceCacheService, {
    getSnapshot: async () => {
      throw new Error('Balance no deberia consultarse');
    },
    getCachedSnapshot: () => null,
  });
  const releaseEngine = withPatched(strategyEngine, {
    validateStrategy: async () => ({ signal: { type: 'hold' } }),
  });
  const startedAt = Date.now();

  try {
    const runtime = new BotRuntime(1, harness.currentRow, {
      tg: {
        notifyBotRuntimeEvent: (event, _bot, payload) => {
          runtimeEvents.push({ event, payload });
        },
      },
    });

    const result = await runtime.evaluateLatest({ force: true });

    assert.equal(result, null);
    assert.equal(runtime.bot.status, 'active');
    assert.equal(runtime.bot.runtime.state, 'retrying');
    assert.equal(runtime.bot.runtime.consecutiveFailures, 1);
    assert.equal(runtime.bot.lastError, 'Market down');
    assert.ok(runtime.bot.runtime.nextRetryAt >= (startedAt + 14_000));
    assert.ok(runtime.bot.runtime.nextRetryAt <= (startedAt + 17_000));
    assert.equal(harness.runs.some((row) => row.status === 'error' && row.action === 'market_data_failed'), true);
    assert.equal(harness.runs.some((row) => row.status === 'warning' && row.action === 'retry_scheduled'), true);
    assert.deepEqual(runtimeEvents.map((item) => item.event), ['runtime_warning', 'runtime_retry_scheduled']);
    assert.equal(runtimeEvents[1].payload.actionTaken, 'Reintento programado');
  } finally {
    harness.release();
    releaseStatic();
    releaseMarket();
    releaseBalance();
    releaseEngine();
  }
});

test('auto pausa el bot al alcanzar el umbral de fallos consecutivos y registra el evento fechado', async () => {
  const harness = createHarness(createBotRow({
    runtime_state: 'retrying',
    consecutive_failures: 4,
    next_retry_at: null,
    runtime_context_json: JSON.stringify({
      degradedStartedAt: Date.now() - 5_000,
    }),
  }));
  const releaseStatic = patchStaticDeps();
  const runtimeEvents = [];
  const releaseMarket = withPatched(marketDataService, {
    getCandles: async () => {
      throw new Error('Market down');
    },
    getCachedCandles: () => null,
  });
  const releaseBalance = withPatched(balanceCacheService, {
    getSnapshot: async () => {
      throw new Error('Balance no deberia consultarse');
    },
    getCachedSnapshot: () => null,
  });
  const releaseEngine = withPatched(strategyEngine, {
    validateStrategy: async () => ({ signal: { type: 'hold' } }),
  });

  try {
    const runtime = new BotRuntime(1, harness.currentRow, {
      tg: {
        notifyBotRuntimeEvent: (event, _bot, payload) => {
          runtimeEvents.push({ event, payload });
        },
      },
    });

    const result = await runtime.evaluateLatest({ force: true });

    assert.equal(result, null);
    assert.equal(runtime.bot.status, 'paused');
    assert.equal(runtime.bot.runtime.state, 'paused_by_system');
    assert.equal(runtime.bot.runtime.consecutiveFailures, 5);
    assert.equal(runtime.bot.runtime.nextRetryAt, null);
    assert.equal(runtime.bot.runtime.lastRecoveryAction, 'system_paused');
    assert.equal(runtime.bot.runtime.systemPauseReason, 'Market down');
    assert.equal(harness.runs.some((row) => row.status === 'paused' && row.action === 'system_paused'), true);
    assert.equal(harness.runs.every((row) => Number.isFinite(Number(row.created_at))), true);
    assert.deepEqual(runtimeEvents.map((item) => item.event), ['runtime_paused']);
    assert.match(runtimeEvents[0].payload.actionTaken, /pausado/i);
  } finally {
    harness.release();
    releaseStatic();
    releaseMarket();
    releaseBalance();
    releaseEngine();
  }
});

test('bot evalua SQZMOM EMA55 con parametros del bot sin abrir entradas deshabilitadas', async () => {
  const params = {
    ...getSqzmomEma55Params(),
    enableLong: false,
    enableShort: false,
    useTrueRange: false,
    lengthBB: 18,
    lengthKC: 24,
    emaLen: 34,
    periodNR: 80,
    atrPeriod: 5,
    atrScale: 1.4,
  };
  const harness = createHarness(createBotRow({
    params_json: JSON.stringify(params),
  }));
  const releaseStrategies = withPatched(strategiesRepository, {
    getById: async () => ({
      id: 7,
      script_source: SQZMOM_EMA55_SOURCE,
      default_params_json: JSON.stringify(getSqzmomEma55Params()),
    }),
  });
  const releaseIndicators = withPatched(strategyIndicatorsRepository, {
    listByUser: async () => [],
  });
  const releaseMarket = withPatched(marketDataService, {
    getCandles: async () => buildClosedCandles(260),
    getCachedCandles: () => null,
  });
  const releaseBalance = withPatched(balanceCacheService, {
    getSnapshot: async () => ({
      positions: [],
      openOrders: [],
      lastUpdatedAt: Date.now(),
    }),
    getCachedSnapshot: () => null,
  });

  try {
    const runtime = new BotRuntime(1, harness.currentRow);
    runtime.applySignal = async (signal) => ({
      action: signal.type,
      details: { testedStrategy: 'sqzmom_ema55' },
    });

    const result = await runtime.evaluateLatest({ force: true });

    assert.equal(result.signal.type, 'hold');
    assert.equal(result.execution.action, 'hold');
    assert.equal(runtime.bot.runtime.state, 'healthy');
    assert.equal(harness.runs.some((row) => row.status === 'success' && row.action === 'hold'), true);
  } finally {
    harness.release();
    releaseStrategies();
    releaseIndicators();
    releaseMarket();
    releaseBalance();
  }
});

test('createBot permite estrategia agnostica y valida con asset/timeframe configurados en el bot', async () => {
  let createdPayload = null;
  let validatedContext = null;
  const releaseStrategies = withPatched(strategiesRepository, {
    getById: async () => ({
      id: 7,
      name: 'SQZMOM Agnostic',
      asset_universe_json: JSON.stringify(['*']),
      timeframe: '15m',
      script_source: SQZMOM_EMA55_SOURCE,
      default_params_json: JSON.stringify(getSqzmomEma55Params()),
    }),
  });
  const releaseAccounts = withPatched(hyperliquidAccountsService, {
    getAccount: async () => ({ id: 3, alias: 'Main', address: '0x1234' }),
  });
  const releaseIndicators = withPatched(strategyIndicatorsRepository, {
    listByUser: async () => [],
  });
  const releaseMarket = withPatched(marketDataService, {
    getCandles: async (asset, timeframe) => {
      assert.equal(asset, 'ETH');
      assert.equal(timeframe, '1h');
      return buildClosedCandles(260);
    },
  });
  const releaseEngine = withPatched(strategyEngine, {
    validateStrategy: async ({ context }) => {
      validatedContext = context;
      return { signal: { type: 'hold' }, diagnostics: { candles: 260 } };
    },
  });
  const releaseRepo = withPatched(botsRepository, {
    create: async (_userId, payload) => {
      createdPayload = payload;
      return createBotRow({
        id: 44,
        strategy_id: payload.strategyId,
        hyperliquid_account_id: payload.accountId,
        asset: payload.asset,
        timeframe: payload.timeframe,
        params_json: payload.paramsJson,
        leverage: payload.leverage,
        margin_mode: payload.marginMode,
        size: payload.size,
        status: payload.status,
      });
    },
    getById: async () => createBotRow({
      id: 44,
      strategy_id: createdPayload.strategyId,
      strategy_name: 'SQZMOM Agnostic',
      strategy_timeframe: '15m',
      strategy_default_params_json: JSON.stringify(getSqzmomEma55Params()),
      hyperliquid_account_id: createdPayload.accountId,
      account_alias: 'Main',
      account_address: '0x1234',
      asset: createdPayload.asset,
      timeframe: createdPayload.timeframe,
      params_json: createdPayload.paramsJson,
      leverage: createdPayload.leverage,
      margin_mode: createdPayload.marginMode,
      size: createdPayload.size,
      stop_loss_pct: createdPayload.stopLossPct,
      take_profit_pct: createdPayload.takeProfitPct,
      status: createdPayload.status,
      backtest_summary_json: null,
    }),
  });

  try {
    const bot = await botsService.createBot(1, {
      strategyId: 7,
      accountId: 3,
      asset: 'ETH',
      timeframe: '1h',
      sizeUsd: 150,
      leverage: 3,
      params: { emaLen: 34, enableShort: false },
    });

    assert.equal(bot.asset, 'ETH');
    assert.equal(bot.timeframe, '1h');
    assert.equal(createdPayload.asset, 'ETH');
    assert.equal(createdPayload.timeframe, '1h');
    assert.equal(validatedContext.params.emaLen, 34);
    assert.equal(validatedContext.params.enableShort, false);
  } finally {
    releaseStrategies();
    releaseAccounts();
    releaseIndicators();
    releaseMarket();
    releaseEngine();
    releaseRepo();
  }
});

function runnerError(reason) {
  return new RunnerUnavailableError(undefined, null, reason);
}

/** Bot con mercado y cuenta correctos; solo el motor de estrategias es configurable. */
function setupRunnerScenario(row, validateStrategy) {
  const harness = createHarness(row);
  const releases = [
    patchStaticDeps(),
    withPatched(marketDataService, {
      getCandles: async () => buildClosedCandles(),
      getCachedCandles: () => null,
    }),
    withPatched(balanceCacheService, {
      getSnapshot: async () => ({ positions: [], accountValue: 1000 }),
      getCachedSnapshot: () => null,
    }),
    withPatched(strategyEngine, { validateStrategy }),
  ];
  const events = [];
  const runtime = new BotRuntime(1, harness.currentRow, {
    tg: { notifyBotRuntimeEvent: (event) => events.push(event) },
  });
  return {
    harness, runtime, events,
    release: () => { harness.release(); releases.forEach((fn) => fn()); },
  };
}

test('un ejecutor caido no pausa el bot ni cuenta fallos: avisa una vez y se recupera', async () => {
  let calls = 0;
  let down = true;
  const lanes = [];
  const scenario = setupRunnerScenario(createBotRow({
    runtime_state: 'degraded',
    runtime_context_json: JSON.stringify({ degradedStartedAt: Date.now() - (2 * 60 * 60 * 1000) }),
  }), async (args) => {
    calls += 1;
    lanes.push(args.lane);
    if (down) throw runnerError('unreachable');
    return { signal: { type: 'hold' } };
  });
  try {
    for (let i = 0; i < 12; i += 1) {
      await scenario.runtime.evaluateLatest({ force: true });
    }
    assert.equal(calls, 12, 'cada evaluacion debe llegar al ejecutor, sin saltarse ninguna');
    assert.deepEqual([...new Set(lanes)], ['live']);
    assert.equal(scenario.runtime.bot.status, 'active');
    assert.equal(scenario.runtime.bot.runtime.state, 'degraded');
    assert.equal(scenario.runtime.bot.runtime.consecutiveFailures, 0);
    assert.ok(scenario.runtime.bot.runtime.nextRetryAt > Date.now());
    assert.deepEqual(scenario.events, ['runtime_warning']);
    assert.deepEqual(
      scenario.harness.runs.map((row) => row.action),
      ['runner_unavailable'],
      'una caida larga no escribe una fila por reintento',
    );
    assert.equal(scenario.harness.runs.some((row) => ['system_paused', 'open_long', 'close'].includes(row.action)), false);

    down = false;
    const result = await scenario.runtime.evaluateLatest({ force: true });
    assert.equal(result.signal.type, 'hold');
    assert.equal(scenario.runtime.bot.runtime.state, 'healthy');
    assert.equal(scenario.events.at(-1), 'runtime_recovered');
  } finally {
    scenario.release();
  }
});

test('tras una caida del ejecutor, otro fallo distinto no pausa de golpe por el tiempo degradado', async () => {
  let mode = 'down';
  const scenario = setupRunnerScenario(createBotRow(), async () => {
    if (mode === 'down') throw runnerError('unreachable');
    throw new Error('Script roto');
  });
  try {
    await scenario.runtime.evaluateLatest({ force: true });
    // Aunque quedara una marca de tiempo antigua, la caida no cuenta como degradacion previa.
    scenario.runtime.bot.runtime.context.degradedStartedAt = Date.now() - (3 * 60 * 60 * 1000);
    mode = 'broken';
    await scenario.runtime.evaluateLatest({ force: true });
    assert.equal(scenario.runtime.bot.status, 'active');
    assert.equal(scenario.runtime.bot.runtime.consecutiveFailures, 1);
  } finally {
    scenario.release();
  }
});

test('cinco fallos de market_data siguen pausando el bot', async () => {
  const harness = createHarness();
  const releaseStatic = patchStaticDeps();
  const releaseMarket = withPatched(marketDataService, {
    getCandles: async () => { throw new Error('Market down'); },
    getCachedCandles: () => null,
  });
  try {
    const runtime = new BotRuntime(1, harness.currentRow, { tg: { notifyBotRuntimeEvent: () => {} } });
    for (let i = 0; i < 5; i += 1) await runtime.evaluateLatest({ force: true });
    assert.equal(runtime.bot.status, 'paused');
    assert.equal(runtime.bot.runtime.consecutiveFailures, 5);
  } finally {
    harness.release();
    releaseStatic();
    releaseMarket();
  }
});

test('un script matado por memoria (killed) cuenta y pausa a los 5 fallos', async () => {
  const scenario = setupRunnerScenario(createBotRow(), async () => { throw runnerError('killed'); });
  try {
    for (let i = 0; i < 4; i += 1) {
      await scenario.runtime.evaluateLatest({ force: true });
      assert.equal(scenario.runtime.bot.status, 'active');
    }
    assert.equal(scenario.runtime.bot.runtime.consecutiveFailures, 4);
    await scenario.runtime.evaluateLatest({ force: true });
    assert.equal(scenario.runtime.bot.status, 'paused');
    assert.equal(scenario.runtime.bot.runtime.consecutiveFailures, 5);
  } finally {
    scenario.release();
  }
});

test('caidas del ejecutor entre fallos killed no suman ni reinician la cuenta', async () => {
  // Un killed se reintenta una vez en línea, así que cada uno consume dos llamadas.
  const script = [
    'killed', 'killed', 'killed', 'killed', 'unreachable', 'unreachable',
    'killed', 'killed', 'unreachable', 'killed', 'killed', 'killed', 'killed',
  ];
  let index = 0;
  const scenario = setupRunnerScenario(createBotRow(), async () => { throw runnerError(script[index++]); });
  try {
    for (let i = 0; i < 7; i += 1) {
      await scenario.runtime.evaluateLatest({ force: true });
      assert.equal(scenario.runtime.bot.status, 'active', `evaluacion ${i + 1}`);
    }
    assert.equal(scenario.runtime.bot.runtime.consecutiveFailures, 4);
    await scenario.runtime.evaluateLatest({ force: true });
    assert.equal(scenario.runtime.bot.status, 'paused');
    assert.equal(scenario.runtime.bot.runtime.consecutiveFailures, 5);
  } finally {
    scenario.release();
  }
});

const events = (scenario, name) => scenario.events.filter((event) => event === name).length;
const runsOf = (scenario, action) => scenario.harness.runs.filter((row) => row.action === action).length;

test('una segunda caida tras recuperarse vuelve a avisar y el backoff empieza de nuevo', async () => {
  let down = true;
  const scenario = setupRunnerScenario(createBotRow(), async () => {
    if (down) throw runnerError('unreachable');
    return { signal: { type: 'hold' } };
  });
  try {
    for (let i = 0; i < 3; i += 1) await scenario.runtime.evaluateLatest({ force: true });
    down = false;
    await scenario.runtime.evaluateLatest({ force: true });
    down = true;
    const before = Date.now();
    await scenario.runtime.evaluateLatest({ force: true });
    assert.equal(events(scenario, 'runtime_warning'), 2);
    assert.equal(runsOf(scenario, 'runner_unavailable'), 2);
    assert.ok(scenario.runtime.bot.runtime.nextRetryAt <= before + 17_000, 'primer paso del backoff');

    // Tambien tras una activacion manual
    await scenario.runtime.activate();
    await scenario.runtime.evaluateLatest({ force: true });
    assert.equal(events(scenario, 'runtime_warning'), 3);
    assert.equal(runsOf(scenario, 'runner_unavailable'), 3);
  } finally {
    scenario.release();
  }
});

test('caida del ejecutor con respaldo de cuenta: un solo aviso y sin filas por reintento', async () => {
  const scenario = setupRunnerScenario(createBotRow(), async () => { throw runnerError('unreachable'); });
  const release = [
    withPatched(balanceCacheService, {
      getSnapshot: async () => { throw new Error('Balance down'); },
      getCachedSnapshot: () => ({ positions: [], accountValue: 1000 }),
    }),
  ];
  try {
    for (let i = 0; i < 4; i += 1) await scenario.runtime.evaluateLatest({ force: true });
    assert.equal(events(scenario, 'runtime_warning'), 1);
    assert.equal(events(scenario, 'runtime_fallback_applied'), 1);
    assert.equal(scenario.harness.runs.length, 2, 'un respaldo y un aviso, nada por reintento');
    assert.equal(scenario.runtime.bot.runtime.context.runnerOutage.attempts, 4);
  } finally {
    release.forEach((fn) => fn());
    scenario.release();
  }
});

/** Ejecucion que falla de verdad al abrir la posicion. */
function patchFailingTrading(calls = []) {
  return withPatched(tradingFactory, {
    getTradingService: async () => ({
      openPosition: async () => { calls.push('open'); throw new Error('Exchange rechaza'); },
      closePosition: async () => { calls.push('close'); throw new Error('Exchange rechaza'); },
      setSLTP: async () => ({}),
    }),
  });
}

test('el tiempo de caida del ejecutor no cuenta como degradado ante un fallo de ejecucion', async () => {
  let offset = 0;
  const realNow = Date.now.bind(Date);
  const releaseClock = withPatched(Date, { now: () => realNow() + offset });
  let down = true;
  const scenario = setupRunnerScenario(createBotRow(), async () => {
    if (down) throw runnerError('unreachable');
    return { signal: { type: 'long' } };
  });
  const releaseBalance = withPatched(balanceCacheService, {
    getSnapshot: async () => { throw new Error('Balance down'); },
    getCachedSnapshot: () => ({ positions: [], accountValue: 1000 }),
  });
  const releaseTrading = patchFailingTrading();
  try {
    await scenario.runtime.evaluateLatest({ force: true });
    offset += 2 * 60 * 60 * 1000;
    await scenario.runtime.evaluateLatest({ force: true });
    down = false;
    await scenario.runtime.evaluateLatest({ force: true });
    assert.equal(scenario.runtime.bot.status, 'active');
    assert.equal(scenario.runtime.bot.runtime.consecutiveFailures, 1);
    // Con un respaldo de por medio tampoco
    await scenario.runtime.evaluateLatest({ force: true });
    assert.equal(scenario.runtime.bot.status, 'active');
    assert.equal(scenario.runtime.bot.runtime.consecutiveFailures, 2);
  } finally {
    releaseTrading();
    releaseBalance();
    scenario.release();
    releaseClock();
  }
});

test('una degradacion continua de ejecucion sigue pausando tras maxDegradedMs', async () => {
  const scenario = setupRunnerScenario(createBotRow({
    runtime_state: 'degraded',
    consecutive_failures: 1,
    runtime_context_json: JSON.stringify({ degradedStartedAt: Date.now() - config.bots.maxDegradedMs - 1_000 }),
  }), async () => ({ signal: { type: 'long' } }));
  const releaseTrading = patchFailingTrading();
  try {
    await scenario.runtime.evaluateLatest({ force: true });
    assert.equal(scenario.runtime.bot.status, 'paused');
  } finally {
    releaseTrading();
    scenario.release();
  }
});

for (const action of ['pause', 'stop']) {
  for (const outcome of ['rejects', 'resolves']) {
    test(`${action}() durante la llamada al ejecutor (${outcome}) no se revierte ni opera`, async () => {
      const calls = [];
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      const scenario = setupRunnerScenario(createBotRow(), async () => {
        await gate;
        if (outcome === 'rejects') throw runnerError('unreachable');
        return { signal: { type: 'long' } };
      });
      const releaseTrading = patchFailingTrading(calls);
      try {
        const pending = scenario.runtime.evaluateLatest({ force: true });
        while (!scenario.runtime.isEvaluating) await new Promise((resolve) => setImmediate(resolve));
        await new Promise((resolve) => setTimeout(resolve, 20));
        await scenario.runtime[action]();
        release();
        await pending;
        const expected = action === 'pause' ? 'paused' : 'stopped';
        assert.equal(scenario.harness.currentRow.status, expected);
        assert.equal(scenario.runtime.bot.status, expected);
        assert.deepEqual(calls, []);
      } finally {
        releaseTrading();
        scenario.release();
      }
    });
  }
}

const SHORT_POSITION = { asset: 'BTC', side: 'short', size: 1 };

function patchTrading(handlers) {
  return withPatched(tradingFactory, {
    getTradingService: async () => ({
      openPosition: async () => ({}),
      closePosition: async () => ({ action: 'close', closedSide: 'short', closedSize: 1 }),
      setSLTP: async () => ({}),
      ...handlers,
    }),
  });
}

for (const action of ['pause', 'stop']) {
  test(`${action}() durante la orden: un fallo de proteccion no se pierde`, async () => {
    const calls = [];
    const scenario = setupRunnerScenario(createBotRow({ stop_loss_pct: 2 }), async () => ({ signal: { type: 'long' } }));
    const releaseTrading = patchTrading({
      openPosition: async () => { calls.push('open'); await scenario.runtime[action](); return {}; },
      setSLTP: async () => { calls.push('sltp'); throw new Error('SLTP rechazado'); },
    });
    try {
      await scenario.runtime.evaluateLatest({ force: true });
      const expected = action === 'pause' ? 'paused' : 'stopped';
      assert.equal(scenario.harness.currentRow.status, expected);
      assert.deepEqual(calls.slice(0, 2), ['open', 'sltp']);
      assert.equal(scenario.harness.runs.some((row) => row.status === 'error' && row.action === 'execution_failed'), true);
      assert.equal(scenario.harness.currentRow.last_error, 'SLTP rechazado');
      assert.equal(events(scenario, 'runtime_warning'), 1);
      assert.equal(scenario.harness.currentRow.next_retry_at, null);
    } finally {
      releaseTrading();
      scenario.release();
    }
  });

  test(`${action}() durante la orden: un fallo al abrir tras invertir queda registrado`, async () => {
    const scenario = setupRunnerScenario(createBotRow(), async () => ({ signal: { type: 'long' } }));
    const releaseBalance = withPatched(balanceCacheService, {
      getSnapshot: async () => ({ positions: [SHORT_POSITION], accountValue: 1000 }),
    });
    const releaseTrading = patchTrading({
      openPosition: async () => { await scenario.runtime[action](); throw new Error('Open rechazado'); },
    });
    try {
      await scenario.runtime.evaluateLatest({ force: true });
      assert.equal(scenario.harness.runs.some((row) => row.status === 'error' && row.action === 'execution_failed'), true);
      assert.equal(scenario.harness.currentRow.last_error, 'Open rechazado');
      assert.equal(events(scenario, 'runtime_warning'), 1);
    } finally {
      releaseTrading();
      releaseBalance();
      scenario.release();
    }
  });

  test(`${action}() durante el cierre de una inversion: no abre la posicion contraria`, async () => {
    const calls = [];
    const scenario = setupRunnerScenario(createBotRow(), async () => ({ signal: { type: 'long' } }));
    const releaseBalance = withPatched(balanceCacheService, {
      getSnapshot: async () => ({ positions: [SHORT_POSITION], accountValue: 1000 }),
    });
    const releaseTrading = patchTrading({
      closePosition: async () => {
        calls.push('close');
        await scenario.runtime[action]();
        return { action: 'close', closedSide: 'short', closedSize: 1 };
      },
      openPosition: async () => { calls.push('open'); return {}; },
    });
    try {
      await scenario.runtime.evaluateLatest({ force: true });
      assert.deepEqual(calls, ['close']);
      assert.equal(scenario.harness.currentRow.status, action === 'pause' ? 'paused' : 'stopped');
      const row = scenario.harness.runs.find((run) => run.action === 'close');
      assert.ok(row, 'el cierre queda registrado');
      assert.equal(JSON.parse(row.details_json).closedTrade.side, 'short');
    } finally {
      releaseTrading();
      releaseBalance();
      scenario.release();
    }
  });
}

test('un error del script entre dos caidas cierra la primera: la segunda avisa y empieza el backoff', async () => {
  const script = ['unreachable', 'script', 'script', 'unreachable'];
  let index = 0;
  const scenario = setupRunnerScenario(createBotRow(), async () => {
    const step = script[index++];
    if (step === 'unreachable') throw runnerError('unreachable');
    throw new Error('Script roto');
  });
  try {
    // El error del script se reintenta una vez en línea: gasta dos llamadas.
    for (let i = 0; i < 2; i += 1) await scenario.runtime.evaluateLatest({ force: true });
    assert.equal(runsOf(scenario, 'runner_unavailable'), 1);
    assert.equal(scenario.runtime.bot.runtime.context.runnerOutage, undefined);
    const before = Date.now();
    await scenario.runtime.evaluateLatest({ force: true });
    assert.equal(runsOf(scenario, 'runner_unavailable'), 2);
    assert.equal(scenario.runtime.bot.runtime.context.runnerOutage.attempts, 1);
    assert.ok(scenario.runtime.bot.runtime.nextRetryAt <= before + 17_000);
  } finally {
    scenario.release();
  }
});

// --- Posiciones sin SL/TP -------------------------------------------------

/**
 * Exchange de mentira con posicion y ordenes trigger. `failSetSLTP` decide si
 * falla cada llamada; `partial` deja puesto el stop antes de fallar.
 */
function setupProtectionScenario(rowOverrides = {}) {
  const ex = {
    position: null, orders: [], calls: [], signal: 'long',
    failSetSLTP: true, partial: false, snapshotDown: false, ordersDown: false, openError: null, openFillsOnError: false,
    closeResult: null, snapshotHook: null, sltpHook: null,
  };
  const payloads = [];
  const candles = buildClosedCandles();
  const scenario = setupRunnerScenario(
    createBotRow({ stop_loss_pct: 2, take_profit_pct: 4, ...rowOverrides }),
    async () => ({ signal: { type: ex.signal } }),
  );
  scenario.runtime.tg = {
    notifyBotRuntimeEvent: (event, _bot, payload) => { scenario.events.push(event); payloads.push({ event, ...payload }); },
  };
  const place = (kind, triggerPx, size) => ex.orders.push({
    kind, triggerPx, size, coversPosition: false, timestamp: Date.now(),
  });
  const releases = [
    withPatched(marketDataService, { getCandles: async () => candles }),
    withPatched(balanceCacheService, {
      getSnapshot: async () => {
        await ex.snapshotHook?.();
        if (ex.snapshotDown) throw new Error('Balance down');
        return { positions: ex.position ? [ex.position] : [], accountValue: 1000, openOrders: [] };
      },
      getCachedSnapshot: () => ex.cached || null,
    }),
    withPatched(tradingFactory, {
      getTradingService: async () => ({
        openPosition: async ({ side, size }) => {
          ex.calls.push('open');
          if (!ex.openError || ex.openFillsOnError) {
            ex.position = { asset: 'BTC', side, size: side === 'long' ? size : -size };
          }
          if (ex.openError) throw new Error(ex.openError);
          return {};
        },
        closePosition: async () => {
          ex.calls.push('close');
          const closed = ex.position;
          if (!closed) throw new Error('No existe posicion abierta en BTC');
          if (!ex.closeResult?.partial) ex.position = null;
          return { action: 'close', closedSide: closed.side, closedSize: 1, pnl: 12.5, ...ex.closeResult };
        },
        setSLTP: async (args) => {
          ex.calls.push('sltp');
          ex.lastSLTP = args;
          await ex.sltpHook?.();
          if (ex.failSetSLTP) {
            if (ex.partial && args.slPrice) place('sl', args.slPrice, args.size);
            throw new Error('SLTP rechazado');
          }
          if (args.slPrice) place('sl', args.slPrice, args.size);
          if (args.tpPrice) place('tp', args.tpPrice, args.size);
          return {};
        },
        getProtectionOrders: async () => {
          if (ex.ordersDown) throw new Error('Orders down');
          return ex.orders.map((order) => ({ ...order }));
        },
      }),
    }),
  ];
  const marker = () => JSON.parse(scenario.harness.currentRow.runtime_context_json).pendingProtection;
  return {
    ...scenario, ex, payloads, marker,
    evaluate: () => scenario.runtime.evaluateLatest({ force: true }),
    count: (name) => ex.calls.filter((call) => call === name).length,
    release: () => { releases.forEach((fn) => fn()); scenario.release(); },
  };
}

/** Registra un test que arranca con la entrada llena y el SL/TP rechazado (tambien en la recuperacion). */
function unprotectedTest(name, options, body) {
  test(name, async () => {
    const s = setupProtectionScenario(options.row);
    Object.assign(s.ex, options.exchange);
    try {
      await s.evaluate();
      assert.equal(s.count('open'), 1);
      assert.equal(s.marker()?.side, 'long', 'la posicion sin proteccion queda marcada');
      await body(s);
    } finally {
      s.release();
    }
  });
}

unprotectedTest('sin SL/TP: un hold no recupera el bot y avisa una sola vez', {}, async (s) => {
  const reference = s.marker().referencePrice;
  assert.ok(reference > 0);
  assert.ok(s.marker().since <= Date.now());
  const warnings = s.payloads.filter((item) => item.event === 'runtime_warning');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0].message, /abierta sin SL\/TP/);
  for (const signal of ['hold', 'long', 'hold']) {
    s.ex.signal = signal;
    const before = s.count('sltp');
    await s.evaluate();
    assert.equal(s.count('sltp'), before + 1, 'cada evaluacion reintenta');
    assert.match(s.runtime.bot.lastError, /sin SL\/TP/);
    assert.equal(s.runtime.bot.runtime.state, 'degraded');
    assert.ok(s.runtime.bot.runtime.nextRetryAt > Date.now());
  }
  assert.equal(s.count('open'), 1);
  assert.equal(events(s, 'runtime_recovered'), 0);
  assert.equal(events(s, 'runtime_warning'), 1);
  assert.equal(events(s, 'runtime_retry_scheduled'), 1);
  assert.equal(s.harness.runs.some((row) => row.action === 'runtime_recovered'), false);

  s.ex.failSetSLTP = false;
  // El tamano sale del exchange y los precios de la referencia guardada.
  s.ex.position.size = 0.4;
  await s.evaluate();
  assert.equal(s.ex.lastSLTP.size, 0.4);
  assert.equal(s.ex.lastSLTP.slPrice, reference * 0.98);
  assert.equal(s.ex.lastSLTP.tpPrice, reference * 1.04);
  await s.evaluate();
  assert.equal(events(s, 'runtime_recovered'), 1);
  assert.equal(runsOf(s, 'protection_confirmed'), 1);
  assert.equal(s.marker(), undefined);
  assert.equal(s.runtime.bot.lastError, null);
  assert.equal(s.runtime.bot.runtime.state, 'healthy');
});

unprotectedTest('sin SL/TP: en la misma vela se reintenta sin volver a ejecutar la estrategia', {}, async (s) => {
  s.harness.currentRow.next_retry_at = null;
  s.runtime.bot.runtime.nextRetryAt = null;
  s.ex.signal = 'close';
  await s.runtime.evaluateLatest();
  assert.equal(s.count('sltp'), 3);
  assert.equal(s.count('close'), 0);
  assert.ok(s.marker());
  assert.ok(s.runtime.bot.runtime.nextRetryAt > Date.now() + 25_000, 'el backoff crece');
  s.harness.currentRow.next_retry_at = null;
  s.runtime.bot.runtime.nextRetryAt = null;
  s.ex.failSetSLTP = false;
  await s.runtime.evaluateLatest();
  assert.equal(s.marker(), undefined);
  assert.equal(events(s, 'runtime_recovered'), 1);
  assert.equal(s.runtime.bot.lastError, null);
});

unprotectedTest('si el usuario cierra la posicion a mano, no se vuelve a entrar en la misma vela', {}, async (s) => {
  s.ex.position = null;
  s.harness.currentRow.next_retry_at = null;
  s.runtime.bot.runtime.nextRetryAt = null;
  await s.runtime.evaluateLatest();
  assert.equal(s.count('open'), 1);
  assert.equal(s.marker(), undefined);
  assert.equal(s.runtime.bot.lastError, null);
  assert.equal(s.runtime.bot.runtime.state, 'healthy');
});

for (const action of ['pause', 'stop']) {
  unprotectedTest(`sin SL/TP: ${action}() y activate() conservan la marca y reintentan sin otra entrada`, {}, async (s) => {
    const placed = s.count('sltp');
    await s.runtime[action]();
    assert.ok(s.marker());
    assert.match(s.harness.currentRow.last_error, /sin SL\/TP/);
    await s.evaluate();
    assert.equal(s.count('sltp'), placed, 'parado no envia ordenes');
    await s.runtime.activate();
    s.runtime.stopLoop();
    assert.ok(s.marker());
    s.ex.failSetSLTP = false;
    await s.evaluate();
    assert.equal(s.count('sltp'), placed + 1);
    assert.equal(s.count('open'), 1);
    assert.equal(s.marker(), undefined);
    assert.equal(events(s, 'runtime_recovered'), 1);
  });

  unprotectedTest(`sin SL/TP: ${action}() en pleno reintento no envia la orden y conserva la marca`, {}, async (s) => {
    const placed = s.count('sltp');
    s.ex.snapshotHook = async () => { s.ex.snapshotHook = null; await s.runtime[action](); };
    await s.evaluate();
    assert.equal(s.count('sltp'), placed);
    assert.ok(s.marker());
    assert.equal(s.harness.currentRow.status, action === 'pause' ? 'paused' : 'stopped');
  });

  test(`${action}() durante la entrada: la marca se guarda y la recuperacion no envia ordenes`, async () => {
    const s = setupProtectionScenario();
    s.ex.sltpHook = async () => { s.ex.sltpHook = null; await s.runtime[action](); };
    try {
      await s.evaluate();
      assert.equal(s.count('sltp'), 1);
      assert.equal(s.marker()?.side, 'long');
      assert.equal(s.harness.currentRow.status, action === 'pause' ? 'paused' : 'stopped');
      assert.match(s.harness.currentRow.last_error, /sin SL\/TP/);
    } finally {
      s.release();
    }
  });
}

unprotectedTest('la marca sobrevive a un reinicio del proceso', {}, async (s) => {
  const restarted = new BotRuntime(1, s.harness.currentRow, { tg: null });
  s.ex.failSetSLTP = false;
  await restarted.evaluateLatest({ force: true });
  assert.equal(s.marker(), undefined);
  assert.equal(s.ex.orders.length, 2);
  assert.equal(s.count('open'), 1);
});

unprotectedTest('si el stop ya estaba puesto, solo se coloca el take-profit', { exchange: { partial: true } }, async (s) => {
  assert.equal(s.ex.orders.length, 1, 'la recuperacion inmediata tampoco duplica el stop');
  s.ex.failSetSLTP = false;
  await s.evaluate();
  assert.equal(s.ex.lastSLTP.slPrice, undefined);
  assert.ok(s.ex.lastSLTP.tpPrice > 0);
  assert.deepEqual(s.ex.orders.map((order) => order.kind), ['sl', 'tp']);
  assert.equal(s.marker(), undefined);
});

unprotectedTest('con SL y TP ya puestos se confirma sin enviar nada', {}, async (s) => {
  const placed = s.count('sltp');
  s.ex.orders = ['sl', 'tp'].map((kind) => ({
    kind, triggerPx: 50, size: 0, coversPosition: true, timestamp: Date.now(),
  }));
  await s.evaluate();
  assert.equal(s.count('sltp'), placed);
  assert.equal(s.marker(), undefined);
  assert.equal(events(s, 'runtime_recovered'), 1);
});

unprotectedTest('un stop de otra posicion o que no cubre todo el tamano no basta', {}, async (s) => {
  s.ex.failSetSLTP = false;
  s.ex.position.size = 1;
  s.ex.orders = [
    { kind: 'sl', triggerPx: 50, size: 1, coversPosition: false, timestamp: Date.now() - 3_600_000 },
    { kind: 'sl', triggerPx: 51, size: 0.75, coversPosition: false, timestamp: Date.now() },
    { kind: 'tp', triggerPx: 500, size: 1, coversPosition: false, timestamp: Date.now() },
  ];
  await s.evaluate();
  assert.equal(s.ex.lastSLTP.size, 0.25);
  assert.ok(s.ex.lastSLTP.slPrice > 0);
  assert.equal(s.ex.lastSLTP.tpPrice, undefined);
  assert.equal(s.marker(), undefined);
});

unprotectedTest('si no se pueden leer las ordenes no se coloca nada', {}, async (s) => {
  const placed = s.count('sltp');
  s.ex.failSetSLTP = false;
  s.ex.ordersDown = true;
  s.ex.signal = 'hold';
  await s.evaluate();
  assert.equal(s.count('sltp'), placed);
  assert.ok(s.marker());
  assert.match(s.runtime.bot.lastError, /sin SL\/TP/);
  assert.equal(events(s, 'runtime_recovered'), 0);
});

for (const [label, position] of [['cerrada', null], ['del otro lado', { asset: 'BTC', side: 'short', size: -1 }]]) {
  unprotectedTest(`posicion ${label}: se borra la marca sin colocar nada`, {}, async (s) => {
    const placed = s.count('sltp');
    s.ex.position = position;
    s.ex.signal = 'hold';
    await s.evaluate();
    assert.equal(s.count('sltp'), placed);
    assert.equal(s.marker(), undefined);
    assert.equal(s.runtime.bot.runtime.state, 'healthy');
  });
}

unprotectedTest('si falla la lectura de la cuenta la marca sigue y no hay segunda entrada', {}, async (s) => {
  const placed = s.count('sltp');
  s.ex.snapshotDown = true;
  await s.evaluate();
  assert.ok(s.marker());
  // Un snapshot viejo en cache, sin la posicion, tampoco debe provocar otra entrada.
  s.ex.cached = { positions: [], accountValue: 1000 };
  await s.evaluate();
  assert.ok(s.marker());
  assert.equal(s.count('open'), 1);
  assert.equal(s.count('sltp'), placed);
  assert.match(s.runtime.bot.lastError, /sin SL\/TP/);
  assert.equal(events(s, 'runtime_recovered'), 0);
});

unprotectedTest('una senal close cierra la posicion sin proteccion y borra la marca', {}, async (s) => {
  s.ex.signal = 'close';
  await s.evaluate();
  assert.equal(s.count('close'), 1);
  assert.equal(s.ex.position, null);
  assert.equal(s.marker(), undefined);
  assert.equal(s.runtime.bot.lastError, null);
});

unprotectedTest('un cierre parcial mantiene la marca', {}, async (s) => {
  s.ex.signal = 'close';
  s.ex.closeResult = { partial: true };
  await s.evaluate();
  assert.equal(s.count('close'), 1);
  assert.ok(s.marker());
  assert.equal(events(s, 'runtime_recovered'), 0);
});

unprotectedTest('una senal contraria invierte y la nueva posicion queda protegida', {}, async (s) => {
  s.ex.signal = 'short';
  s.ex.sltpHook = async () => { if (s.ex.position?.side === 'short') s.ex.failSetSLTP = false; };
  await s.evaluate();
  assert.equal(s.count('close'), 1);
  assert.equal(s.count('open'), 2);
  assert.equal(s.marker(), undefined);
  assert.equal(s.runtime.bot.runtime.state, 'healthy');
});

unprotectedTest('la pausa automatica avisa de que la posicion sigue abierta sin SL/TP', {}, async (s) => {
  const context = JSON.parse(s.harness.currentRow.runtime_context_json);
  context.degradedStartedAt = Date.now() - config.bots.maxDegradedMs - 1_000;
  s.harness.currentRow.runtime_context_json = JSON.stringify(context);
  s.ex.signal = 'hold';
  await s.evaluate();
  assert.equal(s.harness.currentRow.status, 'paused');
  assert.match(s.harness.currentRow.system_pause_reason, /sigue abierta sin SL\/TP/);
  const paused = s.payloads.filter((item) => item.event === 'runtime_paused');
  assert.equal(paused.length, 1);
  assert.match(paused[0].message, /sigue abierta sin SL\/TP/);
  assert.ok(s.marker());
});

unprotectedTest('la pausa por otros fallos tambien avisa de la posicion sin SL/TP', {}, async (s) => {
  const releaseMarket = withPatched(marketDataService, { getCandles: async () => { throw new Error('Market down'); } });
  try {
    for (let i = 0; i < 4; i += 1) await s.evaluate();
  } finally {
    releaseMarket();
  }
  assert.equal(s.harness.currentRow.status, 'paused');
  assert.match(s.harness.currentRow.system_pause_reason, /Market down.*sigue abierta sin SL\/TP/);
  assert.ok(s.marker());
});

unprotectedTest('con el ejecutor caido se sigue reintentando la proteccion', {}, async (s) => {
  const releaseEngine = withPatched(strategyEngine, { validateStrategy: async () => { throw runnerError('unreachable'); } });
  try {
    const placed = s.count('sltp');
    await s.evaluate();
    assert.equal(s.count('sltp'), placed + 1);
    assert.ok(s.marker());
    s.ex.failSetSLTP = false;
    await s.evaluate();
    assert.equal(s.marker(), undefined);
    assert.equal(s.runtime.bot.runtime.state, 'degraded', 'la caida del ejecutor sigue');
  } finally {
    releaseEngine();
  }
});

unprotectedTest('si el bot cambia de activo, la marca no se aplica al activo nuevo', {}, async (s) => {
  s.harness.currentRow.asset = 'ETH';
  s.ex.position = { asset: 'ETH', side: 'long', size: 3 };
  s.ex.signal = 'hold';
  const placed = s.count('sltp');
  await s.evaluate();
  assert.equal(s.count('sltp'), placed);
  assert.equal(s.marker(), undefined);
  assert.match(s.payloads.filter((item) => item.event === 'runtime_warning').at(-1).message, /BTC.*sin SL\/TP/);
});

test('entrada dada por fallida pero llena: se marca y se sigue reintentando', async () => {
  const s = setupProtectionScenario();
  Object.assign(s.ex, { openError: 'timeout', openFillsOnError: true });
  try {
    await s.evaluate();
    assert.equal(s.marker()?.side, 'long');
    await s.evaluate();
    assert.equal(events(s, 'runtime_recovered'), 0);
    assert.equal(s.count('open'), 1);
    s.ex.failSetSLTP = false;
    await s.evaluate();
    assert.equal(s.marker(), undefined);
    assert.equal(events(s, 'runtime_recovered'), 1);
  } finally {
    s.release();
  }
});

test('entrada dudosa sin poder leer la cuenta: la siguiente lectura decide', async () => {
  for (const filled of [true, false]) {
    const s = setupProtectionScenario();
    Object.assign(s.ex, { openError: 'timeout', openFillsOnError: filled });
    let reads = 0;
    s.ex.snapshotHook = async () => { reads += 1; s.ex.snapshotDown = reads > 1; };
    try {
      await s.evaluate();
      assert.equal(s.marker()?.side, 'long');
      s.ex.snapshotHook = null;
      s.ex.snapshotDown = false;
      s.ex.signal = 'hold';
      await s.evaluate();
      assert.equal(Boolean(s.marker()), filled);
      const open = s.payloads.filter((item) => /está abierta sin SL\/TP/.test(item.message || '') && item.event === 'runtime_warning');
      assert.equal(open.length, filled ? 1 : 0);
    } finally {
      s.release();
    }
  }
});

test('un bot sin SL/TP configurado nunca lleva marca', async () => {
  const s = setupProtectionScenario({ stop_loss_pct: null, take_profit_pct: null });
  Object.assign(s.ex, { openError: 'timeout', openFillsOnError: true });
  try {
    await s.evaluate();
    assert.equal(s.marker(), undefined);
    assert.equal(s.count('sltp'), 0);
    assert.equal(s.runtime.bot.runtime.state, 'healthy');
  } finally {
    s.release();
  }
});

test('activate() o stop() durante el registro de un fallo con el bot pausado no se revierte', async () => {
  for (const [action, expected] of [['activate', 'active'], ['stop', 'stopped']]) {
    const s = setupProtectionScenario();
    const original = botsRepository.getById;
    let paused = false;
    s.ex.sltpHook = async () => { s.ex.sltpHook = null; await s.runtime.pause(); paused = true; };
    // La evaluacion lee 'paused'; justo despues, antes de que escriba, el usuario cambia el estado.
    const releaseRepo = withPatched(botsRepository, {
      getById: async (...args) => {
        const row = await original(...args);
        if (paused && row.status === 'paused') setImmediate(() => { s.harness.currentRow.status = expected; });
        return row;
      },
      updateLastError: async (_user, _bot, lastError) => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        s.harness.currentRow.last_error = lastError;
        return s.harness.currentRow;
      },
      updateRuntime: async (_user, _bot, payload) => {
        if (paused) await new Promise((resolve) => setTimeout(resolve, 5));
        s.harness.currentRow.status = payload.status;
        s.harness.currentRow.runtime_context_json = payload.runtimeContextJson;
        s.harness.currentRow.last_error = payload.lastError;
        return s.harness.currentRow;
      },
    });
    try {
      await s.evaluate();
      assert.equal(s.harness.currentRow.status, expected, action);
      assert.equal(s.runtime.bot.status, expected);
    } finally {
      releaseRepo();
      s.release();
    }
  }
});

for (const paused of [false, true]) {
  test(`reverse que cierra y no logra abrir: el error guarda la operacion cerrada (${paused ? 'pausado' : 'activo'})`, async () => {
    const s = setupProtectionScenario();
    s.ex.position = { asset: 'BTC', side: 'short', size: -1 };
    s.ex.openError = 'Open rechazado';
    if (paused) {
      let reads = 0;
      s.ex.snapshotHook = async () => { reads += 1; if (reads === 2) await s.runtime.pause(); };
    }
    try {
      await s.evaluate();
      const row = s.harness.runs.find((run) => run.status === 'error');
      const { closedTrade } = JSON.parse(row.details_json);
      assert.equal(closedTrade.side, 'short');
      assert.equal(closedTrade.pnl, 12.5);
      assert.equal(s.marker(), undefined);
    } finally {
      s.release();
    }
  });
}

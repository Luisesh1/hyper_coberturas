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

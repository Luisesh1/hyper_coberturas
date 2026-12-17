const test = require('node:test');
const assert = require('node:assert/strict');

const { BotRuntime } = require('../src/services/bot.service');
const botsService = require('../src/services/bots.service');
const botsRepository = require('../src/repositories/bots.repository');
const strategiesRepository = require('../src/repositories/strategies.repository');
const versionsRepository = require('../src/repositories/strategy-versions.repository');
const versionsService = require('../src/services/lab/strategy-versions.service');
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
const { evaluate, startRunnerProcess } = require('./helpers/strategy-runner');

require('./helpers/free-wallets').useFreeWallets();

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
    strategy_version_id: 5,
    managed_position_json: null,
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
      // Igual que el SQL: la marca de proteccion solo la cambia updatePendingProtection.
      const { pendingProtection } = JSON.parse(currentRow.runtime_context_json);
      const { pendingProtection: _ignored, ...context } = JSON.parse(payload.runtimeContextJson);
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
        runtime_context_json: JSON.stringify(pendingProtection ? { ...context, pendingProtection } : context),
        updated_at: payload.updatedAt,
      });
      return currentRow;
    },
    updatePendingProtection: async (_userId, _botId, marker, now, operatedCandle = null) => {
      const { pendingProtection: _old, ...context } = JSON.parse(currentRow.runtime_context_json);
      currentRow = createBotRow({
        ...currentRow,
        runtime_context_json: JSON.stringify(marker ? { ...context, pendingProtection: marker } : context),
        last_candle_at: operatedCandle ? Math.max(currentRow.last_candle_at || 0, operatedCandle) : currentRow.last_candle_at,
        updated_at: now,
      });
      return currentRow;
    },
    updateManagedPosition: async (_userId, _botId, record, now, { onlyIfActive = false } = {}) => {
      if (onlyIfActive && currentRow.status !== 'active') return null;
      currentRow = createBotRow({ ...currentRow, managed_position_json: record, updated_at: now });
      return currentRow;
    },
    updateLastError: async (_userId, _botId, lastError, now, { onlyIfInactive = false } = {}) => {
      if (onlyIfInactive && currentRow.status === 'active') return null;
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
  return withPatched(versionsRepository, {
    getById: async () => ({
      id: 5,
      strategyId: 7,
      scriptSource: 'async function evaluate(){ return { signal: { type: "hold" } }; }',
      params: {},
      indicators: [],
    }),
  });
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
  const releaseVersions = withPatched(versionsRepository, {
    getById: async () => ({ id: 5, strategyId: 7, scriptSource: SQZMOM_EMA55_SOURCE, params, indicators: [] }),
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
    releaseVersions();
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
  const releaseVersions = withPatched(versionsService, {
    saveVersion: async (_userId, strategyId, { paramOverrides }) => {
      assert.deepEqual([strategyId, paramOverrides], [7, { emaLen: 34, enableShort: false }]);
      return { id: 12 };
    },
  });
  const releaseRepo = withPatched(botsRepository, {
    listDraftStates: async () => ({ states: [], library: {} }),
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
    assert.equal(createdPayload.strategyVersionId, 12);
    assert.equal(createdPayload.timeframe, '1h');
    assert.equal(validatedContext.params.emaLen, 34);
    assert.equal(validatedContext.params.enableShort, false);
  } finally {
    releaseStrategies();
    releaseAccounts();
    releaseIndicators();
    releaseMarket();
    releaseEngine();
    releaseVersions();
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
    scenario.runtime.stopLoop(); // su bucle seguiría evaluando durante otros tests
    await scenario.runtime.evaluateLatest({ force: true });
    assert.equal(events(scenario, 'runtime_warning'), 3);
    assert.equal(runsOf(scenario, 'runner_unavailable'), 3);
  } finally {
    scenario.release();
  }
});

test('caida del ejecutor con respaldo de cuenta: un solo aviso y sin filas por reintento', async () => {
  // Con su posición en el respaldo sí se evalúa: aún puede cerrarla.
  const scenario = setupRunnerScenario(createBotRow({ managed_position_json: OWN_SHORT }), async () => { throw runnerError('unreachable'); });
  const release = [
    withPatched(balanceCacheService, {
      getSnapshot: async () => { throw new Error('Balance down'); },
      getCachedSnapshot: () => ({ positions: [SHORT_POSITION], accountValue: 1000 }),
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
      openPosition: async () => { calls.push('open'); throw Object.assign(new Error('Exchange rechaza'), { exchangeRejected: true }); },
      closePosition: async () => { calls.push('close'); throw Object.assign(new Error('Exchange rechaza'), { exchangeRejected: true }); },
      setSLTP: async () => ({}),
    }),
  });
}

test('el tiempo de caida del ejecutor no cuenta como degradado ante un fallo de ejecucion', async () => {
  let offset = 0;
  const realNow = Date.now.bind(Date);
  const releaseClock = withPatched(Date, { now: () => realNow() + offset });
  let down = true;
  const scenario = setupRunnerScenario(createBotRow({ managed_position_json: OWN_SHORT }), async () => {
    if (down) throw runnerError('unreachable');
    return { signal: { type: 'long' } };
  });
  const releaseBalance = withPatched(balanceCacheService, {
    getSnapshot: async () => { throw new Error('Balance down'); },
    getCachedSnapshot: () => ({ positions: [SHORT_POSITION], accountValue: 1000 }),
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
const OWN_SHORT = { side: 'short', size: 1, openedAt: 1, entryPrice: 100 };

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
    const scenario = setupRunnerScenario(createBotRow({ managed_position_json: OWN_SHORT }), async () => ({ signal: { type: 'long' } }));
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
    const scenario = setupRunnerScenario(createBotRow({ managed_position_json: OWN_SHORT }), async () => ({ signal: { type: 'long' } }));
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
 * Exchange de mentira con posicion y ordenes trigger. `failSetSLTP` decide que
 * ordenes fallan (true, 'sl', 'tp' o false); `definite` hace que el fallo sea un
 * rechazo claro del exchange en vez de uno dudoso.
 */
function setupProtectionScenario(rowOverrides = {}) {
  const candles = buildClosedCandles();
  const close = candles.at(-1).close;
  const ex = {
    position: null, orders: [], calls: [], sent: [], signal: 'long', mark: close, close, candles, forced: [],
    failSetSLTP: true, definite: false, sltpError: 'SLTP rechazado',
    snapshotDown: false, ordersDown: false, openError: null, openFillsOnError: false, openResult: {},
    closeResult: null, snapshotHook: null, sltpHook: null, openHook: null, hideSnapshot: false, nextOid: 100,
  };
  const payloads = [];
  const scenario = setupRunnerScenario(
    createBotRow({ stop_loss_pct: 2, take_profit_pct: 4, ...rowOverrides }),
    async () => ({ signal: { type: ex.signal } }),
  );
  scenario.runtime.tg = {
    notifyBotRuntimeEvent: (event, _bot, payload) => { scenario.events.push(event); payloads.push({ event, ...payload }); },
  };
  let offset = 0;
  const realNow = Date.now.bind(Date);
  const releases = [
    withPatched(Date, { now: () => realNow() + offset }),
    withPatched(marketDataService, { getCandles: async () => candles }),
    withPatched(balanceCacheService, {
      getSnapshot: async (_user, _account, options = {}) => {
        ex.forced.push(options.force === true);
        await ex.snapshotHook?.();
        if (ex.snapshotDown) throw new Error('Balance down');
        return { positions: ex.position && !ex.hideSnapshot ? [ex.position] : [], accountValue: 1000, openOrders: [] };
      },
      getCachedSnapshot: () => ex.cached || null,
    }),
    withPatched(tradingFactory, {
      getTradingService: async () => ({
        openPosition: async ({ side, size }) => {
          ex.calls.push('open');
          await ex.openHook?.();
          if (!ex.openError || ex.openFillsOnError) {
            ex.position = { asset: 'BTC', side, size: side === 'long' ? size : -size, entryPrice: String(close) };
          }
          if (ex.openError) throw Object.assign(new Error(ex.openError), ex.openErrorProps);
          return ex.openResult;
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
          ex.sent.push(args);
          await ex.sltpHook?.(args);
          const kind = args.slPrice ? 'sl' : 'tp';
          if (ex.failSetSLTP === true || ex.failSetSLTP === kind) {
            throw Object.assign(new Error(ex.sltpError), ex.definite && { exchangeRejected: true });
          }
          const oid = ex.nextOid += 1;
          if (!ex.lagging) ex.orders.push({ kind, oid, triggerPx: args.slPrice || args.tpPrice, size: args.size, coversPosition: false, timestamp: Date.now() });
          return { result: { [`${kind}Oid`]: oid } };
        },
        getProtectionOrders: async () => {
          if (ex.ordersDown) throw new Error('Orders down');
          return ex.orders.map((order) => ({ ...order }));
        },
        getMidPrice: async () => {
          await ex.midHook?.();
          if (ex.mid === null) throw new Error('Mid down');
          return ex.mid ?? close;
        },
        getMarkPrice: async () => {
          if (!ex.mark) throw new Error('Mark down');
          return ex.mark;
        },
      }),
    }),
  ];
  const marker = () => JSON.parse(scenario.harness.currentRow.runtime_context_json).pendingProtection;
  return {
    ...scenario, ex, payloads, marker,
    advance: (ms) => { offset += ms; },
    evaluate: () => scenario.runtime.evaluateLatest({ force: true }),
    /** Evaluacion del bucle normal, sin esperar al backoff. */
    tick: () => {
      scenario.harness.currentRow.next_retry_at = null;
      scenario.runtime.bot.runtime.nextRetryAt = null;
      return scenario.runtime.evaluateLatest();
    },
    count: (name) => ex.calls.filter((call) => call === name).length,
    sentKinds: () => ex.sent.map((args) => (args.slPrice ? 'sl' : 'tp')),
    warnings: () => payloads.filter((item) => item.event === 'runtime_warning'),
    release: () => { [...releases].reverse().forEach((fn) => fn()); scenario.release(); },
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
    assert.equal(s.count('sltp'), before + 2, 'cada evaluacion reintenta el SL y el TP');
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
  const sent = s.ex.sent.slice(-2).map(({ slCloid: _sl, tpCloid: _tp, ...order }) => order); // su identificador es aleatorio
  assert.deepEqual(sent, [
    { asset: 'BTC', side: 'long', size: 0.4, slPrice: reference * 0.98 },
    { asset: 'BTC', side: 'long', size: 0.4, tpPrice: reference * 1.04 },
  ]);
  await s.evaluate();
  assert.equal(events(s, 'runtime_recovered'), 1);
  assert.equal(runsOf(s, 'protection_confirmed'), 1);
  assert.equal(s.marker(), undefined);
  assert.equal(s.runtime.bot.lastError, null);
  assert.equal(s.runtime.bot.runtime.state, 'healthy');
});

unprotectedTest('sin SL/TP: en la misma vela se reintenta sin volver a ejecutar la estrategia', {}, async (s) => {
  s.ex.signal = 'close';
  await s.tick();
  assert.equal(s.count('sltp'), 4);
  assert.equal(s.count('close'), 0);
  assert.ok(s.marker());
  assert.ok(s.runtime.bot.runtime.nextRetryAt > Date.now() + 25_000, 'el backoff crece');
  s.ex.failSetSLTP = false;
  await s.tick();
  assert.equal(s.marker(), undefined);
  assert.equal(events(s, 'runtime_recovered'), 1);
  assert.equal(s.runtime.bot.lastError, null);
});

unprotectedTest('si el usuario cierra la posicion a mano, no se vuelve a entrar en la misma vela', {}, async (s) => {
  s.ex.position = null;
  s.advance(121_000); // recién abierta, la lectura podría ir atrasada
  await s.tick();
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
    assert.equal(s.count('sltp'), placed + 2);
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
      assert.equal(s.count('sltp'), 2, 'solo el SL y el TP de la propia entrada');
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

unprotectedTest('si el stop ya estaba puesto, solo se coloca el take-profit', {
  exchange: { failSetSLTP: 'tp', definite: true },
}, async (s) => {
  assert.equal(s.ex.orders.length, 1, 'la recuperacion inmediata tampoco duplica el stop');
  s.ex.failSetSLTP = false;
  await s.evaluate();
  assert.deepEqual(s.sentKinds(), ['sl', 'tp', 'tp', 'tp']);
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
  s.ex.position.size = 0.5;
  s.ex.orders = [
    { kind: 'sl', triggerPx: 50, size: 0.5, coversPosition: false, timestamp: Date.now() - 3_600_000 },
    { kind: 'sl', triggerPx: 51, size: 0.25, coversPosition: false, timestamp: Date.now() },
    { kind: 'tp', triggerPx: 500, size: 0.5, coversPosition: false, timestamp: Date.now() },
  ];
  await s.evaluate();
  assert.equal(s.ex.sent.length, 3);
  assert.equal(s.ex.sent[2].size, 0.25);
  assert.ok(s.ex.sent[2].slPrice > 0);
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

for (const [label, position] of [['cerrada', null], ['del otro lado', { asset: 'BTC', side: 'short', size: -1, entryPrice: 100 }]]) {
  unprotectedTest(`posicion ${label}: se borra la marca sin colocar nada`, {}, async (s) => {
    const placed = s.count('sltp');
    s.ex.position = position;
    s.ex.signal = 'hold';
    s.advance(121_000); // recién abierta, la lectura podría ir atrasada
    await s.evaluate();
    assert.equal(s.count('sltp'), placed);
    assert.equal(s.marker(), undefined);
    if (position) assert.match(s.runtime.bot.lastError, /SHORT.*no abrió este bot/);
    else assert.equal(s.runtime.bot.runtime.state, 'healthy');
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
    assert.equal(s.count('sltp'), placed + 2);
    assert.ok(s.marker());
    s.ex.failSetSLTP = false;
    await s.evaluate();
    assert.equal(s.marker(), undefined);
    assert.equal(s.runtime.bot.runtime.state, 'degraded', 'la caida del ejecutor sigue');
    assert.equal(s.runtime.bot.runtime.context.runnerOutage.attempts, 2, 'es la misma caida');
    assert.equal(runsOf(s, 'runner_unavailable'), 1);
  } finally {
    releaseEngine();
  }
});

unprotectedTest('si el bot cambia de activo, la marca no se aplica al activo nuevo', {}, async (s) => {
  s.harness.currentRow.asset = 'ETH';
  s.harness.currentRow.managed_position_json = null;
  s.ex.position = { asset: 'ETH', side: 'long', size: 3, entryPrice: s.ex.close };
  s.ex.signal = 'hold';
  const placed = s.count('sltp');
  await s.evaluate();
  assert.equal(s.count('sltp'), placed);
  assert.equal(s.marker(), undefined);
  assert.ok(s.warnings().some(({ message }) => /BTC.*sin SL\/TP/.test(message)));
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
      updateLastError: async (_user, _bot, lastError, _now, options) => {
        if (options?.onlyIfInactive) return null;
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
    const s = setupProtectionScenario({ managed_position_json: OWN_SHORT });
    s.ex.position = { asset: 'BTC', side: 'short', size: -1, entryPrice: 100 };
    s.ex.openError = 'Open rechazado';
    s.ex.openErrorProps = { exchangeRejected: true };
    if (paused) s.ex.openHook = () => s.runtime.pause();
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

/** Entrada dudosa: openPosition falla sin que se sepa si se lleno. */
async function withDoubtfulEntry(filled, body) {
  const s = setupProtectionScenario();
  Object.assign(s.ex, { openError: 'timeout', openFillsOnError: filled, hideSnapshot: true });
  try {
    await s.evaluate();
    assert.equal(s.marker().confirmed, false);
    await body(s);
  } finally {
    s.release();
  }
}

test('C1: entrada llena con error y lectura atrasada: la marca queda y se acaba protegiendo', () => withDoubtfulEntry(true, async (s) => {
  await s.evaluate();
  assert.equal(s.count('open'), 1, 'no entra dos veces');
  assert.equal(events(s, 'runtime_recovered'), 0);
  assert.match(s.runtime.bot.lastError, /Puede haber una posición LONG de BTC abierta sin SL\/TP/);
  s.ex.hideSnapshot = false;
  await s.evaluate();
  const definite = () => s.warnings().filter((item) => /está abierta sin SL\/TP/.test(item.message));
  assert.equal(definite().length, 1, 'al verla abierta se avisa');
  await s.evaluate();
  assert.equal(definite().length, 1);
  s.ex.failSetSLTP = false;
  await s.evaluate();
  assert.equal(s.ex.orders.length, 2);
  assert.equal(s.marker(), undefined);
  assert.equal(events(s, 'runtime_recovered'), 1);
}));

test('C1: una entrada dudosa solo se descarta pasado el margen y con dos lecturas separadas', () => withDoubtfulEntry(false, async (s) => {
  s.ex.signal = 'hold';
  await s.evaluate();
  assert.ok(s.marker(), 'una lectura temprana no basta');
  s.advance(121_000);
  await s.evaluate();
  assert.ok(s.marker(), 'la primera lectura valida no basta');
  await s.evaluate();
  assert.ok(s.marker(), 'la segunda debe estar separada');
  s.advance(11_000);
  await s.evaluate();
  assert.equal(s.marker(), undefined);
  assert.equal(s.runtime.bot.runtime.state, 'healthy');
  assert.equal(s.count('sltp'), 0);
}));

test('C1: la cuenta ilegible tras una entrada dudosa conserva la marca', async () => {
  const s = setupProtectionScenario();
  Object.assign(s.ex, { openError: 'timeout', openFillsOnError: true });
  s.ex.openHook = () => { s.ex.snapshotDown = true; };
  try {
    await s.evaluate();
    assert.equal(s.marker().confirmed, false);
    s.advance(600_000);
    await s.evaluate();
    await s.evaluate();
    assert.ok(s.marker(), 'no poder leer no es no tener posicion');
  } finally {
    s.release();
  }
});

test('I1: la marca se guarda antes de enviar la entrada y sobrevive a una caida', async () => {
  const s = setupProtectionScenario();
  let during;
  s.ex.openHook = () => { during = s.harness.currentRow; };
  s.ex.failSetSLTP = false;
  try {
    await s.evaluate();
    const marker = JSON.parse(during.runtime_context_json).pendingProtection;
    assert.equal(marker.confirmed, false);
    assert.equal(marker.side, 'long');
    assert.equal(s.marker(), undefined, 'protegida: la marca se borra');
    assert.equal(s.harness.runs.some((row) => row.action.startsWith('protection')), false);
    assert.deepEqual(s.events, []);

    // El proceso murio entre la entrada y el SL/TP.
    s.ex.orders = [];
    s.harness.currentRow.runtime_context_json = during.runtime_context_json;
    const restarted = new BotRuntime(1, s.harness.currentRow, { tg: null });
    await restarted.evaluateLatest({ force: true });
    assert.equal(s.ex.orders.length, 2);
    assert.equal(s.count('open'), 1);
  } finally {
    s.release();
  }
});

test('I1: si la marca no se puede guardar, la entrada no se envia', async () => {
  const s = setupProtectionScenario();
  const releaseRepo = withPatched(botsRepository, { updatePendingProtection: async () => { throw new Error('DB down'); } });
  try {
    await s.evaluate();
    assert.equal(s.count('open'), 0);
    assert.match(s.runtime.bot.lastError, /No se envía la entrada.*DB down/);
    assert.equal(s.marker(), undefined);
  } finally {
    releaseRepo();
    s.release();
  }
});

test('I1: una marca que no se pudo actualizar no se pierde al recargar la fila', async () => {
  const s = setupProtectionScenario();
  const original = botsRepository.updatePendingProtection;
  let down = false;
  s.ex.failSetSLTP = 'tp';
  s.ex.sltpHook = () => { down = true; };
  const releaseRepo = withPatched(botsRepository, {
    updatePendingProtection: (...args) => (down ? Promise.reject(new Error('DB down')) : original(...args)),
    updateRuntime: async () => { throw new Error('DB down'); },
  });
  try {
    await s.evaluate();
    assert.equal(s.marker().slOid, undefined, 'en la base sigue la version previa');
    down = false;
    s.ex.sltpHook = null;
    s.ex.ordersDown = true;
    await s.evaluate();
    assert.ok(s.marker().slOid, 'la siguiente evaluacion guarda lo que sabia');
    assert.deepEqual(s.marker().missing, ['tp']);
  } finally {
    releaseRepo();
    s.release();
  }
});

for (const flag of ['orderNotSent', 'exchangeRejected']) {
  test(`I1: un rechazo corriente (${flag}) no deja marca, ni filas ni avisos de proteccion`, async () => {
    const s = setupProtectionScenario();
    Object.assign(s.ex, { openError: 'Margen insuficiente', openErrorProps: { [flag]: true } });
    try {
      await s.evaluate();
      assert.equal(s.marker(), undefined);
      assert.equal(s.runtime.bot.lastError, 'Margen insuficiente');
      assert.equal(s.payloads.some((item) => /sin SL|posición/i.test(item.message)), false);
      assert.equal(s.harness.runs.some((row) => /protection/.test(row.action)), false);
      s.ex.openError = null;
      s.ex.failSetSLTP = false;
      await s.evaluate();
      assert.equal(s.count('open'), 2, 'el siguiente intento puede entrar');
    } finally {
      s.release();
    }
  });
}

test('pausa justo antes de enviar la entrada: no se envia y no queda marca', async () => {
  const s = setupProtectionScenario();
  const original = botsRepository.updatePendingProtection;
  const releaseRepo = withPatched(botsRepository, {
    updatePendingProtection: async (...args) => {
      if (args[2] && s.harness.currentRow.status === 'active') await s.runtime.pause();
      return original(...args);
    },
  });
  try {
    await s.evaluate();
    assert.equal(s.count('open'), 0);
    assert.equal(s.marker(), undefined);
    assert.equal(s.harness.currentRow.status, 'paused');
    assert.equal(s.harness.currentRow.last_error, null);
  } finally {
    releaseRepo();
    s.release();
  }
});

test('I2: tras un fallo dudoso no se recoloca en el acto, sino en el siguiente reintento', async () => {
  for (const [definite, expected] of [[false, ['sl', 'tp']], [true, ['sl', 'tp', 'sl']]]) {
    const s = setupProtectionScenario();
    Object.assign(s.ex, { failSetSLTP: 'sl', definite, sltpError: 'SL no generó oid' });
    try {
      await s.evaluate();
      assert.deepEqual(s.sentKinds(), expected, `definite ${definite}`);
      assert.ok(s.marker().tpOid);
    } finally {
      s.release();
    }
  }
});

test('I2: una orden aceptada que aun no sale en la lista no se duplica', async () => {
  const s = setupProtectionScenario();
  Object.assign(s.ex, { failSetSLTP: 'tp', definite: true, lagging: true });
  try {
    await s.evaluate();
    assert.ok(s.marker().slOid);
    assert.deepEqual(s.sentKinds(), ['sl', 'tp', 'tp']);
    s.advance(11_000);
    await s.evaluate();
    assert.deepEqual(s.sentKinds(), ['sl', 'tp', 'tp', 'sl', 'tp'], 'si sigue sin salir, ya no existe');
  } finally {
    s.release();
  }
});

unprotectedTest('I3: una orden se reconoce por su oid aunque no cuadren fecha ni precio', {
  exchange: { failSetSLTP: 'tp' },
}, async (s) => {
  Object.assign(s.ex.orders[0], { triggerPx: 1, timestamp: 1 });
  s.ex.failSetSLTP = false;
  await s.evaluate();
  assert.deepEqual(s.sentKinds(), ['sl', 'tp', 'tp']);
});

unprotectedTest('una orden anterior a la entrada cuenta si su precio es el nuestro', {}, async (s) => {
  const { referencePrice } = s.marker();
  s.ex.failSetSLTP = false;
  s.ex.orders = [{ kind: 'sl', oid: 1, triggerPx: Number((referencePrice * 0.98).toPrecision(5)), size: 5, coversPosition: false, timestamp: 1 }];
  await s.evaluate();
  assert.deepEqual(s.sentKinds(), ['sl', 'tp', 'tp']);
});

unprotectedTest('I4: con el mismo precio de entrada y menos tamano se protege lo que queda', {}, async (s) => {
  assert.equal(s.marker().entryPrice, s.ex.close);
  assert.ok(s.marker().entrySize > 0);
  s.ex.position = { ...s.ex.position, size: 0.1, entryPrice: (s.ex.close * 1.00005).toFixed(5) };
  s.ex.failSetSLTP = false;
  await s.evaluate();
  assert.deepEqual(s.ex.sent.slice(-2).map((args) => args.size), [0.1, 0.1]);
  assert.equal(s.marker(), undefined);
});

unprotectedTest('I4: sin registro, otro precio de entrada es otra posicion: no se coloca nada y se avisa una vez', {}, async (s) => {
  s.harness.currentRow.managed_position_json = null;
  const sent = s.ex.sent.length;
  s.ex.position = { ...s.ex.position, entryPrice: s.ex.close * 1.01 };
  s.ex.failSetSLTP = false;
  s.ex.signal = 'hold';
  await s.evaluate();
  await s.evaluate();
  assert.equal(s.ex.sent.length, sent);
  assert.equal(s.marker(), undefined);
  assert.equal(s.warnings().filter((item) => /ya no es la que abrió el bot/.test(item.message)).length, 1);
  assert.match(s.runtime.bot.lastError, /no abrió este bot/, 'sigue a la vista');
  assert.equal(events(s, 'runtime_recovered'), 0);
});

test('I4: con registro, un precio de llenado distinto no le quita el SL/TP a la posicion', async () => {
  const s = setupProtectionScenario();
  s.ex.openResult = { result: { avgPx: s.ex.close * 1.02 } };
  try {
    await s.evaluate();
    assert.ok(s.marker());
    s.ex.failSetSLTP = false;
    await s.evaluate();
    assert.equal(s.marker(), undefined);
    assert.equal(s.ex.orders.length, 2);
  } finally {
    s.release();
  }
});

for (const [kind, other, label, wrong] of [['sl', 'tp', /sin stop \(SL\)/, /take-profit/], ['tp', 'sl', /sin take-profit \(TP\)/, /stop \(SL\)/]]) {
  unprotectedTest(`I5: si solo falta el ${kind}, los mensajes lo dicen e incluyen el ultimo error`, {
    exchange: { failSetSLTP: kind },
  }, async (s) => {
    assert.deepEqual(s.ex.orders.map((order) => order.kind), [other], 'el otro se coloca igualmente');
    const check = (text) => {
      assert.match(text, label);
      assert.match(text, /SLTP rechazado|Otro motivo/);
      assert.doesNotMatch(text, /sin SL\/TP/);
      assert.doesNotMatch(text, wrong);
    };
    check(s.warnings()[0].message);
    s.ex.sltpError = 'Otro motivo';
    s.ex.signal = 'hold';
    await s.evaluate();
    check(s.runtime.bot.lastError);
    assert.match(s.runtime.bot.lastError, /último error: Otro motivo/);
    s.advance(config.bots.maxDegradedMs + 1_000);
    await s.evaluate();
    assert.equal(s.harness.currentRow.status, 'paused');
    check(s.harness.currentRow.system_pause_reason);
    check(s.payloads.find((item) => item.event === 'runtime_paused').message);
  });
}

unprotectedTest('I5: con el precio mas alla del stop no se envia, se avisa una vez y el TP si se coloca', {}, async (s) => {
  const sent = s.ex.sent.length;
  s.ex.failSetSLTP = false;
  s.ex.mark = s.ex.close * 0.9;
  s.ex.signal = 'hold';
  for (let i = 0; i < 3; i += 1) await s.evaluate();
  assert.deepEqual(s.sentKinds().slice(sent), ['tp']);
  assert.equal(s.count('close'), 0);
  assert.equal(s.warnings().filter((item) => /ya superó el stop/.test(item.message)).length, 1);
  assert.match(s.runtime.bot.lastError, /sin stop \(SL\).*ya superó el stop/);
  s.ex.mark = s.ex.close;
  await s.evaluate();
  assert.deepEqual(s.sentKinds().slice(sent), ['tp', 'sl']);
  assert.equal(s.marker(), undefined);
});

test('I5: limites de disparo en largo y en corto, tambien en la propia entrada', async () => {
  for (const [signal, factor, expected] of [
    ['long', 0.97, ['tp']], ['long', 1.05, ['sl']], ['short', 1.03, ['tp']], ['short', 0.95, ['sl']], ['short', 1, ['sl', 'tp']],
  ]) {
    const s = setupProtectionScenario();
    Object.assign(s.ex, { signal, failSetSLTP: false, mark: s.ex.close * factor, openResult: { result: { avgPx: s.ex.close * factor } } });
    s.ex.openHook = () => { s.ex.hideSnapshot = true; };
    try {
      await s.evaluate();
      assert.deepEqual(s.sentKinds(), expected, `${signal} ${factor}`);
    } finally {
      s.release();
    }
  }
});

unprotectedTest('I5: sin precio mark no se envia nada y la marca sigue', {}, async (s) => {
  const sent = s.ex.sent.length;
  s.ex.mark = null;
  await s.evaluate();
  assert.equal(s.ex.sent.length, sent);
  assert.match(s.runtime.bot.lastError, /Mark down/);
});

unprotectedTest('I6: el reintento pide un snapshot fresco', {}, async (s) => {
  s.ex.forced.length = 0;
  await s.tick();
  assert.deepEqual(s.ex.forced, [true], 'en la misma vela solo lee el reintento');
});

unprotectedTest('I6: cambiar de cuenta abandona la marca con un aviso y sin anunciar recuperacion', {}, async (s) => {
  s.harness.currentRow.hyperliquid_account_id = 99;
  s.ex.failSetSLTP = false;
  s.ex.signal = 'hold';
  const sent = s.ex.sent.length;
  await s.evaluate();
  assert.equal(s.ex.sent.length, sent);
  assert.equal(s.marker(), undefined);
  assert.match(s.warnings().at(-1).message, /cambió su activo o su cuenta/);
  assert.equal(events(s, 'runtime_recovered'), 0);
  assert.equal(s.runtime.bot.runtime.state, 'healthy');
});

unprotectedTest('I6: quitar SL y TP del bot borra la marca sin colocar ni recuperar nada', {}, async (s) => {
  Object.assign(s.harness.currentRow, { stop_loss_pct: null, take_profit_pct: null });
  s.ex.ordersDown = true;
  const sent = s.ex.sent.length;
  await s.evaluate();
  assert.equal(s.ex.sent.length, sent);
  assert.equal(s.marker(), undefined);
  assert.equal(events(s, 'runtime_recovered'), 0);
});

unprotectedTest('I6: si el cierre falla porque ya estaba cerrada, la marca se borra', {}, async (s) => {
  s.ex.signal = 'close';
  s.ex.sltpHook = () => { s.ex.position = null; };
  await s.evaluate();
  assert.equal(s.count('close'), 1);
  assert.equal(s.marker(), undefined);
  assert.equal(s.runtime.bot.runtime.state, 'healthy');
});

unprotectedTest('I6: un cierre parcial al invertir conserva la marca si la contraria no se abre', {}, async (s) => {
  Object.assign(s.ex, {
    signal: 'short', closeResult: { partial: true }, openError: 'Margen insuficiente', openErrorProps: { orderNotSent: true },
  });
  await s.evaluate();
  assert.equal(s.count('open'), 2);
  assert.equal(s.marker()?.side, 'long');
  assert.equal(s.marker().confirmed, true);
  assert.equal(s.marker().previous, undefined);
});

unprotectedTest('un cierre parcial al invertir con entrada dudosa recupera la marca anterior al descartarla', {}, async (s) => {
  Object.assign(s.ex, { signal: 'short', closeResult: { partial: true }, openError: 'timeout' });
  await s.evaluate();
  assert.equal(s.marker().side, 'short');
  s.ex.signal = 'hold';
  s.advance(121_000);
  await s.evaluate();
  s.advance(11_000);
  await s.evaluate();
  assert.equal(s.marker()?.side, 'long');
});

unprotectedTest('I6: con la marca puesta los respaldos de cache no avisan ni tapan el error', {}, async (s) => {
  s.ex.snapshotDown = true;
  s.ex.cached = { positions: [s.ex.position], accountValue: 1000 };
  await s.evaluate();
  await s.evaluate();
  assert.equal(events(s, 'runtime_fallback_applied'), 0);
  assert.equal(runsOf(s, 'fallback_cache_used'), 0);
  assert.match(s.runtime.bot.lastError, /sin SL\/TP/);
});

test('I6: si la base falla a mitad de un reverse, el error conserva la operacion cerrada', async () => {
  const s = setupProtectionScenario({ managed_position_json: OWN_SHORT });
  s.ex.position = { asset: 'BTC', side: 'short', size: -1, entryPrice: 100 };
  const original = botsRepository.getById;
  let failed = false;
  const releaseRepo = withPatched(botsRepository, {
    getById: async (...args) => {
      if (s.count('close') && !failed) { failed = true; throw new Error('DB down'); }
      return original(...args);
    },
  });
  try {
    await s.evaluate();
    assert.equal(s.count('open'), 0);
    const row = s.harness.runs.find((run) => run.status === 'error');
    assert.equal(JSON.parse(row.details_json).closedTrade.pnl, 12.5);
  } finally {
    releaseRepo();
    s.release();
  }
});

unprotectedTest('M1: una pausa entre el SL y el TP impide el segundo envio', {}, async (s) => {
  const sent = s.ex.sent.length;
  s.ex.failSetSLTP = false;
  s.ex.sltpHook = async () => { s.ex.sltpHook = null; await s.runtime.pause(); };
  await s.evaluate();
  assert.deepEqual(s.sentKinds().slice(sent), ['sl']);
  assert.deepEqual(s.marker().missing, ['tp']);
  assert.ok(s.marker().slOid);
  assert.equal(s.harness.currentRow.status, 'paused');
  assert.match(s.harness.currentRow.last_error, /sin take-profit \(TP\)/);
});

unprotectedTest('M4: una pausa durante un reintento que protege no deja un error viejo', {}, async (s) => {
  s.ex.failSetSLTP = false;
  s.ex.sltpHook = async (args) => { if (args.tpPrice) await s.runtime.pause(); };
  await s.evaluate();
  assert.equal(s.harness.currentRow.status, 'paused');
  assert.equal(s.marker(), undefined);
  assert.equal(s.harness.currentRow.last_error, null);
  assert.equal(s.runtime.bot.lastError, null);
  assert.equal(events(s, 'runtime_recovered'), 1);
});

test('M4: una pausa durante una entrada que se protege bien no deja error ni recuperacion', async () => {
  const s = setupProtectionScenario();
  s.ex.failSetSLTP = false;
  s.ex.openHook = () => s.runtime.pause();
  try {
    await s.evaluate();
    assert.equal(s.ex.orders.length, 2);
    assert.equal(s.harness.currentRow.status, 'paused');
    assert.equal(s.harness.currentRow.last_error, null);
    assert.deepEqual(s.events, []);
  } finally {
    s.release();
  }
});

for (const failSetSLTP of [true, false]) {
  test(`M5: pausa durante la entrada, cierre a mano y activacion en la misma vela: no reentra (fallo ${failSetSLTP})`, async () => {
    const s = setupProtectionScenario();
    s.ex.failSetSLTP = failSetSLTP;
    s.ex.openHook = () => s.runtime.pause();
    try {
      await s.evaluate();
      s.ex.position = null;
      await s.runtime.activate();
      s.runtime.stopLoop();
      await s.tick();
      s.advance(121_000);
      await s.tick();
      assert.equal(s.count('open'), 1);
      assert.equal(s.marker(), undefined);
    } finally {
      s.release();
    }
  });
}

unprotectedTest('M5: una marca antigua no salta la vela de una apertura legitima rechazada', {}, async (s) => {
  const next = { ...s.ex.candles.at(-1), closeTime: s.ex.candles.at(-1).closeTime + 1_000 };
  s.ex.candles.push(next);
  Object.assign(s.ex, {
    signal: 'short', closeResult: { partial: true }, openError: 'Margen insuficiente', openErrorProps: { orderNotSent: true },
  });
  await s.tick();
  assert.equal(s.count('open'), 2);
  assert.ok(s.harness.currentRow.last_candle_at < next.closeTime, 'la vela sigue pendiente');
});

test('I1: pausar y activar con la base fallando no pierde lo que se sabia de la marca', async () => {
  const s = setupProtectionScenario();
  const original = botsRepository.updatePendingProtection;
  let down = false;
  s.ex.failSetSLTP = 'sl';
  s.ex.openHook = async () => { await s.runtime.pause(); down = true; };
  const releaseRepo = withPatched(botsRepository, {
    updatePendingProtection: (...args) => (down ? Promise.reject(new Error('DB down')) : original(...args)),
  });
  try {
    await s.evaluate();
    assert.equal(s.marker().tpOid, undefined);
    await s.runtime.activate();
    s.runtime.stopLoop();
    assert.ok(s.runtime.bot.runtime.context.pendingProtection.tpOid, 'sigue en memoria');
    down = false;
    await s.runtime.pause();
    assert.ok(s.marker().tpOid, 'se guarda en cuanto la base responde');
    assert.equal(s.marker().confirmed, true);
  } finally {
    releaseRepo();
    s.release();
  }
});

unprotectedTest('un cierre fallido al invertir no protege con la marca vieja una posicion del otro lado', {}, async (s) => {
  const sent = s.ex.sent.length;
  s.ex.signal = 'short';
  s.ex.sltpHook = (args) => { if (args.tpPrice) s.ex.position = null; };
  // Entre el cierre fallido y la lectura aparece un corto al mismo precio.
  s.ex.snapshotHook = () => {
    if (s.count('close')) s.ex.position = { asset: 'BTC', side: 'short', size: -1, entryPrice: s.ex.close };
  };
  await s.evaluate();
  assert.equal(s.count('close'), 1);
  assert.equal(s.ex.sent.length, sent + 2, 'solo el reintento previo al cierre');
  assert.equal(s.marker().side, 'long');
});

// --- Ronda 2 ---------------------------------------------------------------

/**
 * El usuario pulsa `action` justo antes de que exista la marca y su escritura
 * llega a la base despues de guardarla. `erase` imita una base que la pisa.
 */
function raceManualAction(s, action, { erase }) {
  const original = botsRepository.updateRuntime;
  let open;
  const gate = new Promise((resolve) => { open = resolve; });
  let pending;
  let payload;
  const releaseRepo = withPatched(botsRepository, {
    updateRuntime: async (user, bot, data) => {
      if (data.onlyIfActive || payload) return original(user, bot, data);
      payload = data;
      await gate;
      await original(user, bot, data);
      if (erase) s.harness.currentRow.runtime_context_json = data.runtimeContextJson;
      return s.harness.currentRow;
    },
  });
  const getTradingService = tradingFactory.getTradingService;
  const releaseFactory = withPatched(tradingFactory, {
    getTradingService: (...args) => {
      // Una parada pedida antes de enviar la orden ya impediría abrir: llega justo después.
      if (action === 'activate') pending = pending || s.runtime[action]();
      return getTradingService(...args);
    },
  });
  s.ex.openHook = async () => {
    pending = pending || s.runtime[action]();
    open();
    await pending;
    s.runtime.stopLoop();
  };
  return () => { releaseFactory(); releaseRepo(); };
}

const MANUAL_STATUS = { pause: 'paused', stop: 'stopped', activate: 'active' };

for (const action of ['pause', 'stop', 'activate']) {
  for (const erase of [true, false]) {
    for (const timeout of [false, true]) {
      test(`N1: ${action}() que escribe despues de la marca (pisa ${erase}, timeout ${timeout}): la marca vale y se protege`, async () => {
        const s = setupProtectionScenario();
        Object.assign(s.ex, timeout ? { openError: 'timeout', openFillsOnError: true, hideSnapshot: true } : {});
        const release = raceManualAction(s, action, { erase });
        try {
          await s.evaluate();
          assert.equal(s.harness.currentRow.status, MANUAL_STATUS[action], 'no cambia lo que eligio el usuario');
          for (const args of s.ex.sent) {
            assert.equal(args.asset, 'BTC');
            assert.ok((args.slPrice || args.tpPrice) > 0);
          }
          assert.equal(s.ex.sent.length >= 2, !timeout);
          assert.equal(s.marker().side, 'long');
          assert.equal(s.marker().asset, 'BTC');
          assert.equal(s.warnings().length, 1);
          for (const manual of ['stop', 'pause', 'activate']) await s.runtime[manual]();
          s.runtime.stopLoop();
          Object.assign(s.ex, { hideSnapshot: false, failSetSLTP: false });
          await s.evaluate();
          assert.equal(s.ex.orders.length, 2);
          assert.equal(s.marker(), undefined);
          assert.equal(s.count('open'), 1);
        } finally {
          release();
          s.release();
        }
      });
    }
  }
}

test('N1: la marca se vuelve a guardar al llenarse la entrada, sin esperar al SL/TP', async () => {
  const s = setupProtectionScenario();
  let during;
  s.ex.failSetSLTP = false;
  s.ex.openHook = () => { s.harness.currentRow.runtime_context_json = '{}'; };
  s.ex.sltpHook = async () => { await new Promise((resolve) => setImmediate(resolve)); during = during || s.marker(); };
  try {
    await s.evaluate();
    assert.equal(during?.side, 'long');
    assert.equal(during.filled, true);
    assert.equal(s.marker(), undefined);
  } finally {
    s.release();
  }
});

for (const broken of [{ attempts: 2 }, { side: 'long', referencePrice: 100 }, { asset: 'BTC', referencePrice: 100 }, 'x']) {
  test(`N1: una marca guardada invalida (${JSON.stringify(broken)}) no bloquea nada y se avisa una vez`, async () => {
    const s = setupProtectionScenario({ runtime_context_json: JSON.stringify({ pendingProtection: broken }) });
    s.ex.signal = 'hold';
    try {
      for (const manual of ['pause', 'stop', 'activate']) {
        await s.runtime[manual]();
        assert.equal(s.harness.currentRow.status, MANUAL_STATUS[manual]);
      }
      s.runtime.stopLoop();
      await s.evaluate();
      await s.evaluate();
      assert.equal(s.marker(), undefined);
      assert.equal(s.ex.sent.length, 0);
      assert.equal(s.warnings().length, 1);
      assert.match(s.warnings()[0].message, /control de SL\/TP/);
      assert.equal(events(s, 'runtime_recovered'), 0);
    } finally {
      s.release();
    }
  });
}

/** Deja pasar el backoff real hasta la siguiente evaluacion del bucle. */
async function nextLoop(s) {
  const wait = s.runtime.bot.runtime.nextRetryAt - Date.now();
  if (wait > 0) s.advance(wait + 1);
  await s.runtime.evaluateLatest();
}

const OUTCOME = {
  never: { hold: [0, 1], long: [0, 2], short: [0, 2], close: [0, 1] },
  appears: { hold: [0, 1], long: [0, 1], short: [1, 2], close: [1, 1] },
};

for (const signal of ['hold', 'long', 'short', 'close']) {
  for (const [outcome, expected] of Object.entries(OUTCOME)) {
    test(`N2: senal ${signal} con una entrada dudosa que ${outcome === 'never' ? 'nunca aparece' : 'aparece despues'}`, () => (
      withDoubtfulEntry(outcome === 'appears', async (s) => {
        const before = { runs: s.harness.runs.length, events: s.events.length };
        // La senal nueva llega con una vela nueva: la de la entrada ya esta operada si se lleno.
        const next = { ...s.ex.candles.at(-1), closeTime: s.ex.candles.at(-1).closeTime + 1_000 };
        s.ex.candles.push(next);
        s.ex.signal = signal;
        for (let i = 0; i < 3; i += 1) {
          await nextLoop(s);
          assert.ok(s.marker());
        }
        assert.deepEqual([s.count('close'), s.count('open'), s.count('sltp')], [0, 1, 0], 'ninguna orden');
        assert.equal(s.runtime.bot.runtime.consecutiveFailures, 0);
        assert.equal(s.harness.currentRow.last_candle_at, null, 'la vela no se gasta');
        assert.deepEqual([s.harness.runs.length, s.events.length], [before.runs, before.events], 'en silencio');

        Object.assign(s.ex, { hideSnapshot: false, openError: null, failSetSLTP: false });
        for (let i = 0; i < 8 && s.harness.currentRow.last_candle_at !== next.closeTime; i += 1) await nextLoop(s);
        assert.equal(s.harness.currentRow.status, 'active');
        assert.deepEqual([s.count('close'), s.count('open')], expected[signal], 'la senal se evalua al resolverse');
        assert.equal(s.marker(), undefined);
        assert.equal(s.runtime.bot.runtime.state, 'healthy');
      })
    ));
  }
}

test('N2: sin poder leer la cuenta, una entrada dudosa tampoco opera sobre un respaldo viejo', () => withDoubtfulEntry(true, async (s) => {
  s.ex.snapshotDown = true;
  s.ex.cached = { positions: [{ asset: 'BTC', side: 'short', size: -1, entryPrice: 100 }], accountValue: 1000 };
  for (const signal of ['long', 'close']) {
    s.ex.signal = signal;
    await s.evaluate();
  }
  assert.deepEqual([s.count('close'), s.count('open')], [0, 1]);
  assert.ok(s.marker());
}));

test('D4: con una posicion real visible del otro lado se usa la real', () => withDoubtfulEntry(false, async (s) => {
  const real = { asset: 'BTC', side: 'short', size: -0.5, entryPrice: 123 };
  Object.assign(s.ex, { hideSnapshot: false, position: real, signal: 'close' });
  s.harness.currentRow.managed_position_json = { ...OWN_SHORT, size: 0.5 }; // la que no se llegó a cerrar
  let seen;
  const releaseEngine = withPatched(strategyEngine, {
    validateStrategy: async ({ context }) => { seen = context.account.position; return { signal: { type: 'close' } }; },
  });
  try {
    await s.evaluate();
    assert.deepEqual(seen, real);
    assert.equal(s.count('close'), 1);
    assert.equal(s.ex.position, null);
  } finally {
    releaseEngine();
  }
}));

/** Aparece una posicion del mismo lado tras una entrada dudosa; dice si el bot la adopta. */
async function adoptionCase({ side = 'long', size = 1, factor = 1, mid, errorMid, paused = false, crash = false }) {
  const s = setupProtectionScenario();
  Object.assign(s.ex, { signal: side, openError: 'timeout', hideSnapshot: true, mid, openErrorProps: errorMid && { orderMidPrice: s.ex.close * errorMid } });
  let during;
  s.ex.openHook = () => { during = { ...s.harness.currentRow }; };
  try {
    await s.evaluate();
    let { runtime } = s;
    if (crash) {
      // El proceso murio con la orden en vuelo: solo queda lo guardado antes de enviarla.
      Object.assign(s.harness.currentRow, during);
      runtime = new BotRuntime(1, s.harness.currentRow, { tg: s.runtime.tg });
    }
    const { requestedSize } = s.marker();
    assert.ok(requestedSize > 0);
    if (paused) {
      await s.runtime.pause();
      s.advance(3 * 24 * 3_600_000);
      await s.runtime.activate();
      s.runtime.stopLoop();
    }
    Object.assign(s.ex, {
      hideSnapshot: false, failSetSLTP: false, signal: 'hold',
      position: { asset: 'BTC', side, size: requestedSize * size * (side === 'long' ? 1 : -1), entryPrice: s.ex.close * factor },
    });
    const warned = s.warnings().length;
    await runtime.evaluateLatest({ force: true });
    await runtime.evaluateLatest({ force: true });
    assert.equal(s.marker(), undefined);
    const adopted = s.ex.orders.length === 2;
    if (!adopted) {
      assert.equal(s.ex.sent.length, 0);
      assert.equal(s.warnings().length, warned + 1, 'un solo aviso');
      assert.match(s.warnings().at(-1).message, /no coincide con la entrada que envió el bot/);
      assert.equal(events(s, 'runtime_recovered'), 0);
    }
    return adopted;
  } finally {
    s.release();
  }
}

test('D1: solo se adopta una posicion que pudo salir de la entrada enviada', async () => {
  for (const [label, options, expected] of [
    ['igual', {}, true],
    ['llenado parcial', { size: 0.3 }, true],
    ['redondeo de tamano', { size: 1 + 1e-9 }, true],
    ['mayor que lo pedido', { size: 1.05 }, false],
    ['el mid de la orden manda sobre la vela', { errorMid: 1.03, factor: 1.03 }, true],
    ['el mid de la orden descarta el de la vela', { errorMid: 0.99, factor: 1 }, false],
    ['abierta a mano dias despues', { paused: true, factor: 1.02 }, false],
    ['sin mid se usa la vela', { mid: null }, true],
  ]) {
    assert.equal(await adoptionCase(options), expected, label);
  }
});

for (const side of ['long', 'short']) {
  for (const crash of [false, true]) {
    test(`P1: una orden IOC solo tiene limite de precio por un lado (${side}, ${crash ? 'tras una caida' : 'timeout'})`, async () => {
      // Un largo no puede llenarse por encima de su limite; por debajo, a cualquier precio.
      const against = side === 'long' ? 1 : -1;
      const limit = config.trading.marketOrderSlippage * (crash ? 2 : 1);
      const base = crash ? { side, crash } : { side, errorMid: 1 };
      for (const [label, move, expected] of [
        ['limite de la orden, dentro', against * (limit + 0.00005), true],
        ['limite de la orden, fuera', against * (limit + 0.0003), false],
        ['a favor 0,4 %', -against * 0.004, true],
        ['a favor, dentro del 3 %', -against * 0.03, true],
        ['a favor, fuera del 3 %', -against * 0.0303, false],
      ]) {
        assert.equal(await adoptionCase({ ...base, factor: 1 + move }), expected, label);
      }
    });
  }
}

test('descartar una marca invalida en un bot degradado no anuncia recuperacion', async () => {
  const s = setupProtectionScenario({
    runtime_state: 'degraded',
    last_error: 'La posición está abierta sin SL/TP',
    runtime_context_json: JSON.stringify({ pendingProtection: { attempts: 2 }, degradedStartedAt: Date.now() - 1_000 }),
  });
  s.ex.signal = 'hold';
  try {
    await s.evaluate();
    assert.deepEqual(s.events, ['runtime_warning']);
    assert.equal(runsOf(s, 'runtime_recovered'), 0);
    assert.equal(s.runtime.bot.runtime.state, 'healthy');
    assert.equal(s.runtime.bot.lastError, null);
  } finally {
    s.release();
  }
});

test('un precio mid que no responde no retiene la entrada', { timeout: 6_000 }, async () => {
  const s = setupProtectionScenario();
  let atOpen;
  s.ex.midHook = () => new Promise((resolve) => { setTimeout(resolve, 10_000).unref(); });
  s.ex.openHook = () => { atOpen = s.marker(); };
  s.ex.failSetSLTP = false;
  const started = Date.now();
  // Mantiene vivo el proceso: el temporizador del mid colgado no lo hace.
  const keepAlive = setTimeout(() => {}, 5_500);
  try {
    await s.evaluate();
    assert.ok(Date.now() - started < 3_000);
    assert.equal(atOpen.midPrice, null, 'se reconocera con el precio de la vela');
    assert.equal(s.ex.orders.length, 2);
  } finally {
    clearTimeout(keepAlive);
    s.release();
  }
});

test('D5: un SL/TP que no llego a enviarse no es dudoso y se reintenta en el acto', async () => {
  const s = setupProtectionScenario();
  let calls = 0;
  s.ex.failSetSLTP = false;
  s.ex.sltpHook = () => {
    calls += 1;
    if (calls <= 2) throw Object.assign(new Error('breaker abierto'), { orderNotSent: true });
  };
  try {
    await s.evaluate();
    assert.deepEqual(s.sentKinds(), ['sl', 'tp', 'sl', 'tp']);
    assert.equal(s.marker(), undefined);
    assert.equal(s.ex.orders.length, 2);
  } finally {
    s.release();
  }
});

unprotectedTest('D4: con la marca confirmada, una posicion visible del otro lado tambien manda', {}, async (s) => {
  const real = { asset: 'BTC', side: 'short', size: -1, entryPrice: 100 };
  assert.equal(s.runtime._positionForSignal({ positions: [real] }), real);
  assert.equal(s.runtime._positionForSignal({ positions: [] }).side, 'long');
});

for (const signal of ['close', 'long']) {
  test(`N2: si la posicion visible desaparece al cerrarla (${signal}), la entrada dudosa espera en silencio`, () => withDoubtfulEntry(false, async (s) => {
    const before = s.events.length;
    s.harness.currentRow.managed_position_json = OWN_SHORT;
    Object.assign(s.ex, { hideSnapshot: false, position: { asset: 'BTC', side: 'short', size: -1, entryPrice: 100 }, signal });
    const releaseEngine = withPatched(strategyEngine, {
      validateStrategy: async () => { s.ex.position = null; return { signal: { type: signal } }; },
    });
    try {
      await s.evaluate();
      assert.equal(s.count('close'), 1);
      assert.equal(s.count('open'), 1);
      assert.ok(s.marker());
      assert.equal(s.runtime.bot.runtime.consecutiveFailures, 0);
      assert.equal(s.harness.currentRow.last_candle_at, null);
      assert.equal(s.events.length, before);
    } finally {
      releaseEngine();
    }
  }));
}

// --- C1: lo que puede devolver una estrategia, por el ejecutor de verdad ---

const HOLD_RETURNS = [
  'null', 'undefined', '0', '5', 'NaN', 'false', 'true', "''", "'hold'", "'long'", "'x'.repeat(2_000)",
  '[]', "['long']", 'Array(2_000).fill(1)', '{}', "{ reason: 'wait' }",
  '{ type: null }', '{ type: undefined }', "{ type: 'none' }", "{ type: 'buy' }", "{ type: 'LONG' }", "{ type: ['long'] }",
  "{ type: { a: 1 } }", '{ type: 1 }', "{ type: 'hold', sizeMultiplier: 'x', reason: 7, meta: 'texto' }",
  'new Date(0)', "Object.assign([], { type: 'long' })",
];
// [lo que devuelve la estrategia, veces el tamaño configurado]
const LONG_RETURNS = [
  ["{ type: 'long' }", 1],
  ["{ type: 'long', sizeMultiplier: null, reason: { a: 1 }, meta: 'texto' }", 1],
  ["{ type: 'long', sizeMultiplier: 'abc', reason: 5, meta: [1, 2] }", 1],
  ["{ type: 'long', sizeMultiplier: {}, meta: 3 }", 1],
  ["{ type: 'long', sizeMultiplier: -2, meta: null }", 1],
  ["{ type: 'long', sizeMultiplier: Infinity }", 1],
  ["{ type: 'long', sizeMultiplier: '2' }", 2],
  ["{ type: 'long', sizeMultiplier: 0.5, meta: { partialTarget: 'x' } }", 0.5],
  ["{ type: new String('long') }", 1],
];

/** La misma estrategia en un bot, por el socket del ejecutor, y en un backtest de una vela. */
async function runStrategyReturn(runner, expression) {
  const source = evaluate(`return ${expression};`);
  const orders = [];
  const scenario = setupRunnerScenario(createBotRow(), ({ lane, ...payload }) => runner.runJob({
    type: 'validate', lane, timeoutMs: 10_000, payload: { ...payload, source },
  }));
  const releaseTrading = withPatched(tradingFactory, {
    getTradingService: async () => ({ openPosition: async (order) => { orders.push(order); return {}; } }),
  });
  try {
    await scenario.runtime.evaluateLatest({ force: true });
    const [candle] = buildClosedCandles(1);
    const backtest = await runner.runJob({
      type: 'backtest',
      lane: 'batch',
      timeoutMs: 10_000,
      payload: { source, baseContext: { market: { candles: [candle] } }, sizeUsd: 100 },
    });
    return { bot: scenario.runtime.bot, actions: scenario.harness.runs.map((run) => run.action), orders, backtest };
  } finally {
    releaseTrading();
    scenario.release();
  }
}

test('C1: una señal que no se reconoce es hold, en el bot y en el backtest', async (t) => {
  const runner = await startRunnerProcess(t);
  for (const expression of HOLD_RETURNS) {
    await t.test(expression, async () => {
      const { bot, actions, orders, backtest } = await runStrategyReturn(runner, expression);
      assert.equal(bot.lastError, null);
      assert.equal(bot.runtime.consecutiveFailures, 0);
      assert.equal(bot.runtime.state, 'healthy');
      assert.deepEqual(actions, ['hold']);
      assert.equal(orders.length, 0);
      assert.deepEqual(backtest.signals.map((row) => row.type), ['hold']);
      assert.equal(backtest.trades.length, 0);
    });
  }
});

test('C1: una entrada con campos raros opera con el mismo tamaño en el bot y en el backtest', async (t) => {
  const runner = await startRunnerProcess(t);
  for (const [expression, times] of LONG_RETURNS) {
    await t.test(expression, async () => {
      const { bot, actions, orders, backtest } = await runStrategyReturn(runner, expression);
      assert.equal(bot.lastError, null);
      assert.deepEqual(actions, ['open_long']);
      assert.equal(orders.length, 1);
      const referencePrice = Number(buildClosedCandles().at(-1).close);
      assert.ok(Math.abs((orders[0].size * referencePrice) - (100 * times)) < 1e-6, String(orders[0].size * referencePrice));
      assert.equal(backtest.trades[0].side, 'long');
      assert.equal(backtest.trades[0].sizeUsd, 100 * times);
    });
  }
});

// --- I1: filas escritas por la versión anterior ---

// Nunca borraba degradedStartedAt al recuperarse: la fila queda sana con la fecha de hace días.
const OLD_HEALTHY_ROW = {
  runtime_state: 'healthy',
  last_recovery_action: 'runtime_recovered',
  runtime_context_json: JSON.stringify({
    degradedStartedAt: Date.now() - (5 * 24 * 3_600_000),
    lastFailureAt: Date.now() - (5 * 24 * 3_600_000),
    stage: 'execution',
    message: 'Exchange rechaza',
  }),
};

function setupOldRow(trading, position = null) {
  const scenario = setupRunnerScenario(
    createBotRow({ ...OLD_HEALTHY_ROW, stop_loss_pct: 1, take_profit_pct: 2 }),
    async () => ({ signal: { type: 'long' } }),
  );
  const releases = [
    withPatched(balanceCacheService, {
      getSnapshot: async () => ({ positions: position ? [position] : [], accountValue: 1000 }),
      getCachedSnapshot: () => ({ positions: [], accountValue: 1000 }),
    }),
    withPatched(tradingFactory, { getTradingService: async () => trading }),
  ];
  return { ...scenario, release: () => { releases.forEach((fn) => fn()); scenario.release(); } };
}

function assertFreshDegradation({ runtime }, startedAt) {
  assert.equal(runtime.bot.status, 'active');
  assert.equal(runtime.bot.runtime.state, 'degraded');
  assert.ok(runtime.bot.runtime.context.degradedStartedAt >= startedAt);
}

test('I1: con una fila sana de la version anterior, el primer fallo de orden no pausa el bot', async () => {
  const startedAt = Date.now();
  const scenario = setupOldRow({
    getMidPrice: async () => 100,
    openPosition: async () => { throw Object.assign(new Error('Exchange rechaza'), { exchangeRejected: true }); },
  });
  try {
    await scenario.runtime.evaluateLatest({ force: true });
    assertFreshDegradation(scenario, startedAt);
    assert.equal(scenario.runtime.bot.runtime.consecutiveFailures, 1);
  } finally {
    scenario.release();
  }
});

test('I1: con una fila sana de la version anterior, una posicion sin SL/TP se sigue protegiendo', async () => {
  const startedAt = Date.now();
  const size = 1;
  const scenario = setupOldRow({
    getProtectionOrders: async () => { throw new Error('ordenes no disponibles'); },
  }, { asset: 'BTC', side: 'long', size: String(size), entryPrice: '100' });
  const row = scenario.harness.currentRow;
  row.runtime_context_json = JSON.stringify({
    ...JSON.parse(row.runtime_context_json),
    pendingProtection: {
      asset: 'BTC', accountId: 3, side: 'long', referencePrice: 100, requestedSize: size, midPrice: 100,
      since: startedAt - 1_000, filled: true, confirmed: true, entryPrice: 100, entrySize: size, attempts: 1, missing: ['sl', 'tp'],
    },
  });
  try {
    await scenario.runtime.evaluateLatest({ force: true });
    assertFreshDegradation(scenario, startedAt);
    assert.equal(scenario.runtime.bot.runtime.context.pendingProtection.confirmed, true);
  } finally {
    scenario.release();
  }
});

test('I1: un respaldo de cache antes del fallo tampoco arrastra la fecha vieja', async () => {
  const startedAt = Date.now();
  const scenario = setupOldRow({
    getMidPrice: async () => 100,
    openPosition: async () => { throw Object.assign(new Error('Exchange rechaza'), { exchangeRejected: true }); },
  });
  const releaseBalance = withPatched(balanceCacheService, { getSnapshot: async () => { throw new Error('Balance down'); } });
  try {
    await scenario.runtime.evaluateLatest({ force: true });
    assert.ok(scenario.harness.runs.some((run) => run.action === 'fallback_cache_used'));
    assertFreshDegradation(scenario, startedAt);
  } finally {
    releaseBalance();
    scenario.release();
  }
});

// --- Activar, pausar, parar y la pausa del sistema a la vez ---

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

/** Un runtime cuyas escrituras pasan por `before(payload)`; al acabar se destruye. */
function setupRaces(t, { row = createBotRow({ status: 'paused' }), before = async () => {}, turnLimitMs } = {}) {
  const harness = createHarness(row);
  const original = botsRepository.updateRuntime;
  const written = [];
  const releaseRepo = withPatched(botsRepository, {
    updateRuntime: async (user, bot, data) => {
      await before(data);
      const result = await original(user, bot, data);
      if (result) written.push(data.status);
      return result;
    },
  });
  const releaseBalance = withPatched(balanceCacheService, { getSnapshot: async () => ({ positions: [] }) });
  const runtime = new BotRuntime(1, harness.currentRow, { turnLimitMs });
  t.after(() => { runtime.destroy(); releaseBalance(); releaseRepo(); harness.release(); });
  return { harness, runtime, written };
}

const systemPause = (runtime) => runtime._pauseBySystem({ stage: 'runtime', message: 'demasiados fallos', failures: 5 });

for (const action of ['pause', 'stop']) {
  test(`${action}() durante la escritura de activate() manda al final, sin bucle`, async (t) => {
    // Activar tarda más que pausar: comprueba la estrategia en una transacción.
    const { harness, runtime, written } = setupRaces(t, { before: (data) => data.status === 'active' && tick(20) });
    const activating = runtime.activate();
    await tick();
    await Promise.all([activating, runtime[action]()]);
    assert.equal(runtime.timer, null);
    assert.deepEqual(written, ['active', MANUAL_STATUS[action]]);
    assert.equal(harness.currentRow.status, MANUAL_STATUS[action]);
    assert.equal(runtime.bot.status, MANUAL_STATUS[action]);
    await runtime.activate();
    assert.notEqual(runtime.timer, null, 'activar otra vez sí lo arranca');
  });
}

test('un runtime destruido mientras se activa no arranca el bucle', async (t) => {
  const { runtime } = setupRaces(t, { before: () => tick(10) });
  const activating = runtime.activate();
  runtime.destroy();
  await activating;
  assert.equal(runtime.timer, null);
});

test('un activate() que falla no arranca el bucle ni impide pausar después', async (t) => {
  const { harness, runtime } = setupRaces(t, {
    before: async (data) => { if (data.status === 'active') throw new Error('DB down'); },
  });
  const activating = runtime.activate();
  activating.catch(() => {});
  await tick(); // ya comprobó la cuenta y está escribiendo
  const pausing = runtime.pause();
  await assert.rejects(activating, /DB down/);
  await pausing;
  assert.equal(runtime.timer, null);
  assert.equal(harness.currentRow.status, 'paused');
});

for (const last of ['active', 'paused']) {
  test(`la pausa del sistema y activar a la vez: si ${last} se escribe al final, el bucle lo refleja`, async (t) => {
    const { harness, runtime, written } = setupRaces(t, { row: createBotRow(), before: (data) => tick(data.status === 'active' ? 20 : 2) });
    runtime.startLoop();
    const actions = [() => systemPause(runtime), () => runtime.activate()];
    if (last === 'paused') actions.reverse();
    await Promise.all(actions.map((run) => run()));
    assert.deepEqual(written, last === 'active' ? ['paused', 'active'] : ['active', 'paused']);
    assert.equal(harness.currentRow.status, last);
    assert.equal(runtime.bot.status, last);
    assert.equal(runtime.timer !== null, last === 'active');
  });
}

test('si la pausa del sistema o la del usuario no se guardan, el bot sigue activo y evaluándose', async (t) => {
  const { harness, runtime } = setupRaces(t, {
    row: createBotRow(), before: async (data) => { if (data.status === 'paused') throw new Error('DB down'); },
  });
  const events = [];
  runtime.on('runtime_paused', () => events.push('runtime_paused'));
  runtime.startLoop();
  await systemPause(runtime);
  assert.deepEqual(events, [], 'no se anuncia una pausa que no existe');
  assert.notEqual(runtime.timer, null);
  await assert.rejects(runtime.pause(), /DB down/);
  assert.equal(harness.currentRow.status, 'active');
  assert.notEqual(runtime.timer, null);
});

test('una lectura atrasada no deja un bot activo sin evaluar: el bucle relee la base', async (t) => {
  const { runtime } = setupRaces(t, { row: createBotRow() });
  let evaluations = 0;
  runtime.evaluateLatest = async () => { evaluations += 1; };
  runtime.startLoop();
  runtime.bot.status = 'paused';
  await runtime._tick();
  assert.equal(runtime.bot.status, 'active');
  assert.equal(evaluations, 1);
  assert.notEqual(runtime.timer, null);
});

for (const action of ['pause', 'stop']) {
  test(`${action}() no espera sin límite a un activate() que no responde`, async (t) => {
    const { harness, runtime } = setupRaces(t, {
      row: createBotRow(), turnLimitMs: 40, before: (data) => data.status === 'active' && new Promise(() => {}),
    });
    runtime.activate();
    await tick();
    const startedAt = Date.now();
    await runtime[action]();
    assert.ok(Date.now() - startedAt < 500);
    assert.equal(harness.currentRow.status, MANUAL_STATUS[action]);
    assert.equal(runtime.bot.status, MANUAL_STATUS[action]);
    assert.equal(runtime.timer, null);
  });

  test(`un activate() que responde tarde no pisa ${action}()`, async (t) => {
    let finish;
    const { harness, runtime } = setupRaces(t, {
      row: createBotRow(), turnLimitMs: 40, before: (data) => data.requireUsableStrategy && new Promise((resolve) => { finish = resolve; }),
    });
    const activating = runtime.activate();
    await tick();
    await runtime[action]();
    // Esta base simulada escribe aunque ya no toque; la real lo deshace (bots.repository.test.js).
    finish();
    await activating;
    await tick(10);
    assert.equal(harness.currentRow.status, MANUAL_STATUS[action]);
    assert.equal(runtime.bot.status, MANUAL_STATUS[action]);
    assert.equal(runtime.timer, null);
  });
}

test('una pausa cuya escritura no responde avisa a tiempo, y mientras tanto no se evalúa', async (t) => {
  let finish;
  const { harness, runtime } = setupRaces(t, {
    row: createBotRow(), turnLimitMs: 40, before: () => new Promise((resolve) => { finish = resolve; }),
  });
  runtime.startLoop();
  await assert.rejects(runtime.pause(), (error) => error.status === 409 && /pausa/.test(error.message));
  assert.equal(runtime.timer, null);
  assert.equal(await runtime.evaluateLatest({ force: true }), null);
  finish();
  await tick(10);
  assert.equal(harness.currentRow.status, 'paused');
  assert.equal(runtime.bot.status, 'paused');
  assert.equal(runtime.timer, null);
});

/** Un bot activo cuya primera pausa avisa de que tarda (409); sus escrituras las decide `state.write`. */
async function setupOwedStop(t, action = 'pause') {
  const state = { attempts: 0, write: null };
  let failFirst;
  const { harness, runtime } = setupRaces(t, {
    row: createBotRow(), turnLimitMs: 30,
    before: (data) => {
      if (data.status === 'active') return undefined;
      state.attempts += 1;
      if (state.attempts === 1) return new Promise((_resolve, reject) => { failFirst = reject; });
      return state.write?.();
    },
  });
  runtime.stopRetryMs = 5;
  runtime.startLoop();
  await assert.rejects(runtime[action](), { status: 409 });
  return { harness, runtime, state, failFirst: () => failFirst(new Error('DB down')) };
}

for (const action of ['pause', 'stop']) {
  test(`${action}() que avisó con un 409 y luego no se guarda se reintenta hasta guardarse`, async (t) => {
    const { harness, runtime, state, failFirst } = await setupOwedStop(t, action);
    state.write = () => { if (state.attempts < 4) throw new Error('DB down'); };
    failFirst();
    await tick(1);
    assert.equal(harness.currentRow.status, 'active');
    assert.equal(runtime.timer, null, 'mientras tanto no se evalúa');
    assert.equal(await runtime.evaluateLatest({ force: true }), null);
    await tick(120);
    assert.equal(state.attempts, 4);
    assert.equal(harness.currentRow.status, MANUAL_STATUS[action]);
    assert.equal(runtime.bot.status, MANUAL_STATUS[action]);
    assert.equal(runtime.timer, null);
  });
}

test('repetir una pausa pendiente y que falle al momento no la cancela', async (t) => {
  const { harness, runtime, state, failFirst } = await setupOwedStop(t);
  let down = true;
  state.write = () => { if (down) throw new Error('DB down'); };
  failFirst();
  await assert.rejects(runtime.pause(), /DB down/);
  assert.equal(runtime.timer, null);
  down = false;
  await tick(60);
  assert.equal(harness.currentRow.status, 'paused');
});

test('activar cancela los reintentos de una pausa pendiente', async (t) => {
  const { harness, runtime, state, failFirst } = await setupOwedStop(t);
  failFirst();
  await runtime.activate();
  const { attempts } = state;
  await tick(60);
  assert.equal(state.attempts, attempts);
  assert.equal(harness.currentRow.status, 'active');
  assert.notEqual(runtime.timer, null);
});

test('ningún reintento de la pausa sobrevive a destroy()', async (t) => {
  const { runtime, state, failFirst } = await setupOwedStop(t);
  state.write = () => { throw new Error('DB down'); };
  failFirst();
  await tick(1);
  runtime.destroy();
  const { attempts } = state;
  await tick(60);
  assert.equal(state.attempts, attempts);

  const other = await setupOwedStop(t);
  other.runtime.destroy();
  other.failFirst(); // la escritura falla cuando ya no se usa
  await tick(60);
  assert.equal(other.state.attempts, 1);
});

test('una pausa adelantada por otra escritura cuya comprobación posterior falla también se reintenta', async (t) => {
  const { harness, runtime, state, failFirst } = await setupOwedStop(t);
  const releaseRepo = withPatched(botsRepository, { getById: async () => { throw new Error('DB down'); } });
  t.after(releaseRepo);
  state.write = () => { if (state.attempts < 3) throw new Error('DB down'); };
  const second = runtime.pause(); // quita el turno a la primera
  second.catch(() => {});
  failFirst();
  await tick(120);
  assert.equal(harness.currentRow.status, 'paused');
  assert.equal(runtime.timer, null);
});

for (const [name, stops] of [['sin SL/TP', {}], ['con SL/TP', { stop_loss_pct: 1, take_profit_pct: 2 }]]) {
  for (const at of ['estrategia', 'cuenta']) {
    test(`una evaluación en curso no abre nada tras pedir la pausa, aunque no se haya guardado (${name}, ${at})`, async () => {
      let pausing;
      let orders = 0;
      let runtime;
      const requestPause = () => { pausing = runtime.pause(); };
      const scenario = setupRunnerScenario(createBotRow(stops), async () => {
        if (at === 'estrategia') requestPause();
        return { signal: { type: 'long' } };
      });
      ({ runtime } = scenario);
      const original = botsRepository.updateRuntime;
      let save;
      const saved = new Promise((resolve) => { save = resolve; });
      const releases = [
        withPatched(botsRepository, {
          updateRuntime: async (user, bot, data) => {
            if (data.status === 'paused') await saved;
            return original(user, bot, data);
          },
        }),
        withPatched(tradingFactory, {
          getTradingService: async () => {
            if (at === 'cuenta') requestPause();
            return { getMidPrice: async () => 100, openPosition: async () => { orders += 1; return {}; }, setSLTP: async () => ({}) };
          },
        }),
      ];
      try {
        await runtime.evaluateLatest({ force: true });
        save();
        await pausing;
        assert.equal(orders, 0);
        assert.equal(scenario.harness.currentRow.status, 'paused');
        assert.equal(JSON.parse(scenario.harness.currentRow.runtime_context_json).pendingProtection, undefined);
        assert.equal(runtime.timer, null);
      } finally {
        runtime.destroy();
        releases.forEach((release) => release());
        scenario.release();
      }
    });
  }
}

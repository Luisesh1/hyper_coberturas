/**
 * Un BotRuntime entero contra el Hyperliquid de mentira (fake-exchange.js), con
 * la base en memoria. Para comparar las órdenes que envía un bot vela a vela.
 * Funciona igual con el código anterior a la ejecución `parity`: así se grabaron
 * las llamadas de referencia de los bots `legacy`.
 */
const { BotRuntime } = require('../../src/services/bot.service');
const botsRepository = require('../../src/repositories/bots.repository');
const versionsRepository = require('../../src/repositories/strategy-versions.repository');
const marketDataService = require('../../src/services/market-data.service');
const strategyEngine = require('../../src/services/strategy-engine.service');
const balanceCacheService = require('../../src/services/balance-cache.service');
const tradingFactory = require('../../src/services/trading.factory');
const TradingService = require('../../src/services/trading.service');

const HOUR = 3_600_000;

function botRow(overrides = {}) {
  return {
    id: 21,
    user_id: 1,
    strategy_id: 7,
    strategy_version_id: 5,
    managed_position_json: null,
    hyperliquid_account_id: 3,
    asset: 'ETH',
    timeframe: '1h',
    params_json: '{}',
    leverage: 5,
    margin_mode: 'cross',
    size: 1000,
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
    created_at: 1,
    updated_at: 1,
    ...overrides,
  };
}

/**
 * `exchange`: de createFakeExchange. `decide(step, candles, context)`: lo que
 * devuelve el ejecutor de estrategias en cada evaluación. `version`: la versión fijada.
 * `recentCandles`: velas en punto que acaban justo antes de ahora (las de hoy
 * incluidas); sin ello, de hace 2000 h. `closeAt(time)`: el cierre de la vela que
 * empieza en `time`; sin ello, el precio medio de ahora. `accountValue`: el valor de la
 * cuenta que da el saldo (10 000; null, como si no llegara).
 */
function createBotHarness(t, { exchange, row = {}, decide, version = {}, recentCandles = false, closeAt = null, accountValue = 10_000 }) {
  let current = botRow(row);
  const runs = [];
  const mock = (object, name, fn) => t.mock.method(object, name, fn);

  mock(botsRepository, 'getById', async () => current);
  mock(botsRepository, 'updateRuntime', async (_userId, _botId, payload) => {
    if (payload.onlyIfActive && current.status !== 'active') return null;
    const { pendingProtection } = JSON.parse(current.runtime_context_json);
    const { pendingProtection: _ignored, ...context } = JSON.parse(payload.runtimeContextJson);
    current = {
      ...current,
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
    };
    return current;
  });
  mock(botsRepository, 'updatePendingProtection', async (_userId, _botId, marker, now, operatedCandle = null) => {
    const { pendingProtection: _old, ...context } = JSON.parse(current.runtime_context_json);
    current = {
      ...current,
      runtime_context_json: JSON.stringify(marker ? { ...context, pendingProtection: marker } : context),
      last_candle_at: operatedCandle ? Math.max(current.last_candle_at || 0, operatedCandle) : current.last_candle_at,
      updated_at: now ?? current.updated_at,
    };
    return current;
  });
  mock(botsRepository, 'updateManagedPosition', async (_userId, _botId, record, now, { onlyIfActive = false } = {}) => {
    if (onlyIfActive && current.status !== 'active') return null;
    current = { ...current, managed_position_json: record, updated_at: now };
    return current;
  });
  mock(botsRepository, 'updateLastError', async (_userId, _botId, lastError, now, { onlyIfInactive = false } = {}) => {
    if (onlyIfInactive && current.status === 'active') return null;
    current = { ...current, last_error: lastError, updated_at: now };
    return current;
  });
  mock(botsRepository, 'appendRun', async (_userId, botId, payload) => {
    const stored = {
      id: runs.length + 1,
      bot_instance_id: botId,
      status: payload.status,
      action: payload.action,
      signal_json: payload.signalJson,
      candle_time: payload.candleTime,
      price: payload.price,
      details_json: payload.detailsJson,
      created_at: payload.createdAt,
    };
    runs.push(stored);
    return stored;
  });
  if (botsRepository.updateStrategyState) {
    mock(botsRepository, 'updateStrategyState', async (_userId, _botId, state) => {
      if (current.status !== 'active') return null;
      current = { ...current, strategy_state_json: state };
      return current;
    });
  }
  mock(versionsRepository, 'getById', async () => ({
    id: 5, strategyId: 7, scriptSource: 'x', params: {}, indicators: [], contract: 'legacy', ...version,
  }));

  // Velas de 1 h que terminan una hora antes de ahora; cada paso añade una.
  const start = recentCandles ? (Math.floor(Date.now() / HOUR) * HOUR) - (305 * HOUR) : Date.now() - (2_000 * HOUR);
  let step = 0;
  const candles = () => Array.from({ length: 300 }, (_item, index) => {
    const time = start + ((step + index) * HOUR);
    const close = closeAt?.(time) ?? exchange.state.mid;
    return { time, closeTime: time + HOUR - 1, open: close, high: close, low: close, close, volume: 1, trades: 1 };
  });
  mock(marketDataService, 'getCandles', async () => candles());
  mock(marketDataService, 'getCachedCandles', () => null);

  const snapshot = () => {
    const held = exchange.position();
    return {
      accountValue: accountValue ?? undefined,
      positions: held ? [{
        asset: 'ETH', side: held.side, size: String((held.side === 'long' ? 1 : -1) * held.qty), entryPrice: String(held.entryPrice),
      }] : [],
      openOrders: [],
    };
  };
  mock(balanceCacheService, 'getSnapshot', async () => snapshot());
  mock(balanceCacheService, 'getCachedSnapshot', () => null);
  mock(balanceCacheService, 'refreshSnapshot', async () => {});

  const trading = new TradingService(1, { id: 3, alias: 'bots' }, exchange.hl, { notifyTradeOpen() {}, notifyTradeClose() {} });
  mock(tradingFactory, 'getTradingService', async () => trading);
  mock(strategyEngine, 'validateStrategy', async (request) => decide(step, request));
  if (strategyEngine.describeStrategy) {
    mock(strategyEngine, 'describeStrategy', async () => ({ contract: version.contract ?? 'legacy', data: { extra: [], warmup: 300 }, params: {}, plots: {} }));
  }

  const runtime = new BotRuntime(1, current, { tg: null });
  t.after(() => runtime.destroy());
  return {
    runtime,
    runs,
    get row() { return current; },
    set row(value) { current = value; },
    /** Evalúa la vela siguiente. */
    async next() {
      step += 1;
      return runtime.evaluateLatest({ force: true });
    },
    /** Vuelve a evaluar la misma vela, como tras un reinicio. */
    async again(target = runtime) {
      return target.evaluateLatest();
    },
    /** Un runtime nuevo sobre la misma fila, como tras reiniciar el servidor. */
    restart() {
      const next = new BotRuntime(1, current, { tg: null });
      t.after(() => next.destroy());
      return next;
    },
  };
}

module.exports = { HOUR, botRow, createBotHarness };

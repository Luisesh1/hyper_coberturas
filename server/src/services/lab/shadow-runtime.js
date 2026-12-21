/**
 * Bots en sombra: una versión corre sobre las velas reales de Hyperliquid según se
 * cierran, con capital simulado y sin cuenta. La estrategia decide en el ejecutor
 * aislado (carril `live`, el de los bots), reducer.js convierte sus intenciones en
 * acciones y el simulador del backtest (strategy-runner/simulator.js) las aplica: lo
 * mismo que un backtest y que el operador real (live-operator.js), cambiando solo
 * quién ejecuta.
 *
 * Nunca llega al exchange: este módulo no importa nada que opere o firme (lo
 * comprueba shadow-runtime.test.js), las sombras no tienen cuenta (CHECK de la
 * migración 070) y los bots `live` no las ven (bots.repository.js, bot.registry.js).
 * Lo único que pide fuera son datos públicos: velas, funding y decimales del activo.
 *
 * Velas perdidas. Cada sombra guarda `cursor`, la apertura de la última vela ya
 * contada. Tras una caída se leen las siguientes y se procesan en orden, sin saltar
 * ninguna, hasta MAX_CANDLES_PER_TURN por repaso. Las que Hyperliquid ya no tiene
 * (conserva unas 5.000 por temporalidad) o que nunca existieron quedan en `gaps`
 * ({ from, to, missingCandles, reason, detectedAt }, `to` excluido): ese periodo no
 * cuenta como evidencia (shadowEvidence, operationsFromShadow).
 *
 * Estado (bot_instances.shadow_state_json), se escribe entero con cada vela:
 *   { version, startedAt, stoppedAt?, cursor, lastCandleTime, processedCandles,
 *     costs: { feeBps, slippageBps }, market: { szDecimals, minOrderUsd } | null,
 *     simulator (snapshot), strategy (`state` de una v2), trades, droppedTrades,
 *     gaps, funding: { complete, incompleteFrom }, failures, lastStep }
 *
 * Carga: un solo repaso para todas las sombras, una a una y una vela cada vez; solo
 * lee velas cuando ya debería haber cerrado una. Ocupa como mucho un hueco del carril
 * `live`, que tiene dos.
 */
const { EventEmitter } = require('node:events');
const config = require('../../config');
const logger = require('../logger.service');
const marketDataService = require('../market-data.service');
const strategyEngine = require('../strategy-engine.service');
const fundingService = require('./funding.service');
const runInputs = require('./run-inputs.service');
const policyService = require('./lab-policy.service');
const versionsService = require('./strategy-versions.service');
const versionsRepository = require('../../repositories/strategy-versions.repository');
const shadowRepository = require('../../repositories/shadow-bots.repository');
const { assertListed } = require('./listed-assets');
const { operationsFromShadow } = require('./operations');
const { parse, startShadowSchema } = require('../../schemas/lab.schema');
const { createSimulator, round } = require('../../strategy-runner/simulator');
const { normalizeSizing } = require('../../strategy-runner/contract/reducer');
const { legacyToIntents } = require('../../strategy-runner/contract/legacy-adapter');
const { NotFoundError } = require('../../errors/app-error');

const STATE_VERSION = 1;
const LANE = 'live';
// Las velas que ve la estrategia como mínimo, como un bot.
const BASE_CANDLES = 300;
// Por sombra y repaso: tras una caída larga se recupera en varios, sin acaparar.
const MAX_CANDLES_PER_TURN = 50;
// Una vela se procesa este tiempo después de cerrarse: ya está publicada.
const SETTLE_MS = 30_000;
const MAX_TRADES = 500;
const MAX_GAPS = 200;
// Fallos seguidos de la estrategia en la misma vela antes de pararla (sin saltarla).
const MAX_STRATEGY_FAILURES = 3;
const MAX_CACHED = 100;
// Costes si no se indican: los que propone el Laboratorio para un experimento
// (client/src/pages/Lab/lib/runConfig.js). Una sombra a 0 no cuenta como evidencia.
const DEFAULT_FEE_BPS = 4.5;
const DEFAULT_SLIPPAGE_BPS = 2;

const emitter = new EventEmitter();
const versions = new Map(); // `${userId}:${versionId}` → versión (inmutable)
const definitions = new Map(); // versionId → lo que declara una v2
let timer = null;
let running = null;
let stopping = false; // al apagar: se acaba la vela en curso y no se empieza otra

const toNumber = (value) => (value == null ? null : Number(value));
const remember = (cache, key, value) => {
  if (cache.size >= MAX_CACHED) cache.clear();
  cache.set(key, value);
  return value;
};

function parseState(value) {
  if (!value) return null;
  return typeof value === 'string' ? JSON.parse(value) : value;
}

/** Apertura de la primera vela que se cierra en `startedAt` o después. */
const firstOpenAfter = (startedAt, interval) => Math.ceil((startedAt - interval + 1) / interval) * interval;

/** Apertura de la próxima vela que toca contar. */
function expectedOpen(state, interval) {
  return state.cursor == null ? firstOpenAfter(state.startedAt, interval) : state.cursor + interval;
}

const isClosed = (candle, now) => candle.closeTime + SETTLE_MS <= now;

// ── Lo que se enseña ─────────────────────────────────────────────────────────

function publicPosition(simulator) {
  const position = simulator?.position;
  if (!position) return null;
  return {
    side: position.side,
    qty: position.qty,
    entryPrice: position.entryPrice,
    entryTime: position.entryTime,
    stop: position.risk?.stopPrice ?? null,
    takeProfit: position.risk?.takeProfitPrice ?? null,
  };
}

/** La sombra para la API y los avisos. `shadowState` lleva el estado entero: es del dueño. */
function mapShadow(row) {
  if (!row) return null;
  const state = parseState(row.shadow_state_json) ?? {};
  return {
    id: row.id,
    userId: row.user_id,
    mode: 'shadow',
    strategyId: row.strategy_id,
    strategyName: row.strategy_name,
    version: { id: row.strategy_version_id, number: row.strategy_version_number },
    executionProfile: row.execution_profile,
    account: null,
    asset: row.asset,
    timeframe: row.timeframe,
    sizingMode: row.sizing_mode,
    sizeUsd: Number(row.size),
    pctEquity: toNumber(row.pct_equity),
    leverage: Number(row.leverage),
    marginMode: row.margin_mode,
    stopLossPct: toNumber(row.stop_loss_pct),
    takeProfitPct: toNumber(row.take_profit_pct),
    status: row.status,
    runtime: { state: row.runtime_state, systemPauseReason: row.system_pause_reason ?? null },
    lastError: row.last_error ?? null,
    lastCandleAt: toNumber(row.last_candle_at),
    lastEvaluatedAt: toNumber(row.last_evaluated_at),
    createdByGrantId: row.created_by_grant_id ?? null,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    shadow: {
      equityUsd: Number(row.shadow_equity_usd),
      realizedPnl: round(state.simulator?.realizedPnl ?? 0, 4) || 0,
      position: publicPosition(state.simulator),
      startedAt: state.startedAt ?? null,
      stoppedAt: state.stoppedAt ?? null,
      processedCandles: state.processedCandles ?? 0,
      costs: state.costs ?? null,
      gaps: state.gaps ?? [],
      funding: state.funding ?? null,
      droppedTrades: state.droppedTrades ?? 0,
      lastStep: state.lastStep ?? null,
    },
    shadowState: state,
  };
}

/** Lo que va por el WebSocket: sin código, parámetros ni operaciones. */
function summary(bot) {
  const { shadow } = bot;
  return {
    id: bot.id,
    strategyId: bot.strategyId,
    versionId: bot.version.id,
    asset: bot.asset,
    timeframe: bot.timeframe,
    status: bot.status,
    lastCandleAt: bot.lastCandleAt,
    lastError: bot.lastError,
    equityUsd: shadow.equityUsd,
    realizedPnl: shadow.realizedPnl,
    position: shadow.position,
    gaps: shadow.gaps.length,
  };
}

/** `listener(userId, payload)`. Devuelve la función que lo quita. */
function subscribe(listener) {
  emitter.on('event', listener);
  return () => emitter.off('event', listener);
}

/** Nunca lanza: un aviso perdido no puede deshacer una vela ya guardada. */
function publish(event, bot) {
  try {
    emitter.emit('event', bot.userId, { type: 'shadow_event', event, shadow: summary(bot) });
  } catch (err) {
    logger.warn('shadow_event_failed', { botId: bot.id, error: err.message });
  }
}

// ── Alta y baja ──────────────────────────────────────────────────────────────

async function getShadow(userId, botId) {
  const id = Number(botId);
  const row = Number.isSafeInteger(id) && id > 0 ? await shadowRepository.getById(userId, id) : null;
  if (!row) throw new NotFoundError('Sombra no encontrada');
  return mapShadow(row);
}

async function listShadows(userId) {
  return (await shadowRepository.listByUser(userId)).map(mapShadow);
}

/**
 * Inicia una sombra de la versión `versionId` con `config` (activo, temporalidad,
 * tamaño, apalancamiento, margen, SL/TP y costes) y `equityUsd` de capital simulado.
 * `tokenId`: la aplicación (MCP) que la inicia. Una versión ajena es un 404; con
 * las sombras activas que admite lab_policy (5), 400. Sin costes, los del Laboratorio.
 */
async function startShadow(userId, input = {}) {
  const { versionId, config: shadow, equityUsd, tokenId } = parse(startShadowSchema, input);
  const version = await versionsService.getVersion(userId, versionId);
  assertListed(shadow.asset);
  const sizingMode = shadow.sizingMode ?? 'usd';
  const now = Date.now();
  const id = await shadowRepository.create(userId, {
    strategyId: version.strategyId,
    strategyVersionId: version.id,
    asset: shadow.asset,
    timeframe: shadow.timeframe,
    leverage: shadow.leverage ?? 1,
    marginMode: shadow.marginMode ?? 'cross',
    sizingMode,
    // La columna no admite nulos: con % del capital no se usa.
    sizeUsd: shadow.sizeUsd ?? 0,
    pctEquity: sizingMode === 'pct_equity' ? shadow.pctEquity : null,
    stopLossPct: shadow.stopLossPct ?? null,
    takeProfitPct: shadow.takeProfitPct ?? null,
    equityUsd,
    grantId: tokenId ?? null,
    now,
    state: {
      version: STATE_VERSION,
      startedAt: now,
      cursor: null,
      lastCandleTime: null,
      processedCandles: 0,
      costs: { feeBps: shadow.feeBps ?? DEFAULT_FEE_BPS, slippageBps: shadow.slippageBps ?? DEFAULT_SLIPPAGE_BPS },
      market: null,
      simulator: null,
      strategy: null,
      trades: [],
      droppedTrades: 0,
      gaps: [],
      funding: { complete: true, incompleteFrom: null },
      failures: null,
      lastStep: null,
    },
  }, { maxActive: (await policyService.getPolicy()).maxActiveShadows });
  const bot = await getShadow(userId, id);
  publish('started', bot);
  return bot;
}

/** La detiene: deja de evaluar y conserva todo como evidencia. Ajena o inexistente, 404. */
async function stopShadow(userId, botId) {
  const id = Number(botId);
  const stopped = Number.isSafeInteger(id) && id > 0 ? await shadowRepository.stop(userId, id, Date.now()) : null;
  if (!stopped) throw new NotFoundError('Sombra no encontrada');
  const bot = await getShadow(userId, id);
  publish('stopped', bot);
  return bot;
}

// ── Evidencia ────────────────────────────────────────────────────────────────

/**
 * Lo que la sombra aporta para pasar a real (tarea 2): tiempo activo y operaciones
 * cerradas, sin lo que toca un hueco. `fundingComplete: false`: alguna vela se
 * simuló sin el funding completo.
 */
function shadowEvidence(bot, { now = Date.now() } = {}) {
  const state = bot.shadowState ?? parseState(bot.shadow_state_json) ?? {};
  const startedAt = state.startedAt ?? Number(bot.createdAt ?? bot.created_at);
  const end = state.stoppedAt ?? now;
  const gaps = state.gaps ?? [];
  const gapMs = gaps.reduce((total, gap) => total + Math.max(0, Math.min(gap.to, end) - Math.max(gap.from, startedAt)), 0);
  const operations = operationsFromShadow({ shadowState: state });
  return {
    activeMs: Math.max(0, end - startedAt - gapMs),
    gapMs,
    hasGaps: gaps.length > 0,
    gaps,
    closedOperations: operations.filter(({ status, evidence }) => status === 'closed' && evidence).length,
    fundingComplete: state.funding?.complete !== false,
  };
}

// ── Una vela ─────────────────────────────────────────────────────────────────

async function loadVersion(userId, versionId) {
  const key = `${userId}:${versionId}`;
  const known = versions.get(key);
  if (known) return known;
  const version = await versionsRepository.getById(userId, versionId);
  if (!version) throw new NotFoundError('Versión no encontrada');
  return remember(versions, key, version);
}

async function loadDefinition(version) {
  const known = definitions.get(version.id);
  if (known) return known;
  const described = await strategyEngine.describeStrategy({
    source: version.scriptSource, customIndicators: version.indicators, lane: LANE,
  });
  return remember(definitions, version.id, described);
}

function simulatorFor(row, state, contract) {
  const sizing = normalizeSizing({
    contract,
    sizingMode: row.sizing_mode,
    sizeUsd: Number(row.size),
    pctEquity: toNumber(row.pct_equity),
    stopLossPct: toNumber(row.stop_loss_pct),
    takeProfitPct: toNumber(row.take_profit_pct),
    ...state.market,
  });
  const simulator = createSimulator({
    sizing: { ...sizing, equity: Number(row.shadow_equity_usd), leverage: Number(row.leverage), marginMode: row.margin_mode },
    costs: { feeRate: state.costs.feeBps / 10_000, slippageRate: state.costs.slippageBps / 10_000 },
  });
  if (state.simulator) simulator.restore(state.simulator);
  return simulator;
}

/** Funding de las velas `[from, to]`. Si no se puede saber, se sigue y se anota. */
async function loadRates(row, from, to) {
  try {
    return await fundingService.loadFunding({ asset: row.asset, from, to, lane: 'batch', userId: row.user_id });
  } catch (error) {
    logger.warn('shadow_funding_failed', { botId: row.id, error: error.message });
    return { rates: [], complete: false };
  }
}

/** Series extra de una v2, ya cerradas, hasta la última vela del lote. */
async function loadExtraSeries(row, definition, until, now) {
  const extra = [];
  for (const series of definition.data.extra) {
    const interval = marketDataService.TIMEFRAME_TO_MS[series.timeframe];
    const candles = await marketDataService.getCandles(series.asset ?? row.asset, series.timeframe, {
      startTime: until - ((definition.data.warmup + MAX_CANDLES_PER_TURN) * interval), endTime: until,
    });
    extra.push({ ...series, candles: candles.filter((candle) => isClosed(candle, now)) });
  }
  return extra;
}

/** Lo que decide la estrategia con la posición simulada: intenciones y, en v2, su `state`. */
async function evaluate({ row, version, definition, simulator, visible, candle, state, extra }) {
  const { position } = simulator;
  const interval = marketDataService.TIMEFRAME_TO_MS[row.timeframe];
  const barsSinceEntry = position ? Math.max(0, Math.ceil(((candle.closeTime - position.entryTime) / interval) - 1e-9)) : null;
  if (version.contract !== 'v2') {
    const result = await strategyEngine.validateStrategy({
      lane: LANE,
      source: version.scriptSource,
      context: {
        market: { candles: visible },
        account: { position: position && { ...position, entryBarsAgo: barsSinceEntry } },
        params: version.params,
      },
      customIndicators: version.indicators,
    });
    const signal = result?.signal && typeof result.signal === 'object' ? result.signal : { type: 'hold' };
    return { intents: legacyToIntents(signal, position && { side: position.side }), strategy: null };
  }
  const result = await strategyEngine.validateStrategy({
    lane: LANE,
    contract: 'v2',
    source: version.scriptSource,
    customIndicators: version.indicators,
    context: {
      market: { candles: visible },
      position: position && {
        side: position.side,
        qty: position.qty,
        entryPrice: position.entryPrice,
        entryTime: position.entryTime,
        stop: position.risk.stopPrice,
        takeProfit: position.risk.takeProfitPrice,
      },
      equity: round(Number(row.shadow_equity_usd) + simulator.estimatePnl(candle.close), 4),
      barsSinceEntry,
      params: version.params,
      state: state.strategy ?? {},
      extraSeries: extra.map((series) => ({
        ...series,
        candles: series.candles.filter((item) => item.closeTime <= candle.closeTime).slice(-definition.data.warmup),
      })),
    },
  });
  return { intents: result?.intents ?? [], strategy: result?.state ?? null };
}

function addGap(gaps, gap) {
  const last = gaps.at(-1);
  if (last && last.to === gap.from && last.reason === gap.reason) {
    return [...gaps.slice(0, -1), { ...last, to: gap.to, missingCandles: last.missingCandles + gap.missingCandles }];
  }
  return [...gaps, gap].slice(-MAX_GAPS);
}

function gapBetween(from, to, interval, now) {
  return { from, to, missingCandles: Math.round((to - from) / interval), reason: 'missing_candles', detectedAt: now };
}

function withTrades(state, trades) {
  if (!trades.length) return state;
  const all = [...state.trades, ...trades];
  const dropped = Math.max(0, all.length - MAX_TRADES);
  return { ...state, trades: all.slice(dropped), droppedTrades: (state.droppedTrades ?? 0) + dropped };
}

const isRunnerDown = (error) => error?.code === 'RUNNER_UNAVAILABLE' && error.reason !== 'killed';

/**
 * Avanza una sombra todo lo que pueda en este repaso. Devuelve cuántas velas contó
 * (procesadas o en un hueco). No lanza por un fallo de la estrategia: lo anota.
 */
async function processShadow({ userId, id }) {
  let row = await shadowRepository.getById(userId, id);
  if (!row || row.status !== 'active') return 0;
  let state = parseState(row.shadow_state_json);
  const interval = marketDataService.TIMEFRAME_TO_MS[row.timeframe];
  const now = Date.now();
  let expected = expectedOpen(state, interval);
  if (!isClosed({ closeTime: expected + interval - 1 }, now)) return 0;

  const version = await loadVersion(userId, row.strategy_version_id);
  const definition = version.contract === 'v2' ? await loadDefinition(version) : null;
  const limit = definition ? Math.max(BASE_CANDLES, definition.data.warmup) : BASE_CANDLES;
  if (!state.market) {
    state = { ...state, market: await runInputs.loadMarketLimits({ asset: row.asset, datasource: 'hyperliquid' }, { lane: 'batch', userId }) };
  }

  const endTime = expected + ((MAX_CANDLES_PER_TURN - 1) * interval);
  const fetched = await marketDataService.getCandles(row.asset, row.timeframe, {
    startTime: expected - (limit * interval), endTime: Math.min(now, endTime),
  });
  const byTime = new Map(fetched.filter((candle) => isClosed(candle, now)).map((candle) => [candle.time, candle]));
  const closed = [...byTime.values()].sort((a, b) => a.time - b.time);
  const pending = closed.filter((candle) => candle.time >= expected);
  let counted = 0;
  const save = async (next, lastCandleAt) => {
    const saved = await shadowRepository.saveStep(userId, id, {
      expectedCursor: state.cursor ?? null, state: next, lastCandleAt, now: Date.now(),
    });
    if (saved) state = next;
    return Boolean(saved);
  };

  if (!pending.length) {
    // Toda la ventana debería estar y no hay nada. Si Hyperliquid sí da velas
    // posteriores, estas ya no existen: hueco. Si no da ninguna, se espera.
    if (!isClosed({ closeTime: endTime + interval - 1 }, now)) return 0;
    const recent = await marketDataService.getCandles(row.asset, row.timeframe, { limit: 10 });
    if (!recent.some((candle) => candle.time > endTime)) return 0;
    const gap = gapBetween(expected, endTime + interval, interval, now);
    return (await save({ ...state, cursor: endTime, gaps: addGap(state.gaps, gap) }, null)) ? gap.missingCandles : 0;
  }

  const funding = await loadRates(row, pending[0].time, pending.at(-1).closeTime);
  const extra = definition?.data.extra.length ? await loadExtraSeries(row, definition, pending.at(-1).closeTime, now) : [];
  for (const candle of pending) {
    if (stopping) break;
    let next = state;
    if (candle.time > expected) {
      next = { ...next, gaps: addGap(next.gaps, gapBetween(expected, candle.time, interval, now)) };
    }
    const simulator = simulatorFor(row, next, version.contract);
    const closedTrades = simulator.onCandle(candle, funding.rates.filter((rate) => rate.time <= candle.closeTime));
    const visible = closed.filter((item) => item.time <= candle.time).slice(-limit);
    let decision;
    try {
      decision = await evaluate({ row, version, definition, simulator, visible, candle, state: next, extra });
    } catch (error) {
      if (isRunnerDown(error)) {
        logger.warn('shadow_runner_unavailable', { botId: id, error: error.message });
        break;
      }
      const failures = state.failures?.cursor === candle.time ? state.failures.count + 1 : 1;
      const halt = failures >= MAX_STRATEGY_FAILURES;
      const message = `La estrategia falló en la vela de ${new Date(candle.closeTime).toISOString()}: ${error.message}`;
      const failed = { ...state, failures: { cursor: candle.time, count: failures, error: error.message } };
      if (await shadowRepository.recordFailure(userId, id, { expectedCursor: state.cursor ?? null, state: failed, error: message, halt, now: Date.now() })) {
        state = failed;
        if (halt) publish('error', await getShadow(userId, id));
      }
      logger.warn('shadow_strategy_failed', { botId: id, failures, error: error.message });
      break;
    }
    const { actions, rejected } = simulator.reduce(decision.intents, candle);
    const { failed, trades } = simulator.apply(actions, candle);
    next = withTrades({
      ...next,
      simulator: simulator.snapshot(),
      strategy: decision.strategy,
      cursor: candle.time,
      lastCandleTime: candle.closeTime,
      processedCandles: (next.processedCandles ?? 0) + 1,
      funding: funding.complete || next.funding?.complete === false ? next.funding : { complete: false, incompleteFrom: candle.time },
      failures: null,
      lastStep: {
        candleTime: candle.closeTime,
        actions: actions.map(({ type, side }) => ({ type, ...(side && { side }) })),
        rejected: rejected.map(({ code }) => code),
        failed: failed.map(({ code }) => code),
      },
    }, [...closedTrades, ...trades]);
    if (!(await save(next, candle.closeTime))) break; // detenida, o la contó otro
    counted += Math.round((candle.time - expected) / interval) + 1;
    expected = candle.time + interval;
    await new Promise((resolve) => { setImmediate(resolve); });
  }
  if (counted) {
    row = await shadowRepository.getById(userId, id);
    if (row) publish('updated', mapShadow(row));
  }
  return counted;
}

// ── Repaso ───────────────────────────────────────────────────────────────────

/** Un repaso de todas las sombras activas a las que les toca vela. Nunca lanza. */
function runOnce() {
  if (running) return running;
  running = (async () => {
    const now = Date.now();
    for (const item of await shadowRepository.listActive()) {
      if (stopping) break;
      const interval = marketDataService.TIMEFRAME_TO_MS[item.timeframe];
      const next = item.cursor == null ? firstOpenAfter(item.createdAt, interval) : item.cursor + interval;
      if (!interval || !isClosed({ closeTime: next + interval - 1 }, now)) continue;
      try {
        await processShadow(item);
      } catch (error) {
        logger.warn('shadow_turn_failed', { botId: item.id, error: error.message });
      }
    }
  })().catch((error) => {
    logger.warn('shadow_scan_failed', { error: error.message });
  }).finally(() => {
    running = null;
  });
  return running;
}

function start() {
  if (timer) return;
  stopping = false;
  timer = setInterval(runOnce, config.intervals.botEvalMs);
  timer.unref?.();
  runOnce();
}

/** Deja de repasar y espera al repaso en curso. Lo hecho ya está guardado vela a vela. */
async function stop() {
  stopping = true;
  clearInterval(timer);
  timer = null;
  await running;
}

/** Olvida lo que tiene en memoria, como tras reiniciar. Para las pruebas. */
function forget() {
  versions.clear();
  definitions.clear();
}

module.exports = {
  DEFAULT_FEE_BPS,
  DEFAULT_SLIPPAGE_BPS,
  MAX_CANDLES_PER_TURN,
  _forget: forget,
  _publishForTests: publish,
  getShadow,
  listShadows,
  mapShadow,
  operationsFromShadow,
  runOnce,
  shadowEvidence,
  start,
  startShadow,
  stop,
  stopShadow,
  subscribe,
};

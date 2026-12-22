/**
 * Bots en sombra: una versión corre sobre las velas reales de Hyperliquid según se
 * cierran, con capital simulado y sin cuenta. La estrategia decide en el ejecutor
 * aislado, reducer.js convierte sus intenciones en acciones y el simulador del
 * backtest (strategy-runner/simulator.js) las aplica: lo mismo que un backtest y que
 * el operador real (live-operator.js), cambiando solo quién ejecuta.
 *
 * Nunca llega al exchange: este módulo no carga nada que opere o firme (lo
 * comprueba shadow-runtime.test.js), las sombras no tienen cuenta (CHECK de la
 * migración 070) y los bots `live` no las ven (bots.repository.js, bot.registry.js).
 * Lo único que pide fuera son datos públicos: velas, funding y decimales del activo.
 *
 * Dos repasos, para que una sombra que se pone al día no retrase a nadie:
 *   - Al día (runOnce, cada botEvalMs): las sombras a las que solo les falta la vela
 *     recién cerrada y ya tienen sus velas en memoria. Esa vela va por el carril
 *     `live` del ejecutor, como un bot, y solo pide las velas nuevas, por la caché de
 *     velas y hasta la última cerrada (la misma petición para todas las del activo).
 *     Si el cupo de Hyperliquid pasa de la parte del historial, espera al siguiente
 *     repaso: las coberturas van antes.
 *   - Atrasadas (catchUp, en paralelo y de una en una): tras una caída, una sombra
 *     nueva o sin velas en memoria. Todas sus velas, también la última, van por el
 *     carril `batch`, que cede la máquina (governor.js), y las lecturas por la cola y el
 *     cupo del historial de Hyperliquid, que dejan paso a coberturas y bots. Como
 *     mucho MAX_BACKLOG_CANDLES_PER_PASS velas entre todas por repaso.
 *
 * Velas perdidas. Cada sombra guarda `cursor`, la apertura de la última vela ya
 * contada, y procesa las siguientes en orden, sin saltar ninguna. Hyperliquid
 * rellena las velas sin operaciones (planas, al cierre anterior, `n: 0`), pero solo
 * cuando vuelve a haber una operación: en un mercado poco líquido las últimas faltan
 * un rato (comprobado con datos públicos el 2026-12-21: ningún hueco interior en 80 h
 * de 1m de los seis activos con menos volumen, y hasta 3 h sin las últimas). Así que:
 *   - Falta una vela y hay otras después: Hyperliquid ya no la tiene (conserva unas
 *     5.000 por temporalidad). Queda en `gaps` ({ from, to, missingCandles, reason,
 *     detectedAt }, `to` excluido) y ese periodo no cuenta como evidencia
 *     (shadowEvidence, operationsFromShadow).
 *   - Faltan las últimas: mercado sin operaciones. Pasado QUIET_GRACE_MS, y si
 *     Hyperliquid está al día en ese mercado (otro activo del mismo `dex` tiene esa
 *     vela), se cuenta la vela plana que publicará después y se anota en `filled`.
 *     Cuando Hyperliquid la publica se comprueba: si no era plana (tuvo operaciones
 *     u otro precio), ese periodo queda como hueco ('filled_mismatch'); si sale de
 *     la ventana sin publicarse, también ('filled_unverified'). Más de
 *     FILL_MAX_CANDLES velas o FILL_MAX_MS seguidas sin publicar no se rellenan:
 *     cuentan como hueco ('market_silent') y la sombra lo avisa (`warning`). Así un
 *     mercado parado o retirado no suma días.
 *
 * Funding. Solo se pide cuando una vela cruza una hora que no está en memoria. Si la
 * petición falla, la vela espera al siguiente intento; si Hyperliquid aún no tiene
 * la tasa de una hora reciente, también. Solo una hora que sigue faltando pasado
 * FUNDING_WAIT_MS, con la posición abierta, deja `funding.complete = false`.
 *
 * Estado (bot_instances.shadow_state_json), se escribe con cada vela y ocupa como
 * mucho MAX_STATE_BYTES:
 *   { version, startedAt, stoppedAt?, cursor, lastCandleTime, processedCandles,
 *     costs: { feeBps, slippageBps }, market: { szDecimals, minOrderUsd } | null,
 *     simulator (snapshot), strategy (`state` de una v2), gaps,
 *     filled: [{ from, to, price }] (velas planas aún sin comprobar), warning,
 *     funding: { complete, incompleteFrom }, failures, lastStep }
 * Las operaciones cerradas van aparte (shadow_trades_json: { trades, dropped }) y
 * solo se escriben cuando cierra alguna. Las más antiguas que no caben se cuentan en
 * `dropped` ({ count, evidence, pnl, evidencePnl }): los totales siguen exactos.
 *
 * Fallos. La estrategia que falla tres veces en la misma vela para la sombra en
 * 'error'. Un fallo ajeno (datos, red, estado ilegible) se enseña al dueño
 * (`lastError`) y se reintenta cada vez más tarde, hasta RETRY_MAX_MS. Esperar turno
 * (cupo, ejecutor ocupado, una tasa aún sin publicar) no es un fallo.
 */
const { createHash } = require('node:crypto');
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
const { operationsFromBacktest, operationsFromShadow, overlapsGap } = require('./operations');
const { collectCandles } = require('../marketdata-providers/candle-history');
const { parse, startShadowSchema } = require('../../schemas/lab.schema');
const { createSimulator, round } = require('../../strategy-runner/simulator');
const { normalizeSizing } = require('../../strategy-runner/contract/reducer');
const { legacyToIntents } = require('../../strategy-runner/contract/legacy-adapter');
const { BacktestBusyError, JobAbortedError, NotFoundError, ValidationError } = require('../../errors/app-error');

const STATE_VERSION = 1;
const HOUR = 3_600_000;
// Las velas que ve la estrategia como mínimo, como un bot.
const BASE_CANDLES = 300;
// Por sombra y repaso de las atrasadas, y entre todas.
const MAX_CANDLES_PER_TURN = 50;
const MAX_BACKLOG_CANDLES_PER_PASS = 100;
// Lo que da Hyperliquid por respuesta (nota general de su API): más, en varias.
const PAGE_CANDLES = 500;
// Una vela se procesa este tiempo después de cerrarse: ya está publicada.
const SETTLE_MS = 30_000;
// Una vela que no llega en este tiempo, sin otras después, es de un mercado sin operaciones.
const QUIET_GRACE_MS = 60_000;
// Activos que siempre operan: si tienen la vela, Hyperliquid está al día. En otro
// mercado («dex:ACTIVO»), los primeros de ese mismo mercado.
const MAIN_REFERENCES = ['BTC', 'ETH'];
const DEX_REFERENCES = 5;
const REFERENCE_TTL_MS = 15_000;
// Velas planas seguidas que se pueden rellenar sin que Hyperliquid las publique.
// Menos que la ventana de la estrategia: así se comprueban antes de salir de ella.
const FILL_MAX_CANDLES = 240;
const FILL_MAX_MS = 6 * 3_600_000;
const MAX_FILLED = 200;
// La tasa de una hora se publica al empezar; pasado esto sin ella, ya no llega.
const FUNDING_WAIT_MS = 15 * 60_000;
// Una hora que falta se vuelve a pedir, pero no en cada repaso.
const FUNDING_RECHECK_MS = 60_000;
const MAX_FUNDING_HOURS = 2_000;
// Lo que espera turno en la cola de Hyperliquid: el repaso al día no espera más que esto.
const LIVE_FETCH_WAIT_MS = 10_000;
const BACKLOG_FETCH_WAIT_MS = 60_000;
const MAX_TRADES = 500;
const MAX_TRADES_BYTES = 2 * 1024 * 1024;
// El simulador ya tiene 512 KiB como máximo; lo demás es el `state` de la estrategia.
const MAX_STATE_BYTES = 768 * 1024;
const MAX_GAPS = 200;
// Fallos seguidos de la estrategia en la misma vela antes de pararla (sin saltarla).
const MAX_STRATEGY_FAILURES = 3;
const RETRY_BASE_MS = 15_000;
const RETRY_MAX_MS = 15 * 60_000;
const MAX_CACHED = 100;
const MAX_WINDOWS = 200;
// Costes si no se indican: los que propone el Laboratorio para un experimento
// (client/src/pages/Lab/lib/runConfig.js). Una sombra a 0 no cuenta como evidencia.
const DEFAULT_FEE_BPS = 4.5;
const DEFAULT_SLIPPAGE_BPS = 2;

const emitter = new EventEmitter();
const versions = new Map(); // `${userId}:${versionId}` → versión (inmutable)
const definitions = new Map(); // versionId → lo que declara una v2
// id de la sombra → { main: serie, extra: Map(clave → serie) }. Serie: { from, candles, synthetic: Set }.
const windows = new Map();
const fundingCache = new Map(); // activo → Map(hora → tasa | { missingAt })
const reference = new Map(); // `${dex}|${temporalidad}` → { latest, at }
const inFlight = new Set(); // sombras que se están avanzando ahora
let timer = null;
let running = null; // repaso al día
let catchingUp = null; // repaso de las atrasadas
let controller = new AbortController();
let stopping = false; // al apagar: se acaba la vela en curso y no se empieza otra

const toNumber = (value) => (value == null ? null : Number(value));
const remember = (cache, key, value) => {
  if (cache.size >= MAX_CACHED) cache.clear();
  cache.set(key, value);
  return value;
};
const parseJson = (value, fallback) => {
  if (value == null) return fallback;
  return typeof value === 'string' ? JSON.parse(value) : value;
};
const parseState = (value) => parseJson(value, null);
const bytesOf = (value) => Buffer.byteLength(JSON.stringify(value));

/** Resumen de las cerradas que ya no se guardan. Antes solo se contaban. */
function droppedOf(value) {
  if (value && typeof value === 'object') {
    return { count: value.count ?? 0, evidence: value.evidence ?? 0, pnl: value.pnl ?? 0, evidencePnl: value.evidencePnl ?? 0 };
  }
  return { count: Number(value) || 0, evidence: 0, pnl: 0, evidencePnl: 0 };
}

/** Apertura de la primera vela que se cierra en `startedAt` o después. */
const firstOpenAfter = (startedAt, interval) => Math.ceil((startedAt - interval + 1) / interval) * interval;

/** Apertura de la próxima vela que toca contar. */
function expectedOpen(state, interval) {
  return state.cursor == null ? firstOpenAfter(state.startedAt, interval) : state.cursor + interval;
}

const isClosed = (candle, now) => candle.closeTime + SETTLE_MS <= now;

/** Apertura de la última vela ya cerrada y publicada. */
const newestDueOpen = (now, interval) => Math.floor((now - SETTLE_MS - interval + 1) / interval) * interval;

/** Una sombra no puede seguir sin que la mire una persona. */
class ShadowHaltError extends Error {}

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

/**
 * La sombra para la API y los avisos, con los campos de un bot (bots.service mapBot)
 * que tienen sentido sin cuenta, y `shadow`. `shadowState` lleva el estado entero
 * con sus operaciones cerradas: es del dueño.
 */
function mapShadow(row) {
  if (!row) return null;
  const state = parseState(row.shadow_state_json) ?? {};
  const closed = parseJson(row.shadow_trades_json, null);
  const trades = closed?.trades ?? state.trades ?? [];
  // De una lista (SELECT_LIST) no llegan las operaciones: lo que ya no cabe, del resumen.
  const dropped = droppedOf(closed?.dropped ?? state.tradesSummary?.dropped ?? state.droppedTrades);
  const droppedTrades = dropped.count;
  const sizeUsd = Number(row.size);
  return {
    id: row.id,
    userId: row.user_id,
    mode: 'shadow',
    strategyId: row.strategy_id,
    strategyName: row.strategy_name,
    strategyVersionId: row.strategy_version_id,
    version: { id: row.strategy_version_id, number: row.strategy_version_number },
    executionProfile: row.execution_profile,
    accountId: null,
    account: null,
    asset: row.asset,
    timeframe: row.timeframe,
    params: parseJson(row.params_json, {}),
    sizingMode: row.sizing_mode === 'pct_equity' ? 'pct_equity' : 'usd',
    size: sizeUsd,
    sizeUsd,
    pctEquity: toNumber(row.pct_equity),
    leverage: Number(row.leverage),
    marginMode: row.margin_mode,
    stopLossPct: toNumber(row.stop_loss_pct),
    takeProfitPct: toNumber(row.take_profit_pct),
    sourceShadowId: null,
    gateExemptReason: null,
    status: row.status,
    runtime: {
      state: row.runtime_state || 'healthy',
      consecutiveFailures: Number(row.consecutive_failures || 0),
      nextRetryAt: toNumber(row.next_retry_at),
      systemPauseReason: row.system_pause_reason ?? null,
    },
    lastError: row.last_error ?? null,
    lastCandleAt: toNumber(row.last_candle_at),
    lastEvaluatedAt: toNumber(row.last_evaluated_at),
    createdByGrantId: row.created_by_grant_id ?? null,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    strategy: {
      id: row.strategy_id,
      name: row.strategy_name,
      archived: row.strategy_archived_at != null,
      timeframe: row.strategy_timeframe ?? null,
    },
    shadow: {
      equityUsd: Number(row.shadow_equity_usd),
      realizedPnl: round(state.simulator?.realizedPnl ?? 0, 4) || 0,
      position: publicPosition(state.simulator),
      startedAt: state.startedAt ?? null,
      stoppedAt: state.stoppedAt ?? null,
      // La aplicación que la detuvo ({ grantId, app }), o null si fue la persona.
      stoppedBy: state.stoppedBy ?? null,
      processedCandles: state.processedCandles ?? 0,
      costs: state.costs ?? null,
      gaps: state.gaps ?? [],
      funding: state.funding ?? null,
      droppedTrades,
      dropped,
      // Cerradas hasta ahora, también las que ya no se guardan. Sin las operaciones (getForStep), las cuenta la consulta.
      closedTrades: row.closed_trade_count != null
        ? Number(row.closed_trade_count) + Number(row.dropped_trade_count ?? 0)
        : trades.length + droppedTrades,
      warning: state.warning ?? (state.oversized ? oversizedWarning(state.oversized) : null),
      lastStep: state.lastStep ?? null,
    },
    shadowState: { ...state, trades, droppedTrades, dropped },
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
    // Si no cambia, ni esto ni la posición, sus operaciones son las mismas y la gráfica
    // no las vuelve a pedir.
    closedTrades: shadow.closedTrades,
  };
}

/**
 * La sombra para la API: con lo que cuenta como evidencia (días y operaciones cerradas,
 * sin los huecos) y sin `shadowState` (el estado entero, con sus operaciones), que no
 * hace falta para enseñarla. Lo que lee el cliente está en e2e/fixtures/lab-deploy-contract.json.
 */
function presentShadow(bot) {
  const { shadowState: _state, ...shadow } = bot;
  const { activeMs, gapMs, closedOperations, fundingComplete } = shadowEvidence(bot);
  return { ...shadow, evidence: { activeMs, gapMs, closedOperations, fundingComplete } };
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

async function publishLatest(event, userId, id) {
  const row = await shadowRepository.getForStep(userId, id);
  if (row) publish(event, mapShadow(row));
}

// ── Alta y baja ──────────────────────────────────────────────────────────────

async function getShadow(userId, botId) {
  const id = Number(botId);
  const row = Number.isSafeInteger(id) && id > 0 ? await shadowRepository.getById(userId, id) : null;
  if (!row) throw new NotFoundError('Sombra no encontrada');
  return mapShadow(row);
}

/**
 * Las de la persona, de la más nueva a la más antigua, por páginas y sin operaciones:
 * { items, nextCursor, activeCount }. `query`: { strategyId, cursor, limit }. Una de antes
 * del resumen de operaciones se lee entera, para contar bien su evidencia.
 */
async function listShadows(userId, query = {}) {
  const page = await shadowRepository.listByUser(userId, readListQuery(query));
  const items = [];
  for (const row of page.items) {
    const state = parseState(row.shadow_state_json) ?? {};
    items.push(mapShadow(state.tradesSummary ? row : await shadowRepository.getById(userId, row.id, { archived: true }) ?? row));
  }
  return { items, nextCursor: page.nextCursor, activeCount: await shadowRepository.countActive(userId) };
}

/** { strategyId, cursor, limit } como enteros positivos, o null; lo demás, 400. */
function readListQuery({ strategyId = null, cursor = null, limit = null } = {}) {
  const read = (value, field, max = Number.MAX_SAFE_INTEGER) => {
    if (value == null || value === '') return null;
    const number = Number(value);
    if (!Number.isSafeInteger(number) || number < 1 || number > max) {
      throw new ValidationError(`${field}: no es un número válido`, { fields: [{ field, message: 'no es un número válido' }] });
    }
    return number;
  };
  return { strategyId: read(strategyId, 'strategyId', 2_147_483_647), cursor: read(cursor, 'cursor', 2_147_483_647), limit: read(limit, 'limit', 100) ?? 50 };
}

/** Las de esa versión, activo y temporalidad (archivadas incluidas), sin operaciones: para el requisito de sombra. */
async function listForGate(userId, { versionId, asset, timeframe }) {
  const rows = await shadowRepository.listForGate(userId, { versionId, asset, timeframe });
  const items = [];
  for (const row of rows) {
    const state = parseState(row.shadow_state_json) ?? {};
    items.push(mapShadow(state.tradesSummary ? row : await shadowRepository.getById(userId, row.id, { archived: true }) ?? row));
  }
  return items;
}

/**
 * La persona archiva una detenida: deja de verse, pero sigue contando para pasar a real; no se
 * borra. 404 si no es suya; 409 si no está detenida o tiene una solicitud pendiente.
 */
async function archiveShadow(userId, botId) {
  const id = Number(botId);
  const archived = Number.isSafeInteger(id) && id > 0 ? await shadowRepository.archive(userId, id, Date.now()) : null;
  if (!archived) throw new NotFoundError('Sombra no encontrada');
  windows.delete(id);
  return { id, archived: true };
}

/**
 * Inicia una sombra de la versión `versionId` con `config` (activo, temporalidad,
 * tamaño, apalancamiento, margen, SL/TP y costes) y `equityUsd` de capital simulado.
 * Una versión ajena es un 404; con las sombras activas que admite lab_policy (5), 400.
 * Sin costes, los del Laboratorio.
 *
 * `agent`: { grantId, idempotencyKey } si la inicia una aplicación (MCP start_shadow):
 * queda como suya, y repetir la clave devuelve la misma sombra. Va aparte de lo que se
 * pide: quién la inicia no lo dice el cuerpo de una petición.
 */
async function startShadow(userId, input = {}, { agent = null } = {}) {
  const { versionId, config: shadow, equityUsd } = parse(startShadowSchema, input);
  const requestHash = agent && createHash('sha256')
    .update(versionsService.canonicalJson({ versionId, shadow, equityUsd })).digest('hex');
  const version = await versionsService.getVersion(userId, versionId);
  assertListed(shadow.asset);
  const sizingMode = shadow.sizingMode ?? 'usd';
  const now = Date.now();
  const { id, existing } = await shadowRepository.create(userId, {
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
      gaps: [],
      funding: { complete: true, incompleteFrom: null },
      failures: null,
      lastStep: null,
    },
  }, {
    maxActive: (await policyService.getPolicy()).maxActiveShadows,
    agent: agent && { grantId: agent.grantId, idempotencyKey: agent.idempotencyKey, requestHash },
  });
  const bot = await getShadow(userId, id);
  if (!existing) publish('started', bot);
  return bot;
}

/**
 * La detiene: deja de evaluar y conserva todo como evidencia. Ajena o inexistente, 404.
 * `agent`: { grantId } si la detiene una aplicación (MCP stop_shadow): queda dicho quién.
 */
async function stopShadow(userId, botId, { agent = null } = {}) {
  const id = Number(botId);
  const stopped = Number.isSafeInteger(id) && id > 0
    ? await shadowRepository.stop(userId, id, Date.now(), { grantId: agent?.grantId ?? null })
    : null;
  if (!stopped) throw new NotFoundError('Sombra no encontrada');
  windows.delete(id);
  const bot = await getShadow(userId, id);
  publish('stopped', bot);
  return bot;
}

// ── Evidencia ────────────────────────────────────────────────────────────────

/**
 * Lo que la sombra aporta para pasar a real (tarea 2): tiempo activo hasta la última
 * vela contada y operaciones cerradas, sin lo que toca un hueco. `fundingComplete: false`: alguna vela con
 * posición abierta se simuló sin el funding de una hora que Hyperliquid no dio.
 */
function shadowEvidence(bot, { now = Date.now() } = {}) {
  const state = bot.shadowState ?? parseState(bot.shadow_state_json) ?? {};
  const startedAt = state.startedAt ?? Number(bot.createdAt ?? bot.created_at);
  const interval = marketDataService.TIMEFRAME_TO_MS[bot.timeframe] ?? 0;
  // Solo hasta la última vela contada: parada, en espera o atrasada no suma días.
  const covered = state.cursor == null ? startedAt : Number(state.cursor) + interval;
  const end = Math.max(startedAt, Math.min(state.stoppedAt ?? now, covered));
  const gaps = state.gaps ?? [];
  const gapMs = gaps.reduce((total, gap) => total + Math.max(0, Math.min(gap.to, end) - Math.max(gap.from, startedAt)), 0);
  // Con el resumen, sin leer las operaciones (las listas no las traen).
  const summary = state.tradesSummary;
  const stored = summary
    ? summary.evidence
    : operationsFromShadow(bot.shadowState ? bot : { shadowState: state, shadow_trades_json: bot.shadow_trades_json })
      .filter(({ status, evidence }) => status === 'closed' && evidence).length;
  const dropped = summary ? droppedOf(summary.dropped) : droppedOf(state.dropped ?? parseJson(bot.shadow_trades_json, null)?.dropped);
  return {
    activeMs: Math.max(0, end - startedAt - gapMs),
    gapMs,
    hasGaps: gaps.length > 0,
    gaps,
    closedOperations: stored + dropped.evidence,
    fundingComplete: state.funding?.complete !== false,
  };
}

// ── Datos ────────────────────────────────────────────────────────────────────

async function loadVersion(userId, versionId) {
  const key = `${userId}:${versionId}`;
  const known = versions.get(key);
  if (known) return known;
  const version = await versionsRepository.getById(userId, versionId);
  if (!version) throw new NotFoundError('Versión no encontrada');
  return remember(versions, key, version);
}

async function loadDefinition(version, { lane, signal }) {
  const known = definitions.get(version.id);
  if (known) return known;
  const described = await strategyEngine.describeStrategy({
    source: version.scriptSource, customIndicators: version.indicators, lane, signal,
  });
  return remember(definitions, version.id, described);
}

/**
 * Velas que abren entre `from` y `to`, en las páginas que hagan falta. Sin `turn`,
 * por la caché de velas, como un bot (quien llama mira antes el cupo); con `turn`, en
 * la cola y el cupo del historial.
 */
function fetchRange(asset, timeframe, from, to, turn) {
  if (from > to) return [];
  return collectCandles({
    startTime: from,
    endTime: to,
    timeframeMs: marketDataService.TIMEFRAME_TO_MS[timeframe],
    pageCandles: PAGE_CANDLES,
    fetchPage: ({ startTime, endTime }) => marketDataService.getCandles(asset, timeframe, { startTime, endTime, ...(turn && { turn }) }),
  });
}

function windowOf(id) {
  const known = windows.get(id);
  if (known) {
    windows.delete(id); // al final: la más reciente
    windows.set(id, known);
    return known;
  }
  if (windows.size >= MAX_WINDOWS) windows.delete(windows.keys().next().value);
  const created = { main: null, extra: new Map() };
  windows.set(id, created);
  return created;
}

/**
 * Las velas cerradas de `from` en adelante. Con la serie en memoria solo pide las
 * posteriores a la última real; sin ella, todas. Las planas que se contaron
 * (`synthetic`) las sustituye Hyperliquid cuando las publica.
 */
async function loadSeries(series, { asset, timeframe, from, now, turn }) {
  const interval = marketDataService.TIMEFRAME_TO_MS[timeframe];
  const known = series && series.from <= from && series.candles.length ? series : null;
  const lastReal = known && [...known.candles].reverse().find((candle) => !known.synthetic.has(candle.time));
  const fetchFrom = lastReal ? lastReal.time + interval : from;
  // Hasta el cierre de la última vela que ya se puede contar, no hasta `now`: la misma
  // petición durante toda la vela, así que las sombras del mismo activo comparten la
  // caché. El cierre y no la apertura: esa vela llega lea Hyperliquid `endTime` como
  // apertura o como cierre, incluido o no.
  const until = newestDueOpen(now, interval) + interval - 1;
  const fresh = (await fetchRange(asset, timeframe, fetchFrom, until, turn)).filter((candle) => isClosed(candle, now));
  const byTime = new Map((known?.candles ?? []).map((candle) => [candle.time, candle]));
  const synthetic = new Set(known?.synthetic ?? []);
  for (const candle of fresh) {
    byTime.set(candle.time, candle);
    synthetic.delete(candle.time);
  }
  const candles = [...byTime.values()].filter((candle) => candle.time >= from).sort((a, b) => a.time - b.time);
  for (const time of synthetic) if (time < from) synthetic.delete(time);
  return { from, candles, synthetic, interval };
}

/**
 * Si Hyperliquid está al día en el mercado del activo: algún activo de referencia de
 * ese mismo mercado ya tiene la vela que abre en `time`.
 */
async function isMarketCurrent(row, time, now) {
  const dex = row.asset.includes(':') ? row.asset.split(':')[0] : '';
  const key = `${dex}|${row.timeframe}`;
  const known = reference.get(key);
  if (known && now - known.at < REFERENCE_TTL_MS) return known.latest >= time;
  const names = dex
    ? (await runInputs.listMarketAssets(dex, { lane: 'batch', userId: row.user_id, deadline: now + LIVE_FETCH_WAIT_MS }))
      .filter((name) => name !== row.asset).slice(0, DEX_REFERENCES)
    : MAIN_REFERENCES.filter((name) => name !== row.asset);
  let latest = -Infinity;
  for (const name of names) {
    const candles = await marketDataService.getCandles(name, row.timeframe, { limit: 3 });
    latest = Math.max(latest, ...candles.filter((candle) => isClosed(candle, now)).map((candle) => candle.time));
    if (latest >= time) break;
  }
  reference.set(key, { latest, at: now });
  return latest >= time;
}

/**
 * Tasas de funding para las horas de `[from, to]`, de memoria o de Hyperliquid.
 * `missing`: horas que no dio. Lanza si no se pudo preguntar: la vela espera.
 */
async function fundingFor({ asset, from, to, userId, deadline, signal, now }) {
  const first = Math.ceil(from / HOUR) * HOUR;
  const last = Math.floor(to / HOUR) * HOUR;
  if (first > last) return { rates: [], missing: [] };
  let known = fundingCache.get(asset);
  if (!known) {
    known = new Map();
    fundingCache.set(asset, known);
  }
  const hours = [];
  for (let time = first; time <= last; time += HOUR) hours.push(time);
  const toAsk = hours.filter((time) => {
    const value = known.get(time);
    return value === undefined || (typeof value === 'object' && now - value.missingAt >= FUNDING_RECHECK_MS);
  });
  if (toAsk.length) {
    const { rates } = await fundingService.loadFunding({
      asset, from: toAsk[0], to: toAsk.at(-1), lane: 'batch', userId, deadline, signal,
    });
    const found = new Map(rates.map(({ time, rate }) => [time, rate]));
    for (const time of toAsk) known.set(time, found.has(time) ? found.get(time) : { missingAt: now });
    while (known.size > MAX_FUNDING_HOURS) known.delete(Math.min(...known.keys()));
  }
  return {
    rates: hours.filter((time) => typeof known.get(time) === 'number').map((time) => ({ time, rate: known.get(time) })),
    missing: hours.filter((time) => typeof known.get(time) !== 'number'),
  };
}

// ── Una vela ─────────────────────────────────────────────────────────────────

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

/**
 * Una legacy que pide abrir con más del tamaño configurado (sizeMultiplier > 1): en real,
 * el bot que sale de la sombra no puede pasar del tamaño máximo aprobado (risk-limits.js)
 * y no abriría. La sombra hace lo mismo: no abre; si era darse la vuelta, solo cierra.
 * Devuelve { intents, multiplier } con el mayor multiplicador frenado, o null.
 */
function holdOversized(intents) {
  let multiplier = null;
  const kept = [];
  for (const intent of intents) {
    const wanted = Number(intent?.size?.multiplier);
    if (!['open', 'reverse'].includes(intent?.kind) || !(wanted > 1)) {
      kept.push(intent);
      continue;
    }
    multiplier = Math.max(multiplier ?? 0, wanted);
    if (intent.kind === 'reverse') kept.push({ kind: 'close', reason: intent.reason });
  }
  return { intents: kept, multiplier };
}

const oversizedWarning = ({ multiplier, at }) => `La estrategia pidió abrir con ${round(multiplier, 2)}× el tamaño (sizeMultiplier) en la vela de ${new Date(at).toISOString()}. En real no pasaría del tamaño máximo aprobado y no abriría: la sombra tampoco abre, para operar igual.`;

/** Lo que decide la estrategia con la posición simulada: intenciones y, en v2, su `state`. */
async function evaluate({ row, version, definition, simulator, visible, candle, state, extra, lane, signal }) {
  const { position } = simulator;
  const interval = marketDataService.TIMEFRAME_TO_MS[row.timeframe];
  const barsSinceEntry = position ? Math.max(0, Math.ceil(((candle.closeTime - position.entryTime) / interval) - 1e-9)) : null;
  if (version.contract !== 'v2') {
    const result = await strategyEngine.validateStrategy({
      lane,
      signal,
      source: version.scriptSource,
      context: {
        market: { candles: visible },
        account: { position: position && { ...position, entryBarsAgo: barsSinceEntry } },
        params: version.params,
      },
      customIndicators: version.indicators,
    });
    const legacySignal = result?.signal && typeof result.signal === 'object' ? result.signal : { type: 'hold' };
    return { intents: legacyToIntents(legacySignal, position && { side: position.side }), strategy: null };
  }
  const result = await strategyEngine.validateStrategy({
    lane,
    signal,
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

function gapBetween(from, to, interval, now, reason = 'missing_candles') {
  return { from, to, missingCandles: Math.round((to - from) / interval), reason, detectedAt: now };
}

/** Un hueco en su sitio, aunque sea anterior a otros (al comprobar las planas). */
function insertGap(gaps, gap) {
  const sorted = [...gaps, gap].sort((a, b) => a.from - b.from);
  const merged = [];
  for (const item of sorted) {
    const last = merged.at(-1);
    if (last && last.to === item.from && last.reason === item.reason) {
      merged[merged.length - 1] = { ...last, to: item.to, missingCandles: last.missingCandles + item.missingCandles };
    } else {
      merged.push(item);
    }
  }
  return merged.slice(-MAX_GAPS);
}

/** Rangos de aperturas (`to` excluido) con su precio, de una lista ordenada de { time, price }. */
function toRanges(items, interval) {
  const ranges = [];
  for (const { time, price } of items) {
    const last = ranges.at(-1);
    if (last && last.to === time && last.price === price) last.to = time + interval;
    else ranges.push({ from: time, to: time + interval, price });
  }
  return ranges.slice(-MAX_FILLED);
}

function filledTimes(filled, interval) {
  return (filled ?? []).flatMap(({ from, to, price }) => {
    const items = [];
    for (let time = from; time < to; time += interval) items.push({ time, price });
    return items;
  });
}

const flatCandle = (time, interval, price) => ({
  time, closeTime: time + interval - 1, open: price, high: price, low: price, close: price, volume: 0, trades: 0,
});

/** Lo que Hyperliquid publica de una vela sin operaciones: plana, al cierre anterior. */
const isFlat = (candle, price) => (Number(candle.trades) || 0) === 0 && (Number(candle.volume) || 0) === 0
  && [candle.open, candle.high, candle.low, candle.close].every((value) => Number(value) === price);

/**
 * Compara las velas planas que se contaron con las que ya publicó Hyperliquid. Las
 * que no se han publicado vuelven a la serie (tras reiniciar, solo están en el
 * estado). Devuelve el estado con los huecos de las que no coinciden.
 */
function verifyFilled(state, series, now) {
  const { interval } = series;
  const byTime = new Map(series.candles.map((candle) => [candle.time, candle]));
  let { gaps } = state;
  const pending = [];
  let changed = false;
  for (const item of filledTimes(state.filled, interval)) {
    const candle = byTime.get(item.time);
    if (candle && !series.synthetic.has(item.time)) {
      changed = true;
      if (!isFlat(candle, item.price)) gaps = insertGap(gaps, gapBetween(item.time, item.time + interval, interval, now, 'filled_mismatch'));
    } else if (item.time < series.from) {
      changed = true;
      gaps = insertGap(gaps, gapBetween(item.time, item.time + interval, interval, now, 'filled_unverified'));
    } else {
      pending.push(item);
      if (!candle) {
        const flat = flatCandle(item.time, interval, item.price);
        series.candles.push(flat);
        series.synthetic.add(item.time);
        byTime.set(item.time, flat);
      }
    }
  }
  series.candles.sort((a, b) => a.time - b.time);
  return changed ? { ...state, gaps, filled: toRanges(pending, interval) } : state;
}

/**
 * Añade las cerradas y quita las más antiguas que no quepan. De las que quita guarda
 * cuántas eran, cuántas contaban como evidencia (sin hueco) y su resultado.
 */
function withTrades(closed, trades, gaps) {
  let all = [...closed.trades, ...trades];
  const dropped = { ...droppedOf(closed.dropped) };
  const drop = (count) => {
    for (const trade of all.slice(0, count)) {
      const [operation] = operationsFromBacktest({ trades: [trade] });
      const pnl = Number(operation?.pnl) || 0;
      const evidence = operation ? !overlapsGap(operation, gaps) : false;
      dropped.count += 1;
      dropped.pnl = round(dropped.pnl + pnl, 4);
      if (evidence) {
        dropped.evidence += 1;
        dropped.evidencePnl = round(dropped.evidencePnl + pnl, 4);
      }
    }
    all = all.slice(count);
  };
  if (all.length > MAX_TRADES) drop(all.length - MAX_TRADES);
  while (all.length > 1 && bytesOf(all) > MAX_TRADES_BYTES) drop(1);
  return { trades: all, dropped };
}

/**
 * { stored, evidence, dropped } de las operaciones cerradas guardadas ({ trades,
 * dropped }): cuántas hay, cuántas son evidencia (sin tocar un hueco) y las que ya no
 * caben (droppedOf). Lo que lee una lista en vez de las operaciones (shadowEvidence).
 */
function summarizeTrades(closed, gaps = []) {
  const operations = operationsFromBacktest({ trades: closed.trades ?? [] });
  return {
    stored: (closed.trades ?? []).length,
    evidence: operations.filter((operation) => operation.status === 'closed' && !overlapsGap(operation, gaps ?? [])).length,
    dropped: droppedOf(closed.dropped),
    // Con qué huecos se contó: si cambian, se vuelve a contar.
    gaps: gapsKey(gaps),
  };
}

const gapsKey = (gaps) => createHash('sha256').update(JSON.stringify(gaps ?? [])).digest('base64url').slice(0, 16);

/** Esperar turno: ni cuenta como fallo ni se enseña. */
const isWaiting = (error) => error instanceof BacktestBusyError
  || error instanceof JobAbortedError
  || error?.code === 'RUNNER_REQUEUE'
  || (error?.code === 'RUNNER_UNAVAILABLE' && error.reason !== 'killed');

/** Dónde empieza la racha de velas planas que acaba justo antes de `time`, o null. */
function filledRunStart(filled, time) {
  let start = null;
  for (const range of [...(filled ?? [])].reverse()) {
    if (range.to !== (start ?? time)) break;
    start = range.from;
  }
  return start;
}

/**
 * Qué toca hacer con cada apertura de `expected` a `to`: { candle, filled? } para
 * procesar, { gapFrom, gapTo, reason } para un hueco. Se para en una vela de un
 * mercado sin operaciones que aún no se puede contar.
 */
async function planSteps({ row, state, series, expected, to, maxCandles, now }) {
  const interval = marketDataService.TIMEFRAME_TO_MS[row.timeframe];
  const byTime = new Map(series.candles.map((candle) => [candle.time, candle]));
  const lastReal = series.candles.filter((candle) => !series.synthetic.has(candle.time)).at(-1)?.time ?? -Infinity;
  const steps = [];
  let gap = null; // { from, reason }
  const lastGap = state.gaps.at(-1);
  let silent = lastGap?.reason === 'market_silent' && lastGap.to === expected;
  let runFrom = filledRunStart(state.filled, expected);
  const closeGap = (until) => {
    if (gap) steps.push({ gapFrom: gap.from, gapTo: until, reason: gap.reason });
    gap = null;
  };
  const openGap = (time, reason) => {
    if (gap && gap.reason !== reason) closeGap(time);
    gap ??= { from: time, reason };
  };
  let time = expected;
  for (; time <= to && steps.length < maxCandles; time += interval) {
    let candle = byTime.get(time);
    let filled = false;
    if (!candle && time < lastReal) {
      openGap(time, 'missing_candles');
      continue;
    }
    if (!candle) {
      const quietFor = now - (time + interval - 1 + SETTLE_MS);
      if (quietFor < QUIET_GRACE_MS || !(await isMarketCurrent(row, time, now))) break;
      const previous = byTime.get(time - interval);
      runFrom ??= time;
      const tooLong = time + interval - runFrom > FILL_MAX_MS || (time - runFrom) / interval + 1 > FILL_MAX_CANDLES;
      if (silent || tooLong) {
        // Demasiado tiempo sin publicar: no se rellena ni cuenta.
        silent = true;
        openGap(time, 'market_silent');
        continue;
      }
      if (!previous) break;
      // La que publicará Hyperliquid cuando vuelva a haber operaciones.
      candle = flatCandle(time, interval, previous.close);
      filled = true;
      series.candles.push(candle);
      series.synthetic.add(time);
      byTime.set(time, candle);
    } else {
      runFrom = null;
      silent = false;
    }
    closeGap(time);
    steps.push({ candle, filled });
  }
  closeGap(time);
  return steps;
}

/**
 * Avanza una sombra hasta `maxCandles` velas. `catchUp`: lecturas por la cola del
 * historial y velas atrasadas por el carril `batch`. Devuelve cuántas velas contó
 * (procesadas o en un hueco). Un fallo de la estrategia lo anota; los demás los lanza.
 */
async function advance({ userId, id }, { catchUp, maxCandles, signal }) {
  const row = await shadowRepository.getForStep(userId, id);
  if (!row || row.status !== 'active') return 0;
  if (row.strategy_archived_at != null) {
    // Solo pasa con una versión anterior del servidor, que archiva sin mirar sombras.
    await shadowRepository.stop(userId, id, Date.now());
    await publishLatest('stopped', userId, id);
    return 0;
  }
  let state = parseState(row.shadow_state_json);
  const interval = marketDataService.TIMEFRAME_TO_MS[row.timeframe];
  const now = Date.now();
  let expected = expectedOpen(state, interval);
  const newest = newestDueOpen(now, interval);
  if (expected > newest) return 0;

  // Al día, sus lecturas no esperan turno: si el cupo de Hyperliquid pasa de la parte
  // del historial, la vela espera al siguiente repaso y deja sitio a las coberturas.
  if (!catchUp && !marketDataService.hasBudget('hyperliquid', 'batch')) return 0;
  // Todas las velas de una que se pone al día ceden la máquina, también la última.
  const lane = catchUp ? 'batch' : 'live';
  const turn = catchUp ? { lane: 'batch', userId, deadline: now + BACKLOG_FETCH_WAIT_MS, signal } : null;
  const version = await loadVersion(userId, row.strategy_version_id);
  const definition = version.contract === 'v2' ? await loadDefinition(version, { lane, signal }) : null;
  const limit = definition ? Math.max(BASE_CANDLES, definition.data.warmup) : BASE_CANDLES;
  if (!state.market) {
    state = { ...state, market: await runInputs.loadMarketLimits({ asset: row.asset, datasource: 'hyperliquid' }, { lane: 'batch', userId }) };
  }

  const cache = windowOf(id);
  cache.main = await loadSeries(cache.main, { asset: row.asset, timeframe: row.timeframe, from: expected - (limit * interval), now, turn });
  const to = Math.min(newest, expected + ((maxCandles - 1) * interval));
  // Las planas de antes: vuelven a la serie o, si ya se publicaron, se comprueban.
  const verified = verifyFilled(state, cache.main, now);
  const steps = await planSteps({ row, state: verified, series: cache.main, expected, to, maxCandles, now });
  const candles = steps.filter((step) => step.candle).map((step) => step.candle);

  const extra = [];
  for (const series of steps.length ? definition?.data.extra ?? [] : []) {
    const extraInterval = marketDataService.TIMEFRAME_TO_MS[series.timeframe];
    const key = `${series.asset ?? row.asset}|${series.timeframe}`;
    const from = (candles[0]?.closeTime ?? now) - ((definition.data.warmup + 1) * extraInterval);
    const loaded = await loadSeries(cache.extra.get(key), { asset: series.asset ?? row.asset, timeframe: series.timeframe, from, now, turn });
    cache.extra.set(key, loaded);
    extra.push({ ...series, candles: loaded.candles });
  }
  const funding = candles.length
    ? await fundingFor({
      asset: row.asset,
      from: candles[0].time,
      to: candles.at(-1).closeTime,
      userId,
      deadline: now + (catchUp ? BACKLOG_FETCH_WAIT_MS : LIVE_FETCH_WAIT_MS),
      signal,
      now,
    })
    : { rates: [], missing: [] };

  let counted = 0;
  let closed = null; // operaciones cerradas, leídas solo si cierra alguna
  const save = async (step, lastCandleAt, trades = null) => {
    // Cuántas cerró y cuántas son evidencia, para las listas, que no leen las operaciones.
    // Con cada operación cerrada y cuando cambian los huecos (uno puede tocar alguna ya
    // cerrada: una vela plana que no coincidió); también la primera vez, en una de antes.
    let next = step;
    if (trades) {
      next = { ...step, tradesSummary: summarizeTrades(trades, step.gaps) };
    } else if (!step.tradesSummary || (step.tradesSummary.stored > 0 && step.tradesSummary.gaps !== gapsKey(step.gaps))) {
      closed ??= await shadowRepository.getTrades(userId, id);
      next = { ...step, tradesSummary: summarizeTrades(closed, step.gaps) };
    }
    if (bytesOf(next) > MAX_STATE_BYTES) {
      throw new ShadowHaltError(`El estado de la sombra ocupa ${Math.ceil(bytesOf(next) / 1024)} KB y el máximo es ${MAX_STATE_BYTES / 1024} KB: la estrategia guarda demasiado en \`state\`. Redúcelo y vuelve a iniciarla.`);
    }
    const saved = await shadowRepository.saveStep(userId, id, {
      expectedCursor: state.cursor ?? null, state: next, trades, lastCandleAt, now: Date.now(),
    });
    if (saved) state = next;
    return Boolean(saved);
  };
  if (verified !== state) {
    if (!steps.length) {
      await save(verified, null);
      return 0;
    }
    state = { ...state, gaps: verified.gaps, filled: verified.filled };
  }
  if (!steps.length) return 0;

  for (const step of steps) {
    if (stopping || signal?.aborted) break;
    if (step.gapFrom != null) {
      const gap = gapBetween(step.gapFrom, step.gapTo, interval, now, step.reason);
      const warning = step.reason === 'market_silent'
        ? `Hyperliquid no publica velas de ${row.asset} desde ${new Date(step.gapFrom).toISOString()}: el mercado puede estar parado o retirado. Ese periodo no cuenta como evidencia.`
        : state.warning ?? null;
      if (!(await save({ ...state, cursor: step.gapTo - interval, gaps: addGap(state.gaps, gap), warning }, null))) break;
      counted += gap.missingCandles;
      expected = step.gapTo;
      continue;
    }
    const { candle } = step;
    const missing = funding.missing.filter((hour) => hour >= candle.time && hour <= candle.closeTime);
    // Una tasa reciente que aún no está: la vela espera a que se publique.
    if (missing.some((hour) => now - hour < FUNDING_WAIT_MS)) break;
    const simulator = simulatorFor(row, state, version.contract);
    const withoutFunding = missing.length > 0 && Boolean(simulator.position);
    const closedTrades = simulator.onCandle(candle, funding.rates.filter((rate) => rate.time <= candle.closeTime));
    const visible = cache.main.candles.filter((item) => item.time <= candle.time).slice(-limit);
    let decision;
    try {
      decision = await evaluate({
        row, version, definition, simulator, visible, candle, state, extra, signal, lane,
      });
    } catch (error) {
      if (isWaiting(error)) {
        logger.warn('shadow_runner_waiting', { botId: id, error: error.message });
        break;
      }
      const failures = state.failures?.cursor === candle.time ? state.failures.count + 1 : 1;
      const halt = failures >= MAX_STRATEGY_FAILURES;
      const message = `La estrategia falló en la vela de ${new Date(candle.closeTime).toISOString()}: ${error.message}`;
      const failed = { ...state, failures: { cursor: candle.time, count: failures, error: error.message } };
      if (await shadowRepository.recordFailure(userId, id, { expectedCursor: state.cursor ?? null, state: failed, error: message, halt, now: Date.now() })) {
        state = failed;
        if (halt) await publishLatest('error', userId, id);
      }
      logger.warn('shadow_strategy_failed', { botId: id, failures, error: error.message });
      break;
    }
    const held = version.contract === 'v2' ? { intents: decision.intents, multiplier: null } : holdOversized(decision.intents);
    const { actions, rejected } = simulator.reduce(held.intents, candle);
    const { failed, trades } = simulator.apply(actions, candle);
    let snapshot;
    try {
      snapshot = simulator.snapshot();
    } catch (error) {
      throw new ShadowHaltError(`La posición simulada no cabe en el estado de la sombra (${error.message}).`);
    }
    const next = {
      ...state,
      simulator: snapshot,
      strategy: decision.strategy,
      cursor: candle.time,
      lastCandleTime: candle.closeTime,
      processedCandles: (state.processedCandles ?? 0) + 1,
      funding: !withoutFunding || state.funding?.complete === false ? state.funding : { complete: false, incompleteFrom: candle.time },
      filled: step.filled ? toRanges([...filledTimes(state.filled, interval), { time: candle.time, price: candle.close }], interval) : state.filled ?? [],
      warning: step.filled ? state.warning ?? null : null,
      // El último tamaño frenado: se sigue avisando.
      oversized: held.multiplier ? { multiplier: held.multiplier, at: candle.closeTime } : state.oversized ?? null,
      failures: null,
      lastStep: {
        candleTime: candle.closeTime,
        actions: actions.map(({ type, side }) => ({ type, ...(side && { side }) })),
        rejected: [...(held.multiplier ? ['size_limit'] : []), ...rejected.map(({ code }) => code)],
        failed: failed.map(({ code }) => code),
      },
    };
    const newTrades = [...closedTrades, ...trades];
    let nextClosed = null;
    if (newTrades.length) {
      closed ??= await shadowRepository.getTrades(userId, id);
      nextClosed = withTrades(closed, newTrades, next.gaps);
    }
    if (!(await save(next, candle.closeTime, nextClosed))) break; // detenida, o la contó otro
    if (nextClosed) closed = nextClosed;
    counted += Math.round((candle.time - expected) / interval) + 1;
    expected = candle.time + interval;
    await new Promise((resolve) => { setImmediate(resolve); });
  }
  if (counted) await publishLatest('updated', userId, id);
  return counted;
}

/** Avanza una sombra y, si falla algo que no es de la estrategia, lo anota. Nunca lanza. */
async function advanceSafely(item, options) {
  inFlight.add(item.id);
  try {
    return await advance(item, options);
  } catch (error) {
    if (isWaiting(error)) {
      logger.warn('shadow_waiting', { botId: item.id, error: error.message });
      return 0;
    }
    try {
      if (error instanceof ShadowHaltError) {
        if (await shadowRepository.halt(item.userId, item.id, { error: error.message, now: Date.now() })) {
          windows.delete(item.id);
          await publishLatest('error', item.userId, item.id);
        }
      } else {
        const retry = await shadowRepository.recordRetry(item.userId, item.id, {
          error: `No se pudo avanzar la sombra: ${error.message}`, now: Date.now(), baseMs: RETRY_BASE_MS, maxMs: RETRY_MAX_MS,
        });
        if (retry) await publishLatest('updated', item.userId, item.id);
      }
    } catch (saveError) {
      logger.warn('shadow_failure_not_saved', { botId: item.id, error: saveError.message });
    }
    logger.warn('shadow_turn_failed', { botId: item.id, error: error.message });
    return 0;
  } finally {
    inFlight.delete(item.id);
  }
}

// ── Repasos ──────────────────────────────────────────────────────────────────

/** Cuántas velas le faltan: 0 si está al día. */
function dueCount(item, now) {
  const interval = marketDataService.TIMEFRAME_TO_MS[item.timeframe];
  if (!interval) return 0;
  const next = item.cursor == null ? firstOpenAfter(item.startedAt, interval) : item.cursor + interval;
  const newest = newestDueOpen(now, interval);
  return next > newest ? 0 : Math.round((newest - next) / interval) + 1;
}

/** Las atrasadas, de una en una, hasta MAX_BACKLOG_CANDLES_PER_PASS velas. Nunca lanza. */
function catchUp(items) {
  if (catchingUp) return catchingUp;
  const { signal } = controller;
  catchingUp = (async () => {
    let budget = MAX_BACKLOG_CANDLES_PER_PASS;
    for (const item of items) {
      if (stopping || signal.aborted || budget <= 0) break;
      if (inFlight.has(item.id)) continue;
      budget -= Math.max(1, await advanceSafely(item, { catchUp: true, maxCandles: Math.min(MAX_CANDLES_PER_TURN, budget), signal }));
    }
  })().catch((error) => {
    logger.warn('shadow_catch_up_failed', { error: error.message });
  }).finally(() => {
    catchingUp = null;
  });
  return catchingUp;
}

/**
 * Un repaso: las sombras al día cuentan su vela, y las atrasadas pasan al repaso de
 * fondo, que no lo retrasa. Nunca lanza.
 */
function runOnce() {
  if (running) return running;
  running = (async () => {
    const now = Date.now();
    const behind = [];
    for (const item of await shadowRepository.listActive()) {
      if (stopping) break;
      const due = dueCount(item, now);
      if (!due || inFlight.has(item.id) || (item.nextRetryAt != null && item.nextRetryAt > now)) continue;
      if (due === 1 && item.hasMarket && windows.get(item.id)?.main) {
        await advanceSafely(item, { catchUp: false, maxCandles: 1 });
      } else {
        behind.push(item);
      }
    }
    if (behind.length && !stopping) catchUp(behind);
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
  controller = new AbortController();
  timer = setInterval(runOnce, config.intervals.botEvalMs);
  timer.unref?.();
  runOnce();
}

/** Cuando acaban los dos repasos en curso. */
async function idle() {
  while (running || catchingUp) await Promise.all([running, catchingUp]);
}

/** Deja de repasar y espera a lo que esté en curso. Lo hecho ya está guardado vela a vela. */
async function stop() {
  stopping = true;
  controller.abort();
  clearInterval(timer);
  timer = null;
  await idle();
}

/** Olvida lo que tiene en memoria, como tras reiniciar. Para las pruebas. */
function forget() {
  versions.clear();
  definitions.clear();
  windows.clear();
  fundingCache.clear();
  reference.clear();
  stopping = false;
  controller = new AbortController();
}

module.exports = {
  presentShadow,
  DEFAULT_FEE_BPS,
  DEFAULT_SLIPPAGE_BPS,
  MAX_BACKLOG_CANDLES_PER_PASS,
  MAX_CANDLES_PER_TURN,
  MAX_STATE_BYTES,
  _forget: forget,
  _publishForTests: publish,
  _withTradesForTests: withTrades,
  archiveShadow,
  getShadow,
  idle,
  listForGate,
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

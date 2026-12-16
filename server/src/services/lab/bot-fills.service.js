/**
 * Registro de las órdenes y ejecuciones (fills) reales de los bots.
 *
 * Llegan por dos caminos: el WebSocket (`ingestFills`, al momento) y un repaso
 * por HTTP (`syncFills`) tras cada orden, al arrancar y cuando una posición no
 * cuadra. Un fill se guarda una vez por bot (`tid`).
 *
 * Se asignan por `oid`. Cada orden de un bot se apunta ANTES de enviarla con su
 * `cloid`, y se completa con el `oid` de la respuesta; si esta se pierde, el
 * repaso lo pregunta con `orderStatus`. Mientras haya una orden así, los fills de
 * `oid` desconocido de ese activo esperan al siguiente repaso en vez de darse por
 * manuales. Un fill `manual` solo se guarda si ocurrió con la posición del bot
 * abierta, según la hora y la posición que da el exchange.
 *
 * Nada de esto se espera al enviar una orden ni la hace fallar. Este módulo no
 * cambia la posición registrada del bot: avisa a su runtime (`onStored`), que es
 * el único que la escribe.
 */

const repository = require('../../repositories/bot-fills.repository');
const hlRegistry = require('../hyperliquid.registry');
const hlWeightBudget = require('../hl-weight-budget.service');
const logger = require('../logger.service');
const KeyedMutex = require('../../utils/keyed-mutex');
const { replayPosition, toNumber, toUnits } = require('./fill-math');

const PAGE_LIMIT = 2_000; // máximo de fills por respuesta de userFillsByTime
const MAX_PAGES = 5;
const OVERLAP_MS = 60_000; // desfase de relojes, o un fill que tardó en salir
const UNKNOWN_ORDER_MS = 120_000; // una orden que el exchange no conoce pasado este tiempo no llegó
const LOST_ORDER_MS = 86_400_000;
const MAX_LOOKUPS = 10;
const MAX_QUEUED = 50;
const MAX_UNSAVED = 200;
const MAX_FAILURES = 5;
/** Parte del peso por minuto a partir de la cual no se consulta: el resto es para las coberturas. */
const BUDGET_SHARE = 0.5;

// `waitMs`: lo que un ciclo del bot, o editarlo, espera a un repaso.
const limits = { minIntervalMs: 10_000, afterOrderMs: 3_000, retryMs: 60_000, waitMs: 2_000 };

const queue = new KeyedMutex();
const queued = new Map();
const syncs = new Map();
const listeners = new Set();
let unsaved = []; // órdenes que no se pudieron guardar

const keyOf = ({ userId, accountId }) => `${userId}:${accountId}`;
const sameAsset = (a, b) => String(a).toUpperCase() === String(b).toUpperCase();

/** De una en una por cuenta: una orden apuntada antes que un fill se ve al asignarlo. */
async function enqueue(account, run) {
  const key = keyOf(account);
  queued.set(key, (queued.get(key) || 0) + 1);
  try {
    return await queue.runExclusive(key, run);
  } finally {
    const left = queued.get(key) - 1;
    if (left) queued.set(key, left);
    else queued.delete(key);
  }
}

function onStored(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function notify(userId, botIds) {
  for (const botId of botIds) {
    for (const listener of listeners) {
      try {
        listener({ userId, botId });
      } catch (err) {
        logger.warn('bot_fills_listener_failed', { botId, error: err.message });
      }
    }
  }
}

// ── Órdenes ──────────────────────────────────────────────────────────────────

async function saveOrder(order) {
  if (await repository.saveOrder(order)) notify(order.userId, [order.botId]);
}

/**
 * Apunta una orden de un bot: { userId, botId, accountId, asset, role, cloid, oid, candleTime }.
 * Se llama antes de enviarla (sin `oid`) y otra vez con él. Nunca lanza.
 */
async function recordOrder(order) {
  const row = { ...order, createdAt: Date.now() };
  try {
    await enqueue(order, () => saveOrder(row));
  } catch (err) {
    logger.warn('bot_order_record_failed', { botId: order.botId, role: order.role, oid: order.oid ?? null, error: err.message });
    unsaved = [...unsaved, { order: row, attempts: 1 }].slice(-MAX_UNSAVED);
  }
}

/** La orden seguro que no entró: no hay que esperar fills suyos. Nunca lanza. */
async function forgetOrder({ userId, botId, accountId, cloid }) {
  unsaved = unsaved.filter(({ order }) => order.botId !== botId || order.cloid !== cloid);
  try {
    await enqueue({ userId, accountId }, () => repository.removeUnsentOrder(userId, botId, cloid));
  } catch (err) {
    // El repaso la quitará: el exchange no la conoce.
    logger.warn('bot_order_forget_failed', { botId, error: err.message });
  }
}

async function saveUnsavedOrders(account) {
  const mine = unsaved.filter(({ order }) => keyOf(order) === keyOf(account));
  if (!mine.length) return;
  unsaved = unsaved.filter((item) => !mine.includes(item));
  for (const { order, attempts } of mine) {
    try {
      await saveOrder(order);
    } catch (err) {
      logger.warn('bot_order_record_failed', { botId: order.botId, role: order.role, attempts: attempts + 1, error: err.message });
      if (attempts < MAX_FAILURES) unsaved.push({ order, attempts: attempts + 1 });
    }
  }
}

// ── Fills ────────────────────────────────────────────────────────────────────

/** Un fill de Hyperliquid (igual por WebSocket y por HTTP), o null si le falta algo o no se entiende. */
function parseFill(raw) {
  const side = { B: 'buy', A: 'sell' }[raw?.side];
  const [tid, oid, time] = [raw?.tid, raw?.oid, raw?.time].map(Number);
  const isValid = side && typeof raw.coin === 'string' && raw.coin !== ''
    && [tid, oid, time].every((value) => Number.isSafeInteger(value) && value > 0)
    && toUnits(raw.px) > 0n && toUnits(raw.sz) > 0n
    && toUnits(raw.fee) !== null && toUnits(raw.closedPnl) !== null;
  if (!isValid) return null;
  const text = (value) => String(value).trim();
  return {
    tid, oid, time, side,
    asset: raw.coin,
    price: text(raw.px),
    size: text(raw.sz),
    fee: text(raw.fee),
    closedPnl: text(raw.closedPnl),
    startPosition: toUnits(raw.startPosition) === null ? null : text(raw.startPosition),
  };
}

function parseFills(raw) {
  const fills = new Map();
  let invalid = 0;
  for (const item of Array.isArray(raw) ? raw : []) {
    const fill = parseFill(item);
    if (fill) fills.set(fill.tid, fill);
    else invalid += 1;
  }
  if (invalid) logger.warn('bot_fills_unreadable', { count: invalid });
  return [...fills.values()];
}

/** De los fills sin orden conocida, los que ocurrieron con la posición de un único bot abierta. */
async function findManualFills({ userId, accountId }, fills) {
  if (!fills.length) return [];
  const holders = await repository.listPositionHolders(userId, accountId);
  const manual = [];
  for (const { botId, asset, record } of holders) {
    const isShared = holders.some((other) => other.botId !== botId && sameAsset(other.asset, asset));
    const own = fills.filter((fill) => sameAsset(fill.asset, asset)).map((fill) => ({ ...fill, botId, role: 'manual', candleTime: null }));
    if (isShared || !own.length || record.pending || !record.entryId) continue;
    const position = await repository.getPositionFills(userId, botId, record.entryId);
    if (!position) continue;
    const stored = new Set(position.fills.map((fill) => fill.tid));
    const added = own.filter((fill) => !stored.has(fill.tid));
    const replay = replayPosition({ ...record, ...position, fills: [...position.fills, ...added] });
    if (replay) manual.push(...added.filter((fill) => replay.during.has(fill)));
  }
  return manual;
}

/** `waitingSince`: hora del primer fill que no se puede asignar todavía, o null. */
async function ingest({ userId, accountId, fills: raw }) {
  const nothing = { stored: 0, waitingSince: null };
  const fills = parseFills(raw);
  if (!fills.length || !(await repository.isExclusiveBotWallet(userId, accountId))) return nothing;
  await saveUnsavedOrders({ userId, accountId });

  const orders = new Map((await repository.listOrdersByOid(userId, accountId, fills.map((fill) => fill.oid)))
    .map((order) => [order.oid, order]));
  const known = fills.filter((fill) => orders.has(fill.oid)).map((fill) => ({ ...fill, ...orders.get(fill.oid) }));
  const changed = new Set(await repository.insertFills(userId, known, Date.now()));

  const unknown = fills.filter((fill) => !orders.has(fill.oid));
  const unresolved = unknown.length
    ? (await repository.listUnresolvedOrders(userId, accountId)).filter((order) => Date.now() - order.createdAt < LOST_ORDER_MS)
    : [];
  const isWaiting = (fill) => unresolved.some((order) => sameAsset(order.asset, fill.asset) && fill.time >= order.createdAt - OVERLAP_MS);
  const waiting = unknown.filter(isWaiting);
  const manual = await findManualFills({ userId, accountId }, unknown.filter((fill) => !isWaiting(fill)));
  for (const botId of await repository.insertFills(userId, manual, Date.now())) changed.add(botId);

  notify(userId, changed);
  return {
    stored: known.length + manual.length,
    waitingSince: waiting.length ? Math.min(...waiting.map((fill) => fill.time)) : null,
  };
}

/**
 * Fills llegados por WebSocket. `userId` y `accountId` los pone el servidor según
 * la dirección. No guarda nada si la wallet no es solo de bots o si es también la
 * de otra cuenta. Nunca lanza: lo que falle lo recoge el siguiente repaso.
 */
async function ingestFills({ userId, accountId, fills }) {
  const account = { userId, accountId };
  if ((queued.get(keyOf(account)) || 0) >= MAX_QUEUED) {
    logger.warn('bot_fills_queue_full', account);
    requestSync(account);
    return;
  }
  try {
    const { waitingSince } = await enqueue(account, () => ingest({ userId, accountId, fills }));
    if (waitingSince !== null) requestSync(account);
  } catch (err) {
    logger.warn('bot_fills_ingest_failed', { ...account, error: err.message });
    requestSync(account, limits.retryMs);
  }
}

// ── Repaso por HTTP ──────────────────────────────────────────────────────────

function hasBudget() {
  const { used, hardLimit } = hlWeightBudget.getSnapshot();
  return used < hardLimit * BUDGET_SHARE;
}

/** Averigua el `oid` de las órdenes cuya respuesta se perdió. */
async function resolveLostOrders({ userId, accountId }, hl) {
  const lost = (await repository.listUnresolvedOrders(userId, accountId)).filter((order) => Date.now() - order.createdAt < LOST_ORDER_MS);
  for (const order of lost.slice(0, MAX_LOOKUPS)) {
    const answer = await hl.getOrderStatus(order.cloid);
    const oid = answer?.status === 'order' ? Number(answer.order?.order?.oid) : null;
    if (Number.isSafeInteger(oid) && oid > 0) {
      await enqueue({ userId, accountId }, () => saveOrder({ ...order, userId, accountId, oid }));
    } else if (answer?.status === 'unknownOid' && Date.now() - order.createdAt > UNKNOWN_ORDER_MS) {
      await enqueue({ userId, accountId }, () => repository.removeUnsentOrder(userId, order.botId, order.cloid));
    }
  }
}

/** Devuelve true si quedó al día; false si hay que volver más tarde. */
async function runSync(account) {
  const { userId, accountId } = account;
  await enqueue(account, () => saveUnsavedOrders(account));
  const since = await repository.getSyncStart(userId, accountId);
  if (since === null || !(await repository.isExclusiveBotWallet(userId, accountId))) return true;
  if (!hasBudget()) return false;
  const hl = await hlRegistry.getFillsReader(userId, accountId);
  await resolveLostOrders(account, hl);

  const startedAt = Date.now();
  let startTime = Math.max(0, since - OVERLAP_MS);
  let isComplete = false;
  let waitingSince = Infinity;
  for (let page = 0; page < MAX_PAGES && !isComplete && hasBudget(); page += 1) {
    const fills = await hl.getUserFillsByTime({ startTime });
    if (!Array.isArray(fills)) throw new Error('respuesta no reconocida al leer las ejecuciones');
    const result = await enqueue(account, () => ingest({ ...account, fills }));
    waitingSince = Math.min(waitingSince, result.waitingSince ?? Infinity);
    isComplete = fills.length < PAGE_LIMIT;
    if (!isComplete) startTime = Math.max(startTime + 1, ...fills.map((fill) => Number(fill.time) || 0));
  }
  // Nunca hacia atrás, ni más allá de lo que quede por asignar.
  await repository.setSyncedUntil(userId, accountId, Math.max(since, Math.min(isComplete ? startedAt : startTime, waitingSince)));
  return isComplete && waitingSince === Infinity;
}

function syncState(account) {
  const key = keyOf(account);
  if (!syncs.has(key)) syncs.set(key, { running: null, lastAt: 0, timer: null, dueAt: 0, laterAt: 0, failures: 0 });
  return syncs.get(key);
}

/** Pide un repaso para dentro de un rato, sin esperar. Varias peticiones seguidas hacen uno. */
function requestSync({ userId, accountId }, delayMs = limits.afterOrderMs) {
  const account = { userId, accountId };
  const state = syncState(account);
  const dueAt = Date.now() + delayMs;
  if (state.timer && state.dueAt <= dueAt) {
    state.laterAt = Math.max(state.laterAt, dueAt); // el que viene puede ser demasiado pronto para esta
    return;
  }
  clearTimeout(state.timer);
  state.dueAt = dueAt;
  state.timer = setTimeout(() => {
    state.timer = null;
    // El que está en marcha pudo leer antes de lo que motivó esta petición.
    if (state.running) requestSync(account);
    else syncFills(account);
    const later = state.laterAt - Date.now();
    state.laterAt = 0;
    if (later > 0) requestSync(account, later);
  }, delayMs);
  state.timer.unref?.();
}

/**
 * Repasa las ejecuciones de la cuenta de un bot ({ userId, accountId }) desde el
 * último repaso. Uno a la vez por cuenta y como mucho cada `minIntervalMs`; si se
 * ha gastado la mitad del peso por minuto de Hyperliquid, lo deja para luego.
 * Nunca lanza. Devuelve si quedó al día.
 */
function syncFills({ userId, accountId }) {
  const account = { userId, accountId };
  const state = syncState(account);
  if (state.running) return state.running;
  const wait = state.lastAt + limits.minIntervalMs - Date.now();
  if (wait > 0) {
    requestSync(account, wait);
    return Promise.resolve(false);
  }
  state.lastAt = Date.now();
  state.running = runSync(account).then((isDone) => {
    state.failures = 0;
    if (!isDone) requestSync(account, limits.retryMs);
    return isDone;
  }, (err) => {
    state.failures += 1;
    logger.warn('bot_fills_sync_failed', { ...account, failures: state.failures, error: err.message });
    if (state.failures < MAX_FAILURES) requestSync(account, limits.retryMs * (2 ** (state.failures - 1)));
    return false;
  }).finally(() => { state.running = null; });
  return state.running;
}

/** Repasa sin esperar más de `limitMs`; si tarda, sigue por su cuenta. */
async function syncWithin(account, limitMs = limits.waitMs) {
  let timer;
  const limit = new Promise((resolve) => { timer = setTimeout(resolve, limitMs); });
  await Promise.race([syncFills(account), limit]);
  clearTimeout(timer);
}

/** Al arrancar: también los bots en pausa pueden haber cerrado su posición por SL o TP. Nunca lanza. */
async function syncOpenPositions(delayMs) {
  try {
    for (const account of await repository.listAccountsWithPositions()) requestSync(account, delayMs);
  } catch (err) {
    logger.warn('bot_fills_startup_sync_failed', { error: err.message });
  }
}

// ── Consulta ─────────────────────────────────────────────────────────────────

/**
 * Lo que le queda al bot de su posición registrada según los fills guardados, o
 * null si no se puede saber (aún no consta su entrada, o no se sabe cuánto abrió).
 */
async function getOwnSize({ userId, botId, record }) {
  if (!record.entryId || record.openedSize == null) return null;
  const position = await repository.getPositionFills(userId, botId, record.entryId);
  const replay = position && replayPosition({ ...record, ...position });
  return replay ? toNumber(replay.own) : null;
}

/** Para tests: olvida lo que hay en memoria. */
function forgetAll() {
  for (const { timer } of syncs.values()) clearTimeout(timer);
  syncs.clear();
  unsaved = [];
}

module.exports = {
  forgetAll,
  forgetOrder,
  getOwnSize,
  ingestFills,
  limits,
  onStored,
  recordOrder,
  requestSync,
  syncFills,
  syncOpenPositions,
  syncWithin,
};

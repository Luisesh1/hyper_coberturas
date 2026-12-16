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
 * manuales. Un fill `manual` solo se guarda si ocurrió con una posición del bot
 * abierta, según la hora y la posición que da el exchange. Una posición que ya no
 * está pero de la que falta alguna salida se sigue buscando hasta que conste.
 *
 * Un SL o TP podría ejecutarse con otro `oid`, y su fill parecer manual. Si hay fills
 * manuales después de ponerlo, el repaso pregunta qué fue de él: si se ejecutó y un
 * único fill cuadra en lado, tamaño y hora, es suyo; si no, no se sabe de quién es lo
 * que queda de una posición ampliada (`isOwnershipClear`) y el bot no la cierra.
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
const { replayPosition, sideOf, toNumber, toUnits } = require('./fill-math');

const MAX_PAGES = 6; // la última solo confirma que no queda nada
const OVERLAP_MS = 60_000; // desfase de relojes, o un fill que tardó en salir
const UNKNOWN_ORDER_MS = 120_000; // una orden que el exchange no conoce pasado este tiempo no llegó
const LOST_ORDER_MS = 86_400_000;
const MAX_LOOKUPS = 10;
const TRIGGER_MATCH_MS = 10_000; // entre que consta un SL o TP ejecutado y la hora de sus fills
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

/** Repasa la posición de una entrada con sus fills guardados y `added`; null si la entrada aún no consta. */
async function replayPeriod(userId, { botId, entryId, record }, added = []) {
  const position = await repository.getPositionFills(userId, botId, entryId);
  if (!position) return null;
  const side = sideOf(position.fills.find((fill) => fill.oid === position.entryOid));
  const stored = new Set(position.fills.map((fill) => fill.tid));
  const fills = added.filter((fill) => !stored.has(fill.tid));
  const replay = replayPosition({ side, openedSize: record?.openedSize, entryOid: position.entryOid, fills: [...position.fills, ...fills] });
  return replay && { ...replay, added: fills.filter((fill) => replay.during.has(fill)) };
}

/**
 * De los fills sin orden conocida, los que ocurrieron con la posición de un único bot abierta.
 * Los de una posición que el bot ya no tiene solo se asignan en el repaso (`isSweep`),
 * que los ve en orden: uno suelto podría ser de otra abierta después a mano.
 */
async function findManualFills({ userId, accountId }, fills, isSweep) {
  const result = { manual: [], needsSync: false, ended: [] };
  if (!fills.length) return result;
  const periods = await repository.listOpenPeriods(userId, accountId);
  const holders = await repository.listPositionHolders(userId, accountId);
  const claims = new Map(); // tid -> los fills que reclama cada bot
  const unclear = []; // { botId, asset } con un registro que no se puede cruzar con sus fills
  for (const { botId, asset, record } of holders) {
    const entryId = record.pending ? null : record.entryId;
    if (!entryId || !(await repository.getPositionFills(userId, botId, entryId))) unclear.push({ botId, asset });
  }
  for (const period of periods) {
    const { botId, asset } = period;
    const candidates = fills.filter((fill) => sameAsset(fill.asset, asset)).map((fill) => ({ ...fill, botId, role: 'manual', candleTime: null }));
    if (!candidates.length) continue;
    if (!period.record && !isSweep) {
      result.needsSync = true;
      continue;
    }
    const replay = await replayPeriod(userId, period, candidates);
    if (replay?.own === 0n && isSweep) result.ended.push(period.id);
    for (const fill of replay?.added ?? []) claims.set(fill.tid, [...(claims.get(fill.tid) ?? []), fill]);
  }
  for (const [fill, ...others] of claims.values()) {
    const isShared = others.some(({ botId }) => botId !== fill.botId)
      || unclear.some(({ botId, asset }) => botId !== fill.botId && sameAsset(asset, fill.asset));
    if (!isShared) result.manual.push(fill);
  }
  result.needsSync = result.needsSync || result.manual.length > 0; // puede ser un SL o TP ejecutado con otro `oid`
  return result;
}

/**
 * `waitingSince`: hora del primer fill que no se puede asignar todavía, o null.
 * `needsSync`: hay algo que solo aclara un repaso.
 */
async function ingest({ userId, accountId, fills: raw, isSweep = false }) {
  const nothing = { waitingSince: null, needsSync: false };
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
  const { manual, needsSync, ended } = await findManualFills({ userId, accountId }, unknown.filter((fill) => !isWaiting(fill)), isSweep);
  for (const botId of await repository.insertFills(userId, manual, Date.now())) changed.add(botId);
  await repository.settlePeriods(userId, ended);

  notify(userId, changed);
  return {
    needsSync,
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
    const { waitingSince, needsSync } = await enqueue(account, () => ingest({ userId, accountId, fills }));
    if (needsSync || waitingSince !== null) requestSync(account);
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

/** Qué dice `orderStatus` de un SL o TP; null si sigue abierto. */
function protectionState(answer) {
  const status = answer?.status === 'order' ? answer.order?.status : null;
  if (status === 'open') return null;
  if (status === 'filled' || status === 'triggered') return 'executed';
  // canceled, marginCanceled, reduceOnlyCanceled, rejected, tickRejected, scheduledCancel…
  return /(cancel(ed)?|rejected)$/i.test(String(status)) ? 'cancelled' : 'unknown';
}

/** Los `oid` de fills manuales que cuadran con un SL o TP ejecutado: mismo lado, tamaño y hora. */
async function findTriggeredOids(userId, { botId, asset }, { order, statusTimestamp }) {
  const at = Number(statusTimestamp);
  const side = { B: 'buy', A: 'sell' }[order?.side];
  const size = toUnits(order?.origSz);
  if (!side || !size || !Number.isSafeInteger(at)) return [];
  const sums = new Map();
  for (const fill of await repository.listManualFills(userId, botId, asset, at - TRIGGER_MATCH_MS, at + TRIGGER_MATCH_MS)) {
    if (fill.side === side) sums.set(fill.oid, (sums.get(fill.oid) ?? 0n) + toUnits(fill.size));
  }
  return [...sums].filter(([, sum]) => sum === size).map(([oid]) => oid);
}

/** Averigua qué fue de los SL y TP que pudieron ejecutarse con otro `oid`. Devuelve false si queda alguno sin mirar. */
async function checkProtections(account, hl) {
  const { userId, accountId } = account;
  const orders = await repository.listDoubtfulProtections(userId, accountId, Date.now() - LOST_ORDER_MS);
  const executed = [];
  for (const order of orders.slice(0, MAX_LOOKUPS)) {
    if (!hasBudget()) return false;
    const checkedAt = Date.now();
    const answer = await hl.getOrderStatus(order.oid);
    const state = protectionState(answer);
    await repository.setOrderState(userId, order.id, state, checkedAt);
    if (state === 'executed') executed.push({ order, oids: await findTriggeredOids(userId, order, answer.order) });
  }
  const claimed = executed.flatMap(({ order, oids }) => oids.map((oid) => `${order.botId}:${oid}`));
  for (const { order, oids } of executed) {
    const isUnique = oids.length === 1 && claimed.filter((key) => key === `${order.botId}:${oids[0]}`).length === 1;
    if (!isUnique) continue;
    await enqueue(account, () => repository.linkFills(userId, order, oids[0]));
    notify(userId, [order.botId]);
  }
  return orders.length <= MAX_LOOKUPS;
}

/**
 * Deja de buscar salidas de las posiciones que, según sus fills, ya se cerraron del
 * todo. Devuelve si queda alguna que el bot ya no tiene pero de la que falta la salida.
 */
async function settleClosed({ userId, accountId }) {
  const closed = [];
  let isMissingExit = false;
  for (const period of await repository.listOpenPeriods(userId, accountId)) {
    const replay = await replayPeriod(userId, period);
    if (replay?.own === 0n) closed.push(period.id);
    else if (replay && !period.record) isMissingExit = true;
  }
  await repository.settlePeriods(userId, closed);
  return isMissingExit;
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
  const seen = new Set();
  // Una respuesta corta no es la última: el límite no siempre es el documentado. Lo es
  // la que, desde la hora del último fill visto, no trae ninguno nuevo.
  for (let page = 0; page < MAX_PAGES && !isComplete && hasBudget(); page += 1) {
    const fills = await hl.getUserFillsByTime({ startTime });
    if (!Array.isArray(fills)) throw new Error('respuesta no reconocida al leer las ejecuciones');
    const result = await enqueue(account, () => ingest({ ...account, fills, isSweep: true }));
    waitingSince = Math.min(waitingSince, result.waitingSince ?? Infinity);
    isComplete = fills.every((fill) => seen.has(fill?.tid));
    for (const fill of fills) {
      seen.add(fill?.tid);
      startTime = Math.max(startTime, Number(fill?.time) || 0);
    }
  }
  // Nunca hacia atrás, ni más allá de lo que quede por asignar.
  await repository.setSyncedUntil(userId, accountId, Math.max(since, Math.min(isComplete ? startedAt : startTime, waitingSince)));
  if (!isComplete || waitingSince !== Infinity) return false;
  if (!(await checkProtections(account, hl))) return false;
  const state = syncState(account);
  if (!(await enqueue(account, () => settleClosed(account)))) state.searches = 0;
  else if (state.searches < MAX_FAILURES) {
    // El fill pudo tardar en salir. Si no aparece, lo retoman el siguiente repaso o el arranque.
    requestSync(account, limits.retryMs * (2 ** state.searches));
    state.searches += 1;
  }
  return true;
}

function syncState(account) {
  const key = keyOf(account);
  if (!syncs.has(key)) syncs.set(key, { running: null, lastAt: 0, timer: null, dueAt: 0, laterAt: 0, failures: 0, searches: 0, isDone: false });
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
  state.isDone = false;
  state.running = runSync(account).then((isDone) => {
    state.failures = 0;
    state.isDone = isDone;
    if (!isDone) requestSync(account, limits.retryMs);
    return isDone;
  }, (err) => {
    state.failures += 1;
    logger.warn('bot_fills_sync_failed', { ...account, failures: state.failures, error: err.message });
    requestSync(account, limits.retryMs * (2 ** Math.min(state.failures - 1, MAX_FAILURES - 1)));
    return false;
  }).finally(() => { state.running = null; });
  return state.running;
}

/**
 * Repasa sin esperar más de `limitMs`; si tarda, sigue por su cuenta. Devuelve si
 * quedó al día. Vale el último si es de hace menos de `minIntervalMs`.
 */
async function syncWithin(account, limitMs = limits.waitMs) {
  const state = syncState(account);
  if (state.running) requestSync(account); // pudo leer antes de lo que motiva este
  const wasDone = state.isDone && state.lastAt + limits.minIntervalMs > Date.now();
  let timer;
  const limit = new Promise((resolve) => { timer = setTimeout(() => resolve(false), limitMs); });
  const isDone = await Promise.race([syncFills(account), limit]);
  clearTimeout(timer);
  return isDone || wasDone;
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

/**
 * Con las ejecuciones al día, si explican la posición que se ve (`position`, de toda la
 * cuenta), dejan al bot al menos lo registrado y consta qué fue de sus SL y TP: lo
 * registrado es suyo.
 */
async function isOwnershipClear({ userId, botId, record, position }) {
  if (!record.entryId) return false;
  const stored = await repository.getPositionFills(userId, botId, record.entryId);
  const replay = stored && replayPosition({ ...record, ...stored });
  const held = toUnits(position.size);
  if (!replay || replay.end === null || held === null || replay.own < toUnits(record.size)) return false;
  const size = held < 0n ? -held : held;
  if (replay.end !== (record.side === 'long' ? size : -size)) return false;
  return !(await repository.hasUnmatchedProtection(userId, botId, record.entryId));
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
  isOwnershipClear,
  limits,
  onStored,
  recordOrder,
  requestSync,
  syncFills,
  syncOpenPositions,
  syncWithin,
};

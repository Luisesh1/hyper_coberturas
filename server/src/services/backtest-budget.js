/**
 * Memoria que pueden ocupar a la vez los resultados de backtests en este
 * servidor, que es también el que mueve las coberturas. Cada operación reserva
 * al empezar todo lo que podrá usar, según sus velas, y la devuelve cuando
 * nadie guarda ya el resultado. Reservar una sola vez evita que dos operaciones
 * a medias se esperen entre sí. Los bots (carril `live`) no pasan por aquí.
 * Quien carga velas reserva antes de pedirlas: las que esperan también ocupan.
 */
const { BacktestBusyError, JobAbortedError, ValidationError } = require('../errors/app-error');
const { MAX_CANDLES } = require('../strategy-runner/run-job');

const MB = 1024 * 1024;
const CAPACITY = 230 * MB;
const BASE = 4 * MB;
const PER_CANDLE = 10 * 1024;
// De las que solo se leen: ni resultado, ni señales, ni curvas.
const PER_EXTRA_CANDLE = 1024;
const MAX_WAITING = 20;
const MAX_USER_WAITING = 5;
// En pantalla, un usuario tiene un backtest del tamaño que sea, o varios hasta aquí.
const USER_CAPACITY = CAPACITY / 2;
const DEFAULT_WAIT_MS = 10_000;
// Lo que la cola cede el paso a quien espera en pantalla. Espera 5 min en total:
// los que queden en marcha tienen tiempo de acabar.
const QUEUE_PATIENCE_MS = 2 * 60_000;

let used = 0;
const waiting = [];
// Reservas de resultados guardados que se pueden descartar, de antigua a nueva.
const discardable = new Map();
const heldByUser = new Map(); // userId → lo reservado en pantalla
// userId → su último turno. Solo importa mientras alguien espera.
const lastTurn = new Map();
let turns = 0;

const sizeOf = (candles) => BASE + (candles * PER_CANDLE);

function count(bytes, userId) {
  used += bytes;
  if (userId == null) return;
  const held = (heldByUser.get(userId) ?? 0) + bytes;
  if (held > 0) heldByUser.set(userId, held);
  else heldByUser.delete(userId);
}

/** Descarta resultados guardados solo si con ellos basta para que quepa. */
function makeRoom(bytes) {
  let reclaimable = 0;
  for (const lease of discardable.keys()) reclaimable += lease.bytes;
  if (used + bytes - reclaimable > CAPACITY) return false;
  for (const [lease, discard] of discardable) {
    if (used + bytes <= CAPACITY) break;
    discard();
    lease.free();
  }
  return true;
}

/**
 * A quién le toca: solo a quienes esperan en pantalla, si hay alguno; pero si
 * la cola ya ha cedido bastante, solo a ella.
 */
function turn() {
  // Quien recupera su memoria va antes que nadie: su resultado ya está en camino.
  const resuming = waiting.filter((entry) => entry.resuming);
  if (resuming.length) return resuming;
  const overdue = waiting.find((entry) => !entry.onScreen && Date.now() - entry.since >= QUEUE_PATIENCE_MS);
  if (overdue) return [overdue];
  const onScreen = shareOut(waiting.filter((entry) => entry.onScreen));
  return onScreen.length ? onScreen : waiting.filter((entry) => !entry.onScreen);
}

/** Uno por usuario y vuelta: primero quien no tiene nada, luego a quien hace más que no le toca. */
function shareOut(entries) {
  const before = new Map();
  const ranked = entries.map((entry) => {
    const { userId } = entry;
    const rank = userId == null ? 0 : before.get(userId) ?? (heldByUser.has(userId) ? 1 : 0);
    before.set(userId, rank + 1);
    return { entry, rank, last: lastTurn.get(userId) ?? 0 };
  });
  return ranked.sort((a, b) => a.rank - b.rank || a.last - b.last).map(({ entry }) => entry)
    .filter(({ userId, bytes }) => !heldByUser.has(userId) || heldByUser.get(userId) + bytes <= USER_CAPACITY);
}

// Pasa el primero que quepa: uno grande no bloquea a los pequeños de su turno.
function admit() {
  for (;;) {
    const entry = turn().find(({ bytes }) => makeRoom(bytes));
    if (!entry) return;
    waiting.splice(waiting.indexOf(entry), 1);
    if (!waiting.length) lastTurn.clear();
    else if (entry.userId != null) lastTurn.set(entry.userId, turns += 1);
    entry.start();
  }
}

function createLease(bytes, userId) {
  count(bytes, userId);
  let released = false;
  let suspended = false;
  let restoring = null; // { entry, promise, reject } mientras espera recuperar su memoria
  const dropRestore = (error) => {
    if (!restoring) return;
    const { entry, reject } = restoring;
    restoring = null;
    clearTimeout(entry.timer);
    if (waiting.includes(entry)) waiting.splice(waiting.indexOf(entry), 1);
    reject(error);
  };
  const lease = {
    bytes,
    remaining: bytes,
    spend(amount) { lease.remaining -= amount; },
    /** Ajusta la reserva a lo que de verdad se conserva. */
    resize(size) {
      if (released) return;
      if (!suspended) count(size - lease.bytes, userId);
      lease.bytes = size;
      admit();
    },
    /** Al llegar las velas: lo reservado y lo que puede ocupar el resultado pasan a ser los de `candles`. */
    fit(candles) {
      assertCandles(candles);
      const bytes = sizeOf(candles);
      if (bytes > lease.bytes && !makeRoom(bytes - lease.bytes)) throw new BacktestBusyError();
      lease.remaining = bytes;
      lease.resize(bytes);
    },
    /** Cede la memoria si otra operación la necesita; antes llama a `discard`. */
    allowDiscard(discard) {
      if (released) return;
      discardable.set(lease, discard);
      admit();
    },
    forbidDiscard() { discardable.delete(lease); },
    /**
     * Mientras el trabajo no avanza (congelado o esperando turno en el ejecutor), su
     * memoria queda para los demás. Antes de leer su resultado hay que recuperarla
     * con `restore`.
     */
    suspend() {
      if (released) return;
      // Congelado otra vez antes de recuperarla: deja de pedirla.
      dropRestore(new JobAbortedError());
      if (suspended) return;
      suspended = true;
      count(-lease.bytes, userId);
      admit();
    },
    /**
     * Vuelve a reservar lo suyo, antes que nadie que espere; sin plazo, porque el
     * resultado ya viene. Resuelve al tenerla. `signal`: deja de esperar (JobAbortedError).
     */
    restore({ signal } = {}) {
      if (released || !suspended) return Promise.resolve();
      if (signal?.aborted) return Promise.reject(new JobAbortedError());
      if (!restoring) {
        const entry = { bytes: lease.bytes, onScreen: false, resuming: true, since: Date.now() };
        let reject;
        const promise = new Promise((resolve, fail) => {
          reject = fail;
          entry.start = () => {
            restoring = null;
            suspended = false;
            count(lease.bytes, userId);
            resolve();
          };
        });
        promise.catch(() => {});
        restoring = { entry, promise, reject };
        waiting.push(entry);
        admit();
      }
      const { promise } = restoring ?? { promise: Promise.resolve() };
      if (!signal) return promise;
      return new Promise((resolve, reject) => {
        const onAbort = () => reject(new JobAbortedError());
        signal.addEventListener('abort', onAbort, { once: true });
        promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
      });
    },
    /** Sin avisar a los que esperan: lo usa makeRoom a mitad de su cuenta. */
    free() {
      if (released) return;
      released = true;
      discardable.delete(lease);
      dropRestore(new JobAbortedError());
      if (!suspended) count(-lease.bytes, userId);
    },
    release() {
      lease.free();
      admit();
    },
  };
  return lease;
}

function assertCandles(evaluated) {
  if (evaluated <= MAX_CANDLES) return;
  throw new ValidationError(`El backtest admite ${MAX_CANDLES} velas como máximo y el periodo pedido tiene ${evaluated}`);
}

async function reserve(bytes, { waitMs = DEFAULT_WAIT_MS, onScreen = false, userId, signal } = {}) {
  if (signal?.aborted) throw new JobAbortedError();
  const owner = onScreen ? userId : undefined;
  return new Promise((resolve, reject) => {
    const entry = { bytes, onScreen, userId: owner, since: Date.now() };
    const settle = () => {
      clearTimeout(entry.timer);
      signal?.removeEventListener('abort', onAbort);
    };
    const leave = (error = new BacktestBusyError()) => {
      settle();
      waiting.splice(waiting.indexOf(entry), 1);
      reject(error);
      admit(); // quizá solo le cedían el paso a él
    };
    const onAbort = () => leave(new JobAbortedError());
    entry.start = () => {
      settle();
      resolve(createLease(bytes, owner));
    };
    entry.timer = setTimeout(() => leave(), waitMs);
    signal?.addEventListener('abort', onAbort, { once: true });
    waiting.push(entry);
    admit();
    // Se cuentan aparte: muchos en pantalla no dejan a la cola sin plaza.
    if (!waiting.includes(entry)) return;
    const isCrowded = waiting.filter((other) => other.onScreen === onScreen).length > MAX_WAITING;
    if (isCrowded || (owner != null && waiting.filter((other) => other.userId === owner).length > MAX_USER_WAITING)) leave();
  });
}

/**
 * Ejecuta `task(lease)` con la reserva de `candles`: las velas, o cuántas serán como
 * mucho si las carga `task`, que entonces llama a `lease.fit(cuántas)` al tenerlas. Al
 * terminar la libera, salvo que se pase `onLease`: entonces quien recibe el resultado
 * la libera al soltarlo. `onScreen`: pasa por delante de la cola; con `userId`,
 * repartiendo entre usuarios. `warmupBars`: cuántas de las velas son de calentamiento;
 * ocupan memoria, pero no cuentan para el máximo. `extraCandles`: las de otras series,
 * que se cargan con esta misma reserva. `signal`: al abortarlo deja de
 * esperar (JobAbortedError); a `task` no la para.
 */
async function withBacktestBudget(candles, { waitMs, onLease, onScreen, userId, warmupBars = 0, extraCandles = 0, signal } = {}, task) {
  const expected = Number.isInteger(candles) ? Math.min(candles, MAX_CANDLES) : candles?.length ?? 0;
  assertCandles(expected - warmupBars);
  const extraBytes = extraCandles * PER_EXTRA_CANDLE;
  const lease = await reserve(sizeOf(expected) + extraBytes, { waitMs, onScreen, userId, signal });
  lease.spend(extraBytes); // no son para el resultado
  let handedOver = false;
  try {
    const result = await task(lease);
    if (onLease) {
      onLease(lease);
      handedOver = true;
    }
    return result;
  } finally {
    if (!handedOver) lease.release();
  }
}

module.exports = { withBacktestBudget };

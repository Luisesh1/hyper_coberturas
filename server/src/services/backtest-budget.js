/**
 * Memoria que pueden ocupar a la vez los resultados de backtests en este
 * servidor, que es también el que mueve las coberturas. Cada operación reserva
 * al empezar todo lo que podrá usar, según sus velas, y la devuelve cuando
 * nadie guarda ya el resultado. Reservar una sola vez evita que dos operaciones
 * a medias se esperen entre sí. Los bots (carril `live`) no pasan por aquí.
 */
const { BacktestBusyError, JobAbortedError, ValidationError } = require('../errors/app-error');
const { MAX_CANDLES } = require('../strategy-runner/run-job');

const MB = 1024 * 1024;
const CAPACITY = 230 * MB;
const BASE = 4 * MB;
const PER_CANDLE = 10 * 1024;
const MAX_WAITING = 20;
const DEFAULT_WAIT_MS = 10_000;
// Lo que la cola cede el paso a quien espera en pantalla. Espera 5 min en total:
// los que queden en marcha tienen tiempo de acabar.
const QUEUE_PATIENCE_MS = 2 * 60_000;

let used = 0;
const waiting = [];
// Reservas de resultados guardados que se pueden descartar, de antigua a nueva.
const discardable = new Map();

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
  const overdue = waiting.find((entry) => !entry.onScreen && Date.now() - entry.since >= QUEUE_PATIENCE_MS);
  if (overdue) return [overdue];
  const onScreen = waiting.filter((entry) => entry.onScreen);
  return onScreen.length ? onScreen : waiting;
}

// Pasa el primero que quepa: uno grande no bloquea a los pequeños de su turno.
function admit() {
  for (;;) {
    const entry = turn().find(({ bytes }) => makeRoom(bytes));
    if (!entry) return;
    waiting.splice(waiting.indexOf(entry), 1);
    entry.start();
  }
}

function createLease(bytes) {
  used += bytes;
  let released = false;
  const lease = {
    bytes,
    remaining: bytes,
    spend(amount) { lease.remaining -= amount; },
    /** Ajusta la reserva a lo que de verdad se conserva. */
    resize(size) {
      if (released) return;
      used += size - lease.bytes;
      lease.bytes = size;
      admit();
    },
    /** Cede la memoria si otra operación la necesita; antes llama a `discard`. */
    allowDiscard(discard) {
      if (released) return;
      discardable.set(lease, discard);
      admit();
    },
    forbidDiscard() { discardable.delete(lease); },
    /** Sin avisar a los que esperan: lo usa makeRoom a mitad de su cuenta. */
    free() {
      if (released) return;
      released = true;
      discardable.delete(lease);
      used -= lease.bytes;
    },
    release() {
      lease.free();
      admit();
    },
  };
  return lease;
}

async function reserve(candles, { waitMs = DEFAULT_WAIT_MS, onScreen = false, warmupBars = 0, signal } = {}) {
  if (signal?.aborted) throw new JobAbortedError();
  const count = Array.isArray(candles) ? candles.length : 0;
  const evaluated = count - warmupBars;
  if (evaluated > MAX_CANDLES) {
    throw new ValidationError(`El backtest admite ${MAX_CANDLES} velas como máximo y el periodo pedido tiene ${evaluated}`);
  }
  const bytes = BASE + (count * PER_CANDLE);
  return new Promise((resolve, reject) => {
    const entry = { bytes, onScreen, since: Date.now() };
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
      resolve(createLease(bytes));
    };
    entry.timer = setTimeout(() => leave(), waitMs);
    signal?.addEventListener('abort', onAbort, { once: true });
    waiting.push(entry);
    admit();
    // Se cuentan aparte: muchos en pantalla no dejan a la cola sin plaza.
    if (waiting.includes(entry) && waiting.filter((other) => other.onScreen === onScreen).length > MAX_WAITING) leave();
  });
}

/**
 * Ejecuta `task(lease)` con una reserva. Al terminar la libera, salvo que se
 * pase `onLease`: entonces quien recibe el resultado la libera al soltarlo.
 * `onScreen`: pasa por delante de la cola. `warmupBars`: cuántas de las velas son
 * de calentamiento; ocupan memoria, pero no cuentan para el máximo. `signal`: al
 * abortarlo deja de esperar (JobAbortedError); a `task` no la para.
 */
async function withBacktestBudget(candles, { waitMs, onLease, onScreen, warmupBars, signal } = {}, task) {
  const lease = await reserve(candles, { waitMs, onScreen, warmupBars, signal });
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

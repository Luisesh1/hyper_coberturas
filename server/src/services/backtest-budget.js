/**
 * Memoria que pueden ocupar a la vez los resultados de backtests en este
 * servidor, que es también el que mueve las coberturas. Cada operación reserva
 * al empezar todo lo que podrá usar, según sus velas, y la devuelve cuando
 * nadie guarda ya el resultado. Reservar una sola vez evita que dos operaciones
 * a medias se esperen entre sí. Los bots (carril `live`) no pasan por aquí.
 */
const { ValidationError, BacktestBusyError } = require('../errors/app-error');
const { MAX_CANDLES } = require('../strategy-runner/run-job');

const MB = 1024 * 1024;
const CAPACITY = 230 * MB;
const BASE = 4 * MB;
const PER_CANDLE = 10 * 1024;
const MAX_WAITING = 20;
const DEFAULT_WAIT_MS = 10_000;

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

// Pasa el primero que quepa: uno grande no bloquea a los pequeños.
function admit() {
  for (const entry of [...waiting]) {
    if (makeRoom(entry.bytes)) {
      waiting.splice(waiting.indexOf(entry), 1);
      entry.start();
    }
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

async function reserve(candles, { waitMs = DEFAULT_WAIT_MS } = {}) {
  const count = Array.isArray(candles) ? candles.length : 0;
  if (count > MAX_CANDLES) {
    throw new ValidationError(`El backtest admite ${MAX_CANDLES} velas como máximo y el periodo pedido tiene ${count}`);
  }
  const bytes = BASE + (count * PER_CANDLE);
  if (makeRoom(bytes)) return createLease(bytes);
  if (waiting.length >= MAX_WAITING) throw new BacktestBusyError();
  return new Promise((resolve, reject) => {
    const entry = { bytes };
    const timer = setTimeout(() => {
      waiting.splice(waiting.indexOf(entry), 1);
      reject(new BacktestBusyError());
    }, waitMs);
    entry.start = () => {
      clearTimeout(timer);
      resolve(createLease(bytes));
    };
    waiting.push(entry);
  });
}

/**
 * Ejecuta `task(lease)` con una reserva. Al terminar la libera, salvo que se
 * pase `onLease`: entonces quien recibe el resultado la libera al soltarlo.
 */
async function withBacktestBudget(candles, { waitMs, onLease } = {}, task) {
  const lease = await reserve(candles, { waitMs });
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

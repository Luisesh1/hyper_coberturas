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

function makeRoom(bytes) {
  for (const [lease, discard] of discardable) {
    if (used + bytes <= CAPACITY) break;
    discard();
    lease.release();
  }
  return used + bytes <= CAPACITY;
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
    remaining: bytes,
    spend(amount) { lease.remaining -= amount; },
    /** Cede la memoria si otra operación la necesita; antes llama a `discard`. */
    allowDiscard(discard) {
      if (released) return;
      discardable.set(lease, discard);
      admit();
    },
    release() {
      if (released) return;
      released = true;
      discardable.delete(lease);
      used -= bytes;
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

const DELIVERY_TIMEOUT_MS = 120_000;

/** Para `onLease`: conserva la reserva hasta que la respuesta HTTP sale entera. */
function untilResponseCloses(res) {
  return (lease) => {
    if (res.destroyed) {
      lease.release();
      return;
    }
    const timer = setTimeout(() => res.destroy(), DELIVERY_TIMEOUT_MS);
    res.on('close', () => {
      clearTimeout(timer);
      lease.release();
    });
  };
}

module.exports = { untilResponseCloses, withBacktestBudget };

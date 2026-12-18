/**
 * Turnos para leer ejecuciones guardadas. Cada una pesa hasta 16 MB, y leer y
 * serializar muchas a la vez agota la memoria del proceso que mueve las coberturas.
 * El sitio se pide antes de tocar la base.
 */
const KeyedLimiter = require('../../utils/keyed-limiter');
const { BacktestBusyError, JobAbortedError } = require('../../errors/app-error');
const { sendStored, storeResult } = require('../backtest-delivery');

const MAX_PROCESSING = 2;

function createResultReads({ maxWaitingPerUser = 5, maxWaiting = 20 } = {}) {
  // Dos límites: el del usuario dura hasta que acaba de descargar, así guarda un solo
  // resultado; el total, solo lo que se tarda en leer, para que quien descarga despacio
  // no deje sin sitio a los demás.
  const users = new KeyedLimiter({ maxConcurrent: Number.MAX_SAFE_INTEGER });
  const processing = new KeyedLimiter({ maxConcurrent: MAX_PROCESSING });
  const waiting = new Map(); // userId → los que aún no han empezado a leer

  function startWaiting(userId) {
    const mine = waiting.get(userId) ?? 0;
    const total = [...waiting.values()].reduce((sum, count) => sum + count, 0);
    if (mine >= maxWaitingPerUser || total >= maxWaiting) {
      throw new BacktestBusyError('Hay demasiados resultados abriéndose a la vez. Espera un momento y vuelve a intentarlo.');
    }
    waiting.set(userId, mine + 1);
    let left = false;
    return () => {
      if (left) return;
      left = true;
      const rest = waiting.get(userId) - 1;
      if (rest) waiting.set(userId, rest);
      else waiting.delete(userId);
    };
  }

  /**
   * `task(process)`: tiene el sitio del usuario hasta que acaba, y lee dentro de
   * `process(fn)`. Con la cola llena, BacktestBusyError. Al abortar `signal` deja de
   * esperar; lo que ya esté leyendo conserva el sitio hasta que acaba de verdad.
   */
  async function run({ userId, signal }, task) {
    if (signal?.aborted) throw new JobAbortedError();
    const stopWaiting = startWaiting(userId);
    const checkWanted = () => { if (signal?.aborted) throw new JobAbortedError(); };
    let onAbort;
    const aborted = new Promise((_resolve, reject) => {
      onAbort = () => { stopWaiting(); reject(new JobAbortedError()); };
      signal?.addEventListener('abort', onAbort, { once: true });
    });
    const done = users.run(userId, async () => {
      checkWanted();
      return task((fn) => processing.run(userId, async () => {
        checkWanted();
        stopWaiting();
        return fn();
      }));
    });
    try {
      return await Promise.race([done, aborted]);
    } finally {
      signal?.removeEventListener('abort', onAbort);
      stopWaiting();
    }
  }

  return { run };
}

const reads = createResultReads();

/** Envía lo que devuelve `read()`, que se llama cuando toca. `signal`: el cliente se ha ido. */
async function respondWithRead(res, { userId, signal }, read) {
  const closed = new Promise((resolve) => { res.once('close', resolve); });
  await reads.run({ userId, signal }, async (process) => {
    const stored = await process(() => storeResult(async () => {
      const result = await read();
      if (signal.aborted) throw new JobAbortedError();
      return result;
    }));
    try {
      sendStored(res, stored, { userId });
    } finally {
      stored.release();
    }
    if (!signal.aborted) await closed;
  });
}

/** Lo mismo para quien no responde con el resultado entero: devuelve lo que dé `read()`. */
function readInTurn({ userId, signal }, read) {
  return reads.run({ userId, signal }, (process) => process(read));
}

module.exports = { createResultReads, readInTurn, respondWithRead };

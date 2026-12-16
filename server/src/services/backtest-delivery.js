/**
 * Entrega de resultados de backtest, que pueden pesar decenas de MB. Se
 * serializan una sola vez y todas las respuestas envían los mismos bytes. Su
 * reserva de memoria (ver backtest-budget.js) dura hasta que nadie los guarda
 * ni los está recibiendo.
 */
const { setImmediate: yieldLoop } = require('node:timers/promises');
const { BacktestBusyError } = require('../errors/app-error');

const MB = 1024 * 1024;
// Cada conexión que no lee retiene además unos MB en el kernel, que cuentan en
// el límite del contenedor. Lo que pesa menos de 1 MB no ocupa plaza.
const LARGE_RESPONSE_BYTES = 1 * MB;
const MAX_DELIVERIES = 16;
const MAX_USER_DELIVERIES = 4;
const DELIVERY_TIMEOUT_MS = 120_000;
const SLICE_LENGTH = 200;
const MAX_SPLIT_DEPTH = 3; // data.benchmarks.<nombre>.<campo>

const deliveries = new Map(); // userId → respuestas grandes a medio enviar

/**
 * JSON.stringify por trozos, cediendo el turno entre ellos: un resultado máximo
 * de una vez bloquearía las coberturas durante un segundo.
 */
async function serialize(value, chunks = [], depth = 0) {
  const push = (text) => chunks.push(Buffer.from(text));
  if (Array.isArray(value) && value.length > SLICE_LENGTH) {
    for (let i = 0; i < value.length; i += SLICE_LENGTH) {
      push(`${i ? ',' : '['}${JSON.stringify(value.slice(i, i + SLICE_LENGTH)).slice(1, -1)}`);
      await yieldLoop();
    }
    push(']');
  } else if (value && typeof value === 'object' && !Array.isArray(value) && depth < MAX_SPLIT_DEPTH) {
    let separator = '{';
    for (const [key, item] of Object.entries(value)) {
      if (item !== undefined) {
        push(`${separator}${JSON.stringify(key)}:`);
        await serialize(item, chunks, depth + 1);
        separator = ',';
      }
    }
    push(separator === '{' ? '{}' : '}');
  } else {
    push(JSON.stringify(value));
    await yieldLoop();
  }
  return chunks;
}

const byteLength = (chunks) => chunks.reduce((sum, chunk) => sum + chunk.length, 0);

function createStored(chunks, lease) {
  let readers = 0;
  let released = false;
  let discard = null;
  let discardReady = false;
  const settle = () => {
    if (readers) return;
    if (released) lease?.release();
    else if (discardReady) lease?.allowDiscard(discard);
  };
  return {
    chunks,
    bytes: byteLength(chunks),
    /** Empieza una entrega; devuelve la función que la termina. */
    open() {
      readers += 1;
      lease?.forbidDiscard();
      let closed = false;
      return () => {
        if (closed) return;
        closed = true;
        readers -= 1;
        discardReady = discard !== null;
        settle();
      };
    },
    /** Cede la memoria si hace falta: tras la primera entrega o tras `graceMs`. */
    allowDiscard(onDiscard, graceMs) {
      discard = onDiscard;
      setTimeout(() => {
        discardReady = true;
        settle();
      }, graceMs).unref();
    },
    /** Nadie más lo pedirá. Las entregas en marcha terminan. */
    release() {
      released = true;
      settle();
    },
  };
}

/**
 * `run(onLease)` ejecuta el backtest. Devuelve su resultado ya serializado, con
 * la reserva reducida a lo que ocupa así.
 */
async function storeResult(run) {
  let lease = null;
  const result = await run((value) => { lease = value; });
  try {
    const stored = createStored(await serialize(result), lease);
    lease?.resize(stored.bytes);
    return stored;
  } catch (error) {
    lease?.release();
    throw error;
  }
}

/**
 * Envía `{ success, data }`. Con `job`, los datos son los del trabajo y el
 * resultado va en `data.result`. Rechaza con 429 si hay demasiados envíos.
 */
function sendStored(res, stored, { userId, job = null }) {
  if (res.destroyed) return;
  const large = stored.bytes > LARGE_RESPONSE_BYTES;
  if (large) {
    const mine = deliveries.get(userId) || 0;
    const total = [...deliveries.values()].reduce((sum, count) => sum + count, 0);
    if (mine >= MAX_USER_DELIVERIES || total >= MAX_DELIVERIES) {
      throw new BacktestBusyError('Hay demasiados resultados de backtest descargándose. Espera un momento y vuelve a intentarlo.');
    }
    deliveries.set(userId, mine + 1);
  }

  const close = stored.open();
  // Límite total: un cliente que lee a cuentagotas no puede retener la memoria.
  const timer = setTimeout(() => res.destroy(), DELIVERY_TIMEOUT_MS);
  res.on('close', () => {
    clearTimeout(timer);
    if (large) {
      const left = deliveries.get(userId) - 1;
      if (left) deliveries.set(userId, left);
      else deliveries.delete(userId);
    }
    close();
  });

  const head = job ? `${JSON.stringify({ success: true, data: job }).slice(0, -2)},"result":` : '{"success":true,"data":';
  const parts = [Buffer.from(head), ...stored.chunks, Buffer.from(job ? '}}' : '}')];
  res.status(200).type('json').set('Content-Length', String(byteLength(parts)));
  res.cork();
  for (const part of parts) res.write(part);
  res.uncork();
  res.end();
}

/** Ejecuta un backtest y envía su resultado, que no se guarda. */
async function respondWithBacktest(res, userId, run) {
  const stored = await storeResult(run);
  try {
    sendStored(res, stored, { userId });
  } finally {
    stored.release();
  }
}

module.exports = { respondWithBacktest, sendStored, storeResult };

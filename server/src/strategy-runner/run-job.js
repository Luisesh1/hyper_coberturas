/**
 * Lanza cada trabajo en un proceso hijo nuevo, con carriles independientes.
 * Lo usan los contenedores del ejecutor (server.js) y el modo `embedded`
 * (client.js). Sin dependencias de npm: el contenedor no lleva node_modules.
 */
const os = require('node:os');
const path = require('node:path');
const { isUtf8 } = require('node:buffer');
const { randomInt } = require('node:crypto');
const { spawn } = require('node:child_process');
const { ValidationError, RunnerUnavailableError } = require('../errors/app-error');

const MB = 1024 * 1024;
const MAX_REQUEST_BYTES = 32 * MB;
const MAX_TIMEOUT_MS = 15 * 60_000;
const BOOT_TIMEOUT_MS = 15_000;

// Un backtest de 20.000 velas con los 13 indicadores en pantalla ocupa 27 MB y
// 1,7 M de valores. `validate` devuelve una señal; `indicator`, una muestra.
const RESULT_LIMITS = {
  validate: { bytes: 1 * MB, values: 20_000 },
  indicator: { bytes: 4 * MB, values: 200_000 },
  backtest: { bytes: 32 * MB, values: 2_000_000 },
};
// Operaciones de 20.000 velas: como mucho, una salida parcial y un cierre en cada una.
const MAX_LIST_LENGTH = (2 * 20_000) + 1;
const MAX_JSON_DEPTH = 100;
const MAX_DISTINCT_STRINGS = 100_000;

// Cuerpos en memoria, en cola o en marcha. El tope por carril deja siempre
// sitio para una petición máxima de otro.
const MAX_PENDING_BYTES = 128 * MB;
const MAX_LANE_PENDING_BYTES = 96 * MB;

const LANES = {
  live: { slots: 2, queueWaitMs: 30_000, nice: 0 },
  interactive: { slots: 1, queueWaitMs: 30_000, nice: 0 },
  batch: { slots: 2, queueWaitMs: null, nice: 10 },
};

const CHILD_PATH = path.join(__dirname, 'child.js');
const CHILD_ARGV = [
  '--permission',
  `--allow-fs-read=${__dirname}`,
  `--allow-fs-read=${require.resolve('../services/strategy-engine.core')}`,
  `--allow-fs-read=${require.resolve('../services/indicator-library')}`,
  '--max-old-space-size=256',
  // node:sqlite abre ficheros sin consultar --permission (Node 22 y 24).
  '--no-experimental-sqlite',
  '--disable-sigusr1',
  // Menos hilos por hijo: pids_limit del contenedor los cuenta todos.
  '--v8-pool-size=1',
  CHILD_PATH,
];

function assertJob({ type, lane, timeoutMs }) {
  if (!Object.hasOwn(RESULT_LIMITS, type)) throw new ValidationError(`Tipo de trabajo no soportado: ${type}`);
  if (!Object.hasOwn(LANES, lane)) throw new ValidationError(`Carril no soportado: ${lane}`);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new ValidationError('El plazo del trabajo no es válido');
  }
}

const runningChildren = new Set();
process.on('exit', () => runningChildren.forEach((child) => child.kill('SIGKILL')));

const tooLarge = (type) => new ValidationError(
  `El resultado del script supera el máximo de ${RESULT_LIMITS[type].bytes / MB} MB`,
);
const unreadable = () => new ValidationError('El script devolvió un resultado que no se puede leer');

// Semilla por proceso: un script no puede preparar cadenas que colisionen.
const HASH_SEED = randomInt(2 ** 31);
const HASH_SLOTS = 2 ** 20;

/**
 * Recorre los bytes de un resultado sin crear objetos y rechaza los que
 * saldrían caros al parsear: 2 MB de `{},` ocupan 48 MB, y las claves
 * distintas o numéricas cuestan mucho más tiempo y memoria que su tamaño.
 */
function assertSafeResult(buffer, type) {
  const limits = RESULT_LIMITS[type];
  if (buffer.length > limits.bytes) throw tooLarge(type);
  if (!isUtf8(buffer)) throw unreadable();

  const seen = new Uint8Array(HASH_SLOTS);
  const lengths = new Uint32Array(MAX_JSON_DEPTH + 2);
  let distinct = 0;
  let values = 0;
  let depth = 0;
  for (let i = 0; i < buffer.length; i += 1) {
    const byte = buffer[i];
    if (byte === 0x22) {
      const first = buffer[i + 1];
      // `{"900":0}` ocupa 200 bytes: una clave numérica crea un diccionario.
      if (first >= 0x30 && first <= 0x39) values += 4;
      let hash = HASH_SEED;
      for (i += 1; i < buffer.length && buffer[i] !== 0x22; i += 1) {
        if (buffer[i] === 0x5c) i += 1; // carácter escapado
        hash = Math.imul(hash ^ buffer[i], 0x01000193);
      }
      const slot = (hash ^ (hash >>> 15)) & (HASH_SLOTS - 1);
      if (!seen[slot]) {
        seen[slot] = 1;
        distinct += 1;
      }
    } else if (byte === 0x2c) {
      values += 1;
      lengths[depth] += 1;
    } else if (byte === 0x5b || byte === 0x7b) {
      values += 1;
      depth += 1;
      lengths[depth] = 1;
    } else if (byte === 0x5d || byte === 0x7d) {
      depth -= 1;
    }
    if (values > limits.values || depth > MAX_JSON_DEPTH || lengths[depth] > MAX_LIST_LENGTH || distinct > MAX_DISTINCT_STRINGS) {
      throw new ValidationError('El resultado del script es demasiado complejo');
    }
  }
}

function parseUntrustedJson(buffer, type) {
  assertSafeResult(buffer, type);
  try {
    return JSON.parse(buffer.toString('utf8'));
  } catch {
    throw unreadable();
  }
}

/**
 * Resuelve con la primera línea que escribe el hijo, sin interpretarla, cuando
 * el proceso ya no existe. Usa tuberías y no el canal IPC de `fork`: Node
 * acumula los mensajes IPC sin límite antes de entregarlos.
 */
function runChild({ execPath, type, body, timeoutMs, nice, signal }) {
  return new Promise((resolve, reject) => {
    let child;
    let outcome = null;
    let started = false;
    let chunks = [];
    let size = 0;
    let timer = null;

    const notStarted = (cause) => new RunnerUnavailableError('No se pudo ejecutar el script', { cause });
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      runningChildren.delete(child);
      if (outcome.error) reject(outcome.error);
      else resolve(outcome.line);
    };
    /** Fija el resultado y mata al hijo; `close` lo entrega. */
    const settle = (value) => {
      if (outcome) return;
      outcome = value;
      chunks = [];
      clearTimeout(timer);
      child.kill('SIGKILL');
      child.stdout?.destroy();
    };
    const onAbort = () => settle({ error: notStarted('cancelado') });

    try {
      child = spawn(execPath, [...CHILD_ARGV, type, String(timeoutMs)], {
        cwd: '/', env: {}, stdio: ['pipe', 'pipe', 'ignore'],
      });
    } catch (error) {
      reject(notStarted(error.code));
      return;
    }
    runningChildren.add(child);
    child.on('error', (error) => {
      settle({ error: notStarted(error.code) });
      // Sin proceso no habrá `close` (p. ej. EMFILE, que tampoco crea tuberías).
      if (child.pid === undefined) finish();
    });
    if (child.pid === undefined) return;

    child.on('close', (_code, killedBy) => {
      if (!started) settle({ error: notStarted('arranque') });
      // Esa señal no es nuestra: la manda el kernel al faltar memoria.
      else if (killedBy === 'SIGKILL') settle({ error: notStarted('SIGKILL') });
      else settle({ error: new ValidationError('El script terminó sin devolver un resultado (¿memoria agotada?)') });
      finish();
    });
    child.stdin.on('error', () => {}); // el hijo puede morir sin leer la entrada
    child.stdout.on('error', () => {}); // le sigue `close`
    child.stdout.on('data', (chunk) => {
      if (outcome) return;
      // El código de usuario no ha llegado aún: lo primero es el aviso de child.js.
      if (!started) {
        started = true;
        clearTimeout(timer);
        timer = setTimeout(() => settle({
          error: new ValidationError('La ejecución del script excedió el timeout permitido'),
        }), timeoutMs);
        child.stdin.end(body);
        return;
      }
      const end = chunk.indexOf(0x0a);
      const part = end === -1 ? chunk : chunk.subarray(0, end);
      size += part.length;
      if (size > RESULT_LIMITS[type].bytes) {
        settle({ error: tooLarge(type) });
        return;
      }
      chunks.push(part);
      // Miles de escrituras de un byte costarían mucha más memoria que sus datos.
      if (end !== -1 || chunks.length > 4_096) chunks = [Buffer.concat(chunks, size)];
      if (end !== -1) settle({ line: chunks[0] });
    });

    timer = setTimeout(() => settle({ error: notStarted('arranque') }), BOOT_TIMEOUT_MS);
    signal?.addEventListener('abort', onAbort);
    if (signal?.aborted) onAbort();
    try {
      if (nice) os.setPriority(child.pid, nice);
    } catch { /* el proceso ya terminó */ }
  });
}

/** `lanes`: carriles que atiende. Rechaza los demás en vez de mezclarlos. */
function createRunner({ lanes = LANES, execPath = process.execPath } = {}) {
  const states = new Map(Object.keys(lanes).map((name) => [name, { active: 0, queue: [], pendingBytes: 0 }]));
  let pendingBytes = 0;
  const busy = () => new RunnerUnavailableError('El ejecutor de estrategias está ocupado');

  function next(lane) {
    const state = states.get(lane);
    while (state.active < lanes[lane].slots && state.queue.length) {
      state.active += 1;
      state.queue.shift().start();
    }
  }

  /** Espera un hueco del carril. Quien lo recibe debe liberarlo. */
  function acquire(lane, signal) {
    const { queue } = states.get(lane);
    return new Promise((resolve, reject) => {
      let timer = null;
      const entry = {};
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', leave);
      };
      const leave = () => {
        cleanup();
        queue.splice(queue.indexOf(entry), 1);
        reject(busy());
      };
      entry.start = () => { cleanup(); resolve(); };
      if (signal?.aborted) {
        reject(busy());
        return;
      }
      queue.push(entry);
      signal?.addEventListener('abort', leave);
      const { queueWaitMs } = lanes[lane];
      if (queueWaitMs != null) timer = setTimeout(leave, queueWaitMs);
      next(lane);
    });
  }

  /**
   * `readBody` entrega el payload serializado; `bytes`, su tamaño, se reserva
   * antes de leerlo. El hueco no se libera hasta que `deliver` termina, así que
   * nunca hay más resultados en memoria que huecos.
   */
  async function run({ type, lane, timeoutMs, bytes, readBody, deliver, signal }) {
    assertJob({ type, lane, timeoutMs });
    const state = states.get(lane);
    if (!state) throw new RunnerUnavailableError(`Este ejecutor no atiende el carril ${lane}`);
    if (pendingBytes + bytes > MAX_PENDING_BYTES || state.pendingBytes + bytes > MAX_LANE_PENDING_BYTES) throw busy();
    pendingBytes += bytes;
    state.pendingBytes += bytes;
    try {
      const body = await readBody();
      await acquire(lane, signal);
      try {
        const line = await runChild({ execPath, type, body, timeoutMs, nice: lanes[lane].nice, signal });
        assertSafeResult(line, type);
        await deliver?.(line);
        return line;
      } finally {
        state.active -= 1;
        next(lane);
      }
    } finally {
      pendingBytes -= bytes;
      state.pendingBytes -= bytes;
    }
  }

  return { run };
}

module.exports = {
  LANES, MAX_LIST_LENGTH, MAX_REQUEST_BYTES, RESULT_LIMITS, assertJob, createRunner, parseUntrustedJson,
};

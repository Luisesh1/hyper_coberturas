/**
 * Lanza cada trabajo en un proceso hijo nuevo, con carriles independientes.
 * Lo usan el contenedor del ejecutor (server.js) y el modo `embedded`
 * (client.js). Sin dependencias de npm: el contenedor no lleva node_modules.
 */
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { ValidationError, RunnerUnavailableError } = require('../errors/app-error');

const MB = 1024 * 1024;
const MAX_REQUEST_BYTES = 32 * MB;
const MAX_RESPONSE_BYTES = 64 * MB;
// 60 MB de `[],[],…` ocupan 1,3 GB al parsearlos: el tamaño solo no protege la
// memoria de quien lee. Un backtest de 20.000 velas ronda el millón de valores.
const MAX_JSON_VALUES = 2_000_000;
const MAX_JSON_DEPTH = 100;
const MAX_QUEUED_BYTES = 96 * MB;
const MAX_TIMEOUT_MS = 15 * 60_000;
const BOOT_TIMEOUT_MS = 15_000;
const MAX_ERROR_LENGTH = 500;

const JOB_TYPES = ['validate', 'backtest', 'indicator'];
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

function assertJob({ type, lane, timeoutMs }, lanes = LANES) {
  if (!JOB_TYPES.includes(type)) throw new ValidationError(`Tipo de trabajo no soportado: ${type}`);
  if (!Object.hasOwn(lanes, lane)) throw new ValidationError(`Carril no soportado: ${lane}`);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new ValidationError('El plazo del trabajo no es válido');
  }
}

const runningChildren = new Set();
process.on('exit', () => runningChildren.forEach((child) => child.kill('SIGKILL')));

/** JSON.parse con límites de tamaño, número de valores y profundidad. */
function parseUntrustedJson(buffer) {
  if (buffer.length > MAX_RESPONSE_BYTES) {
    throw new ValidationError('El resultado del script supera el máximo de 64 MB');
  }
  let values = 0;
  let depth = 0;
  let inString = false;
  for (let i = 0; i < buffer.length; i += 1) {
    const byte = buffer[i];
    if (inString) {
      if (byte === 0x5c) i += 1; // barra invertida: salta el carácter escapado
      else if (byte === 0x22) inString = false;
    } else if (byte === 0x22) {
      inString = true;
    } else if (byte === 0x2c) {
      values += 1;
    } else if (byte === 0x5b || byte === 0x7b) {
      values += 1;
      depth += 1;
    } else if (byte === 0x5d || byte === 0x7d) {
      depth -= 1;
    }
    if (values > MAX_JSON_VALUES || depth > MAX_JSON_DEPTH) {
      throw new ValidationError('El resultado del script es demasiado complejo');
    }
  }
  try {
    return JSON.parse(buffer.toString('utf8'));
  } catch {
    throw new ValidationError('El script devolvió un resultado que no se puede leer');
  }
}

function readChildResult(line) {
  const message = parseUntrustedJson(line);
  if (message?.ok === true && message.result && typeof message.result === 'object') return message.result;
  if (message?.ok === false && typeof message.error?.message === 'string') {
    throw new ValidationError(message.error.message.slice(0, MAX_ERROR_LENGTH) || 'Error al ejecutar script');
  }
  throw new ValidationError('El script devolvió un resultado que no se puede leer');
}

/**
 * Usa tuberías y no el canal IPC de `fork`: Node acumula los mensajes IPC sin
 * límite antes de entregarlos, y un script podría agotar la memoria del padre.
 * `onExit` avisa cuando el proceso ya no existe, para liberar su hueco.
 */
function runChild({ execPath, type, body, timeoutMs, nice, signal }, onExit) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(execPath, [...CHILD_ARGV, type, String(timeoutMs)], {
        cwd: '/', env: {}, stdio: ['pipe', 'pipe', 'ignore'],
      });
    } catch (error) {
      onExit();
      reject(new RunnerUnavailableError('No se pudo iniciar el ejecutor del script', { cause: error.code }));
      return;
    }

    let settled = false;
    let started = false;
    let chunks = [];
    let size = 0;
    let timer = null;

    const settle = (finish) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      child.kill('SIGKILL');
      child.stdout.destroy();
      try {
        resolve(finish());
      } catch (error) {
        reject(error);
      }
    };
    const unavailable = (detail) => settle(() => {
      throw new RunnerUnavailableError('No se pudo iniciar el ejecutor del script', { cause: detail });
    });
    const onAbort = () => unavailable('cancelado');

    const start = () => {
      started = true;
      clearTimeout(timer);
      timer = setTimeout(() => settle(() => {
        throw new ValidationError('La ejecución del script excedió el timeout permitido');
      }), timeoutMs);
      child.stdin.end(body);
    };

    runningChildren.add(child);
    timer = setTimeout(() => unavailable('arranque'), BOOT_TIMEOUT_MS);
    if (signal?.aborted) onAbort();
    signal?.addEventListener('abort', onAbort);

    child.on('spawn', () => {
      try {
        if (nice) os.setPriority(child.pid, nice);
      } catch { /* el proceso ya terminó */ }
    });
    child.stdin.on('error', () => {}); // el hijo puede morir sin leer la entrada
    child.stdout.on('error', () => {}); // le sigue 'close'
    child.stdout.on('data', (chunk) => {
      // El código de usuario no ha llegado aún: lo primero es el aviso de child.js.
      if (!started) {
        start();
        return;
      }
      const end = chunk.indexOf(0x0a);
      const part = end === -1 ? chunk : chunk.subarray(0, end);
      size += part.length;
      chunks.push(part);
      // Miles de escrituras de un byte costarían mucha más memoria que sus datos.
      if (chunks.length > 4_096) chunks = [Buffer.concat(chunks, size)];
      if (end !== -1 || size > MAX_RESPONSE_BYTES) {
        const line = Buffer.concat(chunks, size);
        chunks = [];
        settle(() => readChildResult(line));
      }
    });

    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      runningChildren.delete(child);
      onExit();
    };
    child.on('error', (error) => {
      unavailable(error.code);
      if (child.pid === undefined) release();
    });
    child.on('exit', release);
    child.on('close', () => {
      if (!started) unavailable('salida');
      else settle(() => { throw new ValidationError('El script terminó sin devolver un resultado (¿memoria agotada?)'); });
    });
  });
}

function createRunner({ lanes = LANES, execPath = process.execPath } = {}) {
  const states = new Map(Object.keys(lanes).map((name) => [name, { active: 0, queue: [], queuedBytes: 0 }]));

  function next(lane) {
    const state = states.get(lane);
    while (state.active < lanes[lane].slots && state.queue.length) {
      const entry = state.queue.shift();
      state.queuedBytes -= entry.bytes;
      state.active += 1;
      entry.start();
    }
  }

  /** Espera un hueco del carril. Quien lo recibe debe liberarlo con `release`. */
  function acquire(lane, bytes, signal) {
    const state = states.get(lane);
    return new Promise((resolve, reject) => {
      let timer = null;
      const entry = { bytes };
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', entry.cancel);
      };
      const leave = (message) => {
        cleanup();
        state.queue.splice(state.queue.indexOf(entry), 1);
        state.queuedBytes -= bytes;
        reject(new RunnerUnavailableError(message));
      };
      entry.start = () => { cleanup(); resolve(); };
      entry.cancel = () => leave('Trabajo cancelado');

      if (signal?.aborted || state.queuedBytes + bytes > MAX_QUEUED_BYTES) {
        reject(new RunnerUnavailableError('El ejecutor de estrategias está ocupado'));
        return;
      }
      state.queue.push(entry);
      state.queuedBytes += bytes;
      signal?.addEventListener('abort', entry.cancel);
      const { queueWaitMs } = lanes[lane];
      if (queueWaitMs != null) {
        timer = setTimeout(() => leave('El ejecutor de estrategias está ocupado'), queueWaitMs);
      }
      next(lane);
    });
  }

  /** `body` es el payload del trabajo, ya serializado como JSON. */
  async function run({ type, lane, timeoutMs, body, signal }) {
    assertJob({ type, lane, timeoutMs }, lanes);
    await acquire(lane, body.length, signal);
    return runChild({ execPath, type, body, timeoutMs, nice: lanes[lane].nice, signal }, () => {
      states.get(lane).active -= 1;
      next(lane);
    });
  }

  return { run };
}

module.exports = {
  LANES, MAX_REQUEST_BYTES, MAX_RESPONSE_BYTES, assertJob, createRunner, parseUntrustedJson,
};

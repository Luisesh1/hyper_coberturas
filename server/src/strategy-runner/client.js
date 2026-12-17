const fs = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');
const { setImmediate: yieldLoop, setTimeout: sleep } = require('node:timers/promises');
const config = require('../config');
const {
  JobAbortedError, RunnerRequeueError, RunnerUnavailableError, ValidationError,
} = require('../errors/app-error');
const {
  LANES, MAX_REQUEST_BYTES, RESULT_LIMITS, UNSUPPORTED_TYPE, assertJob, assertSafeResult, createRunner, lanesWithBatchSlots, maxWallMs, parseResult,
} = require('./run-job');
const { resultSchemas } = require('./schemas');

// Margen sobre cola + plazo antes de dar por colgado al ejecutor.
const RESPONSE_GRACE_MS = 30_000;
const MAX_BATCH_WAIT_MS = 60 * 60_000;
// Con la máquina ocupada por otros, un trabajo de la cola avanza 1 minuto de cada 6
// (governor.js).
const FROZEN_FACTOR = 6;
const STATUS_TIMEOUT_MS = 5_000;
const MAX_ERROR_LENGTH = 500;
// Cuánto insistir si falla la conexión, antes de haber enviado nada. EAGAIN: el
// ejecutor vive, con la cola de conexiones llena. ECONNREFUSED: nadie escucha;
// puede estar reiniciándose.
const CONNECT_RETRY_MS = { EAGAIN: 30_000, ECONNREFUSED: 2_000 };

function post(socketPath, requestPath, { token, body, signal, maxBytes, onState }) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      socketPath,
      path: requestPath,
      method: 'POST',
      agent: false,
      signal,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Content-Length': body.length },
    }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size > maxBytes) {
          reject(new ValidationError('El resultado del script supera el tamaño máximo'));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode, data: Buffer.concat(chunks, size) }));
    });
    req.on('information', ({ headers }) => {
      if (headers['x-job-state']) onState?.(headers['x-job-state']);
    });
    req.on('error', reject);
    req.end(body);
  });
}

async function postJob(socketPath, requestPath, options) {
  const started = Date.now();
  for (let delay = 20; ; delay = Math.min(delay * 2, 500)) {
    try {
      // Se lee en cada intento: el ejecutor genera otro al reiniciarse.
      const token = await fs.readFile(path.join(path.dirname(socketPath), 'token'), 'utf8');
      return await post(socketPath, requestPath, { ...options, token });
    } catch (error) {
      const retryMs = error.syscall === 'connect' ? CONNECT_RETRY_MS[error.code] : undefined;
      if (retryMs === undefined || Date.now() - started + delay > retryMs) throw error;
    }
    await sleep(delay);
  }
}

async function runOverSocket(socketPath, { type, lane, timeoutMs, body, signal, onState }) {
  const query = new URLSearchParams({ type, lane, timeoutMs, ...(onState && { states: 1 }) });
  const activeMs = maxWallMs(LANES[lane], timeoutMs) * (LANES[lane].governed ? FROZEN_FACTOR : 1);
  const waitMs = (LANES[lane].queueWaitMs ?? MAX_BATCH_WAIT_MS) + activeMs + RESPONSE_GRACE_MS;
  const deadline = AbortSignal.timeout(waitMs);
  let response;
  try {
    response = await postJob(socketPath, `/jobs?${query}`, {
      body, onState, signal: signal ? AbortSignal.any([signal, deadline]) : deadline, maxBytes: RESULT_LIMITS[type].bytes,
    });
  } catch (error) {
    if (error instanceof ValidationError) throw error;
    throw new RunnerUnavailableError(undefined, { cause: error.code || error.name });
  }
  if (![200, 413, 422].includes(response.status)) {
    let failure;
    try { failure = JSON.parse(response.data.toString('utf8'))?.error; } catch { /* sin cuerpo legible */ }
    if (failure?.reason === 'requeue') throw new RunnerRequeueError(failure.message);
    throw new RunnerUnavailableError(failure?.reason === 'busy' ? failure.message : undefined, { status: response.status }, failure?.reason);
  }
  if (response.status === 200) return response.data;
  assertSafeResult(response.data, 'validate');
  const message = String(parseResult(response.data)?.error?.message || 'Error al ejecutar script');
  // runJob ya comprobó el tipo: el ejecutor es de una versión anterior (a medio desplegar).
  if (message.startsWith(UNSUPPORTED_TYPE)) throw new RunnerUnavailableError(undefined, { cause: 'versión anterior' });
  throw new ValidationError(message);
}

/**
 * Lo que el hijo dice de sí mismo: `{ ok, result }` o `{ ok, error }`. Con un
 * resultado máximo, cada paso tarda cientos de ms: entre uno y otro se cede el
 * turno a las coberturas, que corren en este mismo proceso.
 */
async function readResult(line, type, lease) {
  const memory = assertSafeResult(line, type, lease?.remaining);
  lease?.spend(memory);
  await yieldLoop();
  const message = parseResult(line);
  if (message?.ok === false && typeof message.error?.message === 'string') {
    throw new ValidationError(message.error.message.slice(0, MAX_ERROR_LENGTH) || 'Error al ejecutar script');
  }
  if (message?.ok !== true || !message.result || typeof message.result !== 'object') {
    throw new ValidationError('El script devolvió un resultado que no se puede leer');
  }
  await yieldLoop();
  const parsed = resultSchemas[type].safeParse(message.result);
  if (!parsed.success) {
    const [issue] = parsed.error.issues;
    throw new ValidationError(`El script devolvió un resultado no válido: ${issue.path.join('.')}: ${issue.message}`);
  }
  return parsed.data;
}

/** GET /health del ejecutor. */
function getHealth(socketPath) {
  return new Promise((resolve, reject) => {
    http.get({ socketPath, path: '/health', agent: false, signal: AbortSignal.timeout(STATUS_TIMEOUT_MS) }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (error) { reject(error); }
      });
    }).on('error', reject);
  });
}

/**
 * Los bots (`live`) tienen su propio ejecutor. Si el de un carril no responde,
 * el trabajo falla: nunca pasa al otro.
 */
function createRunnerClient({ mode, socketPath, liveSocketPath, batchSlots }) {
  const local = mode === 'embedded' ? createRunner({ lanes: lanesWithBatchSlots(batchSlots) }) : null;
  const execute = (request) => (local
    ? local.run({ ...request, bytes: request.body.length, readBody: async () => request.body })
    : runOverSocket(request.lane === 'live' ? liveSocketPath : socketPath, request));

  /**
   * Ejecuta un script de usuario fuera de este proceso. Rechaza con
   * ValidationError si falla el script y con RunnerUnavailableError si no hay
   * ejecutor que lo atienda. `lease` es la reserva de memoria del resultado
   * (ver backtest-budget.js). Al abortar `signal`, el ejecutor mata al hijo y aquí
   * se rechaza con JobAbortedError. `onState(state)` avisa de cuándo el trabajo deja
   * la cola ('started'), se congela ('frozen') y sigue ('resumed').
   */
  async function runJob({ type, payload, lane, timeoutMs, lease, signal, onState }) {
    assertJob({ type, lane, timeoutMs });
    if (signal?.aborted) throw new JobAbortedError();
    const body = Buffer.from(JSON.stringify(payload));
    if (body.length > MAX_REQUEST_BYTES) {
      throw new ValidationError('Los datos del script superan el máximo de 32 MB');
    }
    // Que falle quien escucha no puede tumbar este proceso, que lleva las coberturas.
    const notify = onState && ((state) => {
      try { onState(state); } catch { /* es cosa suya */ }
    });
    try {
      return await readResult(await execute({ type, lane, timeoutMs, body, signal, onState: notify }), type, lease);
    } catch (error) {
      throw signal?.aborted ? new JobAbortedError() : error;
    }
  }

  /**
   * Cómo van los backtests de la cola: `mode` es normal, ahorro o espera, y
   * `reason` lo explica en español. Los dos, null si no se regulan (embedded,
   * apagado o un ejecutor anterior). Rechaza con RunnerUnavailableError.
   */
  async function getRunnerStatus() {
    if (local) return { mode: null, reason: null };
    try {
      const { mode: current = null, reason = null } = await getHealth(socketPath);
      return { mode: current, reason };
    } catch (error) {
      throw new RunnerUnavailableError(undefined, { cause: error.code || error.name });
    }
  }

  return { runJob, getRunnerStatus };
}

module.exports = {
  RunnerUnavailableError,
  createRunnerClient,
  ...createRunnerClient(config.strategyRunner),
};

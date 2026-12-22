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
const { ENGINE_VERSION } = require('./engine-version');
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

/** Sin `body`, un GET. */
function send(socketPath, requestPath, { token, body, signal, maxBytes, onState }) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      socketPath,
      path: requestPath,
      method: body ? 'POST' : 'GET',
      agent: false,
      signal,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body && { 'Content-Type': 'application/json', 'Content-Length': body.length }),
      },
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

async function sendWithRetry(socketPath, requestPath, options) {
  const started = Date.now();
  for (let delay = 20; ; delay = Math.min(delay * 2, 500)) {
    try {
      // Se lee en cada intento: el ejecutor genera otro al reiniciarse.
      // /health no pide token: un ejecutor anterior o a medio arrancar puede no tenerlo aún.
      const token = await fs.readFile(path.join(path.dirname(socketPath), 'token'), 'utf8')
        .catch((error) => { if (options.body) throw error; return ''; });
      return await send(socketPath, requestPath, { ...options, token });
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
    response = await sendWithRetry(socketPath, `/jobs?${query}`, {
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
  await assertSafeResult(response.data, 'validate', { signal });
  const message = String(parseResult(response.data)?.error?.message || 'Error al ejecutar script');
  // runJob ya comprobó el tipo: el ejecutor es de una versión anterior (a medio desplegar).
  if (message.startsWith(UNSUPPORTED_TYPE)) throw new RunnerUnavailableError(undefined, { cause: 'versión anterior' });
  throw new ValidationError(message);
}

/** GET /health del ejecutor. */
async function healthOverSocket(socketPath) {
  try {
    const { data } = await sendWithRetry(socketPath, '/health', { signal: AbortSignal.timeout(STATUS_TIMEOUT_MS), maxBytes: 4_096 });
    return JSON.parse(data.toString('utf8'));
  } catch (error) {
    throw new RunnerUnavailableError(undefined, { cause: error.code || error.name });
  }
}

/**
 * Lo que el hijo dice de sí mismo: `{ ok, result }` o `{ ok, error }`. Con un
 * resultado máximo, cada paso tarda cientos de ms: entre uno y otro se cede el
 * turno a las coberturas, que corren en este mismo proceso, y se mira si se ha abortado.
 */
async function readResult(line, type, { lease, signal }) {
  const memory = await assertSafeResult(line, type, { maxMemory: lease?.remaining, signal });
  lease?.spend(memory);
  await yieldLoop();
  signal?.throwIfAborted();
  const message = parseResult(line);
  if (message?.ok === false && typeof message.error?.message === 'string') {
    throw new ValidationError(message.error.message.slice(0, MAX_ERROR_LENGTH) || 'Error al ejecutar script');
  }
  if (message?.ok !== true || !message.result || typeof message.result !== 'object') {
    throw new ValidationError('El script devolvió un resultado que no se puede leer');
  }
  await yieldLoop();
  signal?.throwIfAborted();
  const parsed = resultSchemas[type].safeParse(message.result);
  if (!parsed.success) {
    const [issue] = parsed.error.issues;
    throw new ValidationError(`El script devolvió un resultado no válido: ${issue.path.join('.')}: ${issue.message}`);
  }
  return parsed.data;
}

/**
 * Los bots (`live`) tienen su propio ejecutor. Si el de un carril no responde,
 * el trabajo falla: nunca pasa al otro.
 */
function createRunnerClient({ mode, socketPath, liveSocketPath, batchSlots }) {
  // Sin filtro seccomp: `embedded` es solo para desarrollo, y config lo rechaza en producción.
  const local = mode === 'embedded' ? createRunner({ lanes: lanesWithBatchSlots(batchSlots), withoutFilter: true }) : null;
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
    // De la cola: congelado, su memoria queda para quien espera en pantalla. La recupera
    // al seguir, y siempre antes de leer el resultado. Esperando turno en el ejecutor la
    // conserva: si no, todos los de la cola reservarían a la vez y sus resultados
    // llegarían sin memoria reservada. Congelados solo puede haber tantos como huecos.
    const isHeld = Boolean(lease?.suspend && LANES[lane].governed);
    const follow = !isHeld ? notify : (state) => {
      if (state === 'frozen') lease.suspend();
      else if (state === 'resumed') lease.restore({ signal }).catch(() => {});
      notify?.(state);
    };
    try {
      const line = await execute({ type, lane, timeoutMs, body, signal, onState: follow });
      if (isHeld) await lease.restore({ signal });
      return await readResult(line, type, { lease, signal });
    } catch (error) {
      throw signal?.aborted ? new JobAbortedError() : error;
    }
  }

  /**
   * Cómo van los backtests de la cola: `mode` es normal, ahorro o espera, y
   * `reason` lo explica en español; `slots`, cuántos deja correr ahora, y `freeSlots`,
   * cuántos de esos no ocupa nadie. Todos null si no se regulan (embedded, apagado o
   * un ejecutor anterior). Rechaza con RunnerUnavailableError.
   */
  async function getRunnerStatus() {
    const {
      mode: current = null, reason = null, slots = null, freeSlots = null,
    } = local ? {} : await healthOverSocket(socketPath);
    return { mode: current, reason, slots, freeSlots };
  }

  /**
   * El motor que usa ahora el ejecutor de simulaciones, que se despliega aparte y
   * puede no ser el de este proceso. null si es anterior a decirlo.
   */
  const getEngineVersion = async () => (local ? ENGINE_VERSION : (await healthOverSocket(socketPath)).engineVersion ?? null);

  return { getEngineVersion, getRunnerStatus, runJob };
}

module.exports = {
  RunnerUnavailableError,
  createRunnerClient,
  ...createRunnerClient(config.strategyRunner),
};

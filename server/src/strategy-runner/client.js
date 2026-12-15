const fs = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');
const config = require('../config');
const { ValidationError, RunnerUnavailableError } = require('../errors/app-error');
const {
  LANES, MAX_REQUEST_BYTES, MAX_RESPONSE_BYTES, assertJob, createRunner, parseUntrustedJson,
} = require('./run-job');
const { resultSchemas } = require('./schemas');

// Margen sobre cola + plazo antes de dar por colgado al ejecutor.
const RESPONSE_GRACE_MS = 30_000;
const MAX_BATCH_WAIT_MS = 60 * 60_000;

function post(socketPath, requestPath, token, body, waitMs) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      socketPath,
      path: requestPath,
      method: 'POST',
      agent: false,
      signal: AbortSignal.timeout(waitMs),
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Content-Length': body.length },
    }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_RESPONSE_BYTES) {
          reject(new ValidationError('El resultado del script supera el máximo de 64 MB'));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode, data: Buffer.concat(chunks, size) }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

async function runOverSocket(socketPath, { type, lane, timeoutMs, body }) {
  const query = new URLSearchParams({ type, lane, timeoutMs });
  const waitMs = (LANES[lane].queueWaitMs ?? MAX_BATCH_WAIT_MS) + timeoutMs + RESPONSE_GRACE_MS;
  let response;
  try {
    // Se lee en cada trabajo: el ejecutor genera otro al reiniciarse.
    const token = await fs.readFile(path.join(path.dirname(socketPath), 'token'), 'utf8');
    response = await post(socketPath, `/jobs?${query}`, token, body, waitMs);
  } catch (error) {
    if (error instanceof ValidationError) throw error;
    throw new RunnerUnavailableError(undefined, { cause: error.code || error.name });
  }
  if (![200, 413, 422].includes(response.status)) {
    throw new RunnerUnavailableError(undefined, { status: response.status });
  }
  const message = parseUntrustedJson(response.data);
  if (response.status !== 200) {
    throw new ValidationError(String(message?.error?.message || 'Error al ejecutar script'));
  }
  return message?.result;
}

function createRunnerClient({ mode, socketPath }) {
  const execute = mode === 'embedded'
    ? createRunner().run
    : (request) => runOverSocket(socketPath, request);

  /**
   * Ejecuta un script de usuario fuera de este proceso. Rechaza con
   * ValidationError si falla el script y con RunnerUnavailableError si no hay
   * ejecutor que lo atienda.
   */
  async function runJob({ type, payload, lane, timeoutMs }) {
    assertJob({ type, lane, timeoutMs });
    const body = Buffer.from(JSON.stringify(payload));
    if (body.length > MAX_REQUEST_BYTES) {
      throw new ValidationError('Los datos del script superan el máximo de 32 MB');
    }
    const parsed = resultSchemas[type].safeParse(await execute({ type, lane, timeoutMs, body }));
    if (!parsed.success) {
      const [issue] = parsed.error.issues;
      throw new ValidationError(`El script devolvió un resultado no válido: ${issue.path.join('.')}: ${issue.message}`);
    }
    return parsed.data;
  }

  return { runJob };
}

module.exports = {
  RunnerUnavailableError,
  createRunnerClient,
  ...createRunnerClient(config.strategyRunner),
};

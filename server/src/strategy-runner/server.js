/**
 * Servidor de los contenedores del ejecutor: HTTP sobre un socket Unix.
 * Debe arrancar con --disable-sigusr1: un script podría pedir con esa señal el
 * depurador de este proceso y alcanzarlo por loopback. Los scripts también
 * alcanzan el socket, así que nada anterior al token puede lanzar excepciones.
 */
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { randomBytes, timingSafeEqual } = require('node:crypto');
const { LANES, MAX_REQUEST_BYTES, createRunner } = require('./run-job');

const DELIVERY_TIMEOUT_MS = 60_000;
// Los scripts alcanzan el socket. Cada hijo abre como mucho 32 descriptores, así
// que entre todos no llegan a este tope y el servidor siempre puede entrar.
const MAX_CONNECTIONS = 512;
const SERVER_OPTIONS = {
  maxHeaderSize: 4_096,
  headersTimeout: 3_000,
  requestTimeout: 30_000,
  connectionsCheckingInterval: 1_000,
};

/** Termina cuando la respuesta sale entera o se corta la conexión. */
function send(res, status, data) {
  return new Promise((resolve) => {
    if (res.destroyed || res.headersSent) {
      resolve();
      return;
    }
    res.on('close', resolve);
    res.setTimeout(DELIVERY_TIMEOUT_MS, () => res.destroy());
    // `close`: tras un rechazo puede quedar cuerpo sin leer en la conexión.
    res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': data.length, Connection: 'close' });
    res.end(data);
  });
}

const reply = (res, status, body) => send(res, status, Buffer.from(JSON.stringify(body)));
const reject = (res, status, message) => reply(res, status, { error: { message } });

async function readAll(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks);
}

function isAuthorized(req, token) {
  const received = Buffer.from(String(req.headers.authorization || ''));
  const expected = Buffer.from(`Bearer ${token}`);
  return received.length === expected.length && timingSafeEqual(received, expected);
}

async function handle(req, res, { token, runner }) {
  const [pathname, query] = req.url.split('?', 2);
  if (req.method === 'GET' && pathname === '/health') return reply(res, 200, { ok: true });
  if (req.method !== 'POST' || pathname !== '/jobs') return reject(res, 404, 'No encontrado');
  if (!isAuthorized(req, token)) return reject(res, 401, 'No autorizado');

  // Obligatorio: es lo que se reserva antes de leer. Node no deja pasar más.
  const bytes = Number(req.headers['content-length']);
  if (!Number.isInteger(bytes)) return reject(res, 400, 'Falta el tamaño de la petición');
  if (bytes > MAX_REQUEST_BYTES) return reject(res, 413, 'La petición supera el máximo de 32 MB');

  const abort = new AbortController();
  res.on('close', () => abort.abort());
  const params = new URLSearchParams(query);
  try {
    return await runner.run({
      type: params.get('type'),
      lane: params.get('lane'),
      timeoutMs: Number(params.get('timeoutMs')),
      bytes,
      readBody: () => readAll(req),
      // Los bytes del hijo tal cual: volver a serializarlos puede triplicarlos.
      deliver: (line) => send(res, 200, line),
      signal: abort.signal,
    });
  } catch (error) {
    return reject(res, error.code === 'VALIDATION_ERROR' ? 422 : 503, error.message);
  }
}

function parseLanes(value) {
  const names = value ? value.split(',').map((name) => name.trim()) : Object.keys(LANES);
  const unknown = names.find((name) => !Object.hasOwn(LANES, name));
  if (unknown !== undefined) throw new Error(`STRATEGY_RUNNER_LANES no admite el carril "${unknown}"`);
  return Object.fromEntries(names.map((name) => [name, LANES[name]]));
}

async function startServer({ socketPath, lanes }) {
  const dir = path.dirname(socketPath);
  const tokenPath = path.join(dir, 'token');
  const token = randomBytes(32).toString('hex');
  const runner = createRunner({ lanes });

  // Un solo ejecutor por volumen: lo que haya aquí es de un arranque anterior.
  fs.chmodSync(dir, 0o700);
  fs.rmSync(socketPath, { force: true });
  fs.rmSync(tokenPath, { force: true });
  fs.writeFileSync(tokenPath, token, { mode: 0o600, flag: 'wx' });

  const server = http.createServer(SERVER_OPTIONS, (req, res) => {
    res.on('error', () => {});
    handle(req, res, { token, runner })
      .catch(() => reject(res, 400, 'Petición no válida'))
      .catch(() => res.destroy());
  });
  server.maxConnections = MAX_CONNECTIONS;
  server.on('clientError', (_error, socket) => {
    if (!socket.writable) {
      socket.destroy();
      return;
    }
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n', () => socket.destroy());
  });
  await new Promise((resolve, fail) => {
    server.once('error', fail);
    server.listen(socketPath, resolve);
  });
  fs.chmodSync(socketPath, 0o600);
  // Node no limita los sockets con --permission: sin escritura en el
  // directorio, un hijo no puede dejar los suyos en el volumen compartido.
  fs.chmodSync(dir, 0o500);
}

async function main() {
  for (const name of ['SIGTERM', 'SIGINT']) process.on(name, () => process.exit(0));
  const lanes = parseLanes(process.env.STRATEGY_RUNNER_LANES);
  await startServer({ socketPath: process.env.STRATEGY_RUNNER_SOCKET || '/run/strategy/runner.sock', lanes });
  console.log(`[strategy-runner] escuchando: ${Object.keys(lanes).join(', ')}`);
}

main().catch((error) => {
  console.error(`[strategy-runner] no pudo arrancar: ${error.message}`);
  process.exit(1);
});

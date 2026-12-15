/**
 * Servidor del contenedor `strategy-runner`: HTTP sobre un socket Unix.
 * Debe arrancar con --disable-sigusr1: un script podría pedir con esa señal el
 * depurador de este proceso y alcanzarlo por loopback.
 */
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { randomBytes, timingSafeEqual } = require('node:crypto');
const { MAX_REQUEST_BYTES, createRunner } = require('./run-job');

function reply(res, status, body) {
  const data = Buffer.from(JSON.stringify(body));
  // `close`: tras un rechazo puede quedar cuerpo sin leer en la conexión.
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': data.length, Connection: 'close' });
  res.end(data);
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_REQUEST_BYTES) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

function isAuthorized(req, token) {
  const received = Buffer.from(String(req.headers.authorization || ''));
  const expected = Buffer.from(`Bearer ${token}`);
  return received.length === expected.length && timingSafeEqual(received, expected);
}

async function handleJob(req, res, runner) {
  const tooLarge = () => reply(res, 413, { error: { message: 'La petición supera el máximo de 32 MB' } });
  if (Number(req.headers['content-length']) > MAX_REQUEST_BYTES) return tooLarge();
  const body = await readBody(req);
  if (!body) return tooLarge();

  const abort = new AbortController();
  res.on('close', () => abort.abort());
  const { searchParams } = new URL(req.url, 'http://runner');
  try {
    const result = await runner.run({
      type: searchParams.get('type'),
      lane: searchParams.get('lane'),
      timeoutMs: Number(searchParams.get('timeoutMs')),
      body,
      signal: abort.signal,
    });
    return reply(res, 200, { result });
  } catch (error) {
    const status = error.code === 'VALIDATION_ERROR' ? 422 : 503;
    return reply(res, status, { error: { message: error.message } });
  }
}

async function startServer({ socketPath }) {
  const dir = path.dirname(socketPath);
  const tokenPath = path.join(dir, 'token');
  const token = randomBytes(32).toString('hex');
  const runner = createRunner();

  // Un solo ejecutor por volumen: lo que haya aquí es de un arranque anterior.
  fs.chmodSync(dir, 0o700);
  fs.rmSync(socketPath, { force: true });
  fs.rmSync(tokenPath, { force: true });
  fs.writeFileSync(tokenPath, token, { mode: 0o600, flag: 'wx' });

  const server = http.createServer((req, res) => {
    const { pathname } = new URL(req.url, 'http://runner');
    if (req.method === 'GET' && pathname === '/health') return reply(res, 200, { ok: true });
    if (req.method !== 'POST' || pathname !== '/jobs') return reply(res, 404, { error: { message: 'No encontrado' } });
    if (!isAuthorized(req, token)) return reply(res, 401, { error: { message: 'No autorizado' } });
    return handleJob(req, res, runner).catch(() => res.destroy());
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, resolve);
  });
  fs.chmodSync(socketPath, 0o600);
  // Node no limita los sockets con --permission: sin escritura en el
  // directorio, un hijo no puede dejar los suyos en el volumen compartido.
  fs.chmodSync(dir, 0o500);
  return server;
}

if (require.main === module) {
  for (const name of ['SIGTERM', 'SIGINT']) process.on(name, () => process.exit(0));
  startServer({ socketPath: process.env.STRATEGY_RUNNER_SOCKET || '/run/strategy/runner.sock' })
    .then(() => console.log('[strategy-runner] escuchando'))
    .catch((error) => {
      console.error(`[strategy-runner] no pudo arrancar: ${error.message}`);
      process.exit(1);
    });
}

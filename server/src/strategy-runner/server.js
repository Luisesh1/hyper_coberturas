/**
 * Servidor de los contenedores del ejecutor: HTTP sobre un socket Unix.
 * En su contenedor corre como root sin más capacidades que SETUID, SETGID y
 * KILL, y cada script con un usuario propio: los permisos del directorio dejan
 * el socket y el token fuera de su alcance. Lo demás son capas adicionales, por
 * si esa falta (fuera de Docker no existe): --disable-sigusr1, sin el que un
 * script podría abrir el depurador de este proceso y alcanzarlo por loopback;
 * los límites de conexiones, y que nada anterior al token lance excepciones.
 * La estrategia lleva además un filtro seccomp (STRATEGY_RUNNER_FILTER). Si no se
 * puede instalar, no corre ningún trabajo y /health responde 503 con el motivo.
 */
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { randomBytes, timingSafeEqual } = require('node:crypto');
const { ENGINE_VERSION } = require('./engine-version');
const { createGovernor, parseGovernorConfig, readProcessMemory } = require('./governor');
const { LANES, MAX_REQUEST_BYTES, createRunner, lanesWithBatchSlots } = require('./run-job');

const DELIVERY_TIMEOUT_MS = 60_000;
const MIN_MEMORY_MB = 512;
// Cada hijo abre como mucho 32 descriptores: entre todos no llegan a este tope.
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
const reject = (res, status, message, reason) => reply(res, status, { error: { message, reason } });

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

async function handle(req, res, { token, runner, governor }) {
  const [pathname, query] = req.url.split('?', 2);
  if (req.method === 'GET' && pathname === '/health') {
    const status = { engineVersion: ENGINE_VERSION, ...governor?.status(), ...(governor && runner.batchRoom()) };
    const fault = await runner.findIsolationFault();
    if (fault) return reply(res, 503, { ok: false, ...status, error: `No puede aislar los scripts: ${fault}` });
    return reply(res, 200, { ok: true, ...status });
  }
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
      // Solo a quien los pide. Son respuestas 1xx, anteriores a la definitiva. Sin `link`,
      // Node no las envía; no significa nada más.
      onState: params.get('states') !== '1' ? undefined : (state) => {
        if (!res.headersSent && !res.destroyed) res.writeEarlyHints({ link: '</jobs>; rel=status', 'x-job-state': state });
      },
    });
  } catch (error) {
    return reject(res, error.code === 'VALIDATION_ERROR' ? 422 : 503, error.message, error.reason);
  }
}

function parseLanes(value, batchSlots) {
  const names = value ? value.split(',').map((name) => name.trim()) : Object.keys(LANES);
  const unknown = names.find((name) => !Object.hasOwn(LANES, name));
  if (unknown !== undefined) throw new Error(`STRATEGY_RUNNER_LANES no admite el carril "${unknown}"`);
  const lanes = lanesWithBatchSlots(batchSlots);
  return Object.fromEntries(names.map((name) => [name, lanes[name]]));
}

/**
 * Los límites los aplica Docker; aquí llega su texto para rechazar los que no
 * limitan (0) o con los que no cabe ni un backtest.
 */
function assertContainerLimits({ STRATEGY_RUNNER_MEMORY: memory, STRATEGY_RUNNER_CPUS: cpus }) {
  if (memory) {
    const [, amount, unit] = memory.match(/^(\d+)([mg])$/i) || [];
    const megabytes = Number(amount) * (unit?.toLowerCase() === 'g' ? 1024 : 1);
    if (!(megabytes >= MIN_MEMORY_MB)) {
      throw new Error(`STRATEGY_RUNNER_MEMORY debe ser un entero con m o g, desde ${MIN_MEMORY_MB}m, y vale "${memory}"`);
    }
  }
  if (cpus && !(Number(cpus) > 0)) throw new Error(`STRATEGY_RUNNER_CPUS debe ser un número mayor que 0 y vale "${cpus}"`);
}

function parseChildUid(value) {
  if (!value) return undefined;
  const uid = Number(value);
  if (!Number.isInteger(uid) || uid < 10_000) throw new Error('STRATEGY_RUNNER_CHILD_UID debe ser un uid a partir de 10000');
  // Sin root no podría cambiar de usuario: mejor no arrancar que fingirlo.
  if (process.getuid() !== 0) throw new Error('STRATEGY_RUNNER_CHILD_UID exige arrancar como root');
  return uid;
}

/**
 * STRATEGY_RUNNER_WITHOUT_FILTER=solo-pruebas-locales corre sin filtro. La imagen fija
 * STRATEGY_RUNNER_CHILD_UID, y con él no se admite: en producción no se puede usar.
 */
function parseFilter({ STRATEGY_RUNNER_FILTER: filterPath, STRATEGY_RUNNER_WITHOUT_FILTER: without, STRATEGY_RUNNER_CHILD_UID: childUid }) {
  if (!without) {
    if (!filterPath) throw new Error('Falta STRATEGY_RUNNER_FILTER, el filtro seccomp de los scripts');
    return { filterPath };
  }
  if (without !== 'solo-pruebas-locales' || childUid) throw new Error('STRATEGY_RUNNER_WITHOUT_FILTER solo vale fuera del contenedor y con el valor solo-pruebas-locales');
  console.warn('[strategy-runner] SIN FILTRO: un script puede hablar con otro. Solo para pruebas locales.');
  return { withoutFilter: true };
}

async function startServer({ socketPath, lanes, childUid, filter, governorConfig }) {
  const dir = path.dirname(socketPath);
  const tokenPath = path.join(dir, 'token');
  const token = randomBytes(32).toString('hex');
  // Solo si atiende la cola: el ejecutor de los bots no se regula.
  let runner = null;
  const governor = governorConfig && lanes.batch && createGovernor({
    readOwnMemory: () => readProcessMemory(runner.batchPids()),
    config: { ...governorConfig, maxSlots: lanes.batch.slots },
  });
  // Para revisar tras desplegar: cuánto esperó núcleo cada trabajo y cómo acabó.
  const onJobEnd = (info) => { if (info.activeMs !== undefined) console.log(`[strategy-runner] trabajo ${JSON.stringify(info)}`); };
  runner = createRunner({ lanes, childUid, ...filter, governor, onJobEnd });
  governor?.start();

  // Un solo ejecutor por volumen: lo que haya aquí es de un arranque anterior.
  // El grupo (node en el contenedor) es el del servidor principal; los scripts
  // no están en él. Se repite aquí por si el volumen nació con otro dueño.
  fs.chownSync(dir, process.getuid(), process.getgid());
  fs.chmodSync(dir, 0o750);
  fs.rmSync(socketPath, { force: true });
  fs.rmSync(tokenPath, { force: true });
  fs.writeFileSync(tokenPath, token, { mode: 0o600, flag: 'wx' });
  fs.chmodSync(tokenPath, 0o640);

  const server = http.createServer(SERVER_OPTIONS, (req, res) => {
    res.on('error', () => {});
    handle(req, res, { token, runner, governor })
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
  fs.chmodSync(socketPath, 0o660);
  // Node no limita los sockets con --permission: sin escritura en el
  // directorio, un hijo no puede dejar los suyos en el volumen compartido.
  fs.chmodSync(dir, 0o550);
  // Sin esperar: mientras dura, los trabajos aguardan. Si falla, lo dice también /health.
  runner.findIsolationFault().then((fault) => {
    if (fault) console.error(`[strategy-runner] no puede aislar los scripts y no correrá ninguno: ${fault}`);
  });
}

async function main() {
  for (const name of ['SIGTERM', 'SIGINT']) process.on(name, () => process.exit(0));
  const lanes = parseLanes(process.env.STRATEGY_RUNNER_LANES, process.env.STRATEGY_RUNNER_BATCH_SLOTS);
  assertContainerLimits(process.env);
  const governorConfig = parseGovernorConfig(process.env);
  const childUid = parseChildUid(process.env.STRATEGY_RUNNER_CHILD_UID);
  const filter = parseFilter(process.env);
  await startServer({ socketPath: process.env.STRATEGY_RUNNER_SOCKET || '/run/strategy/runner.sock', lanes, childUid, filter, governorConfig });
  console.log(`[strategy-runner] escuchando: ${Object.keys(lanes).join(', ')}`);
}

main().catch((error) => {
  console.error(`[strategy-runner] no pudo arrancar: ${error.message}`);
  process.exit(1);
});

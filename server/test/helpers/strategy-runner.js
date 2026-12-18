const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { createRunnerClient } = require('../../src/strategy-runner/client');
const { buildFilter } = require('../../src/strategy-runner/seccomp-filter');

const SERVER_DIR = path.join(__dirname, '../..');
const RUNNER_ENTRY = path.join(SERVER_DIR, 'src/strategy-runner/server.js');
const PROCESS = "const P = signal.hold.constructor('return process')(); const req = P.mainModule.require;";
const HOLD = 'return signal.hold();';

function evaluate(body) {
  return `module.exports.evaluate = async function evaluate(ctx) { ${body} };`;
}

function job(body, overrides = {}) {
  return {
    type: 'validate',
    lane: 'live',
    timeoutMs: 10_000,
    payload: {
      source: evaluate(body),
      context: { market: { candles: [] }, account: { position: null }, params: {} },
      customIndicators: [],
    },
    ...overrides,
  };
}

const backtestJob = (body, overrides = {}) => job(body, {
  type: 'backtest',
  payload: { source: evaluate(body), baseContext: { market: { candles: [{ time: 1, closeTime: 2, close: 1 }] } } },
  ...overrides,
});

// Escribe directamente en el canal con el motor, sin pasar por strategy-child.js.
const forge = (expression) => `${PROCESS}
  let rest = req('node:buffer').Buffer.from(${expression});
  while (rest.length) rest = rest.subarray(req('node:fs').writeSync(0, rest));
  ${HOLD}`;

/** Trabajo cuyo motor escribe el resultado de `output`. Solo con fakeEngine. */
const forgedJob = (output, overrides = {}) => ({ ...backtestJob(HOLD, overrides), payload: { output } });

/** Ejecutable que hace de node con un motor falso (fake-engine.js). */
function fakeEngine(t) {
  const file = path.join(tempDir(t), 'node');
  fs.writeFileSync(file, `#!/bin/sh
case "$*" in *strategy-child.js*) echo ready; exec cat > /dev/null;; esac
exec ${process.execPath} ${path.join(__dirname, 'fake-engine.js')} engine
`, { mode: 0o700 });
  return file;
}

/** Cliente `embedded` que lanza a sus hijos con `execPath`. */
function embeddedWith(execPath) {
  const real = process.execPath;
  process.execPath = execPath;
  try { return createRunnerClient({ mode: 'embedded' }); } finally { process.execPath = real; }
}

/** Pids de los procesos de trabajos que cuelgan de `pid`: dos por trabajo. */
function jobProcesses(pid) {
  const pids = [];
  for (const task of fs.readdirSync(`/proc/${pid}/task`)) {
    pids.push(...fs.readFileSync(`/proc/${pid}/task/${task}/children`, 'utf8').trim().split(' ').filter(Boolean));
  }
  return pids.map(Number).filter((child) => {
    try { return fs.readFileSync(`/proc/${child}/cmdline`, 'utf8').includes('child.js'); } catch { return false; }
  });
}

/** El proceso de la estrategia o el del motor, entre los de jobProcesses. */
const processOf = (pids, name) => pids.find((pid) => fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes(`/${name}`));

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-'));
  t.after(() => {
    fs.chmodSync(dir, 0o700);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

/** El filtro seccomp de la imagen, en un fichero temporal. Solo hace falta con usuarios propios (root). */
function writeFilter(t) {
  const file = path.join(tempDir(t), 'strategy.seccomp');
  fs.writeFileSync(file, buildFilter(), { mode: 0o444 });
  fs.chmodSync(path.dirname(file), 0o755);
  return file;
}

/** Sin usuarios propios, sin filtro: fuera del contenedor, con el interruptor de pruebas. */
async function startRunnerProcess(t, { dir = tempDir(t), lanes = 'live,interactive,batch', env = {}, execPath } = {}) {
  const isolation = env.STRATEGY_RUNNER_CHILD_UID || env.STRATEGY_RUNNER_FILTER ? {} : { STRATEGY_RUNNER_WITHOUT_FILTER: 'solo-pruebas-locales' };
  const socketPath = path.join(dir, 'runner.sock');
  const preload = execPath ? ['--import', `data:text/javascript,process.execPath=${JSON.stringify(execPath)}`] : [];
  const child = spawn(process.execPath, ['--disable-sigusr1', ...preload, RUNNER_ENTRY], {
    env: { STRATEGY_RUNNER_SOCKET: socketPath, STRATEGY_RUNNER_LANES: lanes, MARCA_SECRETA: 'no-debe-verse',
      // Los tests no dependen de lo cargada que esté la máquina.
      STRATEGY_RUNNER_GOVERNOR: 'off', ...isolation, ...env },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(async () => {
    if (child.exitCode != null || child.signalCode != null) return;
    // Con SIGTERM mata a sus hijos; con SIGKILL los deja huérfanos.
    const exited = once(child, 'exit');
    child.kill('SIGTERM');
    const force = setTimeout(() => child.kill('SIGKILL'), 2_000);
    await exited;
    clearTimeout(force);
  });
  await once(child.stdout, 'data');
  return {
    child, dir, socketPath, request, ...createRunnerClient({ mode: 'socket', socketPath, liveSocketPath: socketPath }),
  };
}

function request(socketPath, options, body = '') {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath, agent: false, ...options }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.end(body);
  });
}

module.exports = {
  HOLD, PROCESS, RUNNER_ENTRY, SERVER_DIR, backtestJob, embeddedWith, evaluate, fakeEngine, forge, forgedJob, job, jobProcesses, processOf, request, startRunnerProcess, tempDir, writeFilter,
};

const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { createRunnerClient } = require('../../src/strategy-runner/client');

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

// Escribe directamente en el canal de resultados, sin pasar por child.js. La
// tubería no bloquea: hay que insistir hasta que el padre la vacía.
const forge = (expression) => `${PROCESS}
  let rest = req('node:buffer').Buffer.from(${expression});
  while (rest.length) {
    try { rest = rest.subarray(req('node:fs').writeSync(1, rest)); } catch (error) { if (error.code !== 'EAGAIN') throw error; }
  }
  ${HOLD}`;

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-'));
  t.after(() => {
    fs.chmodSync(dir, 0o700);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

async function startRunnerProcess(t, { dir = tempDir(t), lanes = 'live,interactive,batch', env = {} } = {}) {
  const socketPath = path.join(dir, 'runner.sock');
  const child = spawn(process.execPath, ['--disable-sigusr1', RUNNER_ENTRY], {
    env: { STRATEGY_RUNNER_SOCKET: socketPath, STRATEGY_RUNNER_LANES: lanes, MARCA_SECRETA: 'no-debe-verse',
      // Los tests no dependen de lo cargada que esté la máquina.
      STRATEGY_RUNNER_GOVERNOR: 'off', ...env },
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
  HOLD, PROCESS, RUNNER_ENTRY, SERVER_DIR, backtestJob, evaluate, forge, job, request, startRunnerProcess, tempDir,
};

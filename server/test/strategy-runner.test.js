const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');

const { createRunnerClient, RunnerUnavailableError } = require('../src/strategy-runner/client');
const { createRunner, parseUntrustedJson } = require('../src/strategy-runner/run-job');
const strategyEngine = require('../src/services/strategy-engine.service');

const SERVER_DIR = path.join(__dirname, '..');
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

async function startRunnerProcess(t, dir = tempDir(t)) {
  const socketPath = path.join(dir, 'runner.sock');
  const child = spawn(process.execPath, ['--disable-sigusr1', RUNNER_ENTRY], {
    env: { STRATEGY_RUNNER_SOCKET: socketPath, MARCA_SECRETA: 'no-debe-verse' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(async () => {
    if (child.exitCode != null || child.signalCode != null) return;
    child.kill('SIGKILL');
    await once(child, 'exit');
  });
  await once(child.stdout, 'data');
  return { child, dir, socketPath, ...createRunnerClient({ mode: 'socket', socketPath }) };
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

const embedded = createRunnerClient({ mode: 'embedded' });

test('un script que alcanza process no llega a entorno, disco, procesos ni token', async (t) => {
  const runner = await startRunnerProcess(t);
  const { signal: escape } = await runner.runJob(job(`${PROCESS}
    const attempt = (fn) => { try { fn(); return 'PERMITIDO'; } catch (error) { return String(error.code || error.message); } };
    const fs = req('node:fs');
    return signal.hold({
      env: Object.keys(P.env).length,
      readError: attempt(() => fs.readFileSync(${JSON.stringify(path.join(SERVER_DIR, 'package.json'))})),
      tokenError: attempt(() => fs.readFileSync(${JSON.stringify(path.join(runner.dir, 'token'))})),
      environError: attempt(() => fs.readFileSync('/proc/' + P.ppid + '/environ')),
      writeError: attempt(() => fs.writeFileSync(${JSON.stringify(path.join(runner.dir, 'x'))}, 'x')),
      spawnError: attempt(() => req('node:child_process').spawnSync('id')),
      workerError: attempt(() => new (req('node:worker_threads').Worker)('1', { eval: true })),
      sqliteError: attempt(() => req('node:sqlite')),
      signals: ['kill', '_kill', '_debugProcess'].filter((name) => typeof P[name] === 'function'),
    });
  `));
  assert.equal(escape.env, 0);
  assert.match(escape.readError, /ERR_ACCESS_DENIED/);
  assert.match(escape.tokenError, /ERR_ACCESS_DENIED/);
  assert.match(escape.environError, /ERR_ACCESS_DENIED/);
  assert.match(escape.writeError, /ERR_ACCESS_DENIED/);
  assert.match(escape.spawnError, /ERR_ACCESS_DENIED/);
  assert.match(escape.workerError, /ERR_ACCESS_DENIED/);
  // node:sqlite abre ficheros sin pasar por --permission: debe estar desactivado.
  assert.match(escape.sqliteError, /ERR_UNKNOWN_BUILTIN_MODULE/);
  assert.deepEqual(escape.signals, []);
});

test('el ejecutor ignora SIGUSR1, que abriría un depurador alcanzable por loopback', async (t) => {
  const runner = await startRunnerProcess(t);
  const status = fs.readFileSync(`/proc/${runner.child.pid}/status`, 'utf8');
  const caught = BigInt(`0x${status.match(/SigCgt:\s*(\w+)/)[1]}`);
  // Sin manejador, la señal mata el proceso en vez de abrir el depurador.
  assert.equal((caught >> 9n) & 1n, 0n);
});

test('un trabajo no ve lo que dejó otro', async () => {
  const GLOBAL = "const G = signal.hold.constructor('return globalThis')();";
  await embedded.runJob(job(`${GLOBAL} G.fuga = 'secreto'; ${HOLD}`));
  const second = await embedded.runJob(job(`${GLOBAL} return signal.hold({ visto: 'fuga' in G });`));
  assert.equal(second.signal.visto, false);
});

test('los trabajos simultáneos reciben cada uno su resultado', async () => {
  const results = await Promise.all(['live', 'live', 'interactive', 'batch', 'batch', 'batch'].map(
    (lane, id) => embedded.runJob(job(`return signal.hold({ id: ${id} });`, { lane })),
  ));
  assert.deepEqual(results.map((result) => result.signal.id), [0, 1, 2, 3, 4, 5]);
});

test('un script que no termina se corta con el error que reconoce el bot', async () => {
  await assert.rejects(
    embedded.runJob(job('while (true) {}', { timeoutMs: 300 })),
    (error) => error.code === 'VALIDATION_ERROR' && /timeout|excedi[oó]/i.test(error.message),
  );
});

test('un fallo del script conserva su mensaje, también por el socket', async (t) => {
  const runner = await startRunnerProcess(t);
  for (const client of [embedded, runner]) {
    await assert.rejects(client.runJob(job("throw new Error('fallo propio');")), {
      code: 'VALIDATION_ERROR', message: 'fallo propio',
    });
    await assert.rejects(client.runJob(job(`${PROCESS} P.exit(0);`)), { code: 'VALIDATION_ERROR' });
  }
});

test('solo cuenta el primer resultado del hijo', async () => {
  const line = (id) => JSON.stringify({
    ok: true, result: { signal: { type: 'hold', id }, diagnostics: { candles: 0, positionSide: null } },
  });
  const result = await embedded.runJob(job(forge(`${JSON.stringify(`${line(1)}\n${line(2)}\n`)}`)));
  assert.equal(result.signal.id, 1);
});

test('un resultado escrito byte a byte llega entero', async () => {
  const message = JSON.stringify({
    ok: true, result: { signal: { type: 'hold', text: 'x'.repeat(20_000) }, diagnostics: { candles: 0, positionSide: null } },
  });
  const result = await embedded.runJob(job(`${PROCESS}
    for (const char of ${JSON.stringify(`${message}\n`)}) {
      for (;;) { try { req('node:fs').writeSync(1, char); break; } catch (error) { if (error.code !== 'EAGAIN') throw error; } }
    }`));
  assert.equal(result.signal.text.length, 20_000);
});

test('una salida falsificada o desmedida del hijo es un error del script', async (t) => {
  const cases = {
    'no es JSON': ["'basura\\n'", /no se puede leer/],
    'sin forma de respuesta': ["'[1]\\n'", /no se puede leer/],
    'error sin mensaje': ["'{\"ok\":false,\"error\":{\"message\":7}}\\n'", /no se puede leer/],
    'demasiados valores': ["'{\"ok\":true,\"result\":[' + '[],'.repeat(3e6) + '0]}\\n'", /demasiado complejo/],
    'anidado sin fin': ["'['.repeat(1e6) + '\\n'", /demasiado complejo/],
    'más de 64 MB': ["'x'.repeat(70 * 1024 * 1024)", /64 MB/],
  };
  for (const [name, [output, message]] of Object.entries(cases)) {
    await t.test(name, () => assert.rejects(
      embedded.runJob(job(forge(output), { timeoutMs: 30_000 })),
      { code: 'VALIDATION_ERROR', message },
    ));
  }
});

test('un resultado legítimo grande llega entero por el socket', async (t) => {
  const runner = await startRunnerProcess(t);
  const { sample } = await runner.runJob({
    type: 'indicator',
    lane: 'interactive',
    timeoutMs: 30_000,
    payload: {
      slug: 'grande',
      source: "module.exports.compute = () => Array.from({ length: 300000 }, (_, i) => ({ i, text: 'ñ'.repeat(20) }));",
      input: [],
    },
  });
  assert.equal(sample.length, 300_000);
  assert.deepEqual(sample[299_999], { i: 299_999, text: 'ñ'.repeat(20) });
});

test('parseUntrustedJson no cuenta la puntuación que va dentro de las cadenas', () => {
  const value = { text: '[{,'.repeat(2_000_000), quote: 'a"\\', list: [1, 2] };
  assert.deepEqual(parseUntrustedJson(Buffer.from(JSON.stringify(value))), value);
});

test('la señal solo admite hold, long, short o close', async () => {
  await assert.rejects(embedded.runJob(job("return { type: 'transfer' };")), { code: 'VALIDATION_ERROR' });
  const empty = await embedded.runJob(job('return null;'));
  assert.equal(empty.signal, null);
});

test('un backtest falsificado no pasa la validación', async () => {
  const forged = JSON.stringify({ ok: true, result: { metrics: {}, trades: 'todas' } });
  await assert.rejects(embedded.runJob(backtestJob(forge(`${JSON.stringify(`${forged}\n`)}`))), { code: 'VALIDATION_ERROR' });
});

test('una cola de batch llena no bloquea live', async () => {
  const order = [];
  const batch = Array.from({ length: 6 }, () => embedded.runJob(job(
    `const end = Date.now() + 600; while (Date.now() < end) {} ${HOLD}`, { lane: 'batch' },
  )).then(() => order.push('batch')));
  await embedded.runJob(job(HOLD)).then(() => order.push('live'));
  await Promise.all(batch);
  assert.ok(order.indexOf('live') < 4, order.join());
});

test('la espera en cola tiene límite y no consume el plazo del trabajo', async () => {
  const body = (source) => Buffer.from(JSON.stringify(job(source).payload));
  const slow = `const end = Date.now() + 700; while (Date.now() < end) {} ${HOLD}`;
  const run = (runner, source, timeoutMs) => runner.run({ type: 'validate', lane: 'live', timeoutMs, body: body(source) });

  const impatient = createRunner({ lanes: { live: { slots: 1, queueWaitMs: 100, nice: 0 } } });
  const first = run(impatient, slow, 10_000);
  await assert.rejects(run(impatient, HOLD, 10_000), { code: 'RUNNER_UNAVAILABLE', status: 503 });
  await first;

  const patient = createRunner({ lanes: { live: { slots: 1, queueWaitMs: 30_000, nice: 0 } } });
  // Juntos superan el plazo de cada uno.
  await Promise.all([run(patient, slow, 1_300), run(patient, slow, 1_300), run(patient, slow, 1_300)]);
});

test('si no se puede crear el hijo, el fallo es del ejecutor y no del script', async () => {
  const body = Buffer.from(JSON.stringify(job(HOLD).payload));
  for (const execPath of ['/no/existe', '/bin/false']) {
    await assert.rejects(
      createRunner({ execPath }).run({ type: 'validate', lane: 'live', timeoutMs: 1_000, body }),
      { code: 'RUNNER_UNAVAILABLE' },
    );
  }
});

test('sin socket, runJob rechaza con RunnerUnavailableError', async (t) => {
  const client = createRunnerClient({ mode: 'socket', socketPath: path.join(tempDir(t), 'nadie.sock') });
  await assert.rejects(client.runJob(job(HOLD)), (error) => (
    error instanceof RunnerUnavailableError && error.code === 'RUNNER_UNAVAILABLE' && error.status === 503
  ));
});

test('si el ejecutor muere a mitad de un trabajo, no se culpa al script', async (t) => {
  const runner = await startRunnerProcess(t);
  // Bucle finito: fuera de un contenedor, nadie mata al hijo si cae el padre.
  const pending = assert.rejects(
    runner.runJob(job('const end = Date.now() + 2000; while (Date.now() < end) {}')),
    { code: 'RUNNER_UNAVAILABLE' },
  );
  setTimeout(() => runner.child.kill('SIGKILL'), 500);
  await pending;
});

test('arranca sobre un socket abandonado y protege el directorio', async (t) => {
  const dir = tempDir(t);
  const socketPath = path.join(dir, 'runner.sock');
  const abandoned = spawn(process.execPath, ['-e', `require('net').createServer().listen(${JSON.stringify(socketPath)}, () => console.log('ok'))`]);
  await once(abandoned.stdout, 'data');
  abandoned.kill('SIGKILL');
  await once(abandoned, 'exit');
  assert.ok(fs.existsSync(socketPath));

  const runner = await startRunnerProcess(t, dir);
  assert.equal(await request(socketPath, { path: '/health' }), 200);
  const { signal } = await runner.runJob(job(HOLD));
  assert.equal(signal.type, 'hold');
  const mode = (file) => fs.statSync(file).mode & 0o777;
  assert.equal(mode(path.join(dir, 'token')), 0o600);
  assert.equal(mode(socketPath), 0o600);
  // Sin escritura: un hijo no puede crear sockets propios junto al del ejecutor.
  assert.equal(mode(dir), 0o500);
});

test('un trabajo mal pedido no se confunde con un ejecutor caído', async (t) => {
  const client = createRunnerClient({ mode: 'socket', socketPath: path.join(tempDir(t), 'nadie.sock') });
  for (const bad of [{ type: 'otro' }, { lane: 'otro' }, { timeoutMs: undefined }]) {
    await assert.rejects(client.runJob(job(HOLD, bad)), { code: 'VALIDATION_ERROR' });
  }
});

test('POST /jobs exige el token', async (t) => {
  const { socketPath } = await startRunnerProcess(t);
  const options = { method: 'POST', path: '/jobs?type=validate&lane=live&timeoutMs=1000' };
  assert.equal(await request(socketPath, options, '{}'), 401);
  assert.equal(await request(socketPath, { ...options, headers: { authorization: 'Bearer falso' } }, '{}'), 401);
});

test('una petición de más de 32 MB se rechaza en el cliente y en el ejecutor', async (t) => {
  const { socketPath, dir, runJob } = await startRunnerProcess(t);
  const big = job(HOLD);
  big.payload.context.params = { relleno: 'x'.repeat(33 * 1024 * 1024) };
  await assert.rejects(runJob(big), { code: 'VALIDATION_ERROR', message: /32 MB/ });
  const token = fs.readFileSync(path.join(dir, 'token'), 'utf8');
  const socket = net.connect(socketPath);
  socket.write(`POST /jobs?type=validate&lane=live&timeoutMs=1000 HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${token}\r\nContent-Length: ${33 * 1024 * 1024}\r\n\r\n`);
  const [data] = await once(socket, 'data');
  socket.destroy();
  assert.match(String(data), /^HTTP\/1\.1 413/);
});

test('si el cliente se desconecta, su trabajo libera el hueco', async (t) => {
  const { socketPath, dir, runJob } = await startRunnerProcess(t);
  const token = fs.readFileSync(path.join(dir, 'token'), 'utf8');
  const abandoned = http.request({
    socketPath, agent: false, method: 'POST', path: '/jobs?type=validate&lane=interactive&timeoutMs=20000',
    headers: { authorization: `Bearer ${token}` },
  });
  abandoned.on('error', () => {});
  abandoned.end(JSON.stringify(job('while (true) {}').payload));
  setTimeout(() => abandoned.destroy(), 500);
  const started = Date.now();
  await runJob(job(HOLD, { lane: 'interactive' }));
  assert.ok(Date.now() - started < 15_000);
});

test('el motor reparte los trabajos por carriles y conserva el resultado del backtest', async () => {
  const candles = [100, 103, 101, 106].map((close, i) => ({
    time: i, closeTime: i + 1, open: close, high: close + 1, low: close - 1, close, volume: 1,
  }));
  const input = {
    source: evaluate('return ctx.account.position() ? signal.hold() : signal.long({ meta: { a: 1 } });'),
    baseContext: { market: { candles }, account: { position: null }, params: {} },
    customIndicators: [],
    sizeUsd: 100,
    overlayRequests: [{ kind: 'builtin', slug: 'sma', params: { period: 2 } }, { kind: 'custom', slug: 'nada' }],
  };
  const { runBacktest } = require('../src/services/strategy-engine.core');
  const direct = JSON.parse(JSON.stringify(await runBacktest({ type: 'backtest', timeout: 8_000, ...input })));
  assert.deepEqual(await strategyEngine.simulateBacktest(input), direct);
  assert.deepEqual(await strategyEngine.simulateBacktest({ ...input, lane: 'interactive' }), direct);
  await assert.rejects(strategyEngine.simulateBacktest({ ...input, lane: 'otro' }), { code: 'VALIDATION_ERROR' });
});

test('config: producción solo arranca en modo socket', () => {
  const load = (env) => spawnSync(process.execPath, ['-e', "console.log(require('./src/config').strategyRunner.mode)"], {
    cwd: SERVER_DIR,
    encoding: 'utf8',
    env: {
      DOTENV_CONFIG_PATH: '/dev/null', JWT_SECRET: 'x'.repeat(32), SETTINGS_ENCRYPTION_KEY: 'y'.repeat(32), DATABASE_URL: 'postgresql://x', ...env,
    },
  });
  assert.match(load({ NODE_ENV: 'production' }).stdout, /socket/);
  assert.match(load({ NODE_ENV: 'development' }).stdout, /embedded/);
  const embeddedInProd = load({ NODE_ENV: 'production', STRATEGY_RUNNER_MODE: 'embedded' });
  assert.notEqual(embeddedInProd.status, 0);
  assert.match(embeddedInProd.stderr, /STRATEGY_RUNNER_MODE/);
  assert.notEqual(load({ STRATEGY_RUNNER_MODE: 'otro' }).status, 0);
});

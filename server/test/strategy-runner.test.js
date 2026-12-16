const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');

const { createRunnerClient, RunnerUnavailableError } = require('../src/strategy-runner/client');
const { createRunner, assertSafeResult } = require('../src/strategy-runner/run-job');
const strategyEngine = require('../src/services/strategy-engine.service');

const {
  HOLD, PROCESS, RUNNER_ENTRY, SERVER_DIR, evaluate, job, request, startRunnerProcess, tempDir,
} = require('./helpers/strategy-runner');

const embedded = createRunnerClient({ mode: 'embedded' });

const rawJob = ({ payload, ...rest }) => {
  const body = Buffer.from(JSON.stringify(payload));
  return { ...rest, bytes: body.length, readBody: async () => body };
};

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

test('assertSafeResult no cuenta la puntuación que va dentro de las cadenas', () => {
  const check = (value) => assertSafeResult(Buffer.from(JSON.stringify(value)), 'backtest');
  const text = '[{,'.repeat(2_000_000);
  assert.ok(check({ text, quote: 'a"\\', control: '\u0001\n', suelto: '\ud800', list: [1, 2] }) < text.length + 5_000);
});

test('assertSafeResult solo admite JSON compacto y canónico', () => {
  for (const raw of ['{"\\u0039":0}', '{"\\u0061":0}', '{"a\\/b":0}', '{"a" :0}', '{ "a":0}', '[1,\n2]', '["\\u00e9"]', ']', '{"a":0,"a":0}', `[${'9'.repeat(40)}]`, '{"\\x":0}']) {
    assert.throws(() => assertSafeResult(Buffer.from(raw), 'backtest'), { code: 'VALIDATION_ERROR' }, raw);
  }
});

test('una señal desconocida se reduce a hold, sin sus datos y sin saltarse los límites', async () => {
  const unknown = await embedded.runJob(job("return { type: 'transfer', reason: 'x' };"));
  assert.deepEqual(unknown.signal, { type: 'hold' });
  for (const type of ['transfer', 'hold']) {
    await assert.rejects(embedded.runJob(job(`return { type: '${type}', text: 'x'.repeat(1024 * 1024) };`)), /tamaño|supera el máximo/);
    await assert.rejects(embedded.runJob(job(`let deep = 1; for (let i = 0; i < 40; i += 1) deep = { deep }; return { type: '${type}', deep };`)), /niveles/);
    await assert.rejects(embedded.runJob(job(`return { type: '${type}', list: Array(45_000).fill(1) };`)), /demasiado complejo/);
  }
  await assert.rejects(embedded.runJob(job("return { type: 'hold', list: Array(6_000).fill(1) };")), /demasiados datos/);
  const empty = await embedded.runJob(job('return null;'));
  assert.equal(empty.signal, null);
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
  const slow = `const end = Date.now() + 700; while (Date.now() < end) {} ${HOLD}`;
  const run = (runner, source, timeoutMs) => runner.run(rawJob(job(source, { timeoutMs })));

  const impatient = createRunner({ lanes: { live: { slots: 1, queueWaitMs: 100, nice: 0 } } });
  const first = run(impatient, slow, 10_000);
  await assert.rejects(run(impatient, HOLD, 10_000), { code: 'RUNNER_UNAVAILABLE', status: 503 });
  await first;

  const patient = createRunner({ lanes: { live: { slots: 1, queueWaitMs: 30_000, nice: 0 } } });
  // Juntos superan el plazo de cada uno.
  await Promise.all([run(patient, slow, 1_300), run(patient, slow, 1_300), run(patient, slow, 1_300)]);
});

test('si no se puede crear el hijo, el fallo es del ejecutor y no del script', async () => {
  for (const execPath of ['/no/existe', '/bin/false']) {
    await assert.rejects(
      createRunner({ execPath }).run(rawJob(job(HOLD))),
      { code: 'RUNNER_UNAVAILABLE' },
    );
  }
});

test('sin socket, runJob rechaza con RunnerUnavailableError', async (t) => {
  const client = createRunnerClient({ mode: 'socket', liveSocketPath: path.join(tempDir(t), 'nadie.sock') });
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

  const runner = await startRunnerProcess(t, { dir });
  assert.equal(await request(socketPath, { path: '/health' }), 200);
  const { signal } = await runner.runJob(job(HOLD));
  assert.equal(signal.type, 'hold');
  const mode = (file) => fs.statSync(file).mode & 0o777;
  assert.equal(mode(path.join(dir, 'token')), 0o640);
  assert.equal(mode(socketPath), 0o660);
  // Sin escritura: un hijo no puede crear sockets propios junto al del ejecutor.
  assert.equal(mode(dir), 0o550);
});

test('un trabajo mal pedido no se confunde con un ejecutor caído', async (t) => {
  const client = createRunnerClient({ mode: 'socket', liveSocketPath: path.join(tempDir(t), 'nadie.sock') });
  for (const bad of [{ type: 'otro' }, { lane: 'otro' }, { timeoutMs: undefined }]) {
    await assert.rejects(client.runJob(job(HOLD, bad)), { code: 'VALIDATION_ERROR' });
  }
});

test('live y el resto van a ejecutores distintos y nunca se sustituyen', async (t) => {
  const live = await startRunnerProcess(t, { lanes: 'live' });
  const rest = await startRunnerProcess(t, { lanes: 'interactive,batch' });
  const client = createRunnerClient({ mode: 'socket', socketPath: rest.socketPath, liveSocketPath: live.socketPath });
  for (const lane of ['live', 'interactive', 'batch']) {
    assert.equal((await client.runJob(job(HOLD, { lane }))).signal.type, 'hold');
  }
  // Un ejecutor rechaza lo que no es suyo, y no culpa al script.
  const crossed = createRunnerClient({ mode: 'socket', socketPath: live.socketPath, liveSocketPath: rest.socketPath });
  for (const lane of ['live', 'interactive', 'batch']) {
    await assert.rejects(crossed.runJob(job(HOLD, { lane })), { code: 'RUNNER_UNAVAILABLE' });
  }
  live.child.kill('SIGKILL');
  await once(live.child, 'exit');
  await assert.rejects(client.runJob(job(HOLD)), { code: 'RUNNER_UNAVAILABLE' });
  assert.equal((await client.runJob(job(HOLD, { lane: 'batch' }))).signal.type, 'hold');
});

test('el ejecutor no arranca con un carril desconocido', () => {
  const { status, stderr } = spawnSync(process.execPath, [RUNNER_ENTRY], {
    encoding: 'utf8', env: { STRATEGY_RUNNER_LANES: 'live,otro', STRATEGY_RUNNER_SOCKET: '/no/existe/r.sock' },
  });
  assert.equal(status, 1);
  assert.match(stderr, /STRATEGY_RUNNER_LANES/);
});

test('los cuerpos pendientes comparten un límite global y otro por carril', async () => {
  const MB = 1024 * 1024;
  const { run } = createRunner();
  let finish;
  const upload = new Promise((resolve) => { finish = resolve; });
  const pending = (lane, megabytes) => run({
    type: 'validate', lane, timeoutMs: 5_000, bytes: megabytes * MB, readBody: async () => { await upload; throw new Error('corte'); },
  });
  const held = [pending('batch', 32), pending('batch', 32), pending('batch', 32)];
  await assert.rejects(pending('batch', 1), { code: 'RUNNER_UNAVAILABLE' }); // 96 MB por carril
  held.push(pending('interactive', 32));
  await assert.rejects(pending('live', 1), { code: 'RUNNER_UNAVAILABLE' }); // 128 MB en total
  finish();
  await Promise.all(held.map((item) => assert.rejects(item, /corte/)));
  // Al fallar devuelven su reserva.
  assert.match(String(await run(rawJob(job(HOLD)))), /hold/);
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

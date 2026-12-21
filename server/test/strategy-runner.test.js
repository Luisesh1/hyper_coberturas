const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');

const { createRunnerClient, RunnerUnavailableError } = require('../src/strategy-runner/client');
const { ENGINE_VERSION } = require('../src/strategy-runner/engine-version');
const { ValidationError } = require('../src/errors/app-error');
const { createRunner, assertSafeResult } = require('../src/strategy-runner/run-job');
const strategyEngine = require('../src/services/strategy-engine.service');

const {
  HOLD, PROCESS, RUNNER_ENTRY, SERVER_DIR, backtestJob, evaluate, fakeEngine, forgedJob, job, request, startRunnerProcess, tempDir,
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

test('el ejecutor dice su versión del motor sin ejecutar nada', async (t) => {
  const runner = await startRunnerProcess(t);
  assert.equal(await runner.getEngineVersion(), ENGINE_VERSION);
  assert.equal(await embedded.getEngineVersion(), ENGINE_VERSION);
  // Uno anterior no la dice: null. Si no hay ninguno, lo mismo que al pedirle un trabajo.
  const socketPath = path.join(tempDir(t), 'runner.sock');
  const client = createRunnerClient({ mode: 'socket', socketPath });
  await assert.rejects(client.getEngineVersion(), RunnerUnavailableError);
  fs.writeFileSync(path.join(path.dirname(socketPath), 'token'), 'x');
  const old = http.createServer((_req, res) => res.end('{"ok":true}')).listen(socketPath);
  t.after(() => old.close());
  await once(old, 'listening');
  assert.equal(await client.getEngineVersion(), null);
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
  // `load` fue la pregunta 1 y esta es la 2.
  const message = JSON.stringify({ seq: 2, signal: { type: 'hold', text: 'x'.repeat(20_000) } });
  const result = await embedded.runJob(job(`${PROCESS}
    for (const char of ${JSON.stringify(`${message}\n`)}) {
      req('node:fs').writeSync(0, char);
    }`));
  assert.equal(result.signal.text.length, 20_000);
});

test('assertSafeResult no cuenta la puntuación que va dentro de las cadenas', async () => {
  const check = (value) => assertSafeResult(Buffer.from(JSON.stringify(value)), 'backtest');
  const text = '[{,'.repeat(2_000_000);
  assert.ok(await check({ text, quote: 'a"\\', control: '\u0001\n', suelto: '\ud800', list: [1, 2] }) < text.length + 5_000);
});

test('assertSafeResult solo admite JSON compacto y canónico', async () => {
  for (const raw of ['{"\\u0039":0}', '{"\\u0061":0}', '{"a\\/b":0}', '{"a" :0}', '{ "a":0}', '[1,\n2]', '["\\u00e9"]', ']', '{"a":0,"a":0}', `[${'9'.repeat(40)}]`, '{"\\x":0}']) {
    await assert.rejects(async () => assertSafeResult(Buffer.from(raw), 'backtest'), { code: 'VALIDATION_ERROR' }, raw);
  }
});

test('assertSafeResult cede el turno cada 256 KB, también dentro de un texto, y para al abortar', async () => {
  const size = 4 * 1024 * 1024;
  for (const value of [Array.from({ length: 30_000 }, () => 'x'.repeat(size / 30_000)), ['x'.repeat(size)]]) {
    const buffer = Buffer.from(JSON.stringify(value));
    let turns = 0;
    let ticking;
    const count = () => { turns += 1; ticking = setImmediate(count); };
    count();
    try {
      turns = 0;
      const memory = await assertSafeResult(buffer, 'backtest');
      assert.ok(turns >= 15, `solo cedió ${turns} veces`);
      assert.ok(memory > size);

      const controller = new AbortController();
      const checking = assertSafeResult(buffer, 'backtest', { signal: controller.signal });
      turns = 0;
      controller.abort();
      await assert.rejects(checking, { code: 'JOB_ABORTED' });
      assert.ok(turns <= 2, `siguió ${turns} turnos tras abortar`);
    } finally {
      clearImmediate(ticking);
    }
  }
});

test('un resultado que no pasa la revisión no se entrega, aunque falle al final', async (t) => {
  const runner = createRunner({ withoutFilter: true, execPath: fakeEngine(t) });
  const body = Buffer.from(JSON.stringify(forgedJob(`'{"ok":true,"result":["' + 'x'.repeat(600_000) + '", 1]}\\n'`).payload));
  let delivered = 0;
  const request = { type: 'validate', lane: 'interactive', timeoutMs: 5_000, bytes: body.length, readBody: async () => body };
  await assert.rejects(runner.run({ ...request, deliver: () => { delivered += 1; } }), /no se puede leer/);
  assert.equal(delivered, 0);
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

/** Cuántos trabajos batch llegan a correr a la vez al pedir tres. */
async function batchOverlap({ runJob }) {
  const source = `const start = Date.now(); while (Date.now() < start + 400) {} return signal.hold({ start, end: Date.now() });`;
  const results = await Promise.all([1, 2, 3].map(() => runJob(job(source, { lane: 'batch' }))));
  const runs = results.map(({ signal }) => signal);
  return Math.max(...runs.map(({ start }) => runs.filter((other) => other.start <= start && start < other.end).length));
}

test('los backtests corren de uno en uno por defecto y de dos en dos si se pide', async (t) => {
  assert.equal(await batchOverlap(embedded), 1);
  assert.equal(await batchOverlap(createRunnerClient({ mode: 'embedded', batchSlots: '2' })), 2);
  const container = (env) => startRunnerProcess(t, { lanes: 'interactive,batch', env });
  assert.equal(await batchOverlap(await container({})), 1);
  assert.equal(await batchOverlap(await container({ STRATEGY_RUNNER_BATCH_SLOTS: '2' })), 2);
});

/** Estrategia que no hace nada hasta que pasan `ms`. */
const spin = (ms) => evaluate(`const end = Date.now() + ${ms}; while (Date.now() < end) {} ${HOLD}`);

test('una validación pasa por delante de los backtests en pantalla que esperan', async () => {
  const { run } = createRunner({ withoutFilter: true });
  const order = [];
  const launch = (type, name) => {
    const { payload } = type === 'backtest' ? backtestJob(HOLD) : job(HOLD);
    return run(rawJob({ type, lane: 'interactive', timeoutMs: 10_000, payload: { ...payload, source: spin(150) } })).then(() => order.push(name));
  };
  await Promise.all([launch('backtest', 'uno'), launch('backtest', 'dos'), launch('backtest', 'tres'), launch('validate', 'validación'), launch('indicator', 'indicador').catch(() => order.push('indicador'))]);
  assert.deepEqual(order, ['uno', 'validación', 'indicador', 'dos', 'tres']);
});

test('se puede validar mientras corre el backtest en pantalla más grande y más lento', async () => {
  const candles = Array.from({ length: 20_000 }, (_, i) => ({ time: i, closeTime: i + 1, open: 1.5, high: 2.5, low: 0.5, close: 1.5, volume: 1.5 }));
  // Agota el plazo de la ruta síncrona: nadie ocupa el hueco más tiempo.
  const slowest = assert.rejects(
    strategyEngine.simulateBacktest({ source: evaluate('while (true) {}'), baseContext: { market: { candles }, account: {}, params: {} }, lane: 'interactive' }),
    { code: 'VALIDATION_ERROR', message: /timeout/ },
  );
  const { signal } = await strategyEngine.validateStrategy({ source: evaluate(HOLD), context: { market: { candles }, account: {}, params: {} } });
  assert.equal(signal.type, 'hold');
  await slowest;
});

test('la espera en cola tiene límite y no consume el plazo del trabajo', async () => {
  const slow = `const end = Date.now() + 700; while (Date.now() < end) {} ${HOLD}`;
  const run = (runner, source, timeoutMs) => runner.run(rawJob(job(source, { timeoutMs })));

  const impatient = createRunner({ withoutFilter: true, lanes: { live: { slots: 1, queueWaitMs: 100, nice: 0 } } });
  const first = run(impatient, slow, 10_000);
  await assert.rejects(run(impatient, HOLD, 10_000), { code: 'RUNNER_UNAVAILABLE', status: 503 });
  await first;

  const patient = createRunner({ withoutFilter: true, lanes: { live: { slots: 1, queueWaitMs: 30_000, nice: 0 } } });
  // Juntos superan el plazo de cada uno.
  await Promise.all([run(patient, slow, 1_300), run(patient, slow, 1_300), run(patient, slow, 1_300)]);
});

test('si no se puede crear el hijo, el fallo es del ejecutor y no del script', async () => {
  for (const execPath of ['/no/existe', '/bin/false']) {
    await assert.rejects(
      createRunner({ withoutFilter: true, execPath }).run(rawJob(job(HOLD))),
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

test('si falta memoria, el kernel mata antes a un backtest que al ejecutor; los bots no cambian', async (t) => {
  const child = path.join(tempDir(t), 'child.sh');
  fs.writeFileSync(child, '#!/bin/sh\necho ready\nread -r _\ncat /proc/self/oom_score_adj\n', { mode: 0o700 });
  const { run } = createRunner({ withoutFilter: true, execPath: child });
  const scoreOf = async (lane) => Number(await run(rawJob(job(HOLD, { lane }))));
  assert.equal(await scoreOf('batch'), 1000);
  assert.equal(await scoreOf('interactive'), 1000);
  assert.equal(await scoreOf('live'), Number(fs.readFileSync('/proc/self/oom_score_adj', 'utf8')));
});

test('el ejecutor no arranca con límites de backtests no válidos', () => {
  const start = (env) => spawnSync(process.execPath, [RUNNER_ENTRY], {
    encoding: 'utf8',
    env: { STRATEGY_RUNNER_LANES: 'interactive,batch', STRATEGY_RUNNER_SOCKET: '/no/existe/r.sock', STRATEGY_RUNNER_WITHOUT_FILTER: 'solo-pruebas-locales', ...env },
  });
  for (const [name, values] of Object.entries({
    STRATEGY_RUNNER_BATCH_SLOTS: ['0', '3', '1.5', 'dos', '-1'],
    // 0 quitaría el límite al contenedor.
    STRATEGY_RUNNER_MEMORY: ['0', '0m', '256m', '768', 'mucha'],
    STRATEGY_RUNNER_CPUS: ['0', '-1', 'una'],
  })) {
    for (const value of values) {
      const { status, stderr } = start({ [name]: value });
      assert.equal(status, 1);
      assert.match(stderr, new RegExp(`no pudo arrancar: ${name} `), `${name}=${value}`);
    }
  }
  // Con valores válidos, lo que falla es ya el directorio del socket.
  const valid = { STRATEGY_RUNNER_BATCH_SLOTS: '2', STRATEGY_RUNNER_MEMORY: '1g', STRATEGY_RUNNER_CPUS: '0.5' };
  assert.match(start(valid).stderr, /ENOENT/);
  assert.throws(() => createRunnerClient({ mode: 'embedded', batchSlots: '3' }), /STRATEGY_RUNNER_BATCH_SLOTS/);
});

test('los cuerpos pendientes comparten un límite global y otro por carril', async () => {
  const MB = 1024 * 1024;
  const { run } = createRunner({ withoutFilter: true });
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
  const { runBacktest } = require('./helpers/strategy-engine');
  const direct = JSON.parse(JSON.stringify(await runBacktest({ type: 'backtest', timeout: 8_000, ...input })));
  assert.deepEqual(await strategyEngine.simulateBacktest(input), direct);
  assert.deepEqual(await strategyEngine.simulateBacktest({ ...input, lane: 'interactive' }), direct);
  await assert.rejects(strategyEngine.simulateBacktest({ ...input, lane: 'otro' }), { code: 'VALIDATION_ERROR' });
});

test('analizar un código: ni en el ejecutor de los bots ni con resultados a medias', async (t) => {
  const runner = await startRunnerProcess(t);
  const analyze = (overrides) => ({ type: 'analyze', lane: 'interactive', timeoutMs: 10_000, payload: { source: evaluate("ctx.indicators.custom('x'); process.exit(1);") }, ...overrides });
  assert.deepEqual(await runner.runJob(analyze()), { slugs: ['x'] });
  assert.deepEqual(await runner.runJob(analyze({ payload: { source: '((' } })), { slugs: null });
  await assert.rejects(runner.runJob(analyze({ lane: 'live' })), (error) => error.code === 'VALIDATION_ERROR');

  const engineWith = (execute) => {
    const client = require('../src/strategy-runner/client');
    const enginePath = require.resolve('../src/services/strategy-engine.service');
    const [cached, original] = [require.cache[enginePath], client.runJob];
    delete require.cache[enginePath];
    client.runJob = execute;
    try { return require(enginePath); } finally { client.runJob = original; require.cache[enginePath] = cached; }
  };
  const jobs = [];
  await engineWith(async (request) => { jobs.push(request); return { slugs: [] }; }).analyzeIndicatorUsage(HOLD);
  assert.deepEqual([jobs[0].type, jobs[0].lane], ['analyze', 'interactive']);
  for (const [error, status] of [
    [new RunnerUnavailableError(), 503],
    [new RunnerUnavailableError('', null, 'killed'), 400],
    [new ValidationError('La ejecución del script excedió el timeout permitido'), 400],
  ]) {
    await assert.rejects(engineWith(async () => { throw error; }).analyzeIndicatorUsage(HOLD), (caught) => {
      assert.equal(caught.status, status);
      if (status === 400) assert.match(caught.message, /No se pudo analizar el código.*Vuelve a intentarlo o simplifícalo/);
      return true;
    });
  }
});

test('un ejecutor anterior que no conoce el trabajo cuenta como no disponible, no como error del código', async (t) => {
  const dir = tempDir(t);
  const socketPath = path.join(dir, 'runner.sock');
  fs.writeFileSync(path.join(dir, 'token'), 'x');
  const old = http.createServer((req, res) => {
    req.resume().on('end', () => {
      res.writeHead(422, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Tipo de trabajo no soportado: analyze' } }));
    });
  });
  await new Promise((resolve) => old.listen(socketPath, resolve));
  t.after(() => old.close());
  const { runJob } = createRunnerClient({ mode: 'socket', socketPath, liveSocketPath: socketPath });
  await assert.rejects(
    runJob({ type: 'analyze', lane: 'interactive', timeoutMs: 1_000, payload: { source: HOLD } }),
    (error) => error.status === 503 && error.reason === 'unreachable',
  );
});

test('la imagen del ejecutor lleva todo lo que sus hijos pueden leer', () => {
  const dockerfile = fs.readFileSync(path.join(SERVER_DIR, 'Dockerfile'), 'utf8');
  const stage = dockerfile.split(/^FROM /m).find((text) => /AS runner$/m.test(text.split('\n')[0]));
  const runJobSource = fs.readFileSync(path.join(SERVER_DIR, 'src/strategy-runner/run-job.js'), 'utf8');
  const local = [...runJobSource.matchAll(/allow-fs-read=\$\{require\.resolve\('\.\.\/([^']+)'\)/g)].map(([, file]) => `src/${file}.js`);
  assert.ok(local.includes('src/services/lab/indicator-usage.js'));
  for (const file of local) assert.ok(stage.includes(file), file);
  // Lo que cargan el motor y el ejecutor: sin ello, la imagen no arranca.
  for (const file of ['src/services/strategy-engine.core.js', 'src/strategy-runner/run-job.js', 'src/strategy-runner/child.js']) {
    const code = fs.readFileSync(path.join(SERVER_DIR, file), 'utf8');
    for (const [, target] of code.matchAll(/require\('(\.[^']+)'\)/g)) {
      const needed = `${path.join(path.dirname(file), target)}.js`;
      const isCopied = stage.includes(needed) || stage.includes(`COPY ${path.dirname(needed)} `);
      assert.ok(isCopied, `${file} necesita ${needed}`);
    }
  }
  assert.match(stage, /node_modules\/acorn node_modules\/acorn/);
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

// ── Filtro seccomp de la estrategia ──────────────────────────────────────────

test('sin filtro solo se corre pidiéndolo, y nunca con usuarios propios', () => {
  assert.throws(() => createRunner(), /filtro seccomp/);
  assert.throws(() => createRunner({ withoutFilter: true, childUid: 20_000 }), /filtro seccomp/);
  assert.throws(() => createRunner({ withoutFilter: true, filterPath: '/f' }), /filtro seccomp/);
  const start = (env) => spawnSync(process.execPath, [RUNNER_ENTRY], {
    encoding: 'utf8', timeout: 5_000, env: { STRATEGY_RUNNER_SOCKET: '/no/existe/r.sock', ...env },
  });
  for (const env of [{}, { STRATEGY_RUNNER_WITHOUT_FILTER: '1' }, { STRATEGY_RUNNER_WITHOUT_FILTER: 'true' }]) {
    const { status, stderr } = start(env);
    assert.equal(status, 1);
    assert.match(stderr, /STRATEGY_RUNNER_(FILTER|WITHOUT_FILTER)/, JSON.stringify(env));
  }
  // Con usuarios propios (lo fija la imagen) el interruptor no vale. Sin root falla antes, por el usuario.
  const { status, stderr } = start({ STRATEGY_RUNNER_WITHOUT_FILTER: 'solo-pruebas-locales', STRATEGY_RUNNER_CHILD_UID: '20000' });
  assert.equal(status, 1);
  assert.match(stderr, /STRATEGY_RUNNER_(CHILD_UID|WITHOUT_FILTER)/);
});

test('si el filtro no se puede instalar no corre ningún trabajo, y /health dice por qué', async (t) => {
  const runner = await startRunnerProcess(t, { env: { STRATEGY_RUNNER_FILTER: '/no/existe.seccomp' } });
  await assert.rejects(runner.runJob(job(HOLD)), { code: 'RUNNER_UNAVAILABLE' });
  const health = await new Promise((resolve, reject) => {
    http.get({ socketPath: runner.socketPath, path: '/health' }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(body) }));
    }).on('error', reject);
  });
  assert.equal(health.status, 503);
  assert.match(health.body.error, /No puede aislar los scripts: .+/);
});

test('la imagen del ejecutor fija la versión de setpriv y no se construye si el filtro no aísla', () => {
  const dockerfile = fs.readFileSync(path.join(SERVER_DIR, 'Dockerfile'), 'utf8');
  const stage = dockerfile.split(/^FROM /m).find((text) => /AS runner$/m.test(text.split('\n')[0]));
  const install = stage.match(/^RUN apk add(?:[^\n]*\\\n)*[^\n]*/m)[0];
  assert.match(stage, /^ARG SETPRIV_VERSION=\d+\.\d+(\.\d+)?-r\d+$/m);
  assert.match(install, /"setpriv=\$\{SETPRIV_VERSION\}"/);
  // En el mismo RUN y encadenado con &&: si falla, no hay imagen.
  assert.match(install, /&& \/bin\/setpriv --help \| grep -q -- --seccomp-filter/);
  assert.match(install, /&& \/bin\/setpriv --no-new-privs --seccomp-filter \/app\/strategy\.seccomp node src\/strategy-runner\/strategy-probe\.js/);
  assert.ok(!/;/.test(install), 'sin «;», que seguiría tras un fallo');
});

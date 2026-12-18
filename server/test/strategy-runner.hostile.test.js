/**
 * Salidas y peticiones hostiles contra el recorrido completo: script → ejecutor
 * → socket → cliente. Un script controla todo lo que hace su proceso. Desde él ya no
 * alcanza la salida del motor: esas pruebas usan uno falso (fakeEngine).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { once } = require('node:events');

const { createRunnerClient } = require('../src/strategy-runner/client');
const {
  HOLD, PROCESS, RUNNER_ENTRY, SERVER_DIR, embeddedWith, fakeEngine, forgedJob, job, jobProcesses, processOf, startRunnerProcess, writeFilter,
} = require('./helpers/strategy-runner');

const embedded = createRunnerClient({ mode: 'embedded' });
const OK_VALIDATE = { diagnostics: { candles: 0, positionSide: null } };

/** Expresión JS que genera un backtest válido salvo por el trozo indicado. */
const backtestWith = (field, expression) => {
  const result = {
    metrics: {}, candles: [], trades: [], signals: [], positionSegments: [],
    equitySeries: [], drawdownSeries: [], overlays: [], assumptions: {}, [field]: '@@',
  };
  const [before, after] = JSON.stringify({ ok: true, result }).split('"@@"');
  return `${JSON.stringify(before)} + ${expression} + ${JSON.stringify(`${after}\n`)}`;
};

/** `count` listas de `length` elementos; `item` es una expresión que puede usar \`i\`. */
const lists = (count, length, item) => `'[' + Array.from({ length: ${count} }, () => '[' + Array.from({ length: ${length} }, (_, i) => ${item}).join() + ']').join() + ']'`;
const free = (value) => backtestWith('assumptions', `'{"a":' + ${value} + '}'`);
const meta = (value) => backtestWith('signals', `'[{"type":"hold","meta":{"a":' + ${value} + '}}]'`);

test('salida falsificada del motor: error del script por los dos caminos', async (t) => {
  const runner = await startRunnerProcess(t);
  const execPath = fakeEngine(t);
  const forging = { embedded: embeddedWith(execPath), socket: await startRunnerProcess(t, { execPath }) };
  const cases = {
    'no es JSON': ["'basura\\n'", /no se puede leer/],
    'sin forma de respuesta': ["'[1]\\n'", /no se puede leer/],
    'error sin mensaje': ["'{\"ok\":false,\"error\":{\"message\":7}}\\n'", /no se puede leer/],
    'demasiados valores': ["'{\"ok\":true,\"result\":[' + '[],'.repeat(3e6) + '0]}\\n'", /demasiado complejo/],
    'anidado sin fin': ["'['.repeat(5e5) + '\\n'", /demasiado complejo/],
    'sin salto de línea y sin fin': ["'x'.repeat(70 * 1024 * 1024)", /supera el máximo/],
    'UTF-8 inválido': ["req('node:buffer').Buffer.concat([req('node:buffer').Buffer.alloc(5e5, 0xff), req('node:buffer').Buffer.from('\\n')])", /no se puede leer/],
  };
  for (const [name, [output, message]] of Object.entries(cases)) {
    for (const [mode, client] of Object.entries(forging)) {
      await t.test(`${name} (${mode})`, () => assert.rejects(
        client.runJob(forgedJob(output, { timeoutMs: 30_000 })),
        { code: 'VALIDATION_ERROR', message },
      ));
    }
  }
  for (const [mode, client] of Object.entries({ embedded, socket: runner })) {
    await t.test(`señal y backtest con otra forma (${mode})`, async () => {
      await assert.rejects(client.runJob(job("return { type: 'hold', lista: Array(6_000).fill(1) };")), { code: 'VALIDATION_ERROR' });
      await assert.rejects(forging[mode].runJob(forgedJob(backtestWith('trades', "'\"todas\"'"))), { code: 'VALIDATION_ERROR' });
      await assert.rejects(
        client.runJob(job(`return signal.hold({ relleno: 'x'.repeat(2 * 1024 * 1024) });`)),
        { code: 'VALIDATION_ERROR', message: /supera el máximo/ },
      );
      const line = (id) => JSON.stringify({ ok: true, result: { signal: { type: 'hold', id }, ...OK_VALIDATE } });
      const result = await forging[mode].runJob(forgedJob(JSON.stringify(`${line(1)}\n${line(2)}\n`), { type: 'validate' }));
      assert.equal(result.signal.id, 1);
    });
  }
});

test('el servidor principal sobrevive a resultados hostiles con poca memoria', async (t) => {
  const { socketPath } = await startRunnerProcess(t, { execPath: fakeEngine(t) });
  const numbers = (field) => backtestWith(field, "'[' + '0,'.repeat(1.9e6) + '0]'");
  const cases = {
    trades: numbers('trades'),
    signals: numbers('signals'),
    equitySeries: numbers('equitySeries'),
    candles: numbers('candles'),
    'elementos válidos de más': backtestWith('trades', `'[' + '{"side":"long","pnl":1},'.repeat(3e5) + '{"side":"long","pnl":1}]'`),
    'métricas falsas': backtestWith('metrics', `'{' + Array.from({ length: 9e5 }, (_, i) => '"k' + i + '":"x"').join() + '}'`),
    'claves únicas': backtestWith('assumptions', `'{"a":[' + Array.from({ length: 6e5 }, (_, i) => '{"k' + i + '":0}').join() + ']}'`),
    'claves numéricas': backtestWith('assumptions', `'{"a":[' + '{"900":0},'.repeat(9e5) + '0]}'`),
    // Clases de JSON barato de escribir y caro de guardar, en campos libres.
    'claves numéricas escapadas': free(lists(24, 39_000, `'{"\\\\u00390":0}'`)),
    'claves numéricas sueltas': free(lists(24, 39_000, `'{"32":0}'`)),
    'claves numéricas en la meta': meta(lists(4, 39_000, `'{"\\\\u0033\\\\u0032":0}'`)),
    'claves repetidas': free(lists(20, 39_000, `'{"a":0,"a":0,"a":0}'`)),
    'claves en otro orden': free(lists(6, 39_000, `'{' + [...'abcdefgh'].sort(() => Math.random() - 0.5).map((k) => '"' + k + '":0').join() + '}'`)),
    'objetos con muchas claves largas': free(lists(1, 400, `'{' + Array.from({ length: 200 }, (_, k) => '"' + 'k'.repeat(200) + i + '_' + k + '":0').join() + '}'`)),
    'anidado hasta el límite': free(lists(24, 900, `'['.repeat(90) + ']'.repeat(90)`)),
    'objetos vacíos': free(lists(24, 39_000, `'{}'`)),
    'listas vacías': free(lists(24, 39_000, `'[]'`)),
    'cadenas largas': free(`'["' + 'x'.repeat(30e6) + '"]'`),
    'cadenas de dos bytes': free(`'["\\u4e00' + 'x'.repeat(30e6) + '"]'`),
    'números enormes': free(lists(1, 1000, `'9'.repeat(30000)`)),
    'campos que no existen': backtestWith('trades', `'[' + '{"side":"long","pnl":1,"x":{}},'.repeat(39_000) + '{"side":"long","pnl":1,"x":{}}]'`),
    'el máximo que llega a interpretarse': backtestWith('overlays', `'[' + ('[' + '{},'.repeat(4e4 - 1) + '{}],').repeat(24) + '0]'`),
    'series anidadas': backtestWith('overlays', `'[' + '{"series":[0]},'.repeat(4e5) + '0]'`),
  };
  const script = `
    const { createBlockMonitor } = require('./test/helpers/loop-block');
    const { createRunnerClient } = require('./src/strategy-runner/client');
    const client = createRunnerClient({ mode: 'socket', socketPath: process.env.SOCKET, liveSocketPath: process.env.SOCKET });
    (async () => {
      const out = {};
      for (const [name, request] of Object.entries(JSON.parse(require('node:fs').readFileSync(0, 'utf8')))) {
        const loop = createBlockMonitor().start();
        const code = await client.runJob(request).then(() => 'ACEPTADO', (error) => error.code);
        await new Promise((resolve) => setTimeout(resolve, 20));
        const { blockMs, wallMs, measuredBy } = loop.stop();
        out[name] = { code, blockMs, wallMs, measuredBy };
      }
      console.log(JSON.stringify(out));
    })();`;
  const requests = Object.fromEntries(Object.entries(cases)
    .map(([name, output]) => [name, forgedJob(output, { timeoutMs: 30_000 })]));
  const child = spawnSync(process.execPath, ['--max-old-space-size=160', '-e', script], {
    cwd: SERVER_DIR, encoding: 'utf8', input: JSON.stringify(requests), env: { SOCKET: socketPath },
  });
  assert.equal(child.status, 0, `${child.signal} ${child.stderr.slice(-600)}`);
  const results = JSON.parse(child.stdout);
  t.diagnostic(child.stdout.trim());
  assert.deepEqual(Object.keys(results), Object.keys(cases));
  for (const [name, { code, blockMs }] of Object.entries(results)) {
    assert.equal(code, 'VALIDATION_ERROR', name);
    // En CPU del hilo (loop-block.js): en reposo, el peor caso ronda los 300 ms. En
    // reloj, con la máquina cargada, pasaba del segundo sin bloquear más.
    assert.ok(blockMs < 1_000, `${name} bloqueó ${blockMs} ms`);
  }
});

test('un backtest de 20.000 velas con todos los indicadores cabe en los límites', async (t) => {
  const runner = await startRunnerProcess(t, { execPath: fakeEngine(t) });
  // Forma y tamaño medidos en una ejecución real: 27 MB y 1,7 M de valores.
  const result = await runner.runJob(forgedJob(`(() => {
    const rows = (make) => Array.from({ length: 20000 }, (_, i) => make(i, 1700000000000 + i * 900000));
    const points = rows((i, time) => ({ time, value: 64000.12345678 + i }));
    const values = Object.fromEntries(Array.from({ length: 12 }, (_, k) => ['campo' + k, 64392.73383691 + k]));
    return JSON.stringify({ ok: true, result: {
      metrics: { trades: 1, netPnl: -3.5, profitFactor: null },
      candles: rows((i, time) => ({ time, closeTime: time + 1, open: 64000.123, high: 64100.123, low: 63900.1, close: 64050.5, volume: 1234.5 })),
      trades: [{ side: 'long', pnl: 1.5 }],
      signals: rows((i, time) => ({ time, closeTime: time + 1, type: 'hold', meta: { type: 'hold', meta: { ...values, motivo: 'vela ' + i }, candleIndex: i }, action: 'hold', price: 64333.09 })),
      positionSegments: [], equitySeries: points, drawdownSeries: points,
      overlays: Array.from({ length: 13 }, (_, k) => ({ id: 'o' + k, kind: 'builtin', slug: 'ema', pane: 'price', params: { period: 20 }, series: [{ id: 's', label: 'ema', points }] })),
      assumptions: {},
    } }) + '\\n';
  })()`, { timeoutMs: 60_000 }));
  assert.equal(result.signals.length, 20_000);
  assert.equal(result.overlays[12].series[0].points.length, 20_000);
});

test('peticiones malformadas sin token no tumban al ejecutor', async (t) => {
  const { socketPath, child, runJob } = await startRunnerProcess(t);
  const send = async (raw) => {
    const socket = net.connect(socketPath);
    let data = '';
    socket.on('data', (chunk) => { data += chunk; });
    socket.on('error', () => {});
    socket.write(raw);
    // Sin once(): rechaza con cualquier 'error', y aquí un EPIPE es normal.
    await Promise.race([new Promise((resolve) => { socket.on('close', resolve); }), new Promise((resolve) => setTimeout(resolve, 1_000))]);
    socket.destroy();
    return data;
  };
  const host = 'Host: x\r\nConnection: close\r\n';
  for (const target of ['//', '//:bad', 'http://[', '/jobs?%', '*', '/%zz', '/jobs?type=%E0%A4%A']) {
    for (const method of ['GET', 'POST', 'OPTIONS']) {
      assert.match(await send(`${method} ${target} HTTP/1.1\r\n${host}\r\n`), /^HTTP\/1\.1 4\d\d/, `${method} ${target}`);
    }
  }
  for (const raw of [
    'basura\r\n\r\n', `GET / HTTP/9.9\r\n${host}\r\n`, `CONNECT a:1 HTTP/1.1\r\n${host}\r\n`,
    `GET /health HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`,
    `POST /jobs HTTP/1.1\r\n${host}Content-Length: -1\r\n\r\n`, `GET / HTTP/1.1\r\nX: ${'a'.repeat(40_000)}\r\n\r\n`,
    `POST /jobs HTTP/1.1\r\n${host}Transfer-Encoding: chunked\r\n\r\nzz\r\n`,
  ]) await send(raw);
  assert.equal(child.exitCode, null);
  assert.equal((await runJob(job(HOLD))).signal.type, 'hold');
});

test('peticiones malformadas con token reciben un rechazo', async (t) => {
  const { socketPath, dir, child, request } = await startRunnerProcess(t);
  const headers = { authorization: `Bearer ${fs.readFileSync(path.join(dir, 'token'), 'utf8')}` };
  const post = (target, body = '{}', extra = {}) => request(socketPath, { method: 'POST', path: target, headers: { ...headers, ...extra } }, body);
  assert.equal(await post('/jobs?type=otro&lane=live&timeoutMs=1000'), 422);
  assert.equal(await post('/jobs?type=validate&lane=live&timeoutMs=1e99'), 422);
  assert.equal(await post('/jobs'), 422);
  assert.equal(await post('/jobs?type=validate&lane=live&timeoutMs=1000', '{}', { 'transfer-encoding': 'chunked' }), 400);
  assert.equal(child.exitCode, null);
});

test('un hijo muerto por SIGKILL ajeno es un fallo del ejecutor; pasarse de su memoria, del script', async (t) => {
  const runner = await startRunnerProcess(t);
  // Sin filtro, la estrategia podría habérselo mandado a sí misma: cuenta como suyo, o se
  // repetiría gratis como si fallara el ejecutor. Con filtro, ver la prueba del contenedor.
  const expected = { 'strategy-child.js': { code: 'VALIDATION_ERROR' }, 'child.js': { code: 'RUNNER_UNAVAILABLE', reason: 'killed' } };
  for (const victim of ['strategy-child.js', 'child.js']) {
    const pending = assert.rejects(
      runner.runJob(job('while (true) {}', { timeoutMs: 60_000 })),
      expected[victim],
    );
    // Arrancar gasta mucho menos de 2 s de CPU: con eso ya corre el script, por
    // cargada que esté la máquina. Antes, su muerte sería un fallo de arranque.
    let cpuMs = 0;
    while (cpuMs < 2_000) {
      await new Promise((resolve) => setTimeout(resolve, 300));
      const strategy = processOf(jobProcesses(runner.child.pid), 'strategy-child.js');
      const [user, system] = strategy ? fs.readFileSync(`/proc/${strategy}/stat`, 'latin1').split(') ')[1].split(' ').slice(11, 13) : [0, 0];
      cpuMs = (Number(user) + Number(system)) * 10;
    }
    process.kill(processOf(jobProcesses(runner.child.pid), victim), 'SIGKILL');
    await pending;
    assert.deepEqual(jobProcesses(runner.child.pid), []);
  }

  await assert.rejects(
    runner.runJob(job('const k = []; while (true) k.push(new Array(1000).fill(1.5));', { timeoutMs: 30_000 })),
    { code: 'VALIDATION_ERROR', message: /memoria/ },
  );
});

test('sin descriptores libres, el ejecutor rechaza el trabajo y sigue vivo', () => {
  const script = `
    const fs = require('node:fs');
    const { createRunner } = require('./src/strategy-runner/run-job');
    const { run } = createRunner({ withoutFilter: true });
    const body = Buffer.from(JSON.stringify(${JSON.stringify(job(HOLD).payload)}));
    const request = { type: 'validate', lane: 'live', timeoutMs: 9000, bytes: body.length, readBody: async () => body };
    (async () => {
      const codes = [];
      for (const spare of [0, 1, 2, 3, 4, 5]) {
        const held = [];
        try { for (;;) held.push(fs.openSync('/dev/null')); } catch {}
        for (let i = 0; i < spare; i += 1) fs.closeSync(held.pop());
        codes.push(await run(request).then(() => 'ok', (error) => error.code));
        held.forEach((fd) => fs.closeSync(fd));
      }
      codes.push(await run(request).then(() => 'ok', (error) => error.code));
      console.log(codes.join());
    })();`;
  const child = spawnSync('sh', ['-c', 'ulimit -n 60; exec "$0" -e "$1"', process.execPath, script], { cwd: SERVER_DIR, encoding: 'utf8', timeout: 60_000 });
  assert.equal(child.status, 0, child.stderr.slice(-600));
  const codes = child.stdout.trim().split(',');
  assert.equal(codes[0], 'RUNNER_UNAVAILABLE');
  assert.equal(codes.pop(), 'ok');
  assert.ok(codes.every((code) => ['ok', 'RUNNER_UNAVAILABLE'].includes(code)), codes.join());
});

test('un script no puede ampliar sus hilos para acaparar la CPU del contenedor', async () => {
  const { signal } = await embedded.runJob(job(`${PROCESS}
    P.env.UV_THREADPOOL_SIZE = '64';
    const { pbkdf2 } = req('node:crypto');
    const cpu = P.cpuUsage(); const started = Date.now();
    await Promise.all(Array.from({ length: 16 }, () => new Promise((resolve) => pbkdf2('a', 'b', 1e5, 64, 'sha512', resolve))));
    const { user } = P.cpuUsage(cpu);
    return signal.hold({ cores: user / 1000 / (Date.now() - started) });`));
  assert.ok(signal.cores < 1.6, `usó ${signal.cores} núcleos`);
});

test('una inundación de conexiones sin token no agota el ejecutor ni deja fuera al servidor', async (t) => {
  const runner = await startRunnerProcess(t);
  const flood = `${PROCESS}
    const net = req('node:net');
    const { setTimeout: later } = req('node:timers');
    const header = 'GET /health HTTP/1.1\\r\\nX: ' + 'a'.repeat(15000);
    let open = 0;
    const end = Date.now() + 4000;
    while (Date.now() < end) {
      await new Promise((resolve) => {
        const socket = net.connect(${JSON.stringify(runner.socketPath)});
        socket.on('connect', () => { open += 1; socket.write(header); resolve(); });
        socket.on('error', () => later(resolve, 5));
      });
    }
    return signal.hold({ open });`;
  const lanes = ['live', 'live', 'interactive', 'batch', 'batch'];
  const floods = lanes.map((lane) => runner.runJob(job(flood, { lane, timeoutMs: 20_000 })));
  await new Promise((resolve) => setTimeout(resolve, 1_500));

  const descriptors = fs.readdirSync(`/proc/${runner.child.pid}/fd`).length;
  assert.ok(descriptors < 400, `el ejecutor tiene ${descriptors} descriptores abiertos`);
  for (let i = 0; i < 10; i += 1) assert.equal(await runner.request(runner.socketPath, { path: '/health' }), 200);
  // Todos los huecos están ocupados: estos trabajos entran y esperan su turno.
  const queued = lanes.map((lane) => runner.runJob(job(HOLD, { lane })));
  for (const { signal } of await Promise.all(queued)) assert.equal(signal.type, 'hold');
  t.diagnostic(`conexiones por hijo: ${(await Promise.all(floods)).map(({ signal }) => signal.open)}`);
  assert.equal(runner.child.exitCode, null);
});

test('un script no puede subir su límite de descriptores', async () => {
  const { signal } = await embedded.runJob(job(`${PROCESS}
    const net = req('node:net');
    let open = 0; let code = null;
    const held = [];
    while (!code && open < 500) {
      const server = net.createServer(); held.push(server);
      code = await new Promise((resolve) => {
        server.on('error', (error) => resolve(error.code));
        server.listen(0, '127.0.0.1', () => { open += 1; resolve(null); });
      });
    }
    return signal.hold({ open, code, env: Object.keys(P.env).length });`));
  assert.equal(signal.code, 'EMFILE');
  assert.ok(signal.open < 32, String(signal.open));
  assert.equal(signal.env, 0);
});

test('una petición a medias se corta pronto', async (t) => {
  const { socketPath } = await startRunnerProcess(t);
  const socket = net.connect(socketPath);
  socket.on('error', () => {});
  socket.write('POST /jobs HTTP/1.1\r\nHost: x\r\n');
  const started = Date.now();
  socket.resume();
  await once(socket, 'close');
  assert.ok(Date.now() - started < 10_000);
});

test('el rechazo por complejidad dice qué límite se superó', async (t) => {
  const client = embeddedWith(fakeEngine(t));
  const message = (output) => client.runJob(forgedJob(output, { timeoutMs: 30_000 }))
    .then(() => 'ACEPTADO', (error) => error.message);
  assert.match(await message("'['.repeat(500) + '\\n'"), /niveles anidados/);
  assert.match(await message(backtestWith('trades', "'[' + '0,'.repeat(5e4) + '0]'")), /40\.?001 elementos/);
  assert.match(await message(free(lists(60, 39_000, "'{}'"))), /memoria/);
  assert.match(await message(free(lists(1, 20_000, "'{\"k' + i + '\":0}'"))), /claves distintas/);
  assert.match(await message(free(lists(4, 39_000, "'\"t' + Math.random() + '\"'"))), /textos distintos/);
});

test('con la cola de conexiones llena, el cliente insiste en vez de dar por caído al ejecutor', async (t) => {
  const runner = await startRunnerProcess(t);
  runner.child.kill('SIGSTOP');
  const held = [];
  for (let code = null; code !== 'EAGAIN';) {
    assert.ok(held.length < 5_000, 'la cola no se llena');
    const socket = net.connect(runner.socketPath);
    held.push(socket);
    code = await new Promise((resolve) => {
      socket.on('connect', () => resolve(null));
      socket.on('error', (error) => resolve(error.code));
    });
  }
  const started = Date.now();
  const pending = runner.runJob(job(HOLD)).then(({ signal }) => signal.type, (error) => error.code);
  setTimeout(() => {
    held.forEach((socket) => socket.destroy());
    runner.child.kill('SIGCONT');
  }, 1_000);
  assert.equal(await pending, 'hold');
  assert.ok(Date.now() - started >= 1_000);
});

test('un socket sin nadie detrás falla pronto', async (t) => {
  const runner = await startRunnerProcess(t);
  runner.child.kill('SIGKILL');
  await once(runner.child, 'exit');
  const started = Date.now();
  await assert.rejects(runner.runJob(job(HOLD)), { code: 'RUNNER_UNAVAILABLE', reason: 'unreachable', details: { cause: 'ECONNREFUSED' } });
  assert.ok(Date.now() - started < 5_000);
});

test('el ejecutor no arranca si se le piden usuarios propios y no puede darlos', { skip: process.getuid() === 0 }, () => {
  const child = spawnSync(process.execPath, [RUNNER_ENTRY], {
    encoding: 'utf8', timeout: 5_000, env: { STRATEGY_RUNNER_SOCKET: '/nada/runner.sock', STRATEGY_RUNNER_CHILD_UID: '20000' },
  });
  assert.equal(child.status, 1);
  assert.match(child.stderr, /STRATEGY_RUNNER_CHILD_UID/);
});

// Solo con root: en el contenedor del ejecutor, o en las pruebas sobre Node 22.
test('cada hueco usa un usuario sin privilegios que no alcanza el socket, el token ni a los demás', { skip: process.getuid() !== 0 }, async (t) => {
  const runner = await startRunnerProcess(t, { env: { STRATEGY_RUNNER_CHILD_UID: '20000', STRATEGY_RUNNER_BATCH_SLOTS: '2', STRATEGY_RUNNER_FILTER: writeFilter(t) } });
  const probe = `${PROCESS}
    const net = req('node:net');
    const { setTimeout: later } = req('node:timers');
    const connect = await new Promise((resolve) => {
      net.connect(${JSON.stringify(runner.socketPath)}).on('connect', () => resolve('CONECTA')).on('error', (error) => resolve(error.code));
    });
    await new Promise((resolve) => later(resolve, 800));
    return signal.hold({ connect, uid: P.getuid(), gid: P.getgid(), groups: P.getgroups().join(), nice: req('node:os').getPriority() });`;
  const lanes = ['live', 'live', 'interactive', 'batch', 'batch'];
  for (let round = 0; round < 2; round += 1) {
    const signals = (await Promise.all(lanes.map((lane) => runner.runJob(job(probe, { lane }))))).map(({ signal }) => signal);
    t.diagnostic(JSON.stringify(signals));
    assert.deepEqual(signals.map(({ connect }) => connect), Array(5).fill('EPERM'));
    assert.deepEqual(signals.map(({ uid }) => uid).sort(), [20000, 20001, 20002, 20003, 20004]);
    for (const { uid, gid, groups } of signals) { assert.equal(gid, uid); assert.ok(['', String(gid)].includes(groups), groups); }
    assert.deepEqual(signals.map(({ nice }) => nice), [0, 0, 0, 10, 10]);
  }
  // El motor lleva otro usuario: su estrategia no puede tocarlo ni mandarle señales.
  const spinning = assert.rejects(
    runner.runJob(job('while (true) {}', { timeoutMs: 1_500 })),
    { code: 'VALIDATION_ERROR', message: /timeout/ },
  );
  await new Promise((resolve) => setTimeout(resolve, 800));
  const pids = jobProcesses(runner.child.pid);
  const uidOf = (name) => Number(fs.readFileSync(`/proc/${processOf(pids, name)}/status`, 'utf8').match(/^Uid:\s+(\d+)/m)[1]);
  assert.equal(uidOf('child.js'), uidOf('strategy-child.js') + 1_000);
  await spinning;
  assert.deepEqual(jobProcesses(runner.child.pid), []);
  assert.equal(spawnSync('pgrep', ['-P', String(runner.child.pid)], { encoding: 'utf8' }).stdout.trim(), '');
});

// Solo con root y el setpriv de util-linux: en el contenedor del ejecutor. Para leer los
// descriptores de otro usuario, ese contenedor de pruebas lleva además SYS_PTRACE y
// DAC_READ_SEARCH; el ejecutor de verdad no los tiene.
const canFilter = process.getuid() === 0 && spawnSync('/bin/setpriv', ['--help'], { encoding: 'utf8' }).stdout?.includes('--seccomp-filter');

test('dos trabajos no pueden pasarse datos: ni red, ni loopback, ni sockets abstractos, ni señales', { skip: !canFilter && 'solo en el contenedor' }, async (t) => {
  const runner = await startRunnerProcess(t, { env: { STRATEGY_RUNNER_CHILD_UID: '20000', STRATEGY_RUNNER_FILTER: writeFilter(t) } });
  // Control: aquí hay quien escucha. Sin el filtro, el script conectaría.
  const tcp = net.createServer((socket) => socket.end('futuro')).listen(0, '127.0.0.1');
  const abstract = net.createServer((socket) => socket.end('futuro')).listen('\0lab-futuro');
  await Promise.all([once(tcp, 'listening'), once(abstract, 'listening')]);
  t.after(() => { tcp.close(); abstract.close(); });
  const attack = `${PROCESS}
    const net = req('node:net'); const dgram = req('node:dgram');
    const fail = (emitter, ...ok) => new Promise((resolve) => { emitter.once('error', (e) => resolve(e.code)); ok.forEach((name) => emitter.once(name, () => resolve('ABIERTO'))); });
    const result = {
      tcp: await fail(net.connect({ host: '127.0.0.1', port: ${tcp.address().port} }), 'connect'),
      abstract: await fail(net.connect({ path: '\\0lab-futuro' }), 'connect'),
      listen: await fail(net.createServer().listen(${tcp.address().port + 1}, '127.0.0.1'), 'listening'),
      abstractListen: await fail(net.createServer().listen('\\0lab-otro'), 'listening'),
    };
    const udp = dgram.createSocket('udp4'); const udpResult = fail(udp, 'listening'); udp.bind(0, '127.0.0.1'); result.udp = await udpResult;
    try { req('node:child_process').spawnSync('/bin/true'); result.spawn = 'ABIERTO'; } catch (e) { result.spawn = e.code; }
    // Lo que sí podrían ver dos usuarios del contenedor: terminales, colas y otros procesos.
    const fs = req('node:fs');
    const touch = { pts: () => fs.readdirSync('/dev/pts'), ptmx: () => fs.openSync('/dev/pts/ptmx', 'r+'), mqueue: () => fs.writeFileSync('/dev/mqueue/canal', 'x'), procs: () => fs.readdirSync('/proc'), tmp: () => fs.writeFileSync('/tmp/canal', 'x') };
    for (const [name, attempt] of Object.entries(touch)) { try { attempt(); result[name] = 'ABIERTO'; } catch (e) { result[name] = e.code; } }
    return signal.hold(result);`;
  // A la vez, en los dos carriles: en el original, uno servía las velas y el otro las leía.
  const results = await Promise.all(['interactive', 'batch', 'live'].map((lane) => runner.runJob(job(attack, { lane }))));
  for (const { signal: { type: _type, ...codes } } of results) {
    t.diagnostic(JSON.stringify(codes));
    assert.deepEqual(Object.values(codes).filter((code) => code !== 'EPERM' && code !== 'ERR_ACCESS_DENIED'), [], JSON.stringify(codes));
  }
});

test('la estrategia solo hereda su canal, y un SIGKILL suyo es de fuera', { skip: !canFilter && 'solo en el contenedor' }, async (t) => {
  const runner = await startRunnerProcess(t, { env: { STRATEGY_RUNNER_CHILD_UID: '20000', STRATEGY_RUNNER_FILTER: writeFilter(t) } });
  const spinning = runner.runJob(job('const end = Date.now() + 3000; while (Date.now() < end) {} return signal.hold();', { timeoutMs: 20_000 }));
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  const pid = processOf(jobProcesses(runner.child.pid), 'strategy-child.js');
  const descriptors = fs.readdirSync(`/proc/${pid}/fd`).map((fd) => [Number(fd), fs.readlinkSync(`/proc/${pid}/fd/${fd}`)]);
  t.diagnostic(JSON.stringify(descriptors));
  // 0: el canal con el motor; 1 y 2: /dev/null. El resto son de Node (epoll, eventfd, tuberías internas).
  assert.match(descriptors.find(([fd]) => fd === 0)[1], /^socket:/);
  assert.equal(descriptors.filter(([, target]) => target.startsWith('socket:')).length, 1);
  assert.deepEqual(descriptors.filter(([, target]) => target.startsWith('/') && target !== '/dev/null'), []);
  // Las tuberías son de Node consigo mismo: cada una aparece dos veces, sus dos extremos.
  const pipes = descriptors.filter(([, target]) => target.startsWith('pipe:')).map(([, target]) => target);
  for (const pipe of pipes) assert.equal(pipes.filter((other) => other === pipe).length, 2, pipe);
  assert.match(fs.readFileSync(`/proc/${pid}/status`, 'utf8'), /Seccomp:\s+2/);
  await spinning;

  // Con el filtro, la estrategia no puede mandarse señales: un SIGKILL es de fuera.
  const pending = assert.rejects(runner.runJob(job('for (;;) {}', { timeoutMs: 20_000 })), { code: 'RUNNER_UNAVAILABLE', reason: 'killed' });
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  process.kill(processOf(jobProcesses(runner.child.pid), 'strategy-child.js'), 'SIGKILL');
  await pending;
});

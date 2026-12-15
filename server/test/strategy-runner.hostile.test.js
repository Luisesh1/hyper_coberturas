/**
 * Salidas y peticiones hostiles contra el recorrido completo: script → ejecutor
 * → socket → cliente. Un script controla todo lo que hace su proceso.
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
  HOLD, PROCESS, SERVER_DIR, backtestJob, forge, job, startRunnerProcess,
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

test('salida falsificada del hijo: error del script por los dos caminos', async (t) => {
  const runner = await startRunnerProcess(t);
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
    for (const [mode, client] of Object.entries({ embedded, socket: runner })) {
      await t.test(`${name} (${mode})`, () => assert.rejects(
        client.runJob(backtestJob(forge(output), { timeoutMs: 30_000 })),
        { code: 'VALIDATION_ERROR', message },
      ));
    }
  }
  for (const [mode, client] of Object.entries({ embedded, socket: runner })) {
    await t.test(`señal y backtest con otra forma (${mode})`, async () => {
      await assert.rejects(client.runJob(job("return { type: 'transfer' };")), { code: 'VALIDATION_ERROR' });
      await assert.rejects(client.runJob(backtestJob(forge(backtestWith('trades', "'\"todas\"'")))), { code: 'VALIDATION_ERROR' });
      await assert.rejects(
        client.runJob(job(`return signal.hold({ relleno: 'x'.repeat(2 * 1024 * 1024) });`)),
        { code: 'VALIDATION_ERROR', message: /supera el máximo/ },
      );
      const line = (id) => JSON.stringify({ ok: true, result: { signal: { type: 'hold', id }, ...OK_VALIDATE } });
      const result = await client.runJob(job(forge(JSON.stringify(`${line(1)}\n${line(2)}\n`))));
      assert.equal(result.signal.id, 1);
    });
  }
});

test('el servidor principal sobrevive a resultados hostiles con poca memoria', async (t) => {
  const { socketPath } = await startRunnerProcess(t);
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
    'el máximo que llega a interpretarse': backtestWith('overlays', `'[' + ('[' + '{},'.repeat(4e4 - 1) + '{}],').repeat(24) + '0]'`),
    'series anidadas': backtestWith('overlays', `'[' + '{"series":[0]},'.repeat(4e5) + '0]'`),
  };
  const script = `
    const { monitorEventLoopDelay } = require('node:perf_hooks');
    const { createRunnerClient } = require('./src/strategy-runner/client');
    const client = createRunnerClient({ mode: 'socket', socketPath: process.env.SOCKET, liveSocketPath: process.env.SOCKET });
    (async () => {
      const out = {};
      for (const [name, request] of Object.entries(JSON.parse(require('node:fs').readFileSync(0, 'utf8')))) {
        const delay = monitorEventLoopDelay({ resolution: 5 });
        delay.enable();
        const code = await client.runJob(request).then(() => 'ACEPTADO', (error) => error.code);
        await new Promise((resolve) => setTimeout(resolve, 20));
        out[name] = { code, blockMs: Math.round(delay.max / 1e6) };
      }
      console.log(JSON.stringify(out));
    })();`;
  const requests = Object.fromEntries(Object.entries(cases)
    .map(([name, output]) => [name, backtestJob(forge(output), { timeoutMs: 30_000 })]));
  const child = spawnSync(process.execPath, ['--max-old-space-size=160', '-e', script], {
    cwd: SERVER_DIR, encoding: 'utf8', input: JSON.stringify(requests), env: { SOCKET: socketPath },
  });
  assert.equal(child.status, 0, `${child.signal} ${child.stderr.slice(-600)}`);
  const results = JSON.parse(child.stdout);
  t.diagnostic(child.stdout.trim());
  assert.deepEqual(Object.keys(results), Object.keys(cases));
  for (const [name, { code, blockMs }] of Object.entries(results)) {
    assert.equal(code, 'VALIDATION_ERROR', name);
    // Holgura para máquinas cargadas: en reposo, el peor caso ronda los 300 ms.
    assert.ok(blockMs < 1_000, `${name} bloqueó ${blockMs} ms`);
  }
});

test('un backtest de 20.000 velas con todos los indicadores cabe en los límites', async (t) => {
  const runner = await startRunnerProcess(t);
  // Forma y tamaño medidos en una ejecución real: 27 MB y 1,7 M de valores.
  const result = await runner.runJob(backtestJob(forge(`(() => {
    const rows = (make) => Array.from({ length: 20000 }, (_, i) => make(i, 1700000000000 + i * 900000));
    const points = rows((i, time) => ({ time, value: 64000.12345678 + i }));
    const values = Object.fromEntries(Array.from({ length: 12 }, (_, k) => ['campo' + k, 64392.73383691 + k]));
    return JSON.stringify({ ok: true, result: {
      metrics: { trades: 1, netPnl: -3.5, profitFactor: null },
      candles: rows((i, time) => ({ time, closeTime: time + 1, open: 64000.123, high: 64100.123, low: 63900.1, close: 64050.5, volume: 1234.5 })),
      trades: [{ side: 'long', pnl: 1.5 }],
      signals: rows((i, time) => ({ time, closeTime: time + 1, type: 'hold', meta: { type: 'hold', meta: { ...values, motivo: 'vela ' + i }, candleIndex: i }, action: 'hold', price: 64333.09 })),
      positionSegments: [], equitySeries: points, drawdownSeries: points,
      overlays: Array.from({ length: 13 }, (_, k) => ({ id: 'o' + k, series: [{ id: 's', points }] })),
      assumptions: {},
    } }) + '\\n';
  })()`), { timeoutMs: 60_000 }));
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
    await Promise.race([once(socket, 'close'), new Promise((resolve) => setTimeout(resolve, 1_000))]);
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
  const pending = assert.rejects(
    runner.runJob(job('const end = Date.now() + 8000; while (Date.now() < end) {}', { timeoutMs: 20_000 })),
    { code: 'RUNNER_UNAVAILABLE' },
  );
  let pid = '';
  while (!pid) {
    await new Promise((resolve) => setTimeout(resolve, 300));
    pid = spawnSync('pgrep', ['-P', String(runner.child.pid)], { encoding: 'utf8' }).stdout.trim();
  }
  process.kill(Number(pid), 'SIGKILL');
  await pending;

  await assert.rejects(
    runner.runJob(job('const k = []; while (true) k.push(new Array(1000).fill(1.5));', { timeoutMs: 30_000 })),
    { code: 'VALIDATION_ERROR', message: /memoria/ },
  );
});

test('sin descriptores libres, el ejecutor rechaza el trabajo y sigue vivo', () => {
  const script = `
    const fs = require('node:fs');
    const { createRunner } = require('./src/strategy-runner/run-job');
    const { run } = createRunner();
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

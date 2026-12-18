/** Entrega de resultados grandes por las rutas reales. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { spawnSync } = require('node:child_process');

const { sendStored, storeResult } = require('../src/services/backtest-delivery');
const { SERVER_DIR } = require('./helpers/strategy-runner');

// Corre en otro proceso, con el heap que Node da a un contenedor de 1 GB. Los
// clientes van en un tercero para no contar su memoria.
const SERVER = `
  const http = require('node:http');
  const { spawn } = require('node:child_process');
  const jwt = require('jsonwebtoken');
  const config = require('./src/config');
  require('./src/services/auth.service').validateSessionToken = async (token) => jwt.verify(token, config.jwt.secret);
  const backtesting = require('./src/services/backtesting.service');
  const { withBacktestBudget } = require('./src/services/backtest-budget');
  backtesting.simulateBacktest = (_userId, input, options) => withBacktestBudget(
    Array(input.candles ?? 20000).fill(0), { waitMs: 300, ...options },
    async () => ({ metrics: { trades: 1 }, omitido: undefined, relleno: 'ñ' + 'x'.repeat((input.mb ?? 64) * 1024 * 1024) }),
  );
  const app = require('./src/app');
  // Lo retenido, no el RSS: tras recoger la basura, que si no depende de la carga de la
  // máquina. heapUsed + external: los resultados guardados son Buffers, fuera del heap.
  let peak = 0;
  let rssPeak = 0;
  setInterval(() => {
    global.gc();
    const { heapUsed, external, rss } = process.memoryUsage();
    peak = Math.max(peak, heapUsed + external);
    rssPeak = Math.max(rssPeak, rss);
  }, 50).unref();
  const server = http.createServer(app).listen(0, '127.0.0.1', () => {
    const token = (userId) => jwt.sign({ userId, role: 'user' }, config.jwt.secret);
    const client = spawn(process.execPath, ['-e', process.env.CLIENT], { stdio: 'inherit', env: { PORT: server.address().port, A: token(1), B: token(2), C: token(3), D: token(4), E: token(5) } });
    client.on('exit', (code) => { console.log('PICO ' + Math.round(peak / 1048576) + ' RSS ' + Math.round(rssPeak / 1048576)); process.exit(code); });
  });`;

const CLIENT = `
  const http = require('node:http');
  const assert = require('node:assert/strict');
  const open = [];
  // read: 'all' lee y cuenta; 'none' se queda con la respuesta sin leerla.
  const call = (method, path, user, { body, read = 'all' } = {}) => new Promise((resolve, reject) => {
    const req = http.request({ port: process.env.PORT, path: '/api' + path, method, agent: false, headers: { Authorization: 'Bearer ' + process.env[user], 'Content-Type': 'application/json' } }, (res) => {
      if (read === 'none' && res.statusCode === 200) { open.push(req); res.on('error', () => {}); resolve({ status: 200, res }); return; }
      let size = 0; const head = [];
      res.on('data', (chunk) => { if (size < 4096) head.push(chunk.subarray(0, 4096)); size += chunk.length; });
      res.on('end', () => resolve({ status: res.statusCode, size, length: Number(res.headers['content-length']), text: Buffer.concat(head).toString() }));
      res.on('error', reject);
    });
    req.on('error', (error) => resolve({ status: error.code }));
    req.end(body ? JSON.stringify(body) : undefined);
  });
  const tally = (list) => list.reduce((out, { status }) => ({ ...out, [status]: (out[status] || 0) + 1 }), {});
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  (async () => { SCENARIO })().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });`;

function scenario(t, body) {
  const child = spawnSync(process.execPath, ['--max-old-space-size=524', '--expose-gc', '-e', SERVER], {
    cwd: SERVER_DIR, encoding: 'utf8', timeout: 120_000,
    env: { ...process.env, CLIENT: CLIENT.replace('SCENARIO', () => body) },
  });
  assert.equal(child.status, 0, `${child.signal}\n${child.stderr.slice(-1500)}`);
  const peak = Number(child.stdout.match(/PICO (\d+)/)[1]);
  t.diagnostic(`${child.stdout.split('\n').filter((line) => /^(PICO|INFO)/.test(line)).join(' ')} MB`);
  return peak;
}

test('el resultado serializado por trozos es idéntico a JSON.stringify', async () => {
  const series = Array.from({ length: 1_001 }, (_, i) => ({ time: i, value: i / 3, texto: 'ñ"\\n', nada: undefined }));
  for (const result of [{}, { vacio: {}, lista: [] }, {
    metrics: { trades: 1, profitFactor: null, netPnl: undefined }, series, 'clave "rara"': [undefined, null, series.slice(0, 3)],
    omitido: undefined, benchmarks: { a: { series: series.slice(0, 200), b: { c: { d: [1] } } }, b: null }, fin: false,
  }]) {
    const { chunks, bytes } = await storeResult(async () => result);
    const text = Buffer.concat(chunks);
    assert.equal(text.toString(), JSON.stringify(result));
    assert.equal(text.length, bytes);
  }
});

test('un cliente que deja de leer se corta a los dos minutos y devuelve la memoria', async (t) => {
  const { withBacktestBudget } = require('../src/services/backtest-budget');
  const big = Array(20_000).fill(0);
  const stored = await storeResult((onLease) => withBacktestBudget(big, { onLease }, async () => ({ a: 'x'.repeat(40 * 1024 * 1024) })));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const res = new EventEmitter();
  for (const name of ['status', 'type', 'set', 'cork', 'write', 'uncork', 'end']) res[name] = () => res;
  res.destroy = () => { res.destroyed = true; res.emit('close'); };
  sendStored(res, stored, { userId: 1 });
  stored.release();

  let admitted = false;
  const next = withBacktestBudget(big, { waitMs: 300_000 }, async () => { admitted = true; });
  t.mock.timers.tick(119_000);
  await new Promise(setImmediate);
  assert.equal(res.destroyed, undefined);
  assert.equal(admitted, false);
  t.mock.timers.tick(1_000);
  await next;
  assert.equal(res.destroyed, true);
});

test('clientes que no leen: hay tope por usuario y total, y al cortar se libera', (t) => {
  const peak = scenario(t, `
    const body = { mb: 8, candles: 10 };
    const stuck = async (user) => tally(await Promise.all(Array.from({ length: 12 }, () => call('POST', '/backtesting/simulate', user, { body, read: 'none' }))));
    const first = await stuck('A');
    assert.deepEqual(first, { 200: 4, 429: 8 });
    // Otro usuario no se queda fuera por culpa del primero.
    assert.equal((await call('POST', '/backtesting/simulate', 'B', { body })).status, 200);
    const rest = [await stuck('B'), await stuck('C'), await stuck('D'), await stuck('E')];
    console.log('INFO ' + JSON.stringify([first, ...rest]));
    assert.equal([first, ...rest].reduce((sum, x) => sum + (x[200] || 0), 0), 16);
    // Lo pequeño no espera a lo grande.
    assert.equal((await call('POST', '/backtesting/simulate', 'A', { body: { mb: 0, candles: 10 } })).status, 200);
    open.forEach((req) => req.destroy());
    await sleep(500);
    for (const user of ['A', 'B', 'C', 'D', 'E']) assert.equal((await call('POST', '/backtesting/simulate', user, { body })).status, 200, user);`);
  // Retenido tras el GC: el tope de 230 MB más el propio servidor (unos 40) y lo que
  // se esté escribiendo. Sin topes, las 60 respuestas paradas de 8 MB pasarían de 500.
  assert.ok(peak < 400, `el servidor retuvo ${peak} MB`);
});

test('/simulate y /strategies/:id/backtest reservan hasta que se cierra la respuesta', (t) => {
  scenario(t, `
    // Lo más que pesa un resultado que pasa los límites ronda los 115 MB.
    const body = { mb: 115 };
    for (const path of ['/backtesting/simulate', '/strategies/7/backtest']) {
      assert.equal((await call('POST', path, 'A', { body, read: 'none' })).status, 200, path);
      const second = await call('POST', '/backtesting/simulate', 'B', { body: { mb: 1 } });
      assert.equal(second.status, 429, path);
      assert.match(second.text, /demasiados backtests/);
      open.forEach((req) => req.destroy());
      await sleep(500);
      const third = await call('POST', '/backtesting/simulate', 'B', { body: { mb: 1 } });
      assert.equal(third.status, 200, path);
      assert.match(third.text, /^{"success":true,"data":{"metrics":{"trades":1},"relleno":"ñx/);
    }`);
});

/**
 * Los backtests en pantalla cargan sus velas con la memoria ya reservada y por los
 * turnos del cupo de Hyperliquid: el servidor es también el de las coberturas.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { execFile } = require('node:child_process');

const httpClient = require('../src/shared/platform/http/http-client');
const hlWeightBudget = require('../src/services/hl-weight-budget.service');
const authService = require('../src/services/auth.service');
const backtestingService = require('../src/services/backtesting.service');
const indicatorsRepository = require('../src/repositories/strategy-indicators.repository');
const marketData = require('../src/services/market-data.service');
const strategiesService = require('../src/services/strategies.service');
const strategyEngine = require('../src/services/strategy-engine.service');
const { withBacktestBudget } = require('../src/services/backtest-budget');

const { hyperliquid, yahoo } = marketData.PROVIDERS;
const MINUTE = 60_000;
const FROM = Date.UTC(2025, 0, 1);
const RESULT = { metrics: {}, candles: [], trades: [], signals: [], positionSegments: [], equitySeries: [], drawdownSeries: [], overlays: [], assumptions: {} };
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const until = async (check) => {
  for (const end = Date.now() + 5_000; !check();) {
    if (Date.now() > end) throw new Error('no ocurrió a tiempo');
    await sleep(5);
  }
};
const candlesOf = ({ startTime, endTime }) => Array.from({ length: Math.floor((endTime - startTime) / MINUTE) + 1 }, (_, i) => ({
  time: startTime + (i * MINUTE), closeTime: startTime + ((i + 1) * MINUTE) - 1, open: 1, high: 1, low: 1, close: 1, volume: 1, trades: 1,
}));
const request = (candles, extra) => ({ draftStrategy: {}, datasource: 'yahoo', from: FROM, to: FROM + ((candles - 1) * MINUTE), ...extra });

/** Estrategia y motor de mentira. `loads` son las cargas de velas de Yahoo: cada una acaba con `finish()`. */
function setup(t) {
  t.mock.method(indicatorsRepository, 'listByUser', async () => []);
  t.mock.method(strategiesService, 'resolveRuntimeStrategy', async () => ({
    strategy: { name: 'x', assetUniverse: ['BTC'], timeframe: '1m', defaultParams: {}, scriptSource: 'x' }, mode: 'draft',
  }));
  t.mock.method(strategyEngine, 'simulateBacktest', async () => RESULT);
  const loads = [];
  t.mock.method(yahoo, 'fetchCandles', (period) => new Promise((resolve, reject) => {
    loads.push({ symbol: period.symbol, finish: () => resolve(candlesOf(period)), fail: reject });
  }));
  return loads;
}
const simulate = (userId, input, options) => backtestingService.simulateBacktest(userId, input, { onScreen: true, ...options });
/** Toda la memoria está libre si cabe el backtest más grande. */
const assertAllFree = () => withBacktestBudget(Array(20_000).fill(0), { waitMs: 50 }, async () => {});

test('quien espera memoria no carga velas, y entra cuando otro acaba', async (t) => {
  const loads = setup(t);
  const jobs = [1, 2, 3].map((userId) => simulate(userId, request(20_000)));
  await until(() => loads.length);
  await sleep(50);
  assert.equal(loads.length, 1, 'no caben dos de 20.000 velas');
  for (let i = 0; i < 3; i += 1) {
    await until(() => loads.length > i);
    loads[i].finish();
  }
  await Promise.all(jobs);
  await assertAllFree();
});

test('un fallo al cargar devuelve la memoria, y lo que no se usó de la reserva queda libre al cargar', async (t) => {
  const loads = setup(t);
  const broken = assert.rejects(simulate(1, request(20_000)), /sin red/);
  await until(() => loads.length);
  loads[0].fail(new Error('sin red'));
  await broken;
  await assertAllFree();

  // La fuente tiene muchas menos velas que el periodo: solo se reserva por lo que hay.
  let finish;
  t.mock.method(strategyEngine, 'simulateBacktest', () => new Promise((resolve) => { finish = () => resolve(RESULT); }));
  t.mock.method(yahoo, 'fetchCandles', async ({ startTime }) => candlesOf({ startTime, endTime: startTime + (100 * MINUTE) }));
  const running = simulate(1, request(20_000));
  await until(() => finish);
  await withBacktestBudget(Array(15_000).fill(0), { waitMs: 50 }, async () => {});
  t.mock.method(strategyEngine, 'simulateBacktest', async () => RESULT);
  finish();
  await running;
});

test('al irse el cliente: si esperaba no llega a cargar; si cargaba, la memoria vuelve cuando acaba la carga', async (t) => {
  const loads = setup(t);
  const { mock } = strategyEngine.simulateBacktest;
  const [first, second] = [new AbortController(), new AbortController()];
  const loading = assert.rejects(simulate(1, request(20_000), { signal: first.signal }), { code: 'JOB_ABORTED' });
  await until(() => loads.length);
  const waiting = assert.rejects(simulate(2, request(20_000), { signal: second.signal }), { code: 'JOB_ABORTED' });
  await sleep(20);
  second.abort();
  await waiting;
  first.abort();
  await assert.rejects(assertAllFree(), { code: 'BACKTEST_BUSY' }, 'las velas aún están llegando');
  loads[0].finish();
  await loading;
  await assertAllFree();
  assert.deepEqual([loads.length, mock.callCount()], [1, 0]);
});

test('un usuario no se queda con todo: ni la memoria, ni la cola, ni el turno', async (t) => {
  const loads = setup(t);
  const greedy = Array.from({ length: 30 }, () => simulate(1, request(1_000, { asset: 'UNO' })).then(() => 'ok', ({ code }) => code));
  await until(() => loads.length);
  await sleep(30);
  const held = loads.length;
  assert.ok(held >= 2 && held <= 8, `${held} a la vez`);
  const other = simulate(2, request(1_000, { asset: 'DOS' }));
  await until(() => loads.some(({ symbol }) => symbol === 'DOS'));

  // Con todo ocupado por un tercero, pasa antes el que no tiene nada que el segundo del primero.
  let done = 0;
  for (const load of loads) load.finish();
  const drain = setInterval(() => { for (; done < loads.length; done += 1) loads[done].finish(); }, 5);
  const results = await Promise.all(greedy);
  await other;
  clearInterval(drain);
  assert.equal(results.filter((code) => code === 'ok').length, held + 5, 'los que estaban y cinco en espera');
  assert.ok(results.every((code) => ['ok', 'BACKTEST_BUSY'].includes(code)));
  await assertAllFree();
});

test('con la memoria llena, el turno se reparte entre usuarios', async () => {
  let finish;
  const full = withBacktestBudget(Array(20_000).fill(0), {}, () => new Promise((resolve) => { finish = resolve; }));
  const order = [];
  const ask = (userId, name) => withBacktestBudget(Array(15_000).fill(0), { userId, onScreen: true, waitMs: 5_000 }, async () => { order.push(name); });
  const jobs = [ask(1, '1a'), ask(1, '1b'), ask(1, '1c'), ask(2, '2a'), ask(3, '3a')];
  await sleep(10);
  finish();
  await Promise.all([full, ...jobs]);
  assert.deepEqual(order, ['1a', '2a', '3a', '1b', '1c']);
});

test('las velas de un backtest no quedan en la caché, que es el respaldo de los bots', async (t) => {
  const loads = setup(t);
  const recent = marketData.getCandles('RESPALDO', '1m', { datasource: 'yahoo', limit: 300 });
  loads[0].finish();
  const expected = await recent;
  const size = marketData._cacheSize();
  const job = simulate(1, request(500, { asset: 'RESPALDO' }));
  await until(() => loads.length === 2);
  loads[1].finish();
  await job;
  assert.equal(marketData.getCachedCandles('RESPALDO', '1m', { datasource: 'yahoo' }), expected);
  assert.equal(marketData._cacheSize(), size);
});

// ── Cupo de Hyperliquid ──────────────────────────────────────────────────────

function stubHyperliquid(t) {
  const original = { ...hyperliquid._limits };
  t.after(() => {
    Object.assign(hyperliquid._limits, original);
    hlWeightBudget.events.length = 0;
    hyperliquid._resetQueue();
  });
  Object.assign(hyperliquid._limits, { pollMs: 5 });
  hlWeightBudget.events.length = 0;
  hyperliquid._resetQueue();
  const sent = [];
  t.mock.method(httpClient, 'post', async (_url, { req }) => {
    sent.push(req);
    await sleep(5);
    return { data: candlesOf(req).slice(-5_000).map((c) => ({ t: c.time, T: c.closeTime, o: '1', h: '1', l: '1', c: '1', v: '1', n: 1 })) };
  });
  return sent;
}

test('un backtest normal sale al momento, con una sola petición y su peso entero apuntado', async (t) => {
  setup(t);
  const sent = stubHyperliquid(t);
  const started = Date.now();
  const result = await simulate(1, request(6_000, { datasource: 'hyperliquid' }));
  assert.ok(Date.now() - started < 1_000);
  assert.equal(sent.length, 1);
  assert.deepEqual([sent[0].startTime, sent[0].endTime], [FROM, FROM + (5_999 * MINUTE)], 'el mismo periodo que antes');
  assert.equal(hlWeightBudget.getSnapshot().used, 20 + Math.floor(5_000 / 60));
  assert.equal(result.config.datasource, 'hyperliquid');
});

test('una ráfaga no pasa de la mitad del cupo, y bots y coberturas no esperan detrás', async (t) => {
  setup(t);
  const sent = stubHyperliquid(t);
  const controller = new AbortController();
  const jobs = Array.from({ length: 12 }, (_, i) => simulate(i + 1, request(5_000, { datasource: 'hyperliquid' }), { signal: controller.signal }).then(() => 'ok', ({ code }) => code));
  await sleep(400);
  // Cada una pesa 103 y la mitad del cupo son 600.
  assert.deepEqual([sent.length, hlWeightBudget.getSnapshot().used], [5, 515]);
  const started = Date.now();
  await marketData.getCandles('BTC', '1m', { datasource: 'hyperliquid', limit: 300, force: true });
  assert.ok(Date.now() - started < 300, 'la petición de un bot sale ya');
  const before = sent.length;
  controller.abort();
  const results = await Promise.all(jobs);
  assert.equal(results.filter((code) => code === 'JOB_ABORTED').length, 12 - (before - 1), 'quien se va no gasta cupo');
  assert.equal(sent.length, before);
  await assertAllFree();
});

test('el cupo se reparte entre usuarios: quien pide mucho no deja sin sitio a otro', async (t) => {
  setup(t);
  const sent = stubHyperliquid(t);
  const ask = (userId, asset) => simulate(userId, request(1_000, { datasource: 'hyperliquid', asset }));
  hlWeightBudget.record('meta', { weightOverride: 1_200 });
  const jobs = [...['1A', '1B', '1C', '1D'].map((asset) => ask(1, asset)), ask(2, '2A'), ask(2, '2B'), ask(3, '3A')];
  await sleep(50);
  hlWeightBudget.events.length = 0;
  await Promise.all(jobs);
  assert.deepEqual(sent.map(({ coin }) => coin), ['1A', '2A', '3A', '1B', '2B', '1C', '1D']);
});

test('también cuenta quien ya tiene una petición en marcha', async (t) => {
  setup(t);
  const sent = stubHyperliquid(t);
  const ask = (userId, asset) => simulate(userId, request(1_000, { datasource: 'hyperliquid', asset }));
  await Promise.all([ask(1, '1A'), ask(1, '1B'), ask(1, '1C'), ask(2, '2A')]);
  assert.deepEqual(sent.map(({ coin }) => coin), ['1A', '2A', '1B', '1C']);
});

test('ni los backtests de la cola esperan cupo más de un minuto', async (t) => {
  setup(t);
  const waits = [];
  t.mock.method(yahoo, 'fetchCandles', async ({ turn, ...period }) => { waits.push(turn.deadline - Date.now()); return candlesOf(period); });
  await simulate(1, request(100), { waitMs: 5 * 60_000 });
  await simulate(1, request(100));
  assert.ok(waits[0] > 50_000 && waits[0] <= 60_000, `${waits[0]} ms`);
  assert.ok(waits[1] <= 30_000, `${waits[1]} ms`);
});

// ── Las rutas ────────────────────────────────────────────────────────────────

test('cerrar la conexión para el trabajo en las dos rutas', async (t) => {
  const loads = setup(t);
  t.mock.method(authService, 'validateSessionToken', async () => ({ userId: 1, role: 'user', active: true }));
  const server = http.createServer(require('../src/app'));
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  for (const [i, url] of ['/api/backtesting/simulate', '/api/strategies/7/backtest'].entries()) {
    const controller = new AbortController();
    const response = fetch(`http://127.0.0.1:${server.address().port}${url}`, {
      method: 'POST', signal: controller.signal, headers: { authorization: 'Bearer 1', 'content-type': 'application/json' }, body: JSON.stringify(request(20_000)),
    });
    await until(() => loads.length === i + 1);
    controller.abort();
    await assert.rejects(response, { name: 'AbortError' });
    await sleep(50);
    loads[i].finish();
    await sleep(50);
    await assertAllFree();
  }
  assert.equal(strategyEngine.simulateBacktest.mock.callCount(), 0, 'nadie espera ya el resultado');
});

// La memoria se mide por lo que el proceso retiene, no por su RSS: la basura que el
// GC aún no ha recogido depende de la carga de la máquina (con un 7 de carga, el RSS
// subió 258 MB sin retener más). Con el heap limitado, V8 recoge la basura antes de
// rendirse, así que el proceso solo muere si retiene de verdad: 80 cargas de 20.000
// velas a la vez son unos 230 MB; el servidor, sin backtests, unos 35.
const HEAP_LIMIT_MB = 160;

test('80 peticiones de 20.000 velas no llenan la memoria ni paran el proceso', { timeout: 180_000 }, async (t) => {
  for (const url of ['/backtesting/simulate', '/strategies/7/backtest']) {
    const stdout = await new Promise((resolve, reject) => {
      execFile(process.execPath, [`--max-old-space-size=${HEAP_LIMIT_MB}`, path.join(__dirname, 'helpers/backtest-burst.js'), 'run', url], { maxBuffer: 64 * 1024 * 1024 },
        (error, out, err) => (error ? reject(new Error(err.slice(-1_500))) : resolve(out)));
    });
    const result = JSON.parse(stdout.trim().split('\n').at(-1));
    t.diagnostic(JSON.stringify(result));
    assert.equal(result.mostLoads, 1);
    // Lo que se admite acaba bien, o, si la máquina no le da CPU (otros procesos), con
    // el «muy ocupada» del ejecutor: también es una respuesta, no un proceso caído.
    // Cualquier otra cosa no vale.
    const busy = result.others.filter(({ status, message }) => status === 503 && /muy ocupada/.test(message));
    assert.deepEqual(result.others.filter((other) => !busy.includes(other)), [], 'solo 200, 429 o «muy ocupada»');
    assert.ok((result.statuses[200] ?? 0) + busy.length >= 1, 'alguna se admite');
    assert.equal((result.statuses[200] ?? 0) + (result.statuses[429] ?? 0) + busy.length, 80);
  }
});

test('el límite de heap de la ráfaga no deja vivir 80 cargas a la vez', { timeout: 60_000 }, async () => {
  // Lo que pasaría si cada petición cargase sus velas sin esperar memoria.
  const hoard = `const all = []; for (let k = 0; k < 80; k += 1) {
    const c = []; for (let i = 0; i < 20000; i += 1) c.push({ time: i * 60000, closeTime: i, open: 100 + Math.random(), high: 102, low: 99, close: 100 + Math.random(), volume: Math.random(), trades: 1 });
    all.push(c); }`;
  await assert.rejects(new Promise((resolve, reject) => {
    execFile(process.execPath, [`--max-old-space-size=${HEAP_LIMIT_MB}`, '-e', hoard], (error) => (error ? reject(error) : resolve()));
  }));
});

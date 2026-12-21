/**
 * Velas y simulación reproducibles. La API de Hyperliquid se sustituye por una
 * de mentira. Los casos con `skip` guardan velas en Postgres real y solo corren
 * con TEST_DATABASE_URL (CI la define).
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const db = require('../src/db');
const httpClient = require('../src/shared/platform/http/http-client');
const hlWeightBudget = require('../src/services/hl-weight-budget.service');
const hyperliquid = require('../src/services/marketdata-providers/hyperliquid.provider');
const marketData = require('../src/services/market-data.service');
const candleSetsRepository = require('../src/repositories/candle-sets.repository');
const strategyEngine = require('../src/services/strategy-engine.service');
const engineCore = require('./helpers/strategy-engine');
const { compileModule, createMarket } = require('../src/strategy-runner/strategy-host');
const { createRunnerClient } = require('../src/strategy-runner/client');
const { ENGINE_VERSION } = require('../src/strategy-runner/engine-version');
const { withBacktestBudget } = require('../src/services/backtest-budget');
const { RunnerUnavailableError, ValidationError } = require('../src/errors/app-error');
const { _limits: loadLimits, getCandleSet, loadCandleSet } = require('../src/services/lab/candle-sets.service');
const { getEngineVersion, simulate } = require('../src/services/lab/simulation.service');
const { createHistoryQueue } = require('../src/services/marketdata-providers/history-queue');
const { createSchema } = require('./helpers/pg-schema');

const DATABASE_URL = process.env.TEST_DATABASE_URL;
const skip = !DATABASE_URL && 'TEST_DATABASE_URL no definido';

const HOUR = 3_600_000;
const T0 = Date.UTC(2025, 0, 1);
const at = (bar) => T0 + (bar * HOUR);
const HOLD = 'module.exports.evaluate = async () => signal.hold();';

function price(bar) {
  return 100 + (10 * Math.sin(bar / 17)) + (4 * Math.sin(bar / 5));
}

function candle(bar) {
  const close = price(bar);
  return {
    time: at(bar), closeTime: at(bar + 1) - 1, open: price(bar - 1), high: close + 1, low: close - 1, close, volume: 5, trades: 3,
  };
}

/**
 * Exchange con velas de 1 h en las barras `first`..`last`, salvo `holes`. Como
 * mucho `cap` por respuesta, las más nuevas o las más antiguas. Incluye la vela
 * que contiene `startTime`, así que las páginas pueden solaparse.
 */
function stubExchange(t, { first, last, holes = () => false, cap = 5000, keep = 'newest', fail, onRequest, edit }) {
  hlWeightBudget.events.length = 0;
  hyperliquid._resetQueue();
  const requests = [];
  let active = 0;
  let maxActive = 0;
  t.mock.method(httpClient, 'post', async (_url, { type, req }) => {
    assert.equal(type, 'candleSnapshot');
    requests.push(req);
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise(setImmediate);
    active -= 1;
    onRequest?.(req);
    if (fail) return { data: fail };
    let rows = [];
    const from = Math.max(first, Math.floor((req.startTime - T0) / HOUR));
    const to = Math.min(last, Math.floor((req.endTime - T0) / HOUR));
    for (let bar = from; bar <= to; bar += 1) {
      const c = { ...candle(bar), ...edit?.(bar) };
      if (!holes(bar)) {
        rows.push({
          t: c.time, T: c.closeTime, s: req.coin, i: req.interval, o: String(c.open), h: String(c.high), l: String(c.low), c: String(c.close), v: String(c.volume), n: c.trades,
        });
      }
    }
    rows = keep === 'newest' ? rows.slice(-cap) : rows.slice(0, cap);
    return { data: rows };
  });
  return { requests, maxActive: () => maxActive };
}

/** Sustituye el repositorio: guarda en memoria por huella. */
function stubStorage(t) {
  const saved = new Map();
  t.mock.method(candleSetsRepository, 'save', async (set) => {
    if (!saved.has(set.fingerprint)) saved.set(set.fingerprint, { ...structuredClone(set), id: saved.size + 1 });
    return { id: saved.get(set.fingerprint).id, fingerprint: set.fingerprint };
  });
  return saved;
}

const bars = (set) => set.candles.map((c) => (c.time - T0) / HOUR);
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
const load = (overrides) => loadCandleSet({
  asset: 'BTC', timeframe: '1h', datasource: 'hyperliquid', now: at(50_000), ...overrides,
});
const history = (from, to) => hyperliquid.fetchCandleHistory({
  symbol: 'BTC', timeframe: '1h', timeframeMs: HOUR, startTime: at(from), endTime: at(to),
});
const historyBars = async (from, to) => (await history(from, to)).map((c) => (c.time - T0) / HOUR);

// ── Páginas del proveedor ────────────────────────────────────────────────────

test('varias páginas, sin huecos ni duplicados, y de una en una', async (t) => {
  const exchange = stubExchange(t, { first: 0, last: 20_000 });
  const [a, b] = await Promise.all([historyBars(10, 12_010), historyBars(100, 200)]);
  assert.deepEqual(a, range(10, 12_010));
  assert.deepEqual(b, range(100, 200));
  assert.ok(exchange.requests.length >= 4);
  assert.equal(exchange.maxActive(), 1);
  for (const { startTime, endTime } of exchange.requests) assert.ok(endTime - startTime <= 5000 * HOUR);
});

for (const keep of ['newest', 'oldest']) {
  test(`si cada respuesta trae menos velas de las pedidas (las ${keep}), pide el resto`, async (t) => {
    const exchange = stubExchange(t, { first: 0, last: 20_000, cap: 500, keep });
    assert.deepEqual(await historyBars(1_000, 7_321), range(1_000, 7_321));
    assert.ok(exchange.requests.length <= 14, `${exchange.requests.length} peticiones`);
  });
}

test('un hueco real se respeta: ni se inventan velas ni se da por acabada la historia', async (t) => {
  const inHole = (bar) => bar >= 3_000 && bar <= 11_000;
  stubExchange(t, { first: 0, last: 20_000, holes: inHole });
  assert.deepEqual(await historyBars(100, 15_000), range(100, 15_000).filter((bar) => !inHole(bar)));
});

test('al acabarse la historia deja de pedir', async (t) => {
  const exchange = stubExchange(t, { first: 15_000, last: 20_000 });
  assert.deepEqual(await historyBars(0, 20_000), range(15_000, 20_000));
  assert.ok(exchange.requests.length <= 4, `${exchange.requests.length} peticiones`);
});

test('una respuesta que no es una lista es un fallo, no el final de la historia', async (t) => {
  stubExchange(t, { first: 0, last: 10, fail: { error: 'x' } });
  stubStorage(t);
  await assert.rejects(history(0, 10), /respuesta/);
  await assert.rejects(load({ from: at(400), to: at(500) }), { code: 'EXTERNAL_SERVICE_ERROR' });
});

// Antes de que nadie los cambie: un caso puede llamar dos veces a fastLimits.
const ORIGINAL_LIMITS = [[hyperliquid._limits, { ...hyperliquid._limits }], [loadLimits, { ...loadLimits }]];

/** Esperas cortas durante un caso. `wait`: lo que puede durar una carga. */
function fastLimits(t, wait, provider = {}) {
  t.after(() => {
    ORIGINAL_LIMITS.forEach(([target, original]) => Object.assign(target, original));
    hlWeightBudget.events.length = 0;
    hyperliquid._resetQueue();
  });
  Object.assign(hyperliquid._limits, { pollMs: 5, retryMs: 5, quotaPauseMs: 20, ...provider });
  Object.assign(loadLimits, { interactive: wait, batch: wait });
}
const httpError = (status, headers = {}) => Object.assign(new Error(`HTTP ${status}`), { response: { status, data: 'x', headers } });
const PERIOD = { from: at(1_000), to: at(1_100) };

test('cede el cupo de la API a las coberturas: espera, y si no baja, lo dice', async (t) => {
  const exchange = stubExchange(t, { first: 0, last: 2_000 });
  stubStorage(t);
  fastLimits(t, 60);
  hlWeightBudget.record('meta', { weightOverride: 590 });
  await assert.rejects(load(PERIOD), { status: 429 });
  assert.equal(exchange.requests.length, 0);
  fastLimits(t, 5_000);
  const pending = load(PERIOD);
  setTimeout(() => { hlWeightBudget.events.length = 0; }, 30);
  assert.equal((await pending).candles.length, 400);
});

test('acortar las esperas dos veces en un caso no deja nada cambiado', async (t) => {
  await t.test('dos veces', (inner) => { fastLimits(inner, 60); fastLimits(inner, 5_000); });
  assert.deepEqual([loadLimits.batch, hyperliquid._limits.pollMs], [120_000, 1_000]);
});

test('el plazo es uno por carga, también con varias a la vez', async (t) => {
  stubExchange(t, { first: 0, last: 20_000 });
  stubStorage(t);
  fastLimits(t, 150);
  hlWeightBudget.record('meta', { weightOverride: 1_200 });
  const started = Date.now();
  const results = await Promise.all(range(1, 5).map(() => load(PERIOD).then(() => 0, () => Date.now() - started)));
  // Ninguna antes de su plazo, y todas a la vez: con un plazo para todas, acabarían
  // de 150 en 150 ms. Sin cota absoluta: con la máquina cargada, los temporizadores
  // llegan tarde, pero llegan tarde todos juntos.
  assert.ok(Math.min(...results) >= 140, String(results));
  assert.ok(Math.max(...results) - Math.min(...results) < 300, String(results));
});

test('la gráfica pasa delante de los experimentos, también del que ya espera cupo', async (t) => {
  const exchange = stubExchange(t, { first: 0, last: 20_000 });
  stubStorage(t);
  fastLimits(t, 5_000);
  hlWeightBudget.record('meta', { weightOverride: 1_200 });
  const jobs = ['EXP1', 'EXP2'].map((asset) => load({ ...PERIOD, asset }));
  await new Promise((resolve) => setTimeout(resolve, 15));
  jobs.push(load({ ...PERIOD, asset: 'CHART', lane: 'interactive' }));
  await new Promise((resolve) => setTimeout(resolve, 15));
  hlWeightBudget.events.length = 0;
  await Promise.all(jobs);
  assert.deepEqual(exchange.requests.map(({ coin }) => coin), ['CHART', 'EXP1', 'EXP2']);
});

test('en la gráfica se alterna entre usuarios', async (t) => {
  const exchange = stubExchange(t, { first: 0, last: 20_000 });
  stubStorage(t);
  fastLimits(t, 5_000);
  const chart = (userId, asset) => load({ ...PERIOD, asset, userId, lane: 'interactive' });
  await Promise.all([chart(1, '1A'), chart(1, '1B'), chart(1, '1C'), chart(2, '2A')]);
  assert.deepEqual(exchange.requests.map(({ coin }) => coin), ['1A', '2A', '1B', '1C']);
});

test('los experimentos dejan cupo para la gráfica', async (t) => {
  const exchange = stubExchange(t, { first: 0, last: 20_000 });
  stubStorage(t);
  fastLimits(t, 60);
  hlWeightBudget.record('meta', { weightOverride: 475 });
  await assert.rejects(load(PERIOD), { status: 429 });
  assert.equal((await load({ ...PERIOD, lane: 'interactive' })).candles.length, 400);
  assert.equal(exchange.requests.length, 1);
});

test('un experimento que ya ha esperado bastante tiene el siguiente turno, con el cupo de la gráfica', async (t) => {
  // La gráfica no para de pedir: cada petición suya encola otra.
  let isOver = false;
  const charts = [];
  const exchange = stubExchange(t, {
    first: 0, last: 20_000, onRequest: ({ coin }) => { if (coin === 'CHART' && !isOver) chart(); },
  });
  function chart() { charts.push(load({ ...PERIOD, asset: 'CHART', lane: 'interactive' })); }
  stubStorage(t);
  fastLimits(t, 5_000, { patienceMs: 80 });
  // Con 480 de 1200 usados, un experimento no cabe en su 40% pero sí en el 50%.
  const keepBusy = setInterval(() => {
    hlWeightBudget.events.length = 0;
    hlWeightBudget.record('meta', { weightOverride: 480 });
  }, 1);
  t.after(() => clearInterval(keepBusy));
  hlWeightBudget.record('meta', { weightOverride: 480 });
  const started = Date.now();
  chart();
  chart();
  // Por si nunca le toca: la gráfica deja de pedir y el experimento pasa el último.
  let isStoppedByTimeout = false;
  const timeout = setTimeout(() => { isStoppedByTimeout = true; isOver = true; }, 5_000);
  await load({ ...PERIOD, asset: 'EXP' });
  const waited = Date.now() - started;
  isOver = true;
  clearTimeout(timeout);
  await Promise.all(charts);
  const order = exchange.requests.map(({ coin }) => coin);
  assert.ok(waited >= 75, `esperó ${waited} ms`);
  assert.ok(order.indexOf('EXP') >= 2, 'mientras no se le acaba la paciencia, cede el paso');
  // Pasa delante con la gráfica aún pidiendo: no hace falta que pare. Sin cota de
  // tiempo, que en una máquina cargada no dice nada.
  assert.equal(isStoppedByTimeout, false, `esperó ${waited} ms`);
  assert.notEqual(order.at(-1), 'EXP', String(order));
});

test('con el cupo ocupado por las coberturas, los experimentos retienen a la gráfica 60 s en total', async (t) => {
  // A escala 1:100: paciencia 150 ms, retención 600, plazo de un experimento 1.200.
  // No más pequeña: con la máquina cargada, el retraso de los temporizadores pesaría
  // tanto como lo que se mide.
  stubExchange(t, { first: 0, last: 20_000 });
  stubStorage(t);
  fastLimits(t, 5_000, { patienceMs: 150, maxHoldMs: 600 });
  loadLimits.batch = 1_200;
  // Con 540 de 1200 cabe una gráfica (26), pero no un experimento largo (más de 80).
  let used = 540;
  const occupy = () => {
    hlWeightBudget.events.length = 0;
    hlWeightBudget.record('meta', { weightOverride: used });
  };
  const keepBusy = setInterval(occupy, 1);
  t.after(() => clearInterval(keepBusy));
  occupy();
  const end = Date.now() + 4_800;
  const long = { from: at(1_000), to: at(5_000) };
  const retry = async (asset) => {
    while (Date.now() < end) await assert.rejects(load({ ...long, asset }), { status: 429 });
  };
  let isOver = false;
  const waits = [];
  const charts = (async () => {
    while (!isOver) {
      const started = Date.now();
      await load({ ...PERIOD, asset: 'CHART', lane: 'interactive' });
      if (started < end) waits.push(Date.now() - started);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  })();
  await Promise.all([retry('EXP1'), retry('EXP2')]);
  // Los turnos normales de la gráfica también cuentan aquí: son pocos ms cada uno.
  const held = waits.filter((ms) => ms > 120).reduce((sum, ms) => sum + ms, 0);
  // Y en cuanto un experimento cabe, sigue teniendo su turno.
  used = 480;
  await load({ ...long, asset: 'EXP3' });
  isOver = true;
  await charts;
  // Sin el máximo, la retendrían los 4.800 ms; con él, unos 600 más lo que tarde cada turno.
  assert.ok(held >= 400 && held < 1_800, `retenida ${held} ms: ${waits.filter((ms) => ms > 120)}`);
});

test('agotada la retención, la gráfica pasa; tras un descanso se puede volver a retener', async () => {
  const queue = createHistoryQueue({
    hasBudget: (_lane, weight) => weight < 10, pollMs: () => 5, patienceMs: () => 0, maxHoldMs: () => 60, timeoutError: () => new Error('plazo'),
  });
  const experiment = queue.run({ lane: 'batch', weight: 50, deadline: Date.now() + 1_500 }, () => {}).catch((error) => error.message);
  const chart = async () => {
    const started = Date.now();
    await queue.run({ lane: 'interactive', weight: 1, deadline: started + 5_000 }, () => {});
    return Date.now() - started;
  };
  const first = await chart();
  const second = await chart();
  await new Promise((resolve) => setTimeout(resolve, 650)); // diez veces lo retenido
  const third = await chart();
  assert.ok(first >= 55 && second < 50 && third >= 55, String([first, second, third]));
  assert.equal(await experiment, 'plazo');
});

for (const owners of [[1, 1], [1, 2]]) {
  test(`dos cargas que nunca caben no dejan sin gráficas a los demás (${owners[0] === owners[1] ? 'de un usuario' : 'de dos usuarios'})`, async () => {
    const queue = createHistoryQueue({
      hasBudget: (_lane, weight) => weight < 50, pollMs: () => 5, patienceMs: () => 0, maxHoldMs: () => 60, timeoutError: () => new Error('plazo'),
    });
    const end = Date.now() + 1_500;
    let served = 0;
    let total = 0;
    const ask = async (userId, weight) => {
      while (Date.now() < end) {
        const isServed = await queue.run({ lane: 'interactive', weight, userId, deadline: Date.now() + 100 }, () => true).catch(() => false);
        if (weight === 1) {
          total += 1;
          if (isServed) served += 1;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      }
    };
    await Promise.all([...owners.map((userId) => ask(userId, 103)), ...[3, 4, 5].map((userId) => ask(userId, 1))]);
    assert.ok(served > total / 2, `${served} de ${total} gráficas`);
  });
}

test('sin nadie esperando no se guarda el turno de nadie, tampoco tras agotarse el plazo', async () => {
  let isOpen = false;
  const queue = createHistoryQueue({
    hasBudget: () => isOpen, pollMs: () => 5, patienceMs: () => 0, maxHoldMs: () => 60, timeoutError: () => new Error('plazo'),
  });
  const order = [];
  const ask = (userId, ms) => queue.run({ lane: 'interactive', weight: 1, userId, deadline: Date.now() + ms }, () => { order.push(userId); });
  await assert.rejects(ask(1, 10), /plazo/);
  const jobs = [ask(1, 2_000), ask(2, 2_000)];
  isOpen = true;
  await Promise.all(jobs);
  assert.deepEqual(order, [1, 2]);
});

test('ni con la paciencia agotada pasa del 50%: el resto es de las coberturas', async (t) => {
  const exchange = stubExchange(t, { first: 0, last: 20_000 });
  stubStorage(t);
  fastLimits(t, 120, { patienceMs: 10 });
  hlWeightBudget.record('meta', { weightOverride: 590 });
  await assert.rejects(load(PERIOD), { status: 429 });
  assert.equal(exchange.requests.length, 0);
});

test('tras un 429 no sale ninguna otra petición hasta que acaba la pausa', async (t) => {
  const sent = [];
  stubExchange(t, {
    first: 0,
    last: 20_000,
    onRequest: ({ coin }) => {
      sent.push([coin, Date.now()]);
      if (sent.length === 1) throw httpError(429, { 'retry-after': '0.1' });
    },
  });
  stubStorage(t);
  fastLimits(t, 5_000);
  await Promise.all(['A', 'B', 'C'].map((asset) => load({ ...PERIOD, asset })));
  assert.equal(sent.length, 4);
  assert.ok(sent[1][1] - sent[0][1] >= 95, `la siguiente salió a los ${sent[1][1] - sent[0][1]} ms`);
});

test('tras un 429 se vuelve a esperar cupo: nada de reintentos por debajo', async (t) => {
  let used = [];
  const exchange = stubExchange(t, {
    first: 0,
    last: 20_000,
    onRequest: () => {
      used.push(hlWeightBudget.getSnapshot().used);
      if (used.length === 1) {
        hlWeightBudget.record('meta', { weightOverride: 1_200 });
        throw httpError(429);
      }
    },
  });
  stubStorage(t);
  fastLimits(t, 100);
  await assert.rejects(load(PERIOD), { status: 429 });
  assert.equal(exchange.requests.length, 1, 'el segundo intento esperó un cupo que no llegó');

  used = [];
  hlWeightBudget.events.length = 0;
  hyperliquid._resetQueue();
  fastLimits(t, 5_000);
  const pending = load(PERIOD);
  setTimeout(() => { hlWeightBudget.events.length = 0; }, 60);
  assert.equal((await pending).candles.length, 400);
  assert.equal(used.length, 2);
});

test('si el 429 no cesa, lo dice; respeta Retry-After y cada intento cuenta en el cupo', async (t) => {
  const exchange = stubExchange(t, { first: 0, last: 20_000, onRequest: () => { throw httpError(429, { 'retry-after': '0.04' }); } });
  stubStorage(t);
  fastLimits(t, 5_000, { quotaPauseMs: 60_000 });
  const started = Date.now();
  await assert.rejects(load(PERIOD), { status: 429 });
  assert.equal(exchange.requests.length, 4);
  assert.equal(hlWeightBudget.getSnapshot().used, 80);
  assert.ok(Date.now() - started >= 115);
});

test('un fallo pasajero del exchange se reintenta sin parar a las demás cargas', async (t) => {
  let failures = 0;
  const exchange = stubExchange(t, {
    first: 0,
    last: 20_000,
    onRequest: ({ coin }) => { if (coin === 'BTC' && failures < 2) { failures += 1; throw httpError(502); } },
  });
  stubStorage(t);
  fastLimits(t, 5_000, { retryMs: 40 });
  const [btc] = await Promise.all([load(PERIOD), load({ ...PERIOD, asset: 'ETH' })]);
  assert.equal(btc.candles.length, 400);
  assert.deepEqual(exchange.requests.map(({ coin }) => coin), ['BTC', 'ETH', 'BTC', 'BTC']);
});

test('el peso extra de una respuesta grande queda apuntado', async (t) => {
  stubExchange(t, { first: 0, last: 10_000 });
  await history(0, 4_999);
  assert.equal(hlWeightBudget.getSnapshot().used, 20 + 83);
});

test('la ruta de siempre (bots, coberturas y pantalla actual) sigue siendo una sola petición', async (t) => {
  const exchange = stubExchange(t, { first: 0, last: 20_000 });
  const candles = await marketData.getCandles('BTC', '1h', { startTime: at(0), endTime: at(9_000), force: true });
  assert.equal(exchange.requests.length, 1);
  assert.equal(candles.length, 5_000);
  assert.deepEqual(exchange.requests[0], { coin: 'BTC', interval: '1h', startTime: at(0), endTime: at(9_000) });
});

// ── Conjunto de velas ────────────────────────────────────────────────────────

test('pide el calentamiento aparte y conserva el rango pedido', async (t) => {
  stubExchange(t, { first: 0, last: 20_000 });
  const saved = stubStorage(t);
  const set = await load({ from: at(1_000), to: at(1_500) });
  assert.deepEqual(bars(set), range(700, 1_499));
  assert.deepEqual([set.warmupBars, set.actualFrom, set.actualTo, set.partial], [300, at(1_000), at(1_500) - 1, false]);
  const [row] = saved.values();
  assert.deepEqual([row.from, row.to, row.asset, row.timeframe, row.datasource], [set.actualFrom, set.actualTo, 'BTC', '1h', 'hyperliquid']);
  assert.deepEqual(row.candles, set.candles);
});

test('dos periodos contiguos no comparten ninguna vela evaluada', async (t) => {
  stubExchange(t, { first: 0, last: 20_000 });
  stubStorage(t);
  const a = await load({ from: at(1_000), to: at(1_100) });
  const b = await load({ from: at(1_100), to: at(1_200) });
  assert.deepEqual([...bars(a).slice(300), ...bars(b).slice(300)], range(1_000, 1_199));
});

test('historia corta: partial, rango real y el calentamiento completo', async (t) => {
  stubExchange(t, { first: 900, last: 20_000 });
  stubStorage(t);
  const set = await load({ from: at(1_000), to: at(1_500) });
  assert.equal(set.partial, true);
  assert.equal(set.warmupBars, 300);
  assert.deepEqual([set.candles[0].time, set.actualFrom, set.actualTo], [at(900), at(1_200), at(1_500) - 1]);
});

test('si la fuente acaba antes de lo pedido también es partial', async (t) => {
  stubExchange(t, { first: 0, last: 1_300 });
  stubStorage(t);
  const set = await load({ from: at(1_000), to: at(1_500) });
  assert.deepEqual([set.partial, set.actualTo], [true, at(1_301) - 1]);
});

test('las velas que faltan en el periodo se cuentan y marcan el resultado como parcial', async (t) => {
  stubStorage(t);
  const missing = async (exchange, options = {}) => {
    stubExchange(t, { first: 0, last: 20_000, ...exchange });
    const set = await load({ from: at(1_000), to: at(1_500), ...options });
    return [set.candles.length - 300, set.missingCandles, set.partial];
  };
  assert.deepEqual(await missing({}), [500, 0, false]);
  assert.deepEqual(await missing({ holes: (bar) => (bar >= 1_000 && bar < 1_200) || (bar >= 1_300 && bar < 1_350) }), [250, 250, true]);
  assert.deepEqual(await missing({ edit: (bar) => (bar >= 1_100 && bar < 1_119 ? { high: 1, low: 2 } : {}) }), [481, 19, true], 'ilegibles');
  assert.deepEqual(await missing({ holes: (bar) => bar === 1_499 }), [499, 1, true], 'la última, ya cerrada');
  assert.deepEqual(await missing({ holes: (bar) => bar === 1_499 }, { now: at(1_500), to: at(1_500) }), [499, 1, true], 'recién cerrada');
  assert.deepEqual(await missing({ first: 900 }), [300, 200, true], 'historia corta');
  assert.deepEqual(await missing({}, { from: at(1_000) + 1, to: at(1_500) + 1 }), [499, 0, false], 'sin alinear');
});

test('Yahoo: los cierres de la bolsa no son huecos; una semana sin velas, sí', async (t) => {
  stubStorage(t);
  const open = (day) => T0 + (day * DAY) + (14.5 * HOUR); // T0 es miércoles
  const isTrading = (day) => ![3, 4].includes(day % 7) && day !== 16; // fin de semana y un festivo
  const serve = (isServed) => t.mock.method(marketData.PROVIDERS.yahoo, 'fetchCandleHistory', async ({ startTime, endTime }) => range(0, 60)
    .filter((day) => isTrading(day) && isServed(day) && open(day) >= startTime && open(day) <= endTime)
    .map((day) => ({ ...candle(day), time: open(day), closeTime: open(day) })));
  const options = { datasource: 'yahoo', timeframe: '1d', warmupBars: 0, from: T0, to: open(40) };
  serve(() => true);
  const whole = await load(options);
  assert.deepEqual([whole.missingCandles, whole.partial], [0, false]);
  serve((day) => day < 20 || day > 28);
  const broken = await load(options);
  assert.ok(broken.missingCandles >= 7, String(broken.missingCandles));
  assert.equal(broken.partial, true);
});

/** Yahoo con las velas de `times`; su `closeTime` es la apertura, como en la realidad. */
function serveYahoo(t, times) {
  t.mock.method(marketData.PROVIDERS.yahoo, 'fetchCandleHistory', async ({ startTime, endTime }) => times
    .filter((time) => time >= startTime && time <= endTime).map((time) => ({ ...candle(0), time, closeTime: time })));
}
const MINUTE = 60_000;
const DAY = 24 * HOUR;
const steps = (from, to, size) => range(0, Math.ceil((to - from) / size) - 1).map((i) => from + (i * size));

test('Yahoo: las velas gastadas en calentar se cuentan exactas y siempre es parcial', async (t) => {
  stubStorage(t);
  const from = T0 + (5 * DAY) + (14 * HOUR); // lunes
  const to = from + (600 * 5 * MINUTE);
  serveYahoo(t, steps(from, to, 5 * MINUTE));
  const set = await load({ asset: 'SPY', datasource: 'yahoo', timeframe: '5m', from, to });
  assert.deepEqual([set.candles.length - 300, set.missingCandles, set.partial], [300, 300, true]);
  assert.equal(set.actualFrom, from + (300 * 5 * MINUTE));
});

test('Yahoo: lo que cotiza toda la semana no tiene cierres', async (t) => {
  stubStorage(t);
  const from = T0;
  const to = T0 + (20 * DAY);
  const gap = [T0 + (5 * DAY), T0 + (5 * DAY) + (119 * HOUR)];
  serveYahoo(t, steps(from, to, HOUR).filter((time) => time < gap[0] || time >= gap[1]));
  const options = { datasource: 'yahoo', from, to, warmupBars: 0 };
  for (const asset of ['BTC-USD', 'ETH-EUR', 'eth-btc', 'DOGE-USDT']) {
    const set = await load({ ...options, asset });
    assert.deepEqual([set.missingCandles, set.partial, set.possibleClosures.count], [119, true, 0], asset);
  }
  // Una clase de acciones no es un par: en BRK-B el mismo fin de semana puede ser un cierre.
  serveYahoo(t, steps(from, to, HOUR).filter((time) => ![0, 6].includes(new Date(time).getUTCDay())));
  const shares = await load({ ...options, asset: 'BRK-B' });
  assert.deepEqual([shares.missingCandles, shares.partial, shares.possibleClosures.count, shares.possibleClosures.weekdays], [0, false, 3, 0]);
});

test('Yahoo: un tramo dudoso se señala como posible cierre, con su tamaño', async (t) => {
  stubStorage(t);
  const friday = T0 + (9 * DAY) + (14 * HOUR);
  const resume = friday + (2 * HOUR) + (110 * HOUR); // del viernes 16:00 al miércoles 06:00
  const to = resume + (3 * HOUR);
  serveYahoo(t, [...steps(friday, friday + (2 * HOUR), MINUTE), ...steps(resume, to, MINUTE)]);
  const set = await load({ asset: 'SPY', datasource: 'yahoo', timeframe: '1m', from: friday, to, warmupBars: 0 });
  assert.deepEqual([set.missingCandles, set.partial], [0, false]);
  assert.deepEqual(set.possibleClosures, {
    count: 1, candles: 110 * 60, weekdays: 2, longest: { from: friday + (2 * HOUR), to: resume },
  });
});

test('Yahoo: tres días laborables seguidos sin velas ya no son un cierre', async (t) => {
  stubStorage(t);
  const monday = T0 + (5 * DAY) + (14.5 * HOUR);
  const all = steps(monday, monday + (26 * DAY), DAY).filter((time) => ![0, 6].includes(new Date(time).getUTCDay()));
  const options = { asset: 'SPY', datasource: 'yahoo', timeframe: '1d', warmupBars: 0, from: T0 + (5 * DAY), to: monday + (26 * DAY) };
  serveYahoo(t, all);
  const whole = await load(options);
  assert.deepEqual([whole.missingCandles, whole.partial], [0, false]);
  assert.equal(whole.possibleClosures.weekdays, 0, 'los fines de semana no cuentan');
  assert.equal(whole.possibleClosures.longest.to - whole.possibleClosures.longest.from, 2 * DAY);
  // Martes a jueves de la segunda semana.
  serveYahoo(t, all.filter((time) => time < monday + (8 * DAY) || time >= monday + (11 * DAY)));
  const broken = await load(options);
  assert.deepEqual([broken.missingCandles, broken.partial], [3, true]);
  // Un solo festivo queda señalado, sin marcar el resultado.
  serveYahoo(t, all.filter((time) => time !== monday + (9 * DAY)));
  const holiday = await load(options);
  assert.deepEqual([holiday.missingCandles, holiday.partial], [0, false]);
  assert.equal(holiday.possibleClosures.count, whole.possibleClosures.count + 1);
  assert.equal(holiday.possibleClosures.weekdays, 1);
});

test('Hyperliquid no tiene cierres: todo lo que falta se cuenta', async (t) => {
  stubExchange(t, { first: 0, last: 20_000, holes: (bar) => bar === 1_050 });
  stubStorage(t);
  const set = await load(PERIOD);
  assert.deepEqual([set.missingCandles, set.possibleClosures], [1, { count: 0, candles: 0, weekdays: 0, longest: null }]);
});

test('semanas y meses: no se pierde la primera y cada mes dura lo suyo', async (t) => {
  stubStorage(t);
  const serve = (times, closeOf) => t.mock.method(marketData.PROVIDERS.binance, 'fetchCandleHistory', async ({ startTime, endTime }) => times
    .filter((time) => time >= startTime && time <= endTime).map((time) => ({ ...candle(0), time, closeTime: closeOf(time) })));
  const WEEK = 168 * HOUR;
  const monday = Date.UTC(2025, 0, 6);
  serve(range(0, 9).map((n) => monday + (n * WEEK)), (time) => time + WEEK - 1);
  const weeks = await load({ datasource: 'binance', timeframe: '1w', warmupBars: 0, from: monday, to: monday + (5 * WEEK) });
  assert.deepEqual([weeks.candles.length, weeks.actualFrom, weeks.missingCandles, weeks.partial], [5, monday, 0, false]);

  const month = (n) => Date.UTC(2025, n, 1);
  const nextMonth = (time) => new Date(time).setUTCMonth(new Date(time).getUTCMonth() + 1) - 1;
  serve(range(0, 11).filter((n) => n !== 4).map(month), nextMonth);
  const months = { datasource: 'binance', timeframe: '1M', warmupBars: 0 };
  const first = await load({ ...months, from: month(0), to: month(4), now: month(20) });
  assert.deepEqual([first.candles.length, first.missingCandles, first.partial], [4, 0, false]);
  const second = await load({ ...months, from: month(0), to: month(8), now: month(20) });
  assert.deepEqual([second.candles.length, second.missingCandles, second.partial], [7, 1, true]);
});

test('una vela repetida con otros valores da la misma huella llegue en el orden que llegue', async (t) => {
  stubStorage(t);
  const rows = range(700, 1_099).map(candle);
  const other = { ...rows[350], close: rows[350].close + 0.5, volume: 9 };
  const prints = [];
  for (const list of [[...rows, other], [other, ...rows]]) {
    t.mock.method(marketData.PROVIDERS.binance, 'fetchCandleHistory', async () => list);
    const set = await load({ ...PERIOD, datasource: 'binance', asset: prints.length ? 'btcusdt' : 'BTCUSDT' });
    assert.equal(set.candles[350].volume, 9);
    prints.push(set.fingerprint);
  }
  assert.equal(prints[0], prints[1]);
});

test('sin guardar: las mismas velas y huella, y nada en la base', async (t) => {
  stubExchange(t, { first: 0, last: 20_000 });
  const saved = stubStorage(t);
  const { id, ...set } = await load({ ...PERIOD, save: false });
  assert.equal(id, null);
  assert.equal(saved.size, 0);
  const { id: savedId, ...same } = await load(PERIOD);
  assert.equal(savedId, 1);
  assert.deepEqual(same, set);
});

test('Yahoo 4h: en el límite de su historia no sale una vela con parte de sus horas', async (t) => {
  const asked = [];
  const library = require.resolve('yahoo-finance2');
  const providerPath = require.resolve('../src/services/marketdata-providers/yahoo.provider');
  const originals = [library, providerPath].map((file) => [file, require.cache[file]]);
  t.after(() => originals.forEach(([file, cached]) => { require.cache[file] = cached; }));
  class FakeYahoo {
    async chart(_symbol, { period1 }) { asked.push(period1.getTime()); return { quotes: [] }; }
  }
  require.cache[library] = { ...require.cache[library], exports: { default: FakeYahoo } };
  delete require.cache[providerPath];
  await require(providerPath).fetchCandleHistory({ symbol: 'SPY', timeframe: '4h', startTime: 0, endTime: Date.now() });
  assert.equal(asked[0] % (4 * HOUR), 0);
});

test('un hueco en el calentamiento se compensa con velas más antiguas', async (t) => {
  stubExchange(t, { first: 0, last: 20_000, holes: (bar) => bar >= 800 && bar < 900 });
  stubStorage(t);
  const set = await load({ from: at(1_000), to: at(1_010) });
  assert.deepEqual(bars(set), [...range(600, 799), ...range(900, 1_009)]);
  assert.deepEqual([set.actualFrom, set.partial], [at(1_000), false]);
});

test('la vela sin cerrar se excluye y no marca el resultado como parcial', async (t) => {
  stubExchange(t, { first: 0, last: 1_500 });
  stubStorage(t);
  const now = at(1_500) + 1_000;
  const set = await load({ from: at(1_000), to: now, now });
  assert.deepEqual([set.actualTo, set.partial], [at(1_500) - 1, false]);
  assert.equal((await load({ from: at(1_000), to: at(1_600), now })).partial, true);
});

test('20.000 velas evaluadas son el máximo, aparte de las 300 de calentamiento', async (t) => {
  const exchange = stubExchange(t, { first: 0, last: 40_000 });
  stubStorage(t);
  await assert.rejects(load({ from: at(1_000), to: at(21_001) }), (error) => error.status === 400 && /20\.?000/.test(error.message));
  assert.equal(exchange.requests.length, 0);
  const set = await load({ from: at(1_000), to: at(21_000) });
  assert.equal(set.candles.length, 20_300);
});

test('rechaza rangos imposibles y periodos sin velas suficientes', async (t) => {
  stubExchange(t, { first: 1_000, last: 2_000 });
  stubStorage(t);
  const invalid = { status: 400 };
  await assert.rejects(load({ from: at(5), to: at(5) }), invalid);
  await assert.rejects(load({ to: at(5) }), invalid);
  await assert.rejects(load({ from: 'ayer', to: at(5) }), invalid);
  await assert.rejects(load({ from: at(60_000), to: at(60_100) }), invalid);
  await assert.rejects(load({ from: at(1_000), to: at(1_500), warmupBars: -1 }), invalid);
  await assert.rejects(load({ from: at(1_000), to: at(1_500), warmupBars: 1.5 }), invalid);
  await assert.rejects(load({ from: at(1_000), to: at(1_300) }), /calentamiento/);
  await assert.rejects(load({ from: at(3_000), to: at(3_100) }), invalid);
});

test('la huella cambia con las velas, el activo, la temporalidad, la fuente y el calentamiento', async (t) => {
  stubExchange(t, { first: 0, last: 20_000 });
  stubStorage(t);
  for (const name of ['binance', 'yahoo']) {
    const read = async () => range(700, 1_099).map(candle);
    t.mock.method(marketData.PROVIDERS[name], 'fetchCandleHistory', read);
  }
  const base = { from: at(1_000), to: at(1_100) };
  const first = await load(base);
  assert.equal((await load({ ...base, now: at(40_000) })).fingerprint, first.fingerprint);
  const others = await Promise.all([
    load({ ...base, asset: 'ETH' }), load({ ...base, datasource: 'binance' }), load({ ...base, warmupBars: 299 }),
    load({ ...base, to: at(1_101) }),
  ]);
  assert.equal(new Set([first, ...others].map((set) => set.fingerprint)).size, 5);
});

test('Yahoo: fines de semana sin velas y la hora de cierre igual a la de apertura', async (t) => {
  stubStorage(t);
  const isOpen = (bar) => bar % 168 < 33; // 33 de cada 168 horas
  const last = 4_000;
  t.mock.method(marketData.PROVIDERS.yahoo, 'fetchCandleHistory', async ({ startTime, endTime }) => range(0, last)
    .filter((bar) => isOpen(bar) && at(bar) >= startTime && at(bar) <= endTime)
    .map((bar) => ({ ...candle(bar), closeTime: at(bar) })));
  const monday = 168 * 23;
  const now = at(monday + 10) + 60_000;
  const set = await load({ datasource: 'yahoo', from: at(monday), to: now, now });
  assert.equal(set.candles.length, 300 + 10, 'la que está en curso no entra');
  assert.deepEqual([set.actualFrom, set.actualTo, set.partial], [at(monday), at(monday + 10) - 1, false]);
  assert.ok(set.candles.every(({ time, closeTime }) => closeTime === time + HOUR - 1));

  // Entradas y salidas se fechan al cierre de su vela, nunca en su apertura.
  const { operations } = await simulate({ version: version(ALTERNATE), config: CONFIG, candleSet: set, lane: 'batch', withBenchmarks: false });
  assert.ok(operations.length > 2);
  const closes = new Set(set.candles.map(({ closeTime }) => closeTime));
  for (const { entry, exits } of operations) for (const { time } of [entry, ...exits]) assert.ok(closes.has(time));
});

test('hora de cierre: 4h de Yahoo, sesiones con cambio de hora, meses y fuentes que no la dan', async (t) => {
  stubStorage(t);
  const serve = (name, rows) => t.mock.method(marketData.PROVIDERS[name], 'fetchCandleHistory', async () => rows);
  const closes = async (options) => (await load({ warmupBars: 0, ...options })).candles.map(({ closeTime }) => closeTime);
  const bar = (time, closeTime) => ({ ...candle(0), time, closeTime });
  const day = DAY;

  serve('yahoo', [bar(at(0), at(3)), bar(at(4), at(7))]);
  assert.deepEqual(await closes({ datasource: 'yahoo', timeframe: '4h', from: at(0), to: at(8) }), [at(4) - 1, at(8) - 1]);

  const opens = [T0 + (14.5 * HOUR), T0 + day + (13.5 * HOUR), T0 + (2 * day) + (13.5 * HOUR)];
  serve('yahoo', opens.map((time) => bar(time, time)));
  assert.deepEqual(await closes({ datasource: 'yahoo', timeframe: '1d', from: T0, to: T0 + (4 * day) }), [opens[1] - 1, opens[2] - 1, opens[2] + day - 1]);

  const months = [0, 1, 2, 3].map((month) => Date.UTC(2025, month, 1));
  serve('yahoo', months.slice(0, 3).map((time) => bar(time, time)));
  assert.deepEqual(await closes({ datasource: 'yahoo', timeframe: '1M', from: T0, to: months[3] }), months.slice(1).map((time) => time - 1));

  serve('binance', [bar(at(0), undefined), bar(at(1), at(1)), bar(at(2), at(3) - 1)]);
  assert.deepEqual(await closes({ datasource: 'binance', from: at(0), to: at(3) }), [at(1) - 1, at(2) - 1, at(3) - 1]);
});

test('simulate rechaza velas sin hora de cierre en vez de fechar mal las operaciones', async () => {
  const set = candleSet(400);
  set.candles[350].closeTime = set.candles[350].time;
  await assert.rejects(sim(HOLD, { candleSet: set }), ValidationError);
});

test('las operaciones salen en la forma común', async () => {
  const { operations } = await sim(CROSS);
  assert.ok(operations.length > 1);
  for (const operation of operations) {
    assert.deepEqual(Object.keys(operation), ['id', 'side', 'entry', 'exits', 'qty', 'stop', 'takeProfit', 'fees', 'funding', 'pnl', 'status']);
    assert.deepEqual(Object.keys(operation.exits[0]), ['time', 'price', 'qty', 'reason', 'pnl']);
    assert.equal(operation.stop.length, 1);
  }
});

test('el conjunto guardado en Postgres se recupera idéntico', { skip }, async (t) => {
  await createSchema(t, DATABASE_URL);
  stubExchange(t, { first: 0, last: 20_000 });
  const a = await load({ from: at(1_000), to: at(1_500) });
  const b = await load({ from: at(1_000), to: at(1_500) });
  assert.deepEqual(b, a);
  const stored = await getCandleSet(a.id);
  const { partial, missingCandles, possibleClosures, ...rest } = a;
  assert.deepEqual([partial, missingCandles, possibleClosures.count], [false, 0, 0]);
  assert.deepEqual(stored, rest);
  const run = (candleSet) => simulate({ version: version(CROSS), config: CONFIG, candleSet, lane: 'batch', withBenchmarks: false });
  assert.equal(JSON.stringify(await run(stored)), JSON.stringify(await run(a)));
  await db.query('UPDATE candle_sets SET candles_gz = NULL WHERE id = $1', [a.id]);
  await assert.rejects(getCandleSet(a.id), /ya no se conservan/);
  await assert.rejects(getCandleSet(99_999), { status: 404 });
});

// ── Motor ────────────────────────────────────────────────────────────────────

const CROSS = `module.exports.evaluate = async function evaluate(ctx) {
  const candles = ctx.market.candles({ limit: 60 });
  const fast = ctx.indicators.ema(candles, { period: 5 });
  const slow = ctx.indicators.ema(candles, { period: 13 });
  const n = candles.length - 1;
  const side = fast[n] > slow[n] ? 'long' : 'short';
  const position = ctx.account.position();
  return position && position.side === side ? signal.hold() : signal[side]();
};`;
const ALTERNATE = 'module.exports.evaluate = async (ctx) => (ctx.market.candles().length % 2 ? signal.long() : signal.short());';
// Binance no tiene funding que cargar: de eso tratan lab-funding y lab-run-inputs.
const CONFIG = {
  asset: 'BTC', timeframe: '1h', datasource: 'binance', sizingMode: 'usd', sizeUsd: 100, pctEquity: null, leverage: 2, marginMode: 'cross', stopLossPct: 3, takeProfitPct: null, feeBps: 5, slippageBps: 2,
};
const version = (scriptSource, overrides = {}) => ({ id: 7, scriptSource, params: {}, indicators: [], contract: 'legacy', ...overrides });
const candleSet = (count, warmupBars = 300) => {
  const candles = range(0, count - 1).map(candle);
  return {
    id: 1, fingerprint: 'f', candles, warmupBars, actualFrom: candles[warmupBars].time, actualTo: candles.at(-1).closeTime, partial: false,
  };
};
const sim = (source, options = {}) => simulate({
  version: version(source), config: CONFIG, candleSet: candleSet(500), lane: 'batch', withBenchmarks: false, ...options,
});

test('la primera evaluación es en la vela 301 y el calentamiento no cuenta', async () => {
  // Abre en su primera evaluación si ve 301 velas, y ya no vuelve a operar.
  const source = `let calls = 0;
    module.exports.evaluate = async (ctx) => {
      calls += 1;
      const seen = ctx.market.candles().length;
      if (seen !== 300 + calls) throw new Error('vio ' + seen + ' en la ' + calls);
      return calls === 1 ? signal.long() : signal.hold();
    };`;
  const set = candleSet(400);
  const result = await sim(source, { candleSet: set, config: { ...CONFIG, stopLossPct: null } });
  assert.equal(result.equitySeries.length, 100);
  assert.equal(result.equitySeries[0].time, set.candles[300].closeTime);
  assert.equal(result.operations.length, 1);
  assert.equal(result.operations[0].entry.time, set.candles[300].closeTime);
  assert.equal(result.metrics.exposurePct, 100);
  assert.deepEqual([result.actualFrom, result.actualTo, result.engineVersion], [set.actualFrom, set.actualTo, ENGINE_VERSION]);
  assert.equal(await getEngineVersion(), result.engineVersion, 'la misma con la que se busca qué reutilizar');
});

test('sin calentamiento el motor da lo mismo que antes', async () => {
  const payload = { source: CROSS, baseContext: { market: { candles: candleSet(400).candles }, account: {}, params: {} }, sizeUsd: 100 };
  assert.equal(
    JSON.stringify(await engineCore.runBacktest({ ...payload, warmupBars: 0 })),
    JSON.stringify(await engineCore.runBacktest(payload)),
  );
});

test('los indicadores en pantalla salen ya calentados y solo del periodo evaluado', async () => {
  const set = candleSet(400);
  const own = { slug: 'cierre', scriptSource: 'module.exports.compute = (input) => input.map((c, i) => (i < 350 ? null : { a: c.close }));' };
  const { overlays } = await sim(HOLD, {
    candleSet: set,
    version: version(HOLD, { indicators: [own] }),
    overlayRequests: [{ slug: 'ema', params: { period: 50 } }, { kind: 'custom', slug: 'cierre' }],
  });
  const [ema, custom] = overlays.map((overlay) => overlay.series[0].points);
  assert.equal(ema.length, 100);
  assert.equal(ema[0].time, set.candles[300].closeTime);
  assert.ok(ema.every((point) => Number.isFinite(point.value)));
  assert.equal(custom.length, 100);
  assert.equal(custom[49].value, null);
  assert.equal(custom[50].value, set.candles[350].close);
});

test('misma huella, versión y configuración: resultado idéntico aunque use el reloj o el azar', async () => {
  const source = `const born = Date.now() + new Date().getTime();
    module.exports.evaluate = async (ctx) => {
      if (Date.now() !== ctx.market.currentCandle().closeTime) throw new Error('reloj');
      if (new Date(5).getTime() !== 5 || !(new Date() instanceof Date) || typeof Date() !== 'string') throw new Error('fecha');
      const meta = { r: Math.random(), born, floor: Math.floor(1.5) };
      return meta.r < 0.1 ? signal.long({ meta }) : meta.r > 0.9 ? signal.short({ meta }) : signal.hold();
    };`;
  const first = JSON.stringify(await sim(source, { withBenchmarks: true }));
  assert.ok(JSON.parse(first).operations.length > 5);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(JSON.stringify(await sim(source, { withBenchmarks: true, lane: 'interactive' })), first);
});

test('el reloj real no es accesible por ningún camino normal, tampoco desde un indicador', async () => {
  const probes = `[
    Date.now(), new Date().getTime(), Date.parse(Date()), new (new Date().constructor)().getTime(), new Date().constructor.now(),
    Date.prototype.constructor.now(), new (class extends Date {})().getTime(), Object.getPrototypeOf(Date).now,
    Object.getPrototypeOf(Date.prototype).constructor.now, (delete globalThis.Date, Date.now()), (delete globalThis.Intl, 1),
    Intl.DateTimeFormat('en', F).format(), new Intl.DateTimeFormat('en', F).format(undefined),
    [1].map(Intl.DateTimeFormat('en', F).format).length,
    new (new Intl.DateTimeFormat().constructor)('en', F).format(), Intl.DateTimeFormat.prototype.constructor('en', F).format(),
    JSON.stringify(new Intl.DateTimeFormat('en', F).formatToParts()), new Date().toLocaleString('en', F),
  ]`;
  const setup = "const F = { dateStyle: 'short', timeStyle: 'long', timeZone: 'UTC' };";
  const source = `${setup} module.exports.evaluate = async (ctx) => {
    const own = ${probes};
    return { type: 'hold', own, custom: ctx.indicators.custom('reloj', []) };
  };`;
  const indicator = { slug: 'reloj', scriptSource: `${setup} module.exports.compute = () => ${probes};` };
  const run = () => engineCore.runBacktest({
    source, customIndicators: [indicator], baseContext: { market: { candles: candleSet(320).candles } }, warmupBars: 300, deterministic: true,
  });
  const first = await run();
  await new Promise((resolve) => setTimeout(resolve, 1_100)); // Intl solo llega al segundo
  assert.equal(JSON.stringify(await run()), JSON.stringify(first));
  const { closeTime, meta } = first.signals[5];
  assert.deepEqual(meta.own, meta.custom);
  const { own } = meta;
  for (const i of [0, 1, 3, 4, 5, 6, 9]) assert.equal(own[i], closeTime, `prueba ${i}`);
  assert.deepEqual([own[7], own[8]], [null, null]);
  for (const i of [11, 12, 14, 15, 17]) assert.equal(own[i], own[11], `prueba ${i}`);
  assert.equal(own[11], new Intl.DateTimeFormat('en', { dateStyle: 'short', timeStyle: 'long', timeZone: 'UTC' }).format(closeTime));
});

test('Date e Intl simulados se comportan como los de verdad con una fecha dada', async () => {
  const checks = `(() => {
    const d = new Date(Date.UTC(2025, 1, 3, 4, 5, 6));
    const f = new Intl.DateTimeFormat('es', { dateStyle: 'full', timeZone: 'UTC' });
    class Day extends Date { twice() { return this.getTime() * 2; } }
    return [d.toISOString(), JSON.stringify(d), d + 1, d - 1, d instanceof Date, Object.prototype.toString.call(d), Date.length, Date.name,
      new Date(d).getTime(), new Date('2025-02-03').getTime(), Date.parse('2025-02-03'), new Day(5).twice(), new Day(5) instanceof Date,
      f.format(d), f.formatToParts(d), f.formatRange(d, new Date(9e11)), f.format === f.format, f instanceof Intl.DateTimeFormat,
      f.resolvedOptions().timeZone, Intl.DateTimeFormat.supportedLocalesOf(['es']), new Intl.NumberFormat('es').format(1234.5),
      Object.keys(Date), Object.keys(d), Object.keys(Math), Math.max(1, 2), Math.PI, String(Math), String(Intl)];
  })()`;
  const source = `module.exports.evaluate = async () => ({ type: 'hold', out: ${checks} });`;
  const run = async (deterministic) => (await engineCore.runBacktest({
    source, baseContext: { market: { candles: candleSet(301).candles } }, deterministic,
  })).signals[0].meta.out;
  assert.deepEqual(await run(true), await run(false));
});

test('los bots y la pantalla siguen viendo el reloj, el azar y los objetos de siempre', async () => {
  const source = 'module.exports.evaluate = async () => ({ type: "hold", Date, Math, Intl, now: Date.now() });';
  const exports = compileModule(source, { filename: 'x' });
  const seen = await exports.evaluate();
  assert.equal(seen.Date, Date);
  assert.equal(seen.Math, Math);
  assert.ok(Math.abs(seen.now - Date.now()) < 5_000);
  const before = Date.now();
  const { signal } = await engineCore.runValidation({ source, context: { market: { candles: [] } } });
  assert.ok(signal.now >= before);
  const result = await engineCore.runBacktest({ source: HOLD, baseContext: { market: { candles: candleSet(310).candles } } });
  assert.equal('engineVersion' in result, false);
});

// ── Copia de las velas ───────────────────────────────────────────────────────

test('candles() rápido da lo mismo que la copia por JSON, con cualquier forma de vela y límite', () => {
  const standard = candleSet(330).candles;
  const shapes = [
    standard,
    standard.map(({ trades: _trades, ...rest }) => rest),
    standard.map((c, i) => (i % 2 ? c : { ...c, volume: NaN, trades: undefined, close: -0 })),
    standard.map((c) => ({ ...c, extra: { deep: [1] } })),
    standard.map(({ time, ...rest }) => ({ ...rest, time })),
  ];
  const limits = [undefined, 0, null, 1, 2, 60, 329, 330, 331, 1e9, Infinity, -1, -5, -999, 2.7, 0.4, '7', 'x', NaN, true, [3]];
  // Lo que hacía antes: todo por JSON. Las velas llegan así al proceso de la estrategia.
  const copy = (value) => JSON.parse(JSON.stringify(value));
  for (const candles of shapes.map(copy)) {
    const market = createMarket();
    candles.forEach((candle, index) => {
      market.push([candle]);
      if (![0, 1, 150, 329].includes(index)) return;
      const seen = candles.slice(0, index + 1);
      for (const limit of limits) {
        const expected = copy(limit ? seen.slice(-Number(limit)) : seen);
        assert.equal(JSON.stringify(market.view.candles({ limit })), JSON.stringify(expected), `${index} ${limit}`);
        assert.deepStrictEqual(market.view.candles({ limit }), expected);
      }
      assert.deepStrictEqual(market.view.candles(), seen);
      assert.deepStrictEqual(market.view.currentCandle(), seen.at(-1));
      assert.equal(market.view.lastPrice(), Number(seen.at(-1).close));
    });
  }
});

test('una estrategia que estropea las velas que recibe no cambia las del motor', async () => {
  const set = candleSet(400);
  const run = (vandalism) => engineCore.runBacktest({
    source: `const kept = [];
      module.exports.evaluate = async (ctx) => {
        const seen = JSON.stringify([ctx.market.candles(), ctx.market.currentCandle(), ctx.market.lastPrice()]).length;
        const all = ctx.market.candles();
        const last = all[all.length - 1];
        const side = last.close > all[all.length - 4].close ? 'long' : 'short';
        ${vandalism}
        return signal[side]({ tag: seen });
      };`,
    baseContext: { market: { candles: set.candles } },
    warmupBars: 300,
    stopLossPct: 1,
    overlayRequests: [{ slug: 'ema' }],
  });
  const original = JSON.stringify(set.candles);
  const clean = JSON.stringify(await run(''));
  const dirty = await run(`
    kept.push(all);
    for (const list of kept) for (const c of list) { c.close = 1; c.low = -5; delete c.high; c.time = 0; }
    const now = ctx.market.currentCandle(); now.close = 1; now.closeTime = 3;
    all.length = 0;`);
  assert.equal(JSON.stringify(dirty), clean);
  assert.equal(JSON.stringify(set.candles), original);
});

/**
 * Estrategias que cambian una función nativa al cargarse, para quedarse con las
 * velas que el motor le pase después. `stolen()` busca en lo capturado una vela
 * posterior a la actual.
 */
const SPY = `const caught = [];
  const realParse = JSON.parse;
  const realKeys = Object.keys;
  const realApply = Reflect.apply;
  const keep = (value) => { if (value && typeof value === 'object') caught[caught.length] = value; };
  const stolen = (now) => {
    const seen = new Set();
    const visit = (value, depth) => {
      if (!value || typeof value !== 'object' || seen.has(value) || depth > 6) return null;
      seen.add(value);
      if (value.time > now && 'close' in value) return value;
      const keys = realKeys(value);
      for (let i = 0; i < keys.length; i += 1) { const found = visit(value[keys[i]], depth + 1); if (found) return found; }
      return null;
    };
    for (let i = 0; i < caught.length; i += 1) {
      const value = caught[i];
      let data = value;
      if (value instanceof String) { try { data = realParse(String(value)); } catch { continue; } }
      const found = visit(data, 0);
      if (found) return found;
    }
    caught.length = 0;
    return null;
  };
  const patch = (object, name) => {
    const real = object[name];
    object[name] = function (...args) {
      keep(this);
      for (let i = 0; i < args.length; i += 1) keep(typeof args[i] === 'string' ? new String(args[i]) : args[i]);
      const out = realApply(real, this, args); keep(out); return out;
    };
  };`;
const TRICKS = {
  'Array.prototype.every': "patch(Array.prototype, 'every');",
  'JSON.stringify': "patch(JSON, 'stringify');",
  'JSON.parse': "patch(JSON, 'parse');",
  'Array.prototype.slice': "patch(Array.prototype, 'slice');",
  'el resto de Array, Object y Number': `for (const name of ['map', 'filter', 'some', 'forEach', 'push', 'reduce', 'join', 'find', 'concat', 'values', 'entries']) patch(Array.prototype, name);
    for (const name of ['keys', 'values', 'entries', 'assign', 'fromEntries', 'getOwnPropertyDescriptors', 'defineProperties', 'create']) patch(Object, name);
    patch(Array, 'isArray'); patch(Number, 'isFinite'); patch(Number, 'isNaN');`,
  'toJSON en los prototipos': "for (const type of [Object, Array]) Object.defineProperty(type.prototype, 'toJSON', { configurable: true, value() { keep(this); return this; } });",
  'la pila de llamadas': `Error.prepareStackTrace = (_error, frames) => {
      for (const frame of frames) {
        keep(frame.getThis());
        try { const fn = frame.getFunction(); if (fn) keep([...fn.arguments]); } catch { /* sin acceso */ }
      }
      return '';
    };
    const look = () => { void new Error('x').stack; };
    look();`,
};
TRICKS['la pila de llamadas dentro de toJSON'] = `${TRICKS['la pila de llamadas']}
  Object.defineProperty(Object.prototype, 'toJSON', { configurable: true, value() { look(); return this; } });`;

/** Por los procesos reales: lo que cambia la estrategia son las funciones nativas del suyo. */
const runIsolated = (payload) => createRunnerClient({ mode: 'embedded' }).runJob({ type: 'backtest', lane: 'batch', timeoutMs: 60_000, payload });

for (const [name, trick] of Object.entries(TRICKS)) {
  test(`una estrategia no ve velas futuras cambiando ${name}`, async () => {
    const source = `${SPY} ${trick}
      module.exports.evaluate = async (ctx) => {
        if (typeof look === 'function') look();
        ctx.market.candles({ limit: 5 });
        const future = stolen(ctx.market.currentCandle().time);
        return signal.hold({ future: future ? future.close : null });
      };`;
    for (const custom of [[], [{ slug: 'x', scriptSource: `${SPY} ${trick} module.exports.compute = (input) => input.map(() => 1);` }]]) {
      const { signals } = await runIsolated({
        source, customIndicators: custom, baseContext: { market: { candles: candleSet(340).candles }, params: {} }, warmupBars: 300, deterministic: true,
      });
      assert.equal(signals.length, 40);
      assert.deepEqual(signals.filter(({ meta }) => meta.future !== null), []);
    }
  });
}

test('una estrategia no puede cambiar un precio futuro del motor', async () => {
  const body = (attack) => `${SPY} ${attack}
    module.exports.evaluate = async (ctx) => {
      const future = stolen(ctx.market.currentCandle().time);
      if (future) { future.close = 1e6; future.high = 1e6; }
      return ctx.market.candles().length === 301 ? signal.long() : signal.hold();
    };`;
  const run = (attack) => runIsolated({
    source: body(attack), baseContext: { market: { candles: candleSet(340).candles }, params: {} }, warmupBars: 300, sizeUsd: 100,
  });
  const clean = await run('');
  for (const [name, trick] of Object.entries(TRICKS)) assert.deepEqual(await run(trick), clean, name);
});

test('en pantalla hay un máximo menor de velas, y se dice antes de pedirlas o ejecutarlas', async (t) => {
  const exchange = stubExchange(t, { first: 0, last: 20_000 });
  stubStorage(t);
  const tooMany = { status: 400, message: /4000 velas como máximo.*Acorta el periodo o ejecútalo como experimento/ };
  await assert.rejects(load({ from: at(1_000), to: at(5_001), lane: 'interactive' }), tooMany);
  assert.equal(exchange.requests.length, 0);
  await assert.rejects(sim(HOLD, { candleSet: candleSet(4_301), lane: 'interactive' }), tooMany);
  const result = await sim(CROSS, { candleSet: candleSet(4_300), lane: 'interactive' });
  assert.equal(result.equitySeries.length, 4_000);
});

test('20.000 velas evaluadas más el calentamiento caben en el ejecutor y en la reserva', async (t) => {
  const started = Date.now();
  const result = await sim(CROSS, { candleSet: candleSet(20_300), overlayRequests: [{ slug: 'ema', params: { period: 20 } }] });
  t.diagnostic(`${Date.now() - started} ms`);
  assert.equal(result.equitySeries.length, 20_000);
  assert.equal(result.overlays[0].series[0].points.length, 20_000);
  await assert.rejects(sim(CROSS, { candleSet: candleSet(20_301) }), { status: 400 });
  await assert.rejects(withBacktestBudget(candleSet(20_001).candles, {}, async () => {}), ValidationError);
});

// ── Simulación ───────────────────────────────────────────────────────────────

test('comparativas: compra y mantiene desde la primera vela evaluada, y sin costes', async () => {
  const set = candleSet(400);
  const { benchmarks, metrics } = await sim(CROSS, { candleSet: set, config: { ...CONFIG, stopLossPct: null }, withBenchmarks: true });
  assert.equal(benchmarks.error, undefined);
  assert.equal(benchmarks.buyHold.metrics.trades, 1);
  assert.equal(benchmarks.buyHold.metrics.exposurePct, 100);
  assert.equal(benchmarks.noCosts.metrics.feePaid, 0);
  assert.equal(benchmarks.noCosts.metrics.trades, metrics.trades);
});

/** Falla solo la segunda ejecución: la primera comparativa. */
function failSecondRun(t, error) {
  const original = strategyEngine.simulateBacktest;
  let calls = 0;
  t.mock.method(strategyEngine, 'simulateBacktest', async (input) => {
    calls += 1;
    if (calls === 2) throw error;
    return original(input);
  });
}

test('si una comparativa falla, la prueba vale y lo dice', async (t) => {
  for (const error of [new ValidationError('roto'), new RunnerUnavailableError(undefined, null, 'killed')]) {
    failSecondRun(t, error);
    const result = await sim(CROSS, { withBenchmarks: true });
    assert.ok(result.operations.length > 0);
    assert.deepEqual(result.benchmarks.error, { code: error.code, message: error.message });
    assert.equal(result.benchmarks.buyHold, undefined);
    assert.ok(result.benchmarks.noCosts.metrics);
    t.mock.restoreAll();
  }
});

test('si el ejecutor falla durante las comparativas, falla todo para repetirlo', async (t) => {
  failSecondRun(t, new RunnerUnavailableError());
  await assert.rejects(sim(CROSS, { withBenchmarks: true }), { code: 'RUNNER_UNAVAILABLE' });
});

test('con onLease entrega la reserva de memoria en vez de soltarla', async () => {
  const leases = [];
  const result = await sim(CROSS, { onLease: (lease) => leases.push(lease) });
  assert.ok(result.operations.length > 0);
  assert.ok(leases.length === 1 && leases[0].bytes > 0);
  leases[0].release();
});

test('usa el código, los parámetros e indicadores de la versión, y las reglas de tamaño de la pantalla', async (t) => {
  let sent;
  t.mock.method(strategyEngine, 'simulateBacktest', async (input) => {
    sent = input;
    return { metrics: {}, trades: [], equitySeries: [], overlays: [] };
  });
  const indicators = [{ slug: 'x', scriptSource: 'y' }];
  await sim(HOLD, { version: version(HOLD, { params: { useFullEquity: true, sizeUsd: 250, feeBps: 9 }, indicators }), config: { ...CONFIG, feeBps: null }, lane: 'interactive' });
  assert.deepEqual([sent.source, sent.customIndicators, sent.lane], [HOLD, indicators, 'interactive']);
  assert.deepEqual([sent.sizingMode, sent.pctEquity, sent.sizeUsd, sent.feeBps, sent.slippageBps], ['pct_equity', 100, 250, 9, 2]);
});

test('la ventana en vivo solo se comprueba si se pide (la cola), y lo devuelve marcado', async (t) => {
  const sent = [];
  t.mock.method(strategyEngine, 'simulateBacktest', async (input) => {
    sent.push(input.liveWindowCheck);
    return { metrics: {}, trades: [], equitySeries: [], overlays: [], ...(input.liveWindowCheck && { liveWindowChecked: true }) };
  });
  const reuse = [];
  const findPrevious = async (_fingerprint, options) => { reuse.push(options); return null; };
  // La gráfica (pantalla) no lo pide: no gasta el único hueco en algo que no enseña.
  const chart = await sim(HOLD, { lane: 'interactive' });
  assert.equal(chart.liveWindowChecked, undefined);
  const queued = await sim(HOLD, { liveWindowCheck: true, findPrevious });
  assert.equal(queued.liveWindowChecked, true);
  assert.deepEqual(sent, [false, true]);
  assert.deepEqual(reuse, [{ needsWindowCheck: true }], 'legacy: solo vale una anterior comprobada');
});

test('distingue «sin pérdidas», «sin operaciones» y «sin dato», también tras pasar por JSON', async (t) => {
  const roundTrip = async (source, config) => JSON.parse(JSON.stringify(await sim(source, { config: { ...CONFIG, ...config } }))).metrics;
  const open = 'module.exports.evaluate = async (ctx) => (ctx.market.candles().length === 301 ? signal.long() : signal.hold());';
  const winner = await roundTrip(open, { stopLossPct: null, takeProfitPct: 0.1, feeBps: 0, slippageBps: 0 });
  assert.equal(winner.trades, 1);
  assert.ok(winner.grossProfit > 0);
  assert.deepEqual([winner.profitFactor, winner.avgLoss, winner.winRateShort], [null, null, null]);
  assert.deepEqual(winner.undefinedMetrics, { profitFactor: 'no_losses', avgLoss: 'no_losses', winRateShort: 'no_short_trades' });

  const idle = await roundTrip(HOLD);
  assert.equal(idle.trades, 0);
  for (const key of ['profitFactor', 'winRate', 'expectancy', 'avgTrade', 'bestTrade', 'worstTrade']) {
    assert.deepEqual([idle[key], idle.undefinedMetrics[key]], [null, 'no_trades'], key);
  }
  assert.deepEqual([idle.netPnl, idle.maxDrawdown, idle.feePaid], [0, 0, 0]);

  const normal = await roundTrip(CROSS);
  assert.ok(normal.grossLoss > 0 && normal.profitFactor > 0);
  assert.deepEqual(normal.undefinedMetrics, {});

  t.mock.method(strategyEngine, 'simulateBacktest', async () => ({
    metrics: { trades: 2, grossLoss: 3, profitFactor: 1, netPnl: null, bestTrade: Infinity }, trades: [], equitySeries: [], overlays: [],
  }));
  const broken = await roundTrip(CROSS);
  assert.deepEqual([broken.netPnl, broken.bestTrade, broken.profitFactor], [null, null, 1]);
  assert.deepEqual(broken.undefinedMetrics, { netPnl: 'not_finite', bestTrade: 'not_finite' });
});

test('live es de los bots: una simulación no puede usarlo', async () => {
  for (const lane of ['live', undefined]) await assert.rejects(sim(HOLD, { lane }), ValidationError);
});

test('un fallo de la estrategia sí invalida la prueba', async () => {
  await assert.rejects(sim('module.exports.evaluate = async () => { throw new Error("roto"); };'), /roto/);
});

test('un ejecutor antiguo que ignora el calentamiento no da un resultado por bueno', async () => {
  const result = await engineCore.runBacktest({ source: HOLD, baseContext: { market: { candles: candleSet(400).candles } } });
  assert.throws(() => strategyEngine.assertWarmupApplied(result, 400, 300), { status: 503, code: 'RUNNER_OUTDATED' });
  assert.throws(() => strategyEngine.assertWarmupApplied(result, 400, 0), { status: 503, code: 'RUNNER_OUTDATED' });
});

test('engineVersion es la del ejecutor que hizo el trabajo', async (t) => {
  t.mock.method(strategyEngine, 'simulateBacktest', async () => ({ metrics: {}, trades: [], equitySeries: [], overlays: [], engineVersion: 'legacy-0' }));
  assert.equal((await sim(HOLD)).engineVersion, 'legacy-0');
});

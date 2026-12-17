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
const engineCore = require('../src/services/strategy-engine.core');
const { withBacktestBudget } = require('../src/services/backtest-budget');
const { RunnerUnavailableError, ValidationError } = require('../src/errors/app-error');
const { getCandleSet, loadCandleSet } = require('../src/services/lab/candle-sets.service');
const { ENGINE_VERSION, simulate } = require('../src/services/lab/simulation.service');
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
function stubExchange(t, { first, last, holes = () => false, cap = 5000, keep = 'newest', fail }) {
  hlWeightBudget.events.length = 0;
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
    if (fail) return { data: fail };
    let rows = [];
    const from = Math.max(first, Math.floor((req.startTime - T0) / HOUR));
    const to = Math.min(last, Math.floor((req.endTime - T0) / HOUR));
    for (let bar = from; bar <= to; bar += 1) {
      const c = candle(bar);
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

test('cede el cupo de la API a las coberturas: espera, y si no baja, lo dice', async (t) => {
  const exchange = stubExchange(t, { first: 0, last: 100 });
  const original = { ...hyperliquid._limits };
  t.after(() => { Object.assign(hyperliquid._limits, original); hlWeightBudget.events.length = 0; });
  Object.assign(hyperliquid._limits, { pollMs: 5, maxWaitMs: 60 });
  hlWeightBudget.record('meta', { weightOverride: 590 });
  await assert.rejects(history(0, 100), { status: 429 });
  assert.equal(exchange.requests.length, 0);
  Object.assign(hyperliquid._limits, { maxWaitMs: 5_000 });
  const pending = history(0, 100);
  setTimeout(() => { hlWeightBudget.events.length = 0; }, 30);
  assert.equal((await pending).length, 101);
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
  const day = 24 * HOUR;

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
  const { partial, ...rest } = a;
  assert.equal(partial, false);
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
const CONFIG = {
  asset: 'BTC', timeframe: '1h', datasource: 'hyperliquid', sizingMode: 'usd', sizeUsd: 100, pctEquity: null, leverage: 2, marginMode: 'cross', stopLossPct: 3, takeProfitPct: null, feeBps: 5, slippageBps: 2,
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
  assert.equal(ENGINE_VERSION, 'legacy-1');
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

test('distingue «sin pérdidas», «sin operaciones» y «sin dato», también tras pasar por JSON', async (t) => {
  const roundTrip = async (source, config) => JSON.parse(JSON.stringify(await sim(source, { config: { ...CONFIG, ...config } }))).metrics;
  const open = 'module.exports.evaluate = async (ctx) => (ctx.market.candles().length === 301 ? signal.long() : signal.hold());';
  const winner = await roundTrip(open, { stopLossPct: null, takeProfitPct: 0.1, feeBps: 0, slippageBps: 0 });
  assert.equal(winner.trades, 1);
  assert.ok(winner.grossProfit > 0);
  assert.deepEqual([winner.profitFactor, winner.undefinedMetrics], [null, { profitFactor: 'no_losses' }]);

  const idle = await roundTrip(HOLD);
  assert.deepEqual([idle.trades, idle.profitFactor, idle.undefinedMetrics], [0, null, { profitFactor: 'no_trades' }]);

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
});

/** Contrato `v2`: lo que declara una estrategia, lo que ve en cada vela y lo que devuelve. */
const test = require('node:test');
const assert = require('node:assert/strict');

const { readDefinition, resolveParams } = require('../src/strategy-runner/contract/params');
const { createSeriesCursor, createSeriesView } = require('../src/strategy-runner/contract/series-view');
const strategyEngine = require('../src/services/strategy-engine.service');
const { runBacktest, runDescription, runValidation } = require('./helpers/strategy-engine');

const HOUR = 3_600_000;
const MARKET = { szDecimals: 4, minOrderUsd: 10 };

const candle = (index, close, { step = HOUR, high = close + 1, low = close - 1 } = {}) => ({
  time: index * step, closeTime: (index + 1) * step, open: close, high, low, close, volume: 1,
});
const series = (count, close = (i) => 100 + i, options) => Array.from({ length: count }, (_, i) => candle(i, close(i), options));

const v2 = (body, declared = '') => `${declared}\nmodule.exports.onBar = function onBar(ctx) { ${body} };`;
const payload = (source, candles, { params = {}, ...rest } = {}) => ({
  contract: 'v2', source, baseContext: { market: { candles }, params }, market: MARKET, sizeUsd: 1_000, ...rest,
});
const run = (source, candles, options) => runBacktest(payload(source, candles, options));
const describe = (source) => runDescription({ source });
const at = (index, intents) => `if (ctx.bar.closeTime === ${(index + 1) * HOUR}) return ${JSON.stringify(intents)};`;

// --- Lo que declara -----------------------------------------------------------

test('describe distingue legacy de v2 y completa lo que falta', async () => {
  const none = { extra: [], warmup: 300 };
  assert.deepEqual(await describe('module.exports.evaluate = async () => signal.hold();'), { contract: 'legacy', data: none, params: {}, plots: {} });
  assert.deepEqual(await describe(v2('return [];')), { contract: 'v2', data: none, params: {}, plots: {} });
  const declared = `
    module.exports.data = { extra: [{ timeframe: '4h' }, { asset: 'BTC', timeframe: '1d' }], warmup: 50 };
    module.exports.params = {
      rapida: { type: 'integer', default: 9, min: 2, max: 50, step: 1 },
      factor: { type: 'number', default: 1.5 },
      cortos: { type: 'boolean', default: false },
      modo: { type: 'choice', default: 'a', options: ['a', 'b'] },
    };
    module.exports.plots = { media: { pane: 'price', color: '#aabbcc' }, fuerza: { pane: 'separate' } };`;
  const definition = await describe(v2('return [];', declared));
  assert.deepEqual(definition.data, { extra: [{ timeframe: '4h' }, { asset: 'BTC', timeframe: '1d' }], warmup: 50 });
  assert.deepEqual(Object.keys(definition.params), ['rapida', 'factor', 'cortos', 'modo']);
  assert.deepEqual(definition.plots.media, { pane: 'price', color: '#aabbcc' });
  // El mismo recorrido por los procesos reales y el esquema del servidor.
  assert.deepEqual(await strategyEngine.describeStrategy({ source: v2('return [];', declared) }), definition);
  await assert.rejects(describe('module.exports = {};'), /onBar\(ctx\) o async function evaluate/);
  await assert.rejects(describe('module.exports = { onBar() {}, evaluate() {} };'), /no las dos/);
});

test('cada límite de lo declarado se rechaza con su mensaje', () => {
  const read = (declared) => readDefinition({ hasOnBar: true, ...declared });
  const params = (definition) => ({ params: { p: definition } });
  const times = (count, make) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`n${i}`, make]));
  const extra = (count) => ['1m', '5m', '15m', '1h', '4h'].slice(0, count).map((timeframe) => ({ timeframe }));
  for (const declared of [{ data: { extra: extra(4) } }, { data: { warmup: 1 } }, { data: { warmup: 1_000 } }, { plots: times(10, { pane: 'price' }) }]) read(declared);
  const cases = [
    [{ data: { extra: extra(5) } }, /4 series como máximo/],
    [{ data: { extra: [{ timeframe: '7m' }] } }, /timeframe debe ser/],
    [{ data: { extra: [{ asset: 'a b', timeframe: '1h' }] } }, /asset no es válido/],
    [{ data: { extra: [{ timeframe: '1h' }, { timeframe: '1h' }] } }, /repite/],
    ...[0, 1_001, 2_000, 1.5, '300', null].map((warmup) => [{ data: { warmup } }, /warmup debe ser un entero de 1 a 1000: en real solo se cargan 1000 velas/]),
    [{ data: [] }, /data debe ser un objeto/],
    [{ data: { calentamiento: 3 } }, /campo que no existe: calentamiento/],
    [{ plots: times(11, { pane: 'price' }) }, /10 como máximo/],
    [{ plots: { a: { pane: 'abajo' } } }, /pane debe ser/],
    [{ plots: { a: { pane: 'price', color: 'url(x)' } } }, /color/],
    [{ plots: { constructor: { pane: 'price' } } }, /nombre/],
    [JSON.parse('{"params":{"__proto__":{"type":"boolean","default":true}}}'), /nombre/],
    [params({ type: 'texto', default: 'a' }), /type debe ser/],
    [params({ type: 'number' }), /default debe ser un número/],
    [params({ type: 'number', default: null }), /default debe ser un número/],
    [params({ type: 'integer', default: 1.5 }), /entero/],
    [params({ type: 'number', default: 5, min: 6 }), /6 como mínimo/],
    [params({ type: 'number', default: 5, min: 6, max: 1 }), /min no puede/],
    [params({ type: 'number', default: 5, step: 0 }), /step/],
    [params({ type: 'boolean', default: 1 }), /true o false/],
    [params({ type: 'choice', default: 'c', options: ['a', 'b'] }), /debe ser una de: a, b/],
    [params({ type: 'choice', default: 'a', options: [] }), /options/],
    [params({ type: 'choice', default: 'a', options: ['a', 'a'] }), /options/],
  ];
  for (const [declared, message] of cases) assert.throws(() => read(declared), message, JSON.stringify(declared));
});

test('los parámetros toman su valor inicial y se rechazan fuera de rango', async () => {
  const definitions = { n: { type: 'integer', default: 3, min: 1, max: 5 }, b: { type: 'boolean', default: true } };
  assert.deepEqual(resolveParams(definitions, undefined), { n: 3, b: true });
  assert.deepEqual(resolveParams(definitions, { n: 5 }), { n: 5, b: true });
  for (const [values, message] of [[{ n: 6 }, /n debe ser 5 como máximo/], [{ n: '3' }, /número/], [{ otro: 1 }, /no tiene el parámetro otro/], [{ n: null }, /número/]]) {
    assert.throws(() => resolveParams(definitions, values), message);
  }
  const source = v2('ctx.state.n = ctx.params.n; ctx.plot("n", ctx.params.n); return [];', `module.exports.params = ${JSON.stringify(definitions)}; module.exports.plots = { n: { pane: 'price' } };`);
  assert.equal((await run(source, series(2), { params: { n: 4 } })).plots[0].points[0].value, 4);
  await assert.rejects(run(source, series(2), { params: { n: 9 } }), /5 como máximo/);
});

// --- Lo que ve ------------------------------------------------------------------

test('una vela superior solo se ve cuando ha cerrado', async () => {
  const base = series(10);
  const higher = series(3, (i) => 1_000 + i, { step: 4 * HOUR });
  const source = v2(`
    const [last] = ctx.candles(1, { timeframe: '4h' });
    ctx.plot('cierre', last ? last.close : null);
    return [];`, "module.exports.data = { extra: [{ timeframe: '4h' }] }; module.exports.plots = { cierre: { pane: 'price' } };");
  const result = await run(source, base, { extraSeries: [{ timeframe: '4h', candles: higher }] });
  // La primera de 4 h cierra con la cuarta de 1 h; la tercera sigue abierta al acabar.
  assert.deepEqual(result.plots[0].points.map(({ time, value }) => [time / HOUR, value]), [[4, 1000], [5, 1000], [6, 1000], [7, 1000], [8, 1001], [9, 1001], [10, 1001]]);
  for (const extraSeries of [undefined, [], [{ timeframe: '1d', candles: higher }], [{ timeframe: '4h', asset: 'BTC', candles: higher }]]) {
    await assert.rejects(run(source, base, { extraSeries }), /Faltan las velas de 4h/);
  }
});

test('la estrategia nunca recibe una vela futura, cuántas quedan ni el resultado', async () => {
  const candles = series(30);
  const extra = [{ timeframe: '4h', candles: series(8, () => 5, { step: 4 * HOUR }) }];
  const declared = "module.exports.data = { extra: [{ timeframe: '4h' }], warmup: 5 };";
  const collect = async (job) => {
    const messages = [];
    await runBacktest(job, { onMessage: (message) => messages.push(message) });
    return messages;
  };
  const legacy = {
    source: 'module.exports.evaluate = async () => signal.long();',
    baseContext: { market: { candles }, account: {}, params: { a: 1 }, secreto: undefined },
    overlayRequests: [{ slug: 'ema' }], sizeUsd: 123_456, feeBps: 7, stopLossPct: 3, warmupBars: 10,
  };
  for (const messages of [await collect(legacy), await collect(payload(v2('return [];', declared), candles, { extraSeries: extra, warmupBars: 10 }))]) {
    const evaluations = messages.filter(({ op }) => op === 'evaluate');
    assert.equal(evaluations.length, 20);
    for (const message of evaluations) {
      const received = [...message.candles, ...(message.extra ?? []).flat()];
      assert.ok(received.every(({ closeTime }) => closeTime <= message.now));
    }
    const [load] = messages;
    assert.equal(load.op, 'load');
    // De la carga solo sale la hora de la primera vela evaluada, como hasta ahora.
    assert.deepEqual(Object.keys(load).filter((key) => !['seq', 'op', 'source', 'contract', 'indicators', 'timeout', 'deterministic', 'now', 'context'].includes(key)), []);
    const text = JSON.stringify(load);
    for (const hidden of ['123456', 'feeBps', 'stopLoss', 'candles', 'warmupBars', 'overlay', 'market']) assert.ok(!text.includes(hidden), hidden);
  }
});

test('el cursor se para en la primera vela que aún no ha cerrado', () => {
  const cursor = createSeriesCursor([{ closeTime: 1 }, { closeTime: 5 }, { closeTime: 2 }, {}]);
  assert.equal(cursor.advance(0).length, 0);
  assert.equal(cursor.advance(2).length, 1);
  assert.equal(cursor.advance(2).length, 0);
  assert.equal(cursor.advance(9).length, 2);
  assert.equal(cursor.advance(99).length, 0);
});

test('ctx.candles da copias de las últimas velas, sin pasar del calentamiento', async () => {
  const view = createSeriesView(3);
  for (let i = 0; i < 20; i += 1) view.push([{ i }]);
  assert.deepEqual(view.last(), [{ i: 17 }, { i: 18 }, { i: 19 }]);
  assert.deepEqual(view.last(2), [{ i: 18 }, { i: 19 }]);
  view.last(1)[0].i = 'cambiada';
  assert.deepEqual(view.last(1), [{ i: 19 }]);
  for (const limit of [0, -1, 1.5, '2', null]) assert.throws(() => view.last(limit), /entero mayor que 0/);
  await assert.rejects(run(v2("ctx.candles(1, { timeframe: '1d' });"), series(2)), /no está declarada en data.extra/);
});

test('ctx lleva posición, capital y velas desde la entrada', async () => {
  const source = v2(`
    ctx.state.vistas = [...(ctx.state.vistas || []), [ctx.position && ctx.position.side, ctx.barsSinceEntry, Math.round(ctx.equity)]];
    if (ctx.bar.close === 103) { throw new Error(JSON.stringify(ctx.state.vistas) + JSON.stringify(ctx.position)); }
    return ctx.position ? [] : [{ kind: 'open', side: 'long', stop: 50, reason: 'x' }];`);
  await assert.rejects(run(source, series(5)), (error) => {
    assert.ok(error.message.startsWith('[[null,null,1000],["long",1,1010],["long",2,1020],["long",3,1030]]'), error.message);
    assert.ok(error.message.endsWith('{"side":"long","qty":10,"entryPrice":100,"entryTime":3600000,"stop":50,"takeProfit":null}'), error.message);
    return true;
  });
});

test('con v2 la hora y el azar no dependen de cuándo se ejecuta', async () => {
  const source = v2("ctx.plot('hora', Date.now()); ctx.plot('azar', Math.random()); return [];", "module.exports.plots = { hora: { pane: 'separate' }, azar: { pane: 'separate' } };");
  const [first, second] = [await run(source, series(5)), await run(source, series(5))];
  assert.deepEqual(first, second);
  assert.ok(first.plots[0].points.every(({ time, value }) => time === value));
});

// --- Lo que devuelve --------------------------------------------------------------

test('state pasa de vela a vela y solo admite JSON de hasta 16 KB', async () => {
  const counter = v2("ctx.state.n = (ctx.state.n || 0) + 1; ctx.plot('n', ctx.state.n); return [];", "module.exports.plots = { n: { pane: 'price' } };");
  assert.deepEqual((await run(counter, series(4))).plots[0].points.map(({ value }) => value), [1, 2, 3, 4]);
  const cases = [
    ["ctx.state.t = 'x'.repeat(16 * 1024);", /state ocupa 17 KB y el máximo es 16 KB/],
    ['ctx.state.m = new Map();', /state\.m no se puede guardar/],
    ['ctx.state.a = { f() {} };', /state\.a\.f no se puede guardar/],
    ['ctx.state.b = [1, 10n];', /state\.b\[1\] no se puede guardar/],
    ['ctx.state.c = ctx.state;', /no puede contenerse/],
    ['ctx.state.n = NaN;', /state\.n es NaN/],
    ['ctx.state = null;', /state debe ser un objeto/],
    ['ctx.state = [1];', /state debe ser un objeto/],
  ];
  for (const [body, message] of cases) await assert.rejects(run(v2(`${body} return [];`), series(2)), message);
  await run(v2("ctx.state = { t: 'x'.repeat(16 * 1024 - 8), u: undefined }; return [];"), series(2));
});

test('plot solo acepta líneas declaradas y números; sin valor deja un hueco', async () => {
  const declared = "module.exports.plots = { a: { pane: 'price', color: '#010203' } };";
  const result = await run(v2("ctx.plot('a', ctx.bar.close === 101 ? NaN : ctx.bar.close); return [];", declared), series(3));
  assert.deepEqual(result.plots, [{ name: 'a', pane: 'price', color: '#010203', points: [{ time: HOUR, value: 100 }, { time: 3 * HOUR, value: 102 }] }]);
  await assert.rejects(run(v2("ctx.plot('b', 1);", declared), series(2)), /"b" no está declarada en plots/);
  await assert.rejects(run(v2("ctx.plot('a', '1');", declared), series(2)), /necesita un número/);
  await assert.rejects(run(v2("ctx.plot('a', Infinity);", declared), series(2)), /necesita un número/);
});

test('abrir, reducir, mover el stop y cerrar dan operaciones con sus importes', async () => {
  const candles = series(8, (i) => [100, 110, 120, 130, 140, 90, 90, 90][i]);
  Object.assign(candles[5], { open: 140, high: 141 }); // baja hasta el stop dentro de la vela
  const source = v2(`
    ${at(0, [{ kind: 'open', side: 'long', size: { usd: 1_000 }, stop: 80, reason: 'entrada' }])}
    ${at(1, [{ kind: 'close', fraction: 0.5, reason: 'mitad' }])}
    ${at(2, [{ kind: 'protect', stop: 115, reason: 'subir' }])}
    return [];`);
  const { trades, signals, metrics } = await run(source, candles);
  assert.deepEqual(trades[0].fills.map(({ reason, qty, price, pnl }) => [reason, qty, price, pnl]), [['mitad', 5, 110, 50], ['stop_loss', 5, 115, 75]]);
  assert.deepEqual([trades[0].qty, trades[0].exitPrice, trades[0].pnl, trades[0].reason], [10, 112.5, 125, 'stop_loss']);
  assert.deepEqual([metrics.netPnl, metrics.trades, metrics.winRate], [125, 1, 100]);
  assert.deepEqual(signals.map(({ type, action }) => `${type} ${action}`).slice(0, 4), ['long open_long', 'hold reduce', 'hold set_protection', 'hold hold']);
  assert.deepEqual(trades.map(({ positionId }) => positionId), ['pos-1']);
  assert.deepEqual(trades[0].riskHistory.map(({ stopPrice }) => stopPrice), [80, 115]);

  // La misma vela, si ya abre por debajo del stop: se vende a la apertura.
  Object.assign(candles[5], { open: 90, high: 91 });
  const gap = await run(source, candles);
  assert.deepEqual(gap.trades[0].fills.map(({ reason, qty, price, pnl }) => [reason, qty, price, pnl]), [['mitad', 5, 110, 50], ['stop_loss', 5, 90, -50]]);
});

test('invertir, y lo rechazado queda en la vela sin parar la prueba', async () => {
  const source = v2(`
    ${at(0, [{ kind: 'open', side: 'long', reason: 'a' }])}
    ${at(1, [{ kind: 'reverse', side: 'short', reason: 'b' }])}
    ${at(2, [{ kind: 'open', side: 'short', reason: 'c' }, { kind: 'explotar' }])}
    ${at(3, [{ kind: 'close', fraction: 0.001, reason: 'd' }])}
    return undefined;`);
  const { trades, signals } = await run(source, series(6));
  assert.deepEqual(trades.map(({ side, reason }) => [side, reason]), [['long', 'b'], ['short', 'end_of_range']]);
  assert.equal(signals[1].action, 'reverse');
  assert.deepEqual(signals[2].meta.rejected.map(({ code }) => code), ['same_side', 'unknown_kind']);
  // 0,1 % de 1.000 USD no llega a la orden mínima: en real tampoco se enviaría.
  assert.deepEqual(signals[3].meta.failed.map(({ code }) => code), ['size_below_minimum']);
});

test('un nivel que la ejecución ya pasó cierra en el momento, con sus costes', async () => {
  const source = v2(`${at(0, [{ kind: 'open', side: 'long', stop: 50, takeProfit: 100.5, reason: 'a' }])} return [];`);
  const { trades } = await run(source, series(3), { slippageBps: 100, feeBps: 10 });
  assert.equal(trades.length, 1);
  assert.equal(trades[0].reason, 'take_profit');
  assert.equal(trades[0].exitTime, HOUR);
  assert.equal(trades[0].entryPrice, 101);
  // Sale al cierre (100) con un solo deslizamiento, no desde la entrada ya deslizada.
  assert.equal(trades[0].exitPrice, 99);
  assert.ok(trades[0].pnl < -10);
});

test('v2 exige los límites del mercado y no abre con un stop configurado que no vale', async () => {
  const source = v2("return ctx.position ? [] : [{ kind: 'open', side: 'long', reason: 'a' }];");
  await assert.rejects(run(source, series(3), { market: undefined }), /límites del mercado/);
  const { trades, signals } = await run(source, series(3), { stopLossPct: 'dos' });
  assert.equal(trades.length, 0);
  assert.equal(signals[0].meta.rejected[0].code, 'invalid_stop_config');
  // `size` es un parámetro más, no el tamaño de la posición.
  const sized = v2("return ctx.position ? [] : [{ kind: 'open', side: 'long', reason: 'a' }];", "module.exports.params = { size: { type: 'number', default: 7 } };");
  assert.equal((await run(sized, series(3), { sizeUsd: undefined })).trades[0].sizeUsd, 100);
});

test('sin pedirlo, un módulo v2 no se toma por una estrategia que no hace nada', async () => {
  const source = v2('return [];');
  const context = { market: { candles: series(3) }, account: {}, params: {} };
  await assert.rejects(runValidation({ source, context }), /debe exportar async function evaluate/);
  await assert.rejects(runBacktest({ source, baseContext: context }), /debe exportar async function evaluate/);
  await assert.rejects(runValidation({ source: 'module.exports.evaluate = () => null;', context, contract: 'v2' }), /debe exportar onBar/);
});

// --- Por los procesos reales ---------------------------------------------------------

test('validar una vela v2 da intenciones, state y líneas, y continúa desde un state guardado', async () => {
  const source = v2(`
    ctx.state.n = (ctx.state.n || 0) + 1;
    ctx.plot('n', ctx.candles().length);
    return [{ kind: 'close', fraction: 0.5, reason: String(ctx.barsSinceEntry) }];`, "module.exports.data = { warmup: 4 }; module.exports.plots = { n: { pane: 'price' } };");
  const result = await strategyEngine.validateStrategy({
    source,
    contract: 'v2',
    lane: 'live',
    context: { market: { candles: series(10) }, position: { side: 'long', qty: 1 }, equity: 500, barsSinceEntry: 2, params: {}, state: { n: 7 } },
  });
  assert.deepEqual(result, {
    contract: 'v2', intents: [{ kind: 'close', fraction: 0.5, reason: '2' }], state: { n: 8 }, plots: { n: 4 }, diagnostics: { candles: 10, positionSide: 'long' },
  });
});

test('un state que vale en la prueba vale también en real, hasta el último nivel y el último byte', async () => {
  const nested = (levels) => `ctx.state = JSON.parse('{"a":'.repeat(${levels - 1}) + '{"a":1}' + '}'.repeat(${levels - 1})); return [];`;
  const live = (body) => strategyEngine.validateStrategy({ source: v2(body), contract: 'v2', lane: 'live', context: { market: { candles: series(2) } } });
  const largest = [nested(8), "ctx.state = { t: 'x'.repeat(16 * 1024 - 8) }; return [];", "ctx.state = { l: Array(8188).fill(1) }; return [];"];
  for (const body of largest) {
    await run(v2(body), series(2));
    await live(body);
  }
  await assert.rejects(run(v2(nested(9)), series(2)), /8 niveles como máximo/);
  await assert.rejects(live(nested(9)), /8 niveles como máximo/);
});

test('un backtest v2 da lo mismo en un proceso que en dos', async () => {
  const source = v2(`
    const closes = ctx.candles(20);
    const media = ctx.indicators.sma(closes, { period: 10 }).at(-1);
    ctx.plot('media', media);
    ctx.state.n = (ctx.state.n || 0) + 1;
    if (media === null) return [];
    const side = ctx.bar.close > media ? 'long' : 'short';
    if (!ctx.position) return [{ kind: 'open', side, stop: ctx.bar.close * (side === 'long' ? 0.97 : 1.03), reason: 'cruce' }];
    if (ctx.position.side !== side) return [{ kind: 'reverse', side, size: { equityPct: 50 }, reason: 'giro' }];
    return ctx.state.n % 7 ? [] : [{ kind: 'close', fraction: 0.3, reason: 'parcial' }];`, "module.exports.plots = { media: { pane: 'price' } };");
  const candles = series(400, (i) => 100 + (10 * Math.sin(i / 9)));
  const options = { feeBps: 5, slippageBps: 2, overlayRequests: [{ slug: 'ema', params: { period: 9 } }] };
  const direct = JSON.parse(JSON.stringify(await run(source, candles, options)));
  const { baseContext, ...rest } = payload(source, candles, options);
  assert.deepEqual(await strategyEngine.simulateBacktest({ ...rest, baseContext }), direct);
  assert.ok(direct.trades.flatMap((trade) => trade.fills ?? [trade]).length > 20);
  assert.ok(direct.trades.some(({ fills }) => fills?.some(({ reason }) => reason === 'parcial')));
});

// --- Ronda 1 de la revisión de la tarea 2 -------------------------------------

test('una serie extra con horas de cierre que no cuadran no se usa: podría enseñar una vela abierta', async () => {
  const base = series(10);
  const source = v2('return [];', "module.exports.data = { extra: [{ timeframe: '4h' }] };");
  const higher = () => series(3, (i) => 1_000 + i, { step: 4 * HOUR });
  const broken = {
    'cierre igual a la apertura (Yahoo)': (c) => c.map((x) => ({ ...x, closeTime: x.time })),
    'sin cierre': (c) => c.map((x, i) => (i === 1 ? { ...x, closeTime: null } : x)),
    'cierre en la última hora de las cuatro': (c) => c.map((x) => ({ ...x, closeTime: x.time + HOUR })),
    desordenada: (c) => [c[1], c[0], c[2]],
  };
  for (const [name, change] of Object.entries(broken)) {
    await assert.rejects(run(source, base, { extraSeries: [{ timeframe: '4h', candles: change(higher()) }] }), /Las velas de 4h no son válidas/, name);
  }
  // Las de verdad: Hyperliquid cierra 1 ms antes de la siguiente; un día con cambio de hora dura 23 h.
  const hyperliquid = higher().map((x) => ({ ...x, closeTime: x.closeTime - 1 }));
  await run(source, base, { extraSeries: [{ timeframe: '4h', candles: hyperliquid }] });
  const daily = v2('return [];', "module.exports.data = { extra: [{ timeframe: '1d' }] };");
  const days = series(2, (i) => 1_000 + i, { step: 24 * HOUR });
  days[0].closeTime -= HOUR;
  await run(daily, series(50), { extraSeries: [{ timeframe: '1d', candles: days }] });
});

test('lo que devuelve una vela tiene el mismo límite en la prueba y en real', async () => {
  const live = (body) => strategyEngine.validateStrategy({ source: v2(body), contract: 'v2', lane: 'live', context: { market: { candles: series(2) } } });
  const many = "return Array.from({ length: 150 }, () => ({ kind: 'close', reason: 'x' }));";
  const backtest = await run(v2(many), series(2));
  assert.deepEqual(backtest.signals[0].meta.rejected.map(({ code }) => code), ['too_many_intents']);
  assert.equal((await live(many)).intents.length, 11); // el bot las rechaza igual, todas
  const nested = `let x = 1; for (let i = 0; i < 12; i += 1) x = { x }; return [{ kind: 'close', reason: 'x', extra: x }];`;
  for (const body of ["return [{ kind: 'close', reason: 'x'.repeat(33_000) }];", nested]) {
    await assert.rejects(run(v2(body), series(2)), /ocupan demasiado/);
    await assert.rejects(live(body), /ocupan demasiado/);
  }
});

test('data, params o plots con funciones se rechazan en vez de quedarse en los valores por defecto', async () => {
  for (const declared of ['module.exports.data = () => ({ warmup: 5 });', "module.exports.params = { n: { type: 'number', default: () => 3 } };"]) {
    await assert.rejects(describe(v2('return [];', declared)), /debe ser un valor, no una función/);
  }
  // En legacy no se leen: un script viejo con una función `params` sigue valiendo.
  await describe('module.exports.params = () => 1; module.exports.evaluate = async () => signal.hold();');
});

test('una respuesta falsificada, pequeña y muy anidada, da un error claro', async () => {
  const { createStrategyClient } = require('../src/strategy-runner/strategy-client');
  const deep = `{"seq":1,"intents":${'['.repeat(10_000)}${']'.repeat(10_000)}}`;
  const ask = createStrategyClient(async () => Buffer.from(deep));
  await assert.rejects(ask('evaluate', {}), /más de 32 niveles anidados/);
  // Los corchetes dentro de un texto no cuentan.
  const text = createStrategyClient(async () => Buffer.from(`{"seq":1,"reason":"${'['.repeat(100)}\\"["}`));
  assert.equal((await text('evaluate', {})).reason, `${'['.repeat(100)}"[`);
});

test('legacy: un tamaño que se redondea a nada no abre, y la fila no dice que abrió', async () => {
  const flat = series(4, () => 100_000);
  const tiny = await runBacktest({ source: 'module.exports.evaluate = async () => signal.long();', baseContext: { market: { candles: flat }, params: {} }, sizeUsd: 1e-7 });
  assert.deepEqual([tiny.trades.length, tiny.signals[0].action], [0, 'open_skip']);
  // Un deslizamiento del 200 % en un short da un precio negativo: no abre.
  const negative = await runBacktest({ source: 'module.exports.evaluate = async () => signal.short();', baseContext: { market: { candles: flat }, params: {} }, sizeUsd: 100, slippageBps: 20_000 });
  assert.deepEqual([negative.trades.length, negative.signals[0].action], [0, 'open_skip']);
});

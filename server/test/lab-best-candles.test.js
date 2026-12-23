const test = require('node:test');
const assert = require('node:assert/strict');

const {
  hyperliquidPairOf, isSamePair, loadBestCandleSet, samePairIn, _resetVerdicts,
} = require('../src/services/lab/best-candles.service');
const { ExternalServiceError, JobAbortedError, ValidationError } = require('../src/errors/app-error');

const DAY = 24 * 3_600_000;
const NOW = Date.UTC(2026, 11, 20);
const REQUEST = { asset: 'BTC', timeframe: '1h', datasource: 'hyperliquid', from: NOW - (400 * DAY), to: NOW - DAY, warmupBars: 300, lane: 'batch', now: NOW };

const noHistory = (asset) => new ValidationError(`No hay velas cerradas de ${asset} en el periodo pedido`, { reason: 'no_history' });
const daily = (price, days = 30, shiftMs = 0) => Array.from({ length: days }, (_, i) => ({ time: NOW - ((days - i) * DAY) + shiftMs, close: price * (1 + (i / 1000)) }));

/**
 * Fuentes de mentira. `sets`: «fuente:activo» → lo que devuelve la carga del periodo (o un
 * error); `closes`: «fuente:activo» → sus cierres diarios (o un error). Sin entrada, no hay velas.
 */
function fakeSources({ sets = {}, closes = {} }) {
  const calls = [];
  const load = async (request) => {
    const key = `${request.datasource}:${request.asset}`;
    calls.push({ key, timeframe: request.timeframe, save: request.save });
    const table = request.timeframe === '1d' && request.warmupBars === 0 && request.isExtra ? closes : sets;
    const value = table[key];
    if (value instanceof Error) throw value;
    if (!value) throw noHistory(request.asset);
    return Array.isArray(value) ? { candles: value } : { id: request.save === false ? null : 7, fingerprint: key, candles: [], actualFrom: 1, actualTo: 2, ...value };
  };
  const saved = [];
  const persist = async (set, meta) => { saved.push({ fingerprint: set.fingerprint, ...meta }); return 99; };
  return { calls, load, persist, saved };
}

test.beforeEach(() => _resetVerdicts());

test('el mismo par en otras fuentes sale del nombre, solo donde el nombre lo dice', () => {
  assert.deepEqual(samePairIn({ datasource: 'hyperliquid', asset: 'BTC' }), [{ datasource: 'binance', asset: 'BTCUSDT' }, { datasource: 'yahoo', asset: 'BTC-USD' }]);
  assert.deepEqual(samePairIn({ datasource: 'binance', asset: 'ETHUSDT' }), [{ datasource: 'hyperliquid', asset: 'ETH' }, { datasource: 'yahoo', asset: 'ETH-USD' }]);
  assert.deepEqual(samePairIn({ datasource: 'yahoo', asset: 'SOL-USD' }), [{ datasource: 'hyperliquid', asset: 'SOL' }, { datasource: 'binance', asset: 'SOLUSDT' }]);
  assert.deepEqual(samePairIn({ datasource: 'hyperliquid', asset: 'xyz:NVDA' }), [{ datasource: 'yahoo', asset: 'NVDA' }]);
  // kPEPE son 1000 PEPE; un índice, un futuro, un par de divisas o una acción de Yahoo no tienen par por nombre.
  for (const [datasource, asset] of [['hyperliquid', 'kPEPE'], ['hyperliquid', '@107'], ['hyperliquid', 'xyz:SP500'], ['binance', '1000SATSUSDT'], ['binance', 'ETHBTC'], ['yahoo', '^NDX'], ['yahoo', 'GC=F'], ['yahoo', 'EURUSD=X'], ['yahoo', 'NVDA'], ['yahoo', 'BRK-B']]) {
    assert.deepEqual(samePairIn({ datasource, asset }), [], asset);
  }
  assert.equal(hyperliquidPairOf({ datasource: 'binance', asset: 'BTCUSDT' }), 'BTC');
  assert.equal(hyperliquidPairOf({ datasource: 'hyperliquid', asset: 'xyz:NVDA' }), 'xyz:NVDA');
  assert.equal(hyperliquidPairOf({ datasource: 'yahoo', asset: '^NDX' }), null);
});

test('con la fuente pedida entera no se mira ninguna otra', async () => {
  const { calls, load, persist } = fakeSources({ sets: { 'hyperliquid:BTC': { missingCandles: 0 } } });
  const set = await loadBestCandleSet(REQUEST, { load, persist });
  assert.equal(set.id, 7);
  assert.equal(set.source, undefined);
  assert.deepEqual(calls.map(({ key }) => key), ['hyperliquid:BTC']);
});

test('por unas velas sueltas (menos del 1 % del periodo) no se cambia de fuente', async () => {
  const candles = Array.from({ length: 1_300 }, (_, i) => ({ time: i }));
  const sources = fakeSources({
    sets: { 'hyperliquid:BTC': { missingCandles: 9, candles, warmupBars: 300 }, 'binance:BTCUSDT': { missingCandles: 0 } },
    closes: { 'hyperliquid:BTC': daily(100), 'binance:BTCUSDT': daily(100) },
  });
  assert.equal((await loadBestCandleSet(REQUEST, sources)).source, undefined);
  assert.equal(sources.calls.length, 1);
  // Con 11 de 1011 ya pasa del 1 %: se mira, y Binance las tiene todas.
  const more = fakeSources({
    sets: { 'hyperliquid:BTC': { missingCandles: 11, candles, warmupBars: 300 }, 'binance:BTCUSDT': { missingCandles: 0 } },
    closes: { 'hyperliquid:BTC': daily(100), 'binance:BTCUSDT': daily(100) },
  });
  assert.equal((await loadBestCandleSet(REQUEST, more)).source.datasource, 'binance');
});

test('si a la fuente pedida le falta historia, se usa la del mismo par que menos velas deje fuera, y se dice', async () => {
  const { calls, load, persist, saved } = fakeSources({
    sets: {
      'hyperliquid:BTC': { missingCandles: 4_000 },
      'binance:BTCUSDT': { missingCandles: 0, fingerprint: 'b' },
      'yahoo:BTC-USD': { missingCandles: 100 },
    },
    closes: { 'hyperliquid:BTC': daily(100), 'binance:BTCUSDT': daily(100.2), 'yahoo:BTC-USD': daily(100.1) },
  });
  const set = await loadBestCandleSet(REQUEST, { load, persist });
  assert.deepEqual(set.source, { datasource: 'binance', asset: 'BTCUSDT', requested: { datasource: 'hyperliquid', asset: 'BTC' }, requestedMissing: 4_000 });
  assert.equal(set.id, 99);
  assert.deepEqual(saved, [{ fingerprint: 'b', datasource: 'binance', asset: 'BTCUSDT', timeframe: '1h' }]);
  // Entera la primera, no se pide la siguiente; y las de otra fuente no se guardan hasta elegir.
  assert.deepEqual(calls.filter(({ timeframe }) => timeframe === '1h').map(({ key, save }) => [key, save]), [['hyperliquid:BTC', undefined], ['binance:BTCUSDT', false]]);
});

test('entre varias incompletas gana la que menos falte; si ninguna mejora a la pedida, se queda la pedida', async () => {
  const closes = { 'hyperliquid:BTC': daily(100), 'binance:BTCUSDT': daily(100), 'yahoo:BTC-USD': daily(100) };
  const better = fakeSources({ sets: { 'hyperliquid:BTC': { missingCandles: 4_000 }, 'binance:BTCUSDT': { missingCandles: 900 }, 'yahoo:BTC-USD': { missingCandles: 50 } }, closes });
  assert.equal((await loadBestCandleSet(REQUEST, better)).source.datasource, 'yahoo');
  _resetVerdicts();
  const worse = fakeSources({ sets: { 'hyperliquid:BTC': { missingCandles: 40 }, 'binance:BTCUSDT': { missingCandles: 40 }, 'yahoo:BTC-USD': { missingCandles: 50 } }, closes });
  const set = await loadBestCandleSet(REQUEST, worse);
  assert.equal(set.source, undefined);
  assert.equal(set.missingCandles, 40);
  assert.deepEqual(worse.saved, []);
});

test('sin ninguna vela en la fuente pedida, vale la de otra; sin otra, el error de la pedida', async () => {
  const closes = { 'hyperliquid:BTC': daily(100), 'binance:BTCUSDT': daily(100) };
  const found = fakeSources({ sets: { 'binance:BTCUSDT': { missingCandles: 0 } }, closes });
  const set = await loadBestCandleSet(REQUEST, found);
  assert.deepEqual([set.source.datasource, set.source.requestedMissing], ['binance', null]);
  _resetVerdicts();
  await assert.rejects(loadBestCandleSet(REQUEST, fakeSources({ closes })), /No hay velas cerradas de BTC/);
  // Un activo sin par por nombre no pregunta a nadie más.
  const alone = fakeSources({});
  await assert.rejects(loadBestCandleSet({ ...REQUEST, asset: '^NDX', datasource: 'yahoo' }, alone), /No hay velas cerradas de \^NDX/);
  assert.equal(alone.calls.length, 1);
});

test('un símbolo con el mismo nombre y otro precio no es el mismo par', async () => {
  const { load, persist, calls } = fakeSources({
    sets: { 'hyperliquid:SUI': { missingCandles: 3_000 }, 'binance:SUIUSDT': { missingCandles: 0 }, 'yahoo:SUI-USD': { missingCandles: 0 } },
    // En Yahoo, SUI-USD es otra moneda; en Binance aún no hay días en común.
    closes: { 'hyperliquid:SUI': daily(3.5), 'binance:SUIUSDT': daily(3.5, 3), 'yahoo:SUI-USD': daily(0.004) },
  });
  const set = await loadBestCandleSet({ ...REQUEST, asset: 'SUI' }, { load, persist });
  assert.equal(set.source, undefined);
  assert.equal(set.missingCandles, 3_000);
  assert.deepEqual(calls.filter(({ timeframe }) => timeframe === '1h').map(({ key }) => key), ['hyperliquid:SUI']);
});

test('una acción y su perpetuo se comparan por día, aunque sus velas diarias no abran a la misma hora', async () => {
  const load = fakeSources({ closes: { 'hyperliquid:xyz:NVDA': daily(180), 'yahoo:NVDA': daily(181, 30, 14.5 * 3_600_000) } }).load;
  assert.equal(await isSamePair({ datasource: 'hyperliquid', asset: 'xyz:NVDA' }, { datasource: 'yahoo', asset: 'NVDA' }, { load, now: NOW }), true);
});

test('un corte de la fuente pedida no cambia de fuente; el de otra fuente no estropea la prueba', async () => {
  const down = new ExternalServiceError('No se pudieron obtener las velas de BTC (hyperliquid)');
  const primaryDown = fakeSources({ sets: { 'hyperliquid:BTC': down, 'binance:BTCUSDT': { missingCandles: 0 } }, closes: { 'hyperliquid:BTC': daily(100), 'binance:BTCUSDT': daily(100) } });
  await assert.rejects(loadBestCandleSet(REQUEST, primaryDown), down);
  assert.equal(primaryDown.calls.length, 1);

  const otherDown = fakeSources({
    sets: { 'hyperliquid:BTC': { missingCandles: 4_000 }, 'binance:BTCUSDT': new ExternalServiceError('binance caído'), 'yahoo:BTC-USD': { missingCandles: 10 } },
    closes: { 'hyperliquid:BTC': daily(100), 'binance:BTCUSDT': daily(100), 'yahoo:BTC-USD': daily(100) },
  });
  assert.equal((await loadBestCandleSet(REQUEST, otherDown)).source.datasource, 'yahoo');

  // Con la fuente caída al comparar precios no se recuerda el «no»: la siguiente vez se vuelve a mirar.
  _resetVerdicts();
  const closes = { 'hyperliquid:BTC': daily(100), 'binance:BTCUSDT': new ExternalServiceError('binance caído') };
  const pair = [{ datasource: 'hyperliquid', asset: 'BTC' }, { datasource: 'binance', asset: 'BTCUSDT' }];
  assert.equal(await isSamePair(...pair, { load: fakeSources({ closes }).load, now: NOW }), false);
  assert.equal(await isSamePair(...pair, { load: fakeSources({ closes: { ...closes, 'binance:BTCUSDT': daily(100) } }).load, now: NOW }), true);
});

test('una prueba cancelada no sigue preguntando a otras fuentes', async () => {
  const controller = new AbortController();
  const { load, persist } = fakeSources({ sets: { 'hyperliquid:BTC': { missingCandles: 4_000 } } });
  controller.abort();
  await assert.rejects(loadBestCandleSet(REQUEST, { load, persist, signal: controller.signal }), JobAbortedError);
});

test('sin guardar (save: false) las de otra fuente tampoco se guardan', async () => {
  const sources = fakeSources({
    sets: { 'hyperliquid:BTC': { missingCandles: 4_000 }, 'binance:BTCUSDT': { missingCandles: 0 } },
    closes: { 'hyperliquid:BTC': daily(100), 'binance:BTCUSDT': daily(100) },
  });
  const set = await loadBestCandleSet({ ...REQUEST, save: false }, sources);
  assert.equal(set.id, null);
  assert.deepEqual(sources.saved, []);
});

const test = require('node:test');
const assert = require('node:assert/strict');

const { _limits: limits, loadFunding } = require('../src/services/lab/funding.service');
const fundingRates = require('../src/repositories/funding-rates.repository');
const hlWeightBudget = require('../src/services/hl-weight-budget.service');
const hyperliquid = require('../src/services/marketdata-providers/hyperliquid.provider');
const { HOUR, fakeHyperliquid, fakeStorage } = require('./helpers/fake-hyperliquid');
const { createSchema } = require('./helpers/pg-schema');

const { TEST_DATABASE_URL } = process.env;
const BLOCK = 500 * HOUR;
const START = 900 * BLOCK; // inicio de un bloque
const NOW = START + (3 * BLOCK);
const load = (options) => loadFunding({ asset: 'BTC', from: START, to: START + (10 * HOUR) - 1, now: NOW, ...options });

test('da una tasa por hora en punto, en orden, y dice que está completo', async (t) => {
  fakeHyperliquid(t, { rate: (time) => (time - START) / HOUR / 1e6 });
  fakeStorage(t);
  const { rates, complete } = await load();
  assert.equal(complete, true);
  assert.deepEqual(rates, Array.from({ length: 10 }, (_, i) => ({ time: START + (i * HOUR), rate: i / 1e6 })));
  // Los extremos entran si caen en punto.
  assert.deepEqual((await load({ from: START + 1, to: START + (2 * HOUR) })).rates.map(({ time }) => (time - START) / HOUR), [1, 2]);
  assert.deepEqual(await load({ from: START + 1, to: START + 2 }), { rates: [], complete: true });
});

test('si falta una hora no está completo, aunque sea la última o aún no haya llegado', async (t) => {
  fakeHyperliquid(t, { rate: (time) => (time === START + (4 * HOUR) ? null : 0.0001) });
  fakeStorage(t);
  const missing = await load();
  assert.deepEqual([missing.rates.length, missing.complete], [9, false]);
  assert.equal((await load({ to: START + (3 * HOUR) })).complete, true);
  assert.equal((await load({ from: NOW - HOUR, to: NOW + (2 * HOUR) })).complete, false);
});

test('lo cerrado se pide una vez y se guarda; el bloque en curso no se guarda', async (t) => {
  const { of } = fakeHyperliquid(t);
  const { blocks } = fakeStorage(t);
  const period = { from: START + (100 * HOUR), to: NOW + (20 * HOUR), now: NOW + (20 * HOUR) };
  const first = await load(period);
  assert.deepEqual([first.complete, first.rates.length], [true, 1_421]);
  assert.equal(of('fundingHistory').length, 4);
  assert.deepEqual([...blocks.values()].map(({ from }) => (from - START) / BLOCK), [0, 1, 2]);
  assert.deepEqual(await load(period), first);
  assert.equal(of('fundingHistory').length, 5, 'solo se repite el bloque en curso');
  for (const { startTime, endTime } of of('fundingHistory')) assert.ok(endTime - startTime < BLOCK);
});

test('un hueco guardado se vuelve a pedir pasado un día, sin perder lo que ya había', async (t) => {
  let holes = [START + HOUR];
  const { of } = fakeHyperliquid(t, { rate: (time) => (holes.includes(time) ? null : 0.0001) });
  fakeStorage(t);
  assert.equal((await load()).complete, false);
  assert.equal((await load({ now: NOW + HOUR })).complete, false);
  assert.equal(of('fundingHistory').length, 1);
  holes = [START];
  assert.equal((await load({ now: NOW + (25 * HOUR) })).complete, true);
  assert.equal(of('fundingHistory').length, 2);
});

test('usa el turno y el cupo del historial de velas: de una en una, y espera si está gastado', async (t) => {
  const { state, requests } = fakeHyperliquid(t);
  fakeStorage(t);
  const turn = { timeframeMs: HOUR, lane: 'batch', deadline: Date.now() + 10_000 };
  await Promise.all([
    load({ to: START + BLOCK }),
    hyperliquid.fetchCandles({ symbol: 'BTC', timeframe: '1h', startTime: START, endTime: START + (9 * HOUR), turn }),
  ]);
  assert.deepEqual([state.maxActive, requests.length], [1, 3]);
  // 20 por petición y 1 más por cada 20 tasas.
  assert.equal(hlWeightBudget.getSnapshot().byEndpoint.fundingHistory, 90);

  // Con el cupo en manos de las coberturas no sale ninguna petición.
  hlWeightBudget.record('openOrders', { weightOverride: 500 });
  t.mock.property(limits, 'batch', 50);
  t.mock.property(limits, 'interactive', 50);
  const later = { from: START + (2 * BLOCK), to: START + (2 * BLOCK) + HOUR };
  await assert.rejects(load(later), { code: 'BACKTEST_BUSY' });
  hlWeightBudget.record('openOrders', { weightOverride: 200 });
  assert.deepEqual(await load({ ...later, lane: 'interactive' }), { rates: [], complete: false });
  assert.equal(requests.length, 3);
});

test('si la API falla, un experimento se reintenta y en pantalla sale incompleto', async (t) => {
  fakeHyperliquid(t, { fail: () => Object.assign(new Error('no'), { response: { status: 400 } }) });
  fakeStorage(t);
  await assert.rejects(load(), { code: 'EXTERNAL_SERVICE_ERROR' });
  assert.deepEqual(await load({ lane: 'interactive' }), { rates: [], complete: false });
});

test('al cancelar deja de pedir, también en pantalla', async (t) => {
  const controller = new AbortController();
  const { requests } = fakeHyperliquid(t, { onRequest: () => controller.abort() });
  fakeStorage(t);
  await assert.rejects(load({ to: START + (2 * BLOCK), lane: 'interactive', signal: controller.signal }), { code: 'JOB_ABORTED' });
  assert.equal(requests.length, 1);
});

test('los bloques se guardan y se leen de la base', { skip: !TEST_DATABASE_URL }, async (t) => {
  await createSchema(t, TEST_DATABASE_URL);
  const { requests } = fakeHyperliquid(t, { rate: (time) => (time === START ? null : 0.0000125) });
  const first = await load();
  assert.deepEqual([first.complete, first.rates[0]], [false, { time: START + HOUR, rate: 0.0000125 }]);
  assert.deepEqual(await load(), first);
  assert.equal(requests.length, 1);
  await fundingRates.saveBlock({ asset: 'BTC', from: START, rates: [1], now: 5 });
  assert.deepEqual(await fundingRates.getBlocks('BTC', START, START), new Map([[START, { rates: [1], fetchedAt: 5 }]]));
  assert.equal((await fundingRates.getBlocks('ETH', 0, NOW)).size, 0);
});

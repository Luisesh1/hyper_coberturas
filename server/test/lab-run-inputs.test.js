const test = require('node:test');
const assert = require('node:assert/strict');

const strategyEngine = require('../src/services/strategy-engine.service');
const strategiesService = require('../src/services/strategies.service');
const strategiesRepository = require('../src/repositories/strategies.repository');
const indicatorsRepository = require('../src/repositories/strategy-indicators.repository');
const versionsRepository = require('../src/repositories/strategy-versions.repository');
const candleSets = require('../src/services/lab/candle-sets.service');
const chartSimulation = require('../src/services/lab/chart-simulation.service');
const simulation = require('../src/services/lab/simulation.service');
const { withBacktestBudget } = require('../src/services/backtest-budget');
const { HOUR, fakeHyperliquid, fakeStorage } = require('./helpers/fake-hyperliquid');

const T0 = Date.UTC(2025, 0, 6);
const CONFIG = {
  asset: 'BTC', timeframe: '1h', datasource: 'hyperliquid', from: T0, to: T0 + (200 * HOUR), sizingMode: 'usd', sizeUsd: 1_000, feeBps: 0, slippageBps: 0,
};
const v2 = (body, data = {}) => `
module.exports.data = ${JSON.stringify({ warmup: 50, ...data })};
module.exports.params = { corte: { type: 'number', default: 0 } };
module.exports.plots = { eth: { pane: 'separate' } };
module.exports.onBar = (ctx) => { ${body} };`;
const EXTRA = [{ asset: 'ETH', timeframe: '1h' }, { timeframe: '4h' }];
const BODY = `
  const eth = ctx.candles(1, { asset: 'ETH', timeframe: '1h' })[0];
  const four = ctx.candles(undefined, { timeframe: '4h' });
  if (!eth || eth.closeTime !== ctx.bar.closeTime || four.length !== 50 || four.at(-1).closeTime > ctx.bar.closeTime) throw new Error('serie extra mal');
  ctx.plot('eth', eth.close);
  if (!ctx.position) return [{ kind: 'open', side: 'long', reason: 'entrar' }];
  return [];`;
const version = (scriptSource, overrides = {}) => ({ id: 7, strategyId: 1, scriptSource, params: {}, indicators: [], contract: 'v2', ...overrides });
const LEGACY = version('module.exports.evaluate = (ctx) => (ctx.account.position() ? signal.hold() : signal.long());', { contract: 'legacy' });

const loadSet = (config = CONFIG) => candleSets.loadCandleSet({ ...config, lane: 'batch' });
const simulate = async (options) => simulation.simulate({
  config: CONFIG, candleSet: options.candleSet ?? await loadSet(), lane: 'batch', withBenchmarks: false, ...options,
});

test('una versión v2 se simula con sus series, los límites del mercado y el funding', async (t) => {
  fakeHyperliquid(t);
  const { sets } = fakeStorage(t);
  const candleSet = await loadSet();
  const result = await simulate({ version: version(v2(BODY, { extra: EXTRA })), candleSet, withBenchmarks: true });
  assert.deepEqual(result.inputs.market, { szDecimals: 5, minOrderUsd: 10 });
  assert.deepEqual(result.inputs.extra.map(({ asset, timeframe, partial }) => [asset, timeframe, partial]), [['ETH', '1h', false], [undefined, '4h', false]]);
  // Las series se guardan, para repetir la prueba.
  assert.deepEqual(result.inputs.extra.map(({ candleSetId }) => [...sets.values()].find(({ id }) => id === candleSetId)?.timeframe), ['1h', '4h']);
  assert.equal(result.plots[0].points.length, 200);

  const [operation] = result.operations;
  assert.equal(operation.qty, Number(operation.qty.toFixed(5)), 'cantidad en pasos del activo');
  assert.equal(result.funding.complete, true);
  // Entra al cierre de la primera vela evaluada y paga en cada una de las siguientes.
  const paid = candleSet.candles.slice(301).reduce((total, { open }) => total - (operation.qty * open * 0.0001), 0);
  assert.equal(candleSet.candles.length, 500);
  assert.ok(Math.abs(result.funding.total - paid) < 1e-5);
  assert.deepEqual([operation.funding, operation.pnl], [result.funding.total, result.metrics.netPnl]);
  const { noCosts, buyHold, error } = result.benchmarks;
  assert.equal(error, undefined);
  assert.ok(Math.abs(noCosts.metrics.netPnl + operation.funding - operation.pnl) < 0.001, 'el funding también es un coste');
  assert.ok(Math.abs(buyHold.metrics.netPnl - operation.pnl) < 0.1);
});

test('legacy también paga funding; sin él, o en otra fuente, el resultado lo dice', async (t) => {
  const { of } = fakeHyperliquid(t, { rate: (time) => (time === T0 + (10 * HOUR) ? null : 0.0001) });
  fakeStorage(t);
  const candleSet = await loadSet();
  const { funding } = await simulate({ version: LEGACY, candleSet });
  assert.equal(funding.complete, false);
  assert.ok(funding.total < -15);
  assert.equal(of('meta').length, 0, 'legacy no necesita los límites');
  const other = await simulate({ version: LEGACY, candleSet, config: { ...CONFIG, datasource: 'binance' } });
  assert.deepEqual(other.funding, { total: 0, complete: false });
});

test('la huella de los datos cambia con el funding y las series, y permite no repetir la prueba', async (t) => {
  const prints = [];
  const findPrevious = async (fingerprint) => { prints.push(fingerprint); return { id: 3 }; };
  for (const options of [{}, {}, { rate: () => 0.0002 }, { universe: [{ name: 'BTC', szDecimals: 3 }] }]) {
    await t.test('', async (tt) => {
      fakeHyperliquid(tt, options);
      fakeStorage(tt);
      const backtest = tt.mock.method(strategyEngine, 'simulateBacktest');
      assert.deepEqual(await simulate({ version: version(v2('return [];')), findPrevious }), { previous: { id: 3 } });
      assert.equal(backtest.mock.callCount(), 0);
    });
  }
  assert.equal(prints[0], prints[1]);
  assert.equal(new Set(prints).size, 3);
});

test('si la fuente no conserva una serie para todo el periodo, queda como parcial', async (t) => {
  fakeHyperliquid(t, { oldest: T0 + (100 * HOUR) });
  fakeStorage(t);
  const candles = Array.from({ length: 250 }, (_, i) => {
    const time = T0 + ((i - 50) * HOUR);
    return { time, closeTime: time + HOUR - 1, open: 100, high: 100, low: 100, close: 100, volume: 1, trades: 1 };
  });
  const candleSet = { candles, warmupBars: 50, actualFrom: T0, actualTo: candles.at(-1).closeTime };
  const { inputs } = await simulate({ version: version(v2('return [];', { extra: [{ timeframe: '15m' }] })), candleSet });
  assert.equal(inputs.extra[0].partial, true);
});

test('las series extra cuentan en la reserva de memoria y tienen un máximo, que se mira antes de pedirlas', async (t) => {
  const { requests } = fakeHyperliquid(t);
  fakeStorage(t);
  const candleSet = await loadSet({ ...CONFIG, to: T0 + (3_000 * HOUR) });
  const before = requests.length;
  const tooMany = version(v2('return [];', { extra: [{ timeframe: '15m' }, { asset: 'ETH', timeframe: '15m' }] }));
  await assert.rejects(simulate({ version: tooMany, candleSet }), { status: 400, message: /data\.extra suman 24102 velas.*máximo es 20000/ });
  assert.equal(requests.length, before);

  const sizes = [];
  for (const extraCandles of [0, 20_000]) {
    await withBacktestBudget(100, { extraCandles }, async (lease) => { sizes.push([lease.bytes, lease.remaining]); });
  }
  assert.ok(sizes[1][0] - sizes[0][0] >= 20_000 * 1_024);
  assert.equal(sizes[1][1], sizes[0][1], 'no amplían lo que puede ocupar el resultado');
});

test('los parámetros de una v2 no cambian ni el tamaño ni los costes', async (t) => {
  fakeHyperliquid(t);
  fakeStorage(t);
  const source = v2("return ctx.position ? [] : [{ kind: 'open', side: 'long', reason: 'x' }];").replace('corte:', 'sizeUsd:');
  const { feeBps: _fee, ...config } = CONFIG;
  const { operations, metrics } = await simulate({ version: version(source, { params: { sizeUsd: 5_000 } }), config });
  assert.ok(operations[0].qty * operations[0].entry.price <= 1_000);
  assert.equal(metrics.feePaid, 0);
  await assert.rejects(simulate({ version: version(source, { params: { feeBps: 5 } }) }), /no tiene el parámetro feeBps/);
});

test('en la gráfica: carga el calentamiento que pide la estrategia y devuelve sus líneas y el funding', async (t) => {
  fakeHyperliquid(t);
  fakeStorage(t);
  const source = v2("if (ctx.candles().length !== 700) throw new Error('faltan velas'); ctx.plot('eth', 1); return [];", { warmup: 700 });
  t.mock.method(versionsRepository, 'getById', async () => version(source));
  const { asset, timeframe, datasource, from, to } = CONFIG;
  const result = await chartSimulation.simulateForChart(1, { versionId: 7, config: { asset, timeframe, datasource, from, to } });
  assert.equal(result.coverage.warmupBars, 700);
  assert.equal(result.plots[0].points.length, 200);
  assert.deepEqual([result.funding, result.partial], [{ total: 0, complete: true }, false]);
});

test('una estrategia v2 se valida con sus series y devuelve las intenciones', async (t) => {
  t.mock.method(Date, 'now', () => T0);
  const { of } = fakeHyperliquid(t);
  const source = v2(BODY, { extra: EXTRA });
  const row = (scriptSource) => ({
    id: 1, user_id: 1, name: 'A', script_source: scriptSource, timeframe: '1h', asset_universe_json: '["BTC"]', default_params_json: '{}', archived_at: null,
  });
  t.mock.method(indicatorsRepository, 'listByUser', async () => []);
  const stored = t.mock.method(strategiesRepository, 'getById', async () => row(source));
  const result = await strategiesService.validateStrategy(1, 1, { limit: 60 });
  assert.equal(result.contract, 'v2');
  assert.deepEqual([result.signal, result.intents], [null, [{ kind: 'open', side: 'long', reason: 'entrar' }]]);
  assert.deepEqual(of('candleSnapshot').map(({ req }) => [req.coin, req.interval]), [['BTC', '1h'], ['ETH', '1h'], ['BTC', '4h']]);

  stored.mock.mockImplementation(async () => row(LEGACY.scriptSource));
  const legacy = await strategiesService.validateStrategy(1, 1, { limit: 60 });
  assert.deepEqual([legacy.signal, legacy.contract], [{ type: 'long' }, undefined]);
});

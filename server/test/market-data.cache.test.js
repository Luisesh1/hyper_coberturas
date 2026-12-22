const test = require('node:test');
const assert = require('node:assert/strict');

const marketData = require('../src/services/market-data.service');

test('la caché de velas se poda: entradas caducadas y tope de 500', async (t) => {
  let clock = 1_000_000;
  t.mock.method(Date, 'now', () => clock);
  t.mock.method(marketData.PROVIDERS.binance, 'fetchCandles', async () => []);
  marketData._clearCache();
  for (let i = 0; i < 600; i += 1) {
    await marketData.getCandles('BTCUSDT', '1m', { datasource: 'binance', startTime: i + 1, endTime: 10_000_000 });
  }
  assert.equal(marketData._cacheSize(), 500);
  // Pasado el TTL, el siguiente set barre todo lo caducado.
  clock += 10_001;
  await marketData.getCandles('BTCUSDT', '1m', { datasource: 'binance', startTime: 99_999, endTime: 10_000_000 });
  assert.equal(marketData._cacheSize(), 1);
  marketData._clearCache();
});

test('solo las últimas velas sirven de respaldo a los bots, no las de un periodo pedido', async (t) => {
  t.mock.method(marketData.PROVIDERS.hyperliquid, 'fetchCandles', async ({ endTime }) => [{ time: endTime, close: 1 }]);
  const fallback = () => marketData.getCachedCandles('RESPALDO', '1h', { maxAgeMs: 120_000 });
  const january = Date.UTC(2025, 0, 1);
  const periods = [
    { startTime: january, endTime: january + 3_600_000 }, { endTime: january }, { startTime: january },
    { startTime: Date.now() + 3_600_000 }, { endTime: Date.now() + (30 * 86_400_000) },
  ];
  for (const period of periods) await marketData.getCandles('RESPALDO', '1h', period);
  assert.equal(fallback(), null);

  const own = await marketData.getCandles('RESPALDO', '1h', { limit: 300, force: true });
  assert.equal(fallback(), own);
  for (const period of periods) await marketData.getCandles('RESPALDO', '1h', { ...period, force: true });
  assert.equal(fallback(), own);
});

test('una gráfica que pide pocas velas no toca el respaldo de los bots; las 300 de un bot lo renuevan', async (t) => {
  let available = 1_000;
  t.mock.method(marketData.PROVIDERS.hyperliquid, 'fetchCandles', async ({ startTime, endTime }) => (
    Array.from({ length: Math.min(available, Math.round((endTime - startTime) / 3_600_000)) }, (_, i) => ({ time: endTime - (i * 3_600_000), close: 1 }))));
  const fallback = (asset) => marketData.getCachedCandles(asset, '1h', { maxAgeMs: 120_000 });
  const load = (asset, limit) => marketData.getCandles(asset, '1h', { limit, force: true });

  const first = await load('SONDEO', 300);
  assert.equal(first.length, 300);
  for (const limit of [2, 10, 250, undefined]) await load('SONDEO', limit);
  assert.equal(fallback('SONDEO'), first);
  const second = await load('SONDEO', 300);
  assert.equal(fallback('SONDEO'), second);
  assert.notEqual(second, first);

  available = 0;
  await load('SONDEO', 300);
  assert.equal(fallback('SONDEO'), second, 'una respuesta vacía no borra el respaldo');

  available = 40;
  const listing = await load('NUEVA', 300);
  assert.equal(listing.length, 40);
  assert.equal(fallback('NUEVA'), listing, 'un activo recién listado también tiene respaldo');
});

test('el cupo del historial: Hyperliquid mira su parte del peso; una fuente sin cupo siempre tiene sitio', (t) => {
  const hlWeightBudget = require('../src/services/hl-weight-budget.service');
  let used = 0;
  t.mock.method(hlWeightBudget, 'getSnapshot', () => ({ used, hardLimit: 1200 }));
  assert.equal(marketData.hasBudget('hyperliquid', 'batch'), true);
  used = 480; // el 40 % de 1.200
  assert.equal(marketData.hasBudget('hyperliquid', 'batch'), true);
  assert.equal(marketData.hasBudget('hyperliquid', 'batch', 20), false);
  used = 481;
  assert.equal(marketData.hasBudget('hyperliquid', 'batch'), false);
  assert.equal(marketData.hasBudget('hyperliquid', 'interactive'), true);
  assert.equal(marketData.hasBudget('binance', 'batch'), true);
});

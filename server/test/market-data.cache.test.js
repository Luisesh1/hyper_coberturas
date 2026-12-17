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

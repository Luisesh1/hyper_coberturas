const test = require('node:test');
const assert = require('node:assert/strict');

const { formatSteps, sizeSteps } = require('../src/utils/size-steps');

test('formatSteps da la cantidad exacta en pasos, también con 8 o más cifras', () => {
  assert.equal(formatSteps(73.167318, 6), '73.167318');
  assert.equal(formatSteps(8922485.7, 1), '8922485.7');
  assert.equal(formatSteps(562.81081, 5), '562.81081');
  assert.equal(formatSteps(0.6172, 4), '0.6172');
  assert.equal(formatSteps(12, 0), '12');
  assert.equal(formatSteps(0.00000010, 8), '0.00000010');
});

test('formatSteps: el ruido de coma flotante es el paso; lo demás se trunca', () => {
  assert.equal(formatSteps(1 - 0.9, 1), '0.1');
  assert.equal(formatSteps(1.2 - 0.4, 1), '0.8');
  assert.equal(formatSteps(15.94 - 0.018, 3), '15.922');
  assert.equal(formatSteps(1.23456, 4), '1.2345');
  assert.equal(formatSteps(0.99999, 2), '0.99');
  assert.equal(formatSteps(0, 3), '0.000');
  assert.equal(formatSteps(-1, 2), '0.00');
});

test('sizeSteps: cualquier múltiplo exacto del paso cuenta sus pasos, nunca uno más ni uno menos', () => {
  for (let decimals = 0; decimals <= 8; decimals += 1) {
    for (let digits = 1; digits <= 15; digits += 1) {
      const steps = Number('9'.repeat(digits).slice(0, digits)) - (digits > 1 ? 1234 % (10 ** (digits - 1)) : 0);
      assert.equal(sizeSteps(steps / (10 ** decimals), decimals), steps, `${steps} @${decimals}`);
    }
  }
});

test('el cierre de un bot parity manda la cantidad exacta; sin exactSteps, lo de siempre', async (t) => {
  const TradingService = require('../src/services/trading.service');
  const balanceCacheService = require('../src/services/balance-cache.service');
  const { createFakeExchange } = require('./helpers/fake-exchange');
  t.mock.method(balanceCacheService, 'refreshSnapshot', async () => {});
  const sizes = [];
  for (const exactSteps of [true, false]) {
    const exchange = createFakeExchange({ szDecimals: 6, mid: 20, position: { side: 'long', qty: 73.167318, entryPx: 20 } });
    const trading = new TradingService(1, { id: 3, alias: 'bots' }, exchange.hl, { notifyTradeOpen() {}, notifyTradeClose() {} });
    await trading.closePosition({ asset: 'ETH', side: 'long', size: 73.167318, exactSteps });
    sizes.push(exchange.orders()[0].size);
  }
  assert.deepEqual(sizes, ['73.167318', '73.167317']);
});

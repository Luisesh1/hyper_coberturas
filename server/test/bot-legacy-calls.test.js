/**
 * Un bot `legacy` hace exactamente las mismas llamadas a Hyperliquid que antes de
 * existir la ejecución `parity`. La referencia (fixtures/legacy-bot-calls.json) se
 * grabó con este mismo archivo y sus ayudas sobre el código anterior (2b38f30):
 *
 *   RECORD_LEGACY_CALLS=test/fixtures/legacy-bot-calls.json node --test test/bot-legacy-calls.test.js
 *
 * Cada secuencia es un bot con su configuración y 25 velas al azar (semilla fija):
 * señales, precios, rechazos, respuestas perdidas, llenados parciales y cierres
 * por fuera.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createFakeExchange } = require('./helpers/fake-exchange');
const { createBotHarness } = require('./helpers/bot-runtime-harness');

require('./helpers/free-wallets').useFreeWallets();

const FIXTURE = path.join(__dirname, 'fixtures', 'legacy-bot-calls.json');
const SEQUENCES = 60;
const CANDLES = 25;

function seeded(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

/** Las llamadas, con cada cloid (al azar en legacy) cambiado por su orden de aparición. */
function normalize(calls) {
  const names = new Map();
  const name = (cloid) => {
    if (!names.has(cloid)) names.set(cloid, `c${names.size + 1}`);
    return names.get(cloid);
  };
  return calls.map(({ cloid, ...call }) => ({ ...call, ...(cloid && { cloid: name(cloid) }) }));
}

async function runSequence(t, index) {
  const random = seeded(1_000 + index);
  const pick = (items) => items[Math.floor(random() * items.length)];
  const exchange = createFakeExchange({ mid: 2000 });
  const row = {
    stop_loss_pct: pick([null, 2, 3.5]),
    take_profit_pct: pick([null, 4]),
    size: pick([100, 1000, 2469, 15]),
    leverage: pick([1, 5]),
  };
  const signals = [];
  const harness = createBotHarness(t, {
    exchange,
    row,
    decide: (step) => ({ signal: signals[step] ?? { type: 'hold' } }),
  });
  for (let step = 1; step <= CANDLES; step += 1) {
    exchange.state.mid = Number((1800 + (random() * 400)).toFixed(1));
    exchange.state.mark = exchange.state.mid;
    exchange.state.liquidity = random() < 0.1 ? 0.5 : 1;
    const roll = random();
    if (roll < 0.06) exchange.failNext('placeOrder', 'reject');
    else if (roll < 0.1) exchange.failNext('placeOrder', 'timeout-applied');
    else if (roll < 0.13) exchange.failNext('placeSL', 'reject');
    // Un SL o un cierre a mano por fuera.
    if (random() < 0.08 && exchange.state.position) {
      exchange.state.position = null;
      exchange.state.triggers = [];
    }
    const type = pick(['hold', 'hold', 'long', 'short', 'close']);
    signals[step] = {
      type,
      ...(random() < 0.2 && { sizeMultiplier: pick([0.5, 2]) }),
      // Legacy no hace salidas parciales aunque la estrategia las pida.
      ...(random() < 0.2 && { partialTarget: exchange.state.mid * 1.01, partialPercent: 50, breakEvenAfterPartial: true }),
    };
    await harness.next();
  }
  return { config: row, calls: normalize(exchange.sent()) };
}

test('un bot legacy hace las mismas llamadas que antes en secuencias al azar', async (t) => {
  const recorded = [];
  for (let index = 0; index < SEQUENCES; index += 1) {
    await t.test(`secuencia ${index}`, async (sub) => {
      recorded[index] = await runSequence(sub, index);
    });
  }
  if (process.env.RECORD_LEGACY_CALLS) {
    fs.writeFileSync(path.resolve(process.env.RECORD_LEGACY_CALLS), `${JSON.stringify(recorded, null, 1)}\n`);
    return;
  }
  const expected = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));
  assert.equal(recorded.length, expected.length);
  const total = recorded.reduce((sum, { calls }) => sum + calls.length, 0);
  assert.ok(total > 300, `pocas llamadas: ${total}`);
  for (let index = 0; index < expected.length; index += 1) {
    assert.deepEqual(recorded[index], expected[index], `secuencia ${index}`);
  }
});

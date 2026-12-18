const test = require('node:test');
const assert = require('node:assert/strict');

const { formatSize } = require('../src/utils/format');

// Regresion: con `szDecimals = 0` el formateo terminaba en punto ("12.").
// Hyperliquid tiene perps con 0 decimales de tamano y ese no es un numero
// canonico para el wire protocol.
test('formatSize sin decimales devuelve un entero sin punto final', () => {
  assert.equal(formatSize(12.7, 0), '12');
  assert.equal(formatSize(12, 0), '12');
  assert.equal(formatSize(0.4, 0), '0');
  assert.equal(formatSize(0, 0), '0');
});

test('formatSize trunca (no redondea) a los decimales del activo', () => {
  assert.equal(formatSize(1.23456, 4), '1.2345');
  assert.equal(formatSize(0.00771, 5), '0.00771');
  assert.equal(formatSize(2, 3), '2.000');
  assert.equal(formatSize(0.99999, 2), '0.99');
});

test('formatSize devuelve cero con los decimales pedidos si el tamano no es valido', () => {
  assert.equal(formatSize(-1, 2), '0.00');
  assert.equal(formatSize('abc', 3), '0.000');
});

/** La versión anterior, para comparar: truncaba el valor binario con szDecimals + 8 cifras. */
function previousFormatSize(size, szDecimals) {
  const numericSize = parseFloat(size);
  if (!Number.isFinite(numericSize) || numericSize <= 0) return (0).toFixed(szDecimals);
  const [integerPart, fractionalPart = ''] = numericSize.toFixed(szDecimals + 8).split('.');
  if (szDecimals <= 0) return integerPart;
  return `${integerPart}.${fractionalPart.slice(0, szDecimals).padEnd(szDecimals, '0')}`;
}

function seeded(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('formatSize no pierde un paso en una cantidad exacta de 8 cifras o más', () => {
  assert.equal(formatSize(73.167318, 6), '73.167318');
  assert.equal(previousFormatSize(73.167318, 6), '73.167317');
  assert.equal(formatSize(8922485.7, 1), '8922485.7');
  assert.equal(formatSize(562.81081, 5), '562.81081');
  assert.equal(formatSize(1e-7, 8), '0.00000010');
  assert.equal(formatSize(1.5e21, 2), '1500000000000000000000.00');
});

test('propiedad: una cantidad exacta en pasos sale igual, y hasta 7 cifras de pasos como antes', () => {
  const random = seeded(4242);
  for (let szDecimals = 0; szDecimals <= 8; szDecimals += 1) {
    for (let digits = 1; digits <= 15; digits += 1) {
      for (let i = 0; i < 2_000; i += 1) {
        const steps = Math.floor(random() * (10 ** digits)) + 1;
        const value = Number((steps / (10 ** szDecimals)).toFixed(szDecimals));
        const exact = (steps / (10 ** szDecimals)).toFixed(szDecimals);
        assert.equal(formatSize(value, szDecimals), exact, `${value} con ${szDecimals}`);
        // Las coberturas envían hoy cantidades así: por debajo de 10^7 pasos no cambia ninguna.
        if (digits <= 7) assert.equal(formatSize(value, szDecimals), previousFormatSize(value, szDecimals));
      }
    }
  }
});

test('propiedad: con cualquier cantidad sale lo de antes o un paso más, y nunca más que la cantidad', () => {
  const random = seeded(7);
  let changed = 0;
  for (let i = 0; i < 200_000; i += 1) {
    const szDecimals = Math.floor(random() * 9);
    const value = (random() * (10 ** (random() * 9))) / (0.5 + (random() * 5e4));
    const now = formatSize(value, szDecimals);
    const before = previousFormatSize(value, szDecimals);
    if (now === before) continue;
    changed += 1;
    const step = 10 ** -szDecimals;
    assert.ok(Math.abs(Number(now) - Number(before) - step) < step / 2, `${value}: ${before} → ${now}`);
    assert.ok(Number(now) <= value, `${value}: ${now}`);
  }
  // Una cantidad calculada (USD / precio) casi nunca cae justo en un paso.
  assert.ok(changed < 10, `${changed} cambios`);
});

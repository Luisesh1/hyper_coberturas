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

// formatSize lo usan las coberturas: sus órdenes no pueden cambiar. Esta es la
// implementación de siempre, copiada tal cual para compararla.
function frozenFormatSize(size, szDecimals) {
  const numericSize = parseFloat(size);
  if (!Number.isFinite(numericSize) || numericSize <= 0) return (0).toFixed(szDecimals);
  const [integerPart, fractionalPart = ''] = numericSize.toFixed(szDecimals + 8).split('.');
  if (szDecimals <= 0) return integerPart;
  return `${integerPart}.${fractionalPart.slice(0, szDecimals).padEnd(szDecimals, '0')}`;
}

function seeded(seed) {
  let value = seed >>> 0;
  return () => {
    value = (value + 0x6D2B79F5) >>> 0;
    let t = value;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('formatSize no pierde un paso con las cantidades calculadas de las coberturas', () => {
  // Restas con ruido de coma flotante, como el complemento de hedge.service.
  assert.equal(formatSize(0.3 - 0.1, 1), '0.2');
  assert.equal(formatSize(1.2 - 0.4, 1), '0.8');
  assert.equal(formatSize(1 - 0.9, 1), '0.1');
  assert.equal(formatSize(15.94 - 0.018, 3), '15.922');
  assert.equal(formatSize(0.7 - 0.2, 1), '0.5');
  assert.equal(formatSize((7683.4 * 3) / 3, 1), '7683.4');
  // Lo de siempre con 8 o más cifras de pasos: un paso menos. Se conserva.
  assert.equal(formatSize(73.167318, 6), '73.167317');
});

test('formatSize da lo mismo que siempre con sumas, restas, productos y cocientes de pasos', () => {
  const random = seeded(4242);
  let checked = 0;
  for (let i = 0; i < 200_000; i += 1) {
    const decimals = Math.floor(random() * 6);
    const scale = 10 ** decimals;
    const a = Math.floor(random() * 10 ** (1 + Math.floor(random() * 7))) / scale;
    const b = Math.floor(random() * 10 ** (1 + Math.floor(random() * 5))) / scale;
    const k = 1 + Math.floor(random() * 9);
    for (const value of [a + b, a - b, b - a, a * k, a / k, (a * k) / k, a * (1 / scale) * scale]) {
      assert.equal(formatSize(value, decimals), frozenFormatSize(value, decimals), `${value} @${decimals}`);
      checked += 1;
    }
  }
  assert.ok(checked > 1_000_000);
});

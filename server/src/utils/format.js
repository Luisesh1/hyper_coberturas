/**
 * format.js — Shared formatting utilities for Hyperliquid wire protocol
 */

/**
 * Formats a price to Hyperliquid's 5 significant figures wire format.
 */
function formatPrice(price) {
  if (!price || price <= 0) return '0';
  const d = Math.ceil(Math.log10(Math.abs(price)));
  const power = 5 - d;
  const magnitude = Math.pow(10, power);
  const rounded = Math.round(price * magnitude) / magnitude;
  return power > 0 ? rounded.toFixed(power) : rounded.toString();
}

/**
 * El número en decimal sin exponente, con las cifras de su forma más corta: la
 * que escribió quien lo calculó (73.167318, no 73.16731799999999).
 */
function toPlainDecimal(value) {
  const text = String(value);
  if (!/e/i.test(text)) return text;
  const [mantissa, exponent] = text.split(/e/i);
  const [integerPart, fractionalPart = ''] = mantissa.split('.');
  const digits = integerPart + fractionalPart;
  const point = integerPart.length + Number(exponent);
  if (point <= 0) return `0.${'0'.repeat(-point)}${digits}`;
  if (point >= digits.length) return digits + '0'.repeat(point - digits.length);
  return `${digits.slice(0, point)}.${digits.slice(point)}`;
}

/**
 * Formats a size to the asset's decimal precision, truncating (not rounding).
 * Trunca la forma decimal más corta, no el valor binario: con 8 cifras o más,
 * este queda justo por debajo de una cantidad exacta y se perdía un paso.
 */
function formatSize(size, szDecimals) {
  const numericSize = parseFloat(size);
  if (!Number.isFinite(numericSize) || numericSize <= 0) {
    return (0).toFixed(szDecimals);
  }

  const [integerPart, fractionalPart = ''] = toPlainDecimal(numericSize).split('.');

  // Sin decimales no hay parte fraccionaria: "12." no es un numero canonico.
  if (szDecimals <= 0) return integerPart;
  return `${integerPart}.${fractionalPart.slice(0, szDecimals).padEnd(szDecimals, '0')}`;
}

/**
 * Compares two numeric values within an epsilon tolerance.
 */
function numericEqual(a, b, epsilon = 1e-8) {
  return Math.abs(parseFloat(a) - parseFloat(b)) < epsilon;
}

module.exports = { formatPrice, formatSize, numericEqual };

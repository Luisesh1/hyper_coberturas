/**
 * Número finito o null. null, undefined y '' son «sin dato» (null), no 0;
 * lo que no es un número finito también es null.
 *
 * Una cadena de solo espacios vale 0 (Number(' ') === 0); `options-utils.num`
 * la trata como ausente. Ver test/shared-helpers.test.js.
 */
function num(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

module.exports = { num };

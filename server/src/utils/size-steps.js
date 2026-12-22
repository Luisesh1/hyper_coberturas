/**
 * size-steps.js — cantidades exactas en pasos del activo, para los bots `parity`.
 *
 * formatSize (format.js) trunca y lo usan las coberturas: no se toca. Las
 * cantidades del contrato (reducer.js) ya vienen redondeadas al paso, así que
 * aquí se cuentan pasos enteros: un valor a un ruido de coma flotante de un paso
 * es ese paso; si no, se trunca como formatSize. El texto sale del entero de
 * pasos, sin pasar por toFixed.
 */

const NOISE = 1e-9;

/** Número de pasos de `qty` con `szDecimals` decimales (entero >= 0). */
function sizeSteps(qty, szDecimals) {
  const value = Number(qty);
  if (!Number.isFinite(value) || value <= 0) return 0;
  const raw = value * (10 ** szDecimals);
  const nearest = Math.round(raw);
  return Math.abs(raw - nearest) <= NOISE * Math.max(1, Math.abs(raw)) ? nearest : Math.floor(raw);
}

/** `qty` en el formato del cable: pasos enteros con `szDecimals` decimales. */
function formatSteps(qty, szDecimals) {
  const steps = sizeSteps(qty, szDecimals);
  if (szDecimals <= 0) return String(steps);
  const digits = String(steps).padStart(szDecimals + 1, '0');
  return `${digits.slice(0, -szDecimals)}.${digits.slice(-szDecimals)}`;
}

module.exports = { formatSteps, sizeSteps };

'use strict';

/**
 * Cuentas exactas con las ejecuciones (fills) de un bot. Todo en enteros de 18
 * decimales: sumar o restar tamaños no deja restos que parezcan una posición.
 *
 * Un fill es { tid, oid, time, asset, side: 'buy' | 'sell', price, size, fee,
 * closedPnl, startPosition, role, candleTime } con los decimales en texto.
 * `startPosition` es la posición de TODA la cuenta en el activo justo antes, con
 * signo. Hyperliquid lleva una sola por activo: si alguien amplía a mano la del
 * bot, solo una parte le pertenece.
 *
 * De quién es lo que cierra cada fill:
 *   - una orden del bot (señal, SL o TP) cierra lo suyo;
 *   - uno `manual` cierra primero lo ajeno, y lo del bot solo en lo que pase de ahí.
 *     Con 1 del bot y 2 añadidos, vender 1 a mano no toca la del bot; vender
 *     2,5 le quita 0,5.
 * Lo del bot nunca es mayor que la posición que había. Sin `startPosition` no se
 * sabe cuánto era ajeno, así que un fill manual no le descuenta nada.
 */

const { formatUnits, parseUnits } = require('ethers');

const DECIMALS = 18;
const ONE = 10n ** BigInt(DECIMALS);
const DECIMAL_TEXT = /^-?\d+(\.\d{1,18})?$/;

/** Entero de 18 decimales, o null si no es un decimal legible. Los números llevan 8, como el exchange. */
function toUnits(value) {
  const text = typeof value === 'number' && Number.isFinite(value) ? value.toFixed(8) : String(value ?? '').trim();
  return DECIMAL_TEXT.test(text) ? parseUnits(text, DECIMALS) : null;
}

const toNumber = (units) => Number(formatUnits(units, DECIMALS));
const min = (a, b) => (a < b ? a : b);
const max = (a, b) => (a > b ? a : b);

const sideOf = (fill) => (fill.side === 'buy' ? 'long' : 'short');

/** Lo que había de ese lado justo antes del fill, o null si no se sabe. */
function heldBefore(fill, side) {
  const start = toUnits(fill.startPosition);
  if (start === null) return null;
  return max(0n, side === 'long' ? start : -start);
}

/** La posición de toda la cuenta, con signo, justo después del fill. */
function endOf(fill) {
  const start = toUnits(fill.startPosition);
  return start === null ? null : start + (fill.side === 'buy' ? 1n : -1n) * toUnits(fill.size);
}

/** Dentro del mismo milisegundo, cada fill empieza donde acabó el anterior. */
function chainSameTime(group) {
  if (group.length < 2) return group;
  const pending = new Map(group.map((fill) => [fill, toUnits(fill.startPosition)]));
  if ([...pending.values()].includes(null)) return group;
  const ends = new Set(group.map(endOf));
  const byStart = new Map();
  for (const fill of group) byStart.set(pending.get(fill), [...(byStart.get(pending.get(fill)) || []), fill]);
  const first = group.find((fill) => !ends.has(pending.get(fill)));
  const chain = [];
  for (let next = first; next; next = byStart.get(endOf(next))?.shift()) {
    if (chain.length === 0) byStart.set(pending.get(next), byStart.get(pending.get(next)).filter((fill) => fill !== next));
    chain.push(next);
  }
  return chain.length === group.length ? chain : group;
}

function sortFills(fills) {
  const sorted = [...fills].sort((a, b) => a.time - b.time || a.tid - b.tid);
  const result = [];
  for (let from = 0; from < sorted.length;) {
    let to = from + 1;
    while (to < sorted.length && sorted[to].time === sorted[from].time) to += 1;
    result.push(...chainSameTime(sorted.slice(from, to)));
    from = to;
  }
  return result;
}

/** Lo del bot justo antes del fill (`before`) y cuánto de ello cierra (`cut`). */
function applyFill(own, side, fill) {
  const held = heldBefore(fill, side);
  const before = held === null ? own : min(own, held);
  if (sideOf(fill) === side) return { before, cut: 0n };
  const size = toUnits(fill.size);
  if (fill.role !== 'manual') return { before, cut: min(before, size) };
  if (held === null) return { before, cut: 0n };
  return { before, cut: min(before, max(0n, size - (held - before))) };
}

/** De una entrada, lo que abre: si antes había algo del lado contrario, primero lo cierra. */
function openedBy(fill) {
  const opposite = heldBefore(fill, fill.side === 'buy' ? 'short' : 'long') ?? 0n;
  return max(0n, toUnits(fill.size) - opposite);
}

/**
 * Repasa una posición del bot desde su entrada. Solo cuentan los fills
 * posteriores a ella, según la hora del exchange: los de posiciones anteriores,
 * lleguen cuando lleguen, no influyen. Al recalcularse entera, tampoco importan
 * el orden ni las repeticiones.
 *
 * Devuelve null si aún no consta la entrada. Si no, `own`, lo que le queda;
 * `during`, los fills que ocurrieron con su posición abierta; y `end`, la posición
 * de toda la cuenta tras el último, con signo, o null si no se sabe.
 */
function replayPosition({ side, openedSize, entryOid, fills }) {
  const entries = fills.filter((fill) => fill.oid === entryOid && sideOf(fill) === side);
  if (!entries.length) return null;
  const enteredAt = Math.max(...entries.map((fill) => fill.time));
  // Puede faltar algún fill de la entrada, o la lectura ser posterior a un cierre: vale lo mayor.
  let own = max(toUnits(openedSize) ?? 0n, entries.reduce((sum, fill) => sum + openedBy(fill), 0n));
  const during = new Set();
  const later = sortFills(fills.filter((item) => item.time > enteredAt && item.oid !== entryOid));
  for (const fill of later) {
    const { before, cut } = applyFill(own, side, fill);
    if (before > 0n) during.add(fill);
    own = before - cut;
  }
  return { own, during, end: endOf(later.at(-1) ?? sortFills(entries).at(-1)) };
}

module.exports = { ONE, applyFill, openedBy, replayPosition, sideOf, sortFills, toNumber, toUnits };

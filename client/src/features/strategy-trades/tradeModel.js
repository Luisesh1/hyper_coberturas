import { outcomeOf, resultText, sideText, toFinite } from './tradeFormat';

// De operaciones normalizadas (`Operation`, ver server/src/services/lab/operations.js)
// a lo que se dibuja. Funciones puras: ni gráfico ni DOM.

const MINUTE = 60_000;
const TIMEFRAME_MS = {
  '1m': MINUTE, '5m': 5 * MINUTE, '15m': 15 * MINUTE, '1h': 60 * MINUTE, '4h': 240 * MINUTE, '1d': 1440 * MINUTE, '1w': 10_080 * MINUTE,
};
const LINE_STYLE = { win: 'solid', flat: 'solid', loss: 'dashed' };

const listOf = (value) => (Array.isArray(value) ? value.filter((item) => item && typeof item === 'object') : []);

function closeOfBar(open, timeframe) {
  if (timeframe === '1M') {
    const date = new Date(open);
    return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1);
  }
  return TIMEFRAME_MS[timeframe] ? open + TIMEFRAME_MS[timeframe] : null;
}

/**
 * Velas ordenadas y búsqueda de la que contiene una hora. Sin `timeframe`
 * conocido, cada vela dura hasta la siguiente y la última, lo que la anterior.
 * `chartTime` (s) es la hora con la que la serie conoce la vela, si no es su apertura.
 */
function indexCandles(candles, timeframe) {
  const bars = [];
  let isSorted = true;
  for (const candle of listOf(candles)) {
    const open = toFinite(candle.time);
    if (open == null) continue;
    if (bars.length && open < bars[bars.length - 1].open) isSorted = false;
    bars.push({
      open,
      time: toFinite(candle.chartTime) ?? Math.floor(open / 1000),
      low: toFinite(candle.low),
      high: toFinite(candle.high),
      close: toFinite(candle.close),
      closeTime: toFinite(candle.closeTime) ?? open,
    });
  }
  if (!isSorted) bars.sort((a, b) => a.open - b.open);

  const endOf = (index) => {
    const { open, closeTime } = bars[index];
    const next = bars[index + 1]?.open ?? Infinity;
    const end = closeOfBar(open, timeframe);
    if (end != null) return Math.min(end, next);
    if (next !== Infinity) return next;
    return Math.max(closeTime + 1, index > 0 ? 2 * open - bars[index - 1].open : open + 1);
  };
  // Última vela abierta en `time` o antes; -1 si ninguna.
  const lastOpenedBy = (time) => {
    let low = 0;
    let high = bars.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (bars[middle].open <= time) low = middle + 1; else high = middle;
    }
    return low - 1;
  };
  const containing = (time) => {
    if (time == null) return -1;
    const index = lastOpenedBy(time);
    return index >= 0 && time < endOf(index) ? index : -1;
  };
  return { bars, containing, lastOpenedBy };
}

const byTime = (a, b) => (toFinite(a.time) ?? Infinity) - (toFinite(b.time) ?? Infinity) || 0;

const cutLevels = (segments, cutoffMs) => listOf(segments)
  .filter((segment) => toFinite(segment.from) != null && segment.from <= cutoffMs)
  .map(({ from, to, price }) => ({ from, to: Math.min(toFinite(to) ?? cutoffMs, cutoffMs), price }));

/**
 * La operación tal y como se conocía en `cutoffMs`: null si no había empezado
 * y, si seguía abierta, una copia sin nada de lo que pasó después. La copia
 * lleva solo campos conocidos para que uno nuevo no pueda destapar el final.
 */
export function operationAt(operation, cutoffMs = Infinity) {
  const entryTime = toFinite(operation?.entry?.time);
  if (entryTime == null || !(entryTime <= cutoffMs)) return null;
  if (cutoffMs === Infinity) return operation;

  const exits = listOf(operation.exits);
  const seen = exits.filter((exit) => toFinite(exit.time) != null && exit.time <= cutoffMs);
  // A una cerrada `incomplete` le falta un cierre de hora desconocida: puede ser posterior.
  if (operation.status !== 'open' && !operation.incomplete && seen.length === exits.length && exits.length) return operation;
  return {
    id: operation.id,
    side: operation.side,
    entry: operation.entry,
    exits: seen,
    qty: operation.qty,
    stop: cutLevels(operation.stop, cutoffMs),
    takeProfit: cutLevels(operation.takeProfit, cutoffMs),
    fees: null,
    funding: null,
    pnl: null,
    status: 'open',
  };
}

/** Salidas en orden, cada una con `isFinal` si es la que cerró la operación y `share` (0 a 1) de lo que cerró. */
export function describeExits(operation) {
  const exits = listOf(operation?.exits).sort(byTime);
  const isClosed = operation?.status !== 'open' && !operation?.incomplete;
  const total = toFinite(operation?.qty);
  return exits.map((exit, index) => {
    const qty = toFinite(exit.qty);
    return {
      ...exit,
      isFinal: isClosed && index === exits.length - 1,
      share: qty != null && total > 0 ? qty / total : null,
    };
  });
}

export const partialText = (share) => (share == null ? 'Cierre parcial' : `Cierra ${Math.round(share * 100)}%`);

function exitText(exit, operation) {
  return exit.isFinal ? resultText(operation.pnl) ?? 'Salida' : partialText(exit.share);
}

function riskLinesOf(operation, kind, index, lastBar) {
  const { bars, lastOpenedBy } = index;
  const isOpen = operation.status === 'open';
  return listOf(operation[kind]).flatMap((segment) => {
    const price = toFinite(segment.price);
    const segmentStart = toFinite(segment.from);
    const start = segmentStart == null ? null : Math.max(segmentStart, operation.entry.time);
    // El nivel vigente de una operación abierta puede no tener final todavía.
    const end = toFinite(segment.to) ?? (isOpen ? Infinity : null);
    if (price == null || start == null || end == null || end < start) return [];
    const opened = index.containing(start);
    const from = opened >= 0 ? opened : lastOpenedBy(start) + 1;
    const to = Math.min(lastOpenedBy(end), lastBar);
    if (from > to) return [];
    return [{ operationId: operation.id, kind, from: bars[from].time, to: bars[to].time, price }];
  });
}

/**
 * Marcas, enlaces y niveles de una capa, con los tiempos de la serie (s):
 * - `markers`: `{ id, operationId, kind: 'entry'|'partial'|'exit', side, time, position, shape, price, barPrice?, text, outcome }`
 * - `links`: `{ operationId, from: { time, price }, to: { time, price }, outcome, lineStyle, text? }`,
 *   con `outcome: 'open'` para lo que sigue abierto hasta la última vela
 * - `riskLines`: `{ operationId, kind: 'stop'|'takeProfit', from, to, price }`
 * - `timeline`: `{ operation, from, to }` por orden de entrada. `operation` ya está recortada al corte.
 *
 * Cada hora va en la vela que la contiene; si ninguna la contiene, no se marca.
 */
export function buildTradeShapes({ operations, candles, timeframe, cutoffMs = Infinity }) {
  const shapes = { markers: [], links: [], riskLines: [], timeline: [] };
  const index = indexCandles(candles, timeframe);
  const { bars, containing, lastOpenedBy } = index;
  const lastBar = cutoffMs === Infinity ? bars.length - 1 : lastOpenedBy(cutoffMs);
  if (lastBar < 0) return shapes;

  for (const original of listOf(operations)) {
    const operation = operationAt(original, cutoffMs);
    if (!operation || (operation.side !== 'long' && operation.side !== 'short')) continue;
    const isLong = operation.side === 'long';
    const { id: operationId } = operation;
    const entryTime = toFinite(operation.entry.time);
    const entryPrice = toFinite(operation.entry.price);
    const entryBar = containing(entryTime);
    const start = entryBar >= 0 && entryPrice != null ? { time: bars[entryBar].time, price: entryPrice } : null;
    const drawn = [];

    if (entryBar >= 0) {
      const bar = bars[entryBar];
      drawn.push(bar.time);
      shapes.markers.push({
        id: `${operationId}:entry`,
        operationId,
        kind: 'entry',
        side: operation.side,
        time: bar.time,
        position: isLong ? 'belowBar' : 'aboveBar',
        shape: isLong ? 'arrowUp' : 'arrowDown',
        price: entryPrice,
        barPrice: isLong ? bar.low : bar.high,
        text: sideText(operation.side),
        outcome: null,
      });
    }

    describeExits(operation).forEach((exit, exitIndex) => {
      const time = toFinite(exit.time);
      const price = toFinite(exit.price);
      const exitBar = containing(time);
      if (exitBar < 0 || price == null || time < entryTime) return;
      const point = { time: bars[exitBar].time, price };
      drawn.push(point.time);
      shapes.markers.push({
        id: `${operationId}:${exitIndex}`,
        operationId,
        kind: exit.isFinal ? 'exit' : 'partial',
        side: operation.side,
        time: point.time,
        position: 'atPriceMiddle',
        shape: exit.isFinal ? 'square' : 'circle',
        price,
        text: exitText(exit, operation),
        outcome: exit.isFinal ? outcomeOf(operation.pnl) : null,
      });
      if (!start) return;
      const outcome = outcomeOf(exit.pnl);
      shapes.links.push({ operationId, from: start, to: point, outcome, lineStyle: LINE_STYLE[outcome] ?? 'dotted' });
    });

    const isOpen = operation.status === 'open';
    const last = bars[lastBar];
    if (isOpen && start && last.close != null && lastBar >= entryBar) {
      drawn.push(last.time);
      shapes.links.push({
        operationId, from: start, to: { time: last.time, price: last.close }, outcome: 'open', lineStyle: 'dotted', text: 'Abierta',
      });
    }

    const levels = [...riskLinesOf(operation, 'stop', index, lastBar), ...riskLinesOf(operation, 'takeProfit', index, lastBar)];
    shapes.riskLines.push(...levels);
    for (const level of levels) drawn.push(level.from, level.to);
    if (drawn.length) shapes.timeline.push({ operation, from: Math.min(...drawn), to: Math.max(...drawn) });
  }

  shapes.markers.sort((a, b) => a.time - b.time);
  shapes.timeline.sort((a, b) => a.operation.entry.time - b.operation.entry.time);
  return shapes;
}

import { outcomeOf, resultText, sideText, toFinite } from './tradeFormat';

// De operaciones normalizadas (`Operation`, ver server/src/services/lab/operations.js)
// a lo que se dibuja. Funciones puras: ni gráfico ni DOM.

const MINUTE = 60_000;
const TIMEFRAME_MS = {
  '1m': MINUTE, '5m': 5 * MINUTE, '15m': 15 * MINUTE, '1h': 60 * MINUTE, '4h': 240 * MINUTE, '1d': 1440 * MINUTE, '1w': 10_080 * MINUTE,
};
const LINE_STYLE = { win: 'solid', loss: 'dashed' }; // lo demás, punteado

/** Corte de quien no está en replay. Hay que pedirlo: sin corte no se dibuja nada, para no enseñar el futuro por descuido. */
export const NO_CUTOFF = Infinity;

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
 *
 * `update` conserva las velas que no han cambiado (en replay y en vivo solo
 * cambia el final) y devuelve la hora (ms) antes de la cual todo sigue igual.
 */
function createCandleIndex() {
  const sources = [];
  const bars = [];
  let timeframe;
  let isOrdered = true; // y sin velas descartadas: bars[i] sale de sources[i]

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

  const update = (candles, newTimeframe) => {
    const list = Array.isArray(candles) ? candles : [];
    let from = 0;
    if (isOrdered && newTimeframe === timeframe) {
      // La última se rehace siempre: puede haber cambiado dentro del mismo objeto.
      const kept = Math.min(sources.length - 1, list.length);
      while (from < kept && list[from] === sources[from]) from += 1;
    }
    timeframe = newTimeframe;
    isOrdered = true;
    sources.length = from;
    bars.length = from;
    for (let i = from; i < list.length; i += 1) {
      const candle = list[i];
      sources.push(candle);
      const open = toFinite(candle?.time);
      if (open == null) { isOrdered = false; continue; }
      if (bars.length && open < bars[bars.length - 1].open) isOrdered = false;
      bars.push({
        open,
        time: toFinite(candle.chartTime) ?? Math.floor(open / 1000),
        low: toFinite(candle.low),
        high: toFinite(candle.high),
        close: toFinite(candle.close),
        closeTime: toFinite(candle.closeTime) ?? open,
      });
    }
    if (!isOrdered) {
      bars.sort((a, b) => a.open - b.open);
      return -Infinity;
    }
    // La vela anterior a la primera que cambia también pudo cambiar de final.
    return from > 1 ? bars[from - 1].open : -Infinity;
  };
  return { update, containing, lastOpenedBy, bars };
}

const byTime = (a, b) => (toFinite(a.time) ?? Infinity) - (toFinite(b.time) ?? Infinity) || 0;

const cutLevels = (segments, cutoffMs) => listOf(segments)
  .filter((segment) => toFinite(segment.from) != null && segment.from <= cutoffMs)
  .map(({ from, to, price }) => ({ from, to: Math.min(toFinite(to) ?? cutoffMs, cutoffMs), price }));

/**
 * La operación tal y como se conocía en `cutoffMs`: null si no había empezado
 * y, si seguía abierta, una copia sin nada de lo que pasó después. La copia
 * lleva solo campos conocidos para que uno nuevo no pueda destapar el final.
 * Sin replay, `cutoffMs` es NO_CUTOFF; si falta, no se ve ninguna.
 *
 * Pendiente para la fase 5: `qty` y el precio de entrada son los finales. Si un
 * bot real amplía su posición, la copia adelanta esas ampliaciones. Para
 * evitarlo hace falta que `Operation` traiga la entrada desglosada por ejecución.
 */
export function operationAt(operation, cutoffMs) {
  const entryTime = toFinite(operation?.entry?.time);
  if (entryTime == null || !(entryTime <= cutoffMs)) return null;
  if (cutoffMs === NO_CUTOFF) return operation;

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

/** Última hora de una operación que ya no cambiará, o Infinity si todavía puede. */
function settledTime(operation) {
  const exits = listOf(operation.exits);
  if (operation.status === 'open' || operation.incomplete || !exits.length) return Infinity;
  const levels = [...listOf(operation.stop), ...listOf(operation.takeProfit)];
  const times = [operation.entry?.time, ...exits.map((exit) => exit.time), ...levels.flatMap(({ from, to }) => [from, to])];
  return Math.max(...times.map((time) => toFinite(time) ?? Infinity));
}

/** Formas de una operación, o null si no hay nada que dibujar. */
function shapesOf(original, index, lastBar, cutoffMs) {
  const operation = operationAt(original, cutoffMs);
  if (!operation || (operation.side !== 'long' && operation.side !== 'short')) return null;
  const { bars, containing } = index;
  const { id: operationId, side } = operation;
  const isLong = side === 'long';
  const entryTime = toFinite(operation.entry.time);
  const entryPrice = toFinite(operation.entry.price);
  const entryBar = containing(entryTime);
  const start = entryBar >= 0 && entryPrice != null ? { time: bars[entryBar].time, price: entryPrice } : null;
  const markers = [];
  const links = [];
  const drawn = [];

  if (entryBar >= 0) {
    const bar = bars[entryBar];
    drawn.push(bar.time);
    markers.push({
      id: `${operationId}:entry`,
      operationId,
      kind: 'entry',
      side,
      time: bar.time,
      position: isLong ? 'belowBar' : 'aboveBar',
      shape: isLong ? 'arrowUp' : 'arrowDown',
      price: entryPrice,
      barPrice: isLong ? bar.low : bar.high,
      text: sideText(side),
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
    markers.push({
      id: `${operationId}:${exitIndex}`,
      operationId,
      kind: exit.isFinal ? 'exit' : 'partial',
      side,
      time: point.time,
      position: 'atPriceMiddle',
      shape: exit.isFinal ? 'square' : 'circle',
      price,
      text: exitText(exit, operation),
      outcome: exit.isFinal ? outcomeOf(operation.pnl) : null,
    });
    if (!start) return;
    const outcome = outcomeOf(exit.pnl);
    links.push({ operationId, from: start, to: point, outcome, lineStyle: LINE_STYLE[outcome] ?? 'dotted' });
  });

  const last = bars[lastBar];
  if (operation.status === 'open' && start && last.close != null && lastBar >= entryBar) {
    drawn.push(last.time);
    links.push({
      operationId, from: start, to: { time: last.time, price: last.close }, outcome: 'open', lineStyle: 'dotted', text: 'Abierta',
    });
  }

  const riskLines = [...riskLinesOf(operation, 'stop', index, lastBar), ...riskLinesOf(operation, 'takeProfit', index, lastBar)];
  for (const line of riskLines) drawn.push(line.from, line.to);
  if (!drawn.length) return null;
  return { markers, links, riskLines, item: { operation, from: Math.min(...drawn), to: Math.max(...drawn) } };
}

/**
 * Crea una función que calcula las formas de varias capas y recuerda el cálculo
 * anterior: las operaciones terminadas antes del corte, sobre velas que no han
 * cambiado, no se rehacen. Si en una capa no cambió nada, devuelve el mismo objeto.
 *
 * `({ layers: [{ id, operations }], candles, timeframe, cutoffMs }) -> [formas]`, en el orden de `layers`.
 */
export function createShapesBuilder() {
  const index = createCandleIndex();
  let memory = new Map(); // id de capa -> { pieces, shapes }

  return ({ layers, candles, timeframe, cutoffMs }) => {
    const unchangedBefore = index.update(candles, timeframe);
    const lastBar = cutoffMs === NO_CUTOFF ? index.bars.length - 1 : index.lastOpenedBy(cutoffMs);
    const next = new Map();

    const results = layers.map(({ id, operations }) => {
      const previous = memory.get(id);
      const list = lastBar < 0 ? [] : listOf(operations);
      let isSame = previous?.pieces.length === list.length;
      const pieces = list.map((original, i) => {
        const known = previous?.pieces[i];
        if (known?.original === original && known.settledAt < unchangedBefore && known.settledAt <= cutoffMs) return known;
        const made = shapesOf(original, index, lastBar, cutoffMs);
        // Las que aún no han empezado siguen sin dibujarse: no cuentan como cambio.
        if (made || known?.made || known?.original !== original) isSame = false;
        // Solo está terminada si el corte no la recortó.
        return { original, made, settledAt: made?.item.operation === original ? settledTime(original) : Infinity };
      });
      let shapes = previous?.shapes;
      if (!isSame) {
        shapes = { markers: [], links: [], riskLines: [], timeline: [] };
        for (const { made } of pieces) {
          if (!made) continue;
          shapes.markers.push(...made.markers);
          shapes.links.push(...made.links);
          shapes.riskLines.push(...made.riskLines);
          shapes.timeline.push(made.item);
        }
        shapes.markers.sort((a, b) => a.time - b.time);
        shapes.timeline.sort((a, b) => a.operation.entry.time - b.operation.entry.time);
      }
      next.set(id, { pieces, shapes });
      return shapes;
    });
    memory = next;
    return results;
  };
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
 * `cutoffMs` es obligatorio: NO_CUTOFF fuera de replay.
 */
export function buildTradeShapes({ operations, candles, timeframe, cutoffMs }) {
  return createShapesBuilder()({ layers: [{ id: 0, operations }], candles, timeframe, cutoffMs })[0];
}

/**
 * Qué velas puede ver una estrategia. El cursor lo usa el motor, que es quien
 * tiene la serie entera: entrega solo las cerradas. La vista la usa el proceso de
 * la estrategia con lo que ha ido recibiendo.
 */

/**
 * `advance(closeTime)` da las velas que pasan a verse: las de `closeTime` menor o
 * igual. Se para en la primera que no, también si la serie viniera desordenada.
 */
function createSeriesCursor(candles) {
  let next = 0;
  return {
    advance(closeTime) {
      const start = next;
      while (next < candles.length && candles[next].closeTime <= closeTime) next += 1;
      return candles.slice(start, next);
    },
  };
}

/**
 * Últimas `size` velas recibidas. La ventana es la misma en histórico, sombra y
 * real: sin ella, una media con toda la historia daría otro valor en real.
 */
function createSeriesView(size) {
  let candles = [];
  return {
    push(items) {
      for (const item of items) candles.push(item);
      // De golpe y no de una en una, que movería la lista entera en cada vela.
      if (candles.length > size * 2) candles = candles.slice(-size);
    },
    /** Copias: lo que la estrategia cambie en ellas no altera las siguientes. */
    last(limit = size) {
      if (!Number.isInteger(limit) || limit < 1) throw new Error('El número de velas debe ser un entero mayor que 0');
      return candles.slice(-Math.min(limit, size)).map((candle) => ({ ...candle }));
    },
  };
}

module.exports = { createSeriesCursor, createSeriesView };

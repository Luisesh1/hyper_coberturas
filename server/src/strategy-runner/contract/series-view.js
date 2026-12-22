/**
 * Qué velas puede ver una estrategia. El cursor lo usa el motor, que es quien
 * tiene la serie entera: entrega solo las cerradas. La vista la usa el proceso de
 * la estrategia con lo que ha ido recibiendo.
 */

const DAY = 24 * 3_600_000;
// Lo que dura cada temporalidad. Los meses, el más corto y el más largo.
const DURATIONS = {
  '1m': 60_000, '5m': 300_000, '15m': 900_000, '1h': 3_600_000, '4h': 4 * 3_600_000, '1d': DAY, '1w': 7 * DAY, '1M': [28 * DAY, 31 * DAY],
};
// Con el cambio de hora, una sesión diaria puede cerrar una hora antes.
const MIN_DURATION_SHARE = 0.9;

/**
 * Lanza si por sus fechas una vela podría verse antes de cerrarse: `closeTime` que
 * falta, que no es posterior a la apertura, desordenado, o que no cuadra con la
 * temporalidad (hay fuentes que ponen ahí una hora de apertura). Sin `timeframe` no se
 * mira cuánto dura.
 */
function assertClosedSeries(candles, name, timeframe) {
  const [shortest, longest = shortest] = [DURATIONS[timeframe] ?? [0, Infinity]].flat();
  let previous = null;
  candles.forEach((candle, index) => {
    const { time, closeTime } = candle ?? {};
    const duration = closeTime - time + 1; // unas fuentes cierran 1 ms antes de la siguiente
    const isValid = Number.isFinite(time) && Number.isFinite(closeTime) && closeTime > time
      && duration >= shortest * MIN_DURATION_SHARE && duration <= longest + 1
      && (!previous || (time > previous.time && closeTime > previous.closeTime));
    if (!isValid) throw new Error(`Las velas de ${name} no son válidas: la ${index + 1}ª no tiene una hora de cierre correcta`);
    previous = candle;
  });
}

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

module.exports = { assertClosedSeries, createSeriesCursor, createSeriesView };

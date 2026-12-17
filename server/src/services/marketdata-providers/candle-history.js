/** Descarga por páginas de un periodo largo, sin inventar ni repetir velas. */

const MAX_REQUESTS = 120;

const isPrice = (value) => Number.isFinite(value) && value > 0;

/** De dos versiones de una vela, la de más volumen: no depende del orden de llegada. */
function isBetter(a, b) {
  if (a.volume !== b.volume) return a.volume > b.volume;
  if (a.trades !== b.trades) return a.trades > b.trades;
  return JSON.stringify(a) > JSON.stringify(b);
}

/**
 * Velas legibles, ordenadas, una por hora de apertura y siempre con los mismos
 * campos. `closeTime` es igual a `time` si la fuente no da un cierre posterior.
 */
function normalizeCandles(rows) {
  const byTime = new Map();
  for (const row of rows) {
    const time = Number(row.time);
    const candle = {
      time,
      closeTime: Number(row.closeTime) > time ? Number(row.closeTime) : time,
      open: Number(row.open),
      high: Number(row.high),
      low: Number(row.low),
      close: Number(row.close),
      volume: Number(row.volume) || 0,
      trades: Number(row.trades) || 0,
    };
    const isReadable = Number.isFinite(time) && Number.isFinite(candle.closeTime)
      && [candle.open, candle.high, candle.low, candle.close].every(isPrice)
      && candle.high >= candle.low;
    if (!isReadable) continue;
    const other = byTime.get(time);
    if (!other || isBetter(candle, other)) byTime.set(time, candle);
  }
  return [...byTime.values()].sort((a, b) => a.time - b.time);
}

/**
 * Velas que abren entre `startTime` y `endTime` (inclusive), de la más nueva a la
 * más antigua en páginas de `pageCandles`. Una respuesta puede traer menos de las
 * pedidas, por cualquiera de los dos extremos: lo que falte se vuelve a pedir.
 * Una página vacía puede ser un hueco del mercado o el final de la historia: para
 * distinguirlos se pide de una vez todo lo anterior, y si tampoco hay nada, acaba.
 */
async function collectCandles({ fetchPage, startTime, endTime, timeframeMs, pageCandles }) {
  const minBarMs = timeframeMs * 0.9; // un mes dura menos que la media
  const found = [];
  const pending = [{ from: startTime, to: endTime }];
  for (let requests = 0; pending.length; requests += 1) {
    if (requests === MAX_REQUESTS) throw new Error(`El periodo necesita más de ${MAX_REQUESTS} peticiones`);
    const { from, to, whole } = pending.pop();
    const pageStart = whole ? from : Math.max(from, to - (pageCandles * timeframeMs) + 1);
    const page = normalizeCandles(await fetchPage({ startTime: pageStart, endTime: to }))
      .filter(({ time }) => time >= pageStart && time <= to);
    if (!page.length) {
      if (pageStart > from) pending.push({ from, to: pageStart - 1, whole: true });
      continue;
    }
    for (const candle of page) found.push(candle);
    const first = page[0].time;
    const last = page[page.length - 1];
    if (first - from >= minBarMs) pending.push({ from, to: first - 1 });
    // closeTime es el último instante de la vela: si llega a `to`, no cabe otra.
    if (to > last.closeTime) pending.push({ from: Math.max(last.time, last.closeTime) + 1, to });
  }
  return normalizeCandles(found);
}

module.exports = { collectCandles, normalizeCandles };

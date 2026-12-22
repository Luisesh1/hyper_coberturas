'use strict';

/**
 * Tendencia por cruce de dos medias simples del cierre (rápida y lenta).
 * Rápida por encima de la lenta → 'bullish'; por debajo → 'bearish'; iguales
 * → sin tendencia (direction null). Solo velas cerradas (`closeTime < now`),
 * como la banda ATR. Filas Binance: [openTime, o, h, l, c, v, closeTime].
 * Devuelve { direction, fast, slow, fastLength, slowLength, closeTime } o
 * null si faltan velas o alguna no es válida.
 */
function smaTrend(candles, { fastLength = 10, slowLength = 55, now = Date.now() } = {}) {
  if (!Number.isInteger(fastLength) || !Number.isInteger(slowLength) ||
      fastLength < 1 || slowLength <= fastLength || !Array.isArray(candles)) return null;
  const closed = candles.filter((row) =>
    Array.isArray(row) && row.length >= 7 && Number.isFinite(Number(row[6])) && Number(row[6]) < now);
  if (closed.length < slowLength) return null;
  let lastOpen = -1;
  const closes = [];
  for (const row of closed) {
    const openTime = Number(row[0]);
    const close = Number(row[4]);
    if (!Number.isFinite(openTime) || openTime <= lastOpen || !(close > 0)) return null;
    lastOpen = openTime;
    closes.push(close);
  }
  const mean = (n) => closes.slice(-n).reduce((s, v) => s + v, 0) / n;
  const fast = mean(fastLength);
  const slow = mean(slowLength);
  const direction = fast > slow ? 'bullish' : fast < slow ? 'bearish' : null;
  return { direction, fast, slow, fastLength, slowLength, closeTime: Number(closed[closed.length - 1][6]) };
}

module.exports = { smaTrend };

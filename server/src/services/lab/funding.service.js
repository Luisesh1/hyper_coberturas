/**
 * Tasas de funding de un periodo, para las simulaciones. Salen de Hyperliquid con el
 * mismo turno y el mismo cupo que el historial de velas, que cede el paso a
 * coberturas y bots. Los bloques ya cerrados se guardan y no se vuelven a pedir.
 */
const fundingRates = require('../../repositories/funding-rates.repository');
const hyperliquid = require('../marketdata-providers/hyperliquid.provider');
const { AppError, ExternalServiceError, JobAbortedError, ValidationError } = require('../../errors/app-error');

const HOUR = 3_600_000;
const BLOCK = hyperliquid.FUNDING_PAGE * HOUR;
// La tasa de una hora se publica poco después de que empiece.
const PUBLISH_GRACE_MS = HOUR;
// Una hora que la API no dio se vuelve a pedir, pero no en cada prueba.
const GAP_RETRY_MS = 24 * HOUR;
// Tres años son unas 53 peticiones y 5 minutos del cupo de los experimentos. Lo que dé
// tiempo a cargar queda guardado para el siguiente intento.
const limits = { interactive: 10_000, batch: 8 * 60_000 };

/** Una por hora, en el orden del bloque, o null donde falte. Conserva las que ya se tenían. */
function toBlock(rows, from, known = []) {
  const byTime = new Map(rows.map(({ time, rate }) => [time, rate]));
  return Array.from({ length: hyperliquid.FUNDING_PAGE }, (_, i) => byTime.get(from + (i * HOUR)) ?? known[i] ?? null);
}

/**
 * `from` y `to` en ms: las horas en punto que hay entre los dos, inclusive. `rates` va
 * en orden; `complete` es false si falta alguna hora.
 *
 * `lane`: en 'interactive' alguien espera, así que si el cupo o la API no responden a
 * tiempo devuelve lo que haya, incompleto. En 'batch' lanza, y la prueba se reintenta:
 * ahí incompleto significa que Hyperliquid no tiene el dato. `deadline` (ms) acorta la
 * espera del carril: las sombras no pueden retener su repaso minutos por una tasa.
 */
async function loadFunding({ asset, from, to, lane = 'batch', userId, signal, deadline: until, now = Date.now() }) {
  if (!Object.hasOwn(limits, lane)) throw new ValidationError('El funding se carga para el carril interactive o batch');
  const first = Math.ceil(from / HOUR) * HOUR;
  const last = Math.floor(to / HOUR) * HOUR;
  if (first > last) return { rates: [], complete: true };
  const deadline = Math.min(Date.now() + limits[lane], until ?? Infinity);
  const startOf = (time) => Math.floor(time / BLOCK) * BLOCK;
  const stored = await fundingRates.getBlocks(asset, startOf(first), startOf(last));

  const rates = [];
  let complete = true;
  let canFetch = true;
  for (let start = startOf(first); start <= last; start += BLOCK) {
    const hours = [];
    for (let time = Math.max(start, first); time <= Math.min(last, start + BLOCK - HOUR); time += HOUR) hours.push(time);
    const saved = stored.get(start);
    let block = saved?.rates ?? [];
    const rateAt = (time) => block[(time - start) / HOUR] ?? null;
    const hasGaps = () => hours.some((time) => rateAt(time) === null);
    const isRecent = saved && now - saved.fetchedAt < GAP_RETRY_MS;
    if (canFetch && start <= now && hasGaps() && !isRecent) {
      try {
        const rows = await hyperliquid.fetchFundingPage(
          { asset, startTime: start, endTime: Math.min(start + BLOCK - 1, now) }, { lane, userId, deadline, signal },
        );
        block = toBlock(rows, start, saved?.rates);
      } catch (error) {
        if (error instanceof JobAbortedError) throw error;
        if (lane === 'batch') {
          if (error instanceof AppError) throw error;
          throw new ExternalServiceError(`No se pudo obtener el funding de ${asset}`, { cause: error.message });
        }
        canFetch = false;
      }
      if (canFetch && start + BLOCK + PUBLISH_GRACE_MS <= now) await fundingRates.saveBlock({ asset, from: start, rates: block, now });
    }
    for (const time of hours) {
      const rate = rateAt(time);
      if (rate === null) complete = false;
      else rates.push({ time, rate });
    }
  }
  return { rates, complete };
}

module.exports = {
  loadFunding,
  // Solo para tests.
  _limits: limits,
};

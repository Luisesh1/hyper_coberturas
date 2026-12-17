/**
 * Velas con las que se repite una simulación. Cada conjunto lleva delante las de
 * calentamiento: la estrategia las ve, pero no se evalúan. Se guarda una vez y se
 * identifica por su huella.
 */
const { createHash } = require('node:crypto');
const { setImmediate: yieldLoop } = require('node:timers/promises');
const candleSetsRepository = require('../../repositories/candle-sets.repository');
const marketData = require('../market-data.service');
const { normalizeCandles } = require('../marketdata-providers/candle-history');
const { MAX_CANDLES } = require('../../strategy-runner/run-job');
const { AppError, ExternalServiceError, NotFoundError, ValidationError } = require('../../errors/app-error');

const WARMUP_BARS = 300;
const MAX_WARMUP_BARS = 1_000;
// Veces que se buscan más atrás las velas de calentamiento que falten, en un
// tramo cada vez mayor: la bolsa cierra noches y fines de semana.
const WARMUP_SEARCHES = 3;
const MONTH_MARGIN = 1.05; // un mes de 31 días frente a los 30 de TIMEFRAME_TO_MS

/**
 * Último instante de la vela: con él se fechan las operaciones. Yahoo pone en
 * `closeTime` una hora de apertura (la suya o, en 4h, la de su última hora); ahí, y
 * donde falte, sale de la temporalidad.
 */
function closeOf({ time, closeTime }, datasource, timeframe) {
  if (datasource !== 'yahoo' && closeTime > time) return closeTime;
  if (timeframe !== '1M') return time + marketData.TIMEFRAME_TO_MS[timeframe] - 1;
  const date = new Date(time);
  return Date.UTC(
    date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), date.getUTCHours(), date.getUTCMinutes(),
  ) - 1;
}

/** Con el cambio de hora, una sesión diaria puede abrir menos de 24 h después que la anterior. */
function withoutOverlaps(candles) {
  return candles.map((candle, i) => (
    candle.closeTime >= candles[i + 1]?.time ? { ...candle, closeTime: candles[i + 1].time - 1 } : candle
  ));
}

/** Cubre todo lo que decide qué se evalúa: también cuántas velas son de calentamiento. */
function fingerprintOf({ asset, timeframe, datasource, warmupBars, candles }) {
  return createHash('sha256')
    .update(JSON.stringify(['candles-1', datasource, asset, timeframe, warmupBars]))
    .update(JSON.stringify(candles))
    .digest('hex');
}

function tooMany(count) {
  return new ValidationError(`Una prueba admite ${MAX_CANDLES} velas como máximo y el periodo pedido tiene ${count}`);
}

function assertRequest({ from, to, warmupBars, now }) {
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0) {
    throw new ValidationError('from y to deben ser instantes en milisegundos');
  }
  if (from >= to) throw new ValidationError('from debe ser menor que to');
  if (from >= now) throw new ValidationError('El periodo pedido aún no ha empezado');
  if (!Number.isInteger(warmupBars) || warmupBars < 0 || warmupBars > MAX_WARMUP_BARS) {
    throw new ValidationError(`warmupBars debe ser un entero entre 0 y ${MAX_WARMUP_BARS}`);
  }
}

/**
 * Velas cerradas de un periodo, precedidas de `warmupBars`. Entran las que abren
 * desde `from` y han cerrado en `to` como tarde, así que dos periodos contiguos no
 * comparten ninguna. Los huecos del mercado se dejan como están. `closeTime` es
 * siempre el último instante de la vela, también donde la fuente no lo da bien.
 *
 * Si la historia no llega tan atrás, las primeras velas que haya se gastan en el
 * calentamiento y la evaluación empieza más tarde. `partial`: lo evaluado
 * (`actualFrom`..`actualTo`) no cubre todo lo pedido. Que falte solo la vela en
 * curso no cuenta.
 */
async function loadCandleSet({ asset: assetInput, timeframe: timeframeInput, datasource: datasourceInput, from, to, warmupBars = WARMUP_BARS, now = Date.now() }) {
  const asset = marketData.normalizeAsset(assetInput);
  const timeframe = marketData.normalizeTimeframe(timeframeInput);
  const datasource = marketData.normalizeDatasource(datasourceInput);
  assertRequest({ from, to, warmupBars, now });
  const timeframeMs = marketData.TIMEFRAME_TO_MS[timeframe];
  const firstBar = Math.ceil(from / timeframeMs) * timeframeMs;
  const requested = Math.floor((to + 1 - firstBar) / timeframeMs);
  if (requested > MAX_CANDLES) throw tooMany(requested);

  const read = async (startTime, endTime) => {
    let rows;
    try {
      rows = await marketData.PROVIDERS[datasource].fetchCandleHistory({
        symbol: asset, timeframe, timeframeMs, startTime: Math.max(0, startTime), endTime,
      });
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new ExternalServiceError(`No se pudieron obtener las velas de ${asset} (${datasource})`, { cause: error.message });
    }
    const end = Math.min(to, now - 1);
    return normalizeCandles(rows)
      .map((candle) => ({ ...candle, closeTime: closeOf(candle, datasource, timeframe) }))
      .filter(({ closeTime }) => closeTime <= end);
  };

  let candles = await read(firstBar - (warmupBars * timeframeMs), Math.min(to, now));
  const countBefore = () => {
    const index = candles.findIndex(({ time }) => time >= from);
    return index === -1 ? candles.length : index;
  };
  for (let search = 1; search <= WARMUP_SEARCHES && candles.length; search += 1) {
    const missing = warmupBars - countBefore();
    if (missing <= 0) break;
    const { time } = candles[0];
    candles = [...await read(time - (missing * timeframeMs * (4 ** search)), time - 1), ...candles];
  }

  const before = countBefore();
  if (before === candles.length) throw new ValidationError(`No hay velas cerradas de ${asset} en el periodo pedido`);
  const start = Math.max(before, warmupBars);
  if (start >= candles.length) {
    throw new ValidationError(`No hay historia suficiente de ${asset} en ${timeframe}: hay ${candles.length} velas y ${warmupBars} son de calentamiento`);
  }
  candles = withoutOverlaps(candles.slice(start - warmupBars));
  const evaluated = candles.length - warmupBars;
  if (evaluated > MAX_CANDLES) throw tooMany(evaluated);

  const actualFrom = candles[warmupBars].time;
  const actualTo = candles[candles.length - 1].closeTime;
  const startsLate = before < warmupBars || (before === 0 && actualFrom - from >= timeframeMs);
  const endsEarly = to - actualTo > timeframeMs * MONTH_MARGIN;

  // Con 20.000 velas, la huella y el guardado tardan decenas de ms cada uno: entre
  // medias se cede el turno a las coberturas, que corren en este proceso.
  const fingerprint = fingerprintOf({ asset, timeframe, datasource, warmupBars, candles });
  await yieldLoop();
  const { id } = await candleSetsRepository.save({
    fingerprint, asset, timeframe, datasource, from: actualFrom, to: actualTo, candles,
  });
  return { id, fingerprint, candles, actualFrom, actualTo, warmupBars, partial: startsLate || endsEarly };
}

/**
 * Un conjunto ya guardado, para repetir una prueba con los mismos datos. Sin
 * `partial`: depende de lo que se pidió, y está en cada ejecución. Las velas no
 * tienen dueño: quien llama debe haber llegado al id desde una ejecución del usuario.
 */
async function getCandleSet(id) {
  const set = await candleSetsRepository.getById(id);
  if (!set) throw new NotFoundError('Velas no encontradas');
  if (!set.candles) throw new NotFoundError('Las velas de esta prueba ya no se conservan');
  return {
    id: set.id,
    fingerprint: set.fingerprint,
    candles: set.candles,
    actualFrom: set.from,
    actualTo: set.to,
    warmupBars: set.candles.findIndex(({ time }) => time >= set.from),
  };
}

module.exports = { WARMUP_BARS, getCandleSet, loadCandleSet };

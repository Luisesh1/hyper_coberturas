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
/**
 * Velas evaluadas como máximo. En pantalla son menos: el ejecutor da 8 s a lo que
 * alguien espera mirando, y una estrategia que pide todo el histórico en cada vela
 * tarda con el cuadrado de las velas (tiempos en simulation.service.js).
 */
const CANDLE_LIMITS = { interactive: 4_000, batch: MAX_CANDLES };
// Lo que puede durar una carga entera, con todas sus páginas y esperas.
const limits = { interactive: 30_000, batch: 2 * 60_000 };
// Cierre normal más largo de una bolsa: un fin de semana con dos festivos.
const MAX_CLOSURE_MS = 5 * 24 * 3_600_000;

/** `time` más `count` velas. Los meses, por calendario. */
function addBars(time, count, timeframe) {
  if (timeframe !== '1M') return time + (count * marketData.TIMEFRAME_TO_MS[timeframe]);
  const date = new Date(time);
  return date.setUTCMonth(date.getUTCMonth() + count);
}

/** Velas enteras que caben entre dos instantes. */
function barsBetween(from, to, timeframe) {
  if (to <= from) return 0;
  if (timeframe !== '1M') return Math.floor((to - from) / marketData.TIMEFRAME_TO_MS[timeframe]);
  const [start, end] = [new Date(from), new Date(to)];
  const months = ((end.getUTCFullYear() - start.getUTCFullYear()) * 12) + end.getUTCMonth() - start.getUTCMonth();
  return addBars(from, months, timeframe) > to ? months - 1 : months;
}

/**
 * Velas del periodo que ya deberían existir y no se evalúan: las de antes de la
 * primera, los huecos y las de después de la última. Hyperliquid y Binance no
 * cierran. Yahoo sí: ahí un tramo sin velas de hasta MAX_CLOSURE_MS se da por
 * cierre, y en uno mayor se cuentan también sus noches.
 */
function countMissing(evaluated, { from, end, datasource, timeframe }) {
  const missing = (start, stop) => (
    datasource === 'yahoo' && stop - start <= MAX_CLOSURE_MS ? 0 : barsBetween(start, stop, timeframe)
  );
  let count = missing(from, evaluated[0].time);
  for (let i = 1; i < evaluated.length; i += 1) count += missing(evaluated[i - 1].closeTime + 1, evaluated[i].time);
  return count + missing(evaluated[evaluated.length - 1].closeTime + 1, end + 1);
}

/**
 * Último instante de la vela: con él se fechan las operaciones. Yahoo pone en
 * `closeTime` una hora de apertura (la suya o, en 4h, la de su última hora); ahí, y
 * donde falte, sale de la temporalidad.
 */
function closeOf({ time, closeTime }, datasource, timeframe) {
  if (datasource !== 'yahoo' && closeTime > time) return closeTime;
  return addBars(time, 1, timeframe) - 1;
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

function assertCandleCount(count, lane) {
  const max = CANDLE_LIMITS[lane];
  if (count <= max) return;
  const hint = lane === 'interactive' ? '. Acorta el periodo o guárdalo como experimento' : '';
  throw new ValidationError(`Una ${lane === 'interactive' ? 'simulación en pantalla' : 'prueba'} admite ${max} velas como máximo y el periodo pedido tiene ${count}${hint}`);
}

function assertRequest({ from, to, warmupBars, now, lane }) {
  if (!Object.hasOwn(CANDLE_LIMITS, lane)) throw new ValidationError('Las velas se cargan para el carril interactive o batch');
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
 * calentamiento y la evaluación empieza más tarde.
 *
 * `missingCandles`: ver countMissing. `partial`: falta alguna o `to` está en el
 * futuro; lo evaluado va de `actualFrom` a `actualTo`. La vela en curso no cuenta.
 * `lane`: el de la simulación que las usará; decide el máximo de velas, la espera
 * y la prioridad. `save: false` no las guarda, y `id` es null.
 */
async function loadCandleSet({
  asset: assetInput, timeframe: timeframeInput, datasource: datasourceInput, from, to,
  warmupBars = WARMUP_BARS, lane = 'batch', save = true, now = Date.now(),
}) {
  const timeframe = marketData.normalizeTimeframe(timeframeInput);
  const datasource = marketData.normalizeDatasource(datasourceInput);
  // Binance no distingue mayúsculas; las demás fuentes sí.
  const trimmed = marketData.normalizeAsset(assetInput);
  const asset = datasource === 'binance' ? trimmed.toUpperCase() : trimmed;
  assertRequest({ from, to, warmupBars, now, lane });
  const timeframeMs = marketData.TIMEFRAME_TO_MS[timeframe];
  // Las semanas y los meses no empiezan en un múltiplo de su duración.
  const firstBar = ['1w', '1M'].includes(timeframe) ? from : Math.ceil(from / timeframeMs) * timeframeMs;
  assertCandleCount(barsBetween(firstBar, to + 1, timeframe), lane);
  const deadline = Date.now() + limits[lane];
  const end = Math.min(to, now - 1);

  const read = async (startTime, endTime) => {
    let rows;
    try {
      rows = await marketData.PROVIDERS[datasource].fetchCandleHistory({
        symbol: asset, timeframe, timeframeMs, startTime: Math.max(0, startTime), endTime, lane, deadline,
      });
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new ExternalServiceError(`No se pudieron obtener las velas de ${asset} (${datasource})`, { cause: error.message });
    }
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
  const evaluated = candles.slice(warmupBars);
  assertCandleCount(evaluated.length, lane);

  const actualFrom = evaluated[0].time;
  const actualTo = evaluated[evaluated.length - 1].closeTime;
  const missingCandles = countMissing(evaluated, { from, end, datasource, timeframe });
  const isFuture = to >= addBars(now, 1, timeframe);
  const set = {
    candles, actualFrom, actualTo, warmupBars, missingCandles, partial: missingCandles > 0 || isFuture,
  };

  const fingerprint = fingerprintOf({ asset, timeframe, datasource, warmupBars, candles });
  if (!save) return { id: null, fingerprint, ...set };
  // Con 20.000 velas, la huella y el guardado tardan decenas de ms cada uno: entre
  // medias se cede el turno a las coberturas, que corren en este proceso.
  await yieldLoop();
  const { id } = await candleSetsRepository.save({
    fingerprint, asset, timeframe, datasource, from: actualFrom, to: actualTo, candles,
  });
  return { id, fingerprint, ...set };
}

/**
 * Un conjunto ya guardado, para repetir una prueba con los mismos datos. Sin
 * `partial` ni `missingCandles`: dependen de lo que se pidió. Las velas no tienen
 * dueño: quien llama debe haber llegado al id desde una ejecución del usuario.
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

module.exports = {
  CANDLE_LIMITS,
  assertCandleCount,
  WARMUP_BARS,
  getCandleSet,
  loadCandleSet,
  // Solo para tests.
  _limits: limits,
};

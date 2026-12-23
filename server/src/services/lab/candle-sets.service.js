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
const { MAX_WARMUP } = require('../../strategy-runner/contract/params');
const { MAX_CANDLES } = require('../../strategy-runner/run-job');
const { AppError, ExternalServiceError, NotFoundError, ValidationError } = require('../../errors/app-error');

const WARMUP_BARS = 300;
const MAX_WARMUP_BARS = MAX_WARMUP; // lo que puede pedir una estrategia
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
const DAY_MS = 24 * 3_600_000;
// Festivos seguidos que se admiten como cierre: los de Navidad o Semana Santa.
const MAX_CLOSED_WEEKDAYS = 2;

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

/** Las fuentes de criptomonedas no cierran. En Yahoo son los pares: BTC-USD, pero no BRK-B ni BAC-PL. */
const hasClosures = (datasource, asset, timeframe) => datasource === 'yahoo'
  && !['1w', '1M'].includes(timeframe) && !/-[A-Z]{3,4}$/i.test(asset);

/** Días laborables enteros sin velas. En 1d, los de las velas que faltan; si no, los del calendario UTC. */
function weekdaysBetween(from, to, timeframe) {
  const isDaily = timeframe === '1d';
  // Sídney y Wellington abren la víspera en UTC.
  const shift = isDaily ? 3 * 3_600_000 : 0;
  let count = 0;
  for (let day = isDaily ? from : Math.ceil(from / DAY_MS) * DAY_MS; day + DAY_MS <= to; day += DAY_MS) {
    if (![0, 6].includes(new Date(day + shift).getUTCDay())) count += 1;
  }
  return count;
}

/**
 * Tramos del periodo donde ya debería haber velas y no las hay. `periodCandles`:
 * todas las que hay en él, se evalúen o no.
 *
 * Donde hay cierres no se puede saber si un tramo es un cierre o un fallo de la
 * fuente. Hasta MAX_CLOSED_WEEKDAYS días laborables va a `possibleClosures`, que
 * dice cuántos tramos son, las velas que cabrían, los días laborables enteros que hay
 * dentro y el más largo. Si faltan más, se cuentan como velas que faltan; fuera de 1d
 * incluyen las noches, así que son un máximo.
 *
 * `weekdays` es 0 con noches y fines de semana, y 1 o más con un festivo o un fallo de
 * la fuente. Un 0 no descarta un fallo: unas horas sin velas no llegan a un día entero.
 * Por eso ninguna pantalla debe decir «completo» ni «cierres normales» (ver §10 del diseño).
 */
function findMissing(periodCandles, { from, end, datasource, asset, timeframe }) {
  const canClose = hasClosures(datasource, asset, timeframe);
  const possibleClosures = { count: 0, candles: 0, weekdays: 0, longest: null };
  let missing = 0;
  const check = (start, stop) => {
    const candles = barsBetween(start, stop, timeframe);
    if (!candles) return;
    const weekdays = canClose ? weekdaysBetween(start, stop, timeframe) : 0;
    if (!canClose || weekdays > MAX_CLOSED_WEEKDAYS) {
      missing += canClose ? Math.min(candles, weekdays * barsBetween(0, DAY_MS, timeframe)) : candles;
      return;
    }
    const { longest } = possibleClosures;
    possibleClosures.count += 1;
    possibleClosures.candles += candles;
    possibleClosures.weekdays += weekdays;
    if (!longest || stop - start > longest.to - longest.from) possibleClosures.longest = { from: start, to: stop };
  };
  check(from, periodCandles[0].time);
  for (let i = 1; i < periodCandles.length; i += 1) check(periodCandles[i - 1].closeTime + 1, periodCandles[i].time);
  check(periodCandles[periodCandles.length - 1].closeTime + 1, end + 1);
  return { missing, possibleClosures };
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
  const hint = lane === 'interactive' ? '. Acorta el periodo o ejecútalo como experimento' : '';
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
 * `missingCandles`: las velas cerradas del periodo que no se evalúan, por faltar o
 * por gastarse en el calentamiento. `possibleClosures`: ver findMissing; no hace
 * parcial el resultado. `partial`: falta alguna vela o `to` está en el futuro; lo evaluado va de `actualFrom` a `actualTo`. La vela en curso no cuenta.
 * `lane`: el de la simulación que las usará; decide el máximo de velas, la espera
 * y la prioridad. `userId`: en pantalla, para repartir el cupo entre usuarios. `save: false` no las guarda, y `id` es null.
 */
async function loadCandleSet({
  asset: assetInput, timeframe: timeframeInput, datasource: datasourceInput, from, to,
  warmupBars = WARMUP_BARS, lane = 'batch', userId, save = true, isExtra = false, now = Date.now(),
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
  // Las de data.extra tienen su propio máximo: ver run-inputs.service.js.
  const countLane = isExtra ? 'batch' : lane;
  assertCandleCount(barsBetween(firstBar, to + 1, timeframe), countLane);
  const deadline = Date.now() + limits[lane];
  const end = Math.min(to, now - 1);

  const read = async (startTime, endTime) => {
    let rows;
    try {
      rows = await marketData.PROVIDERS[datasource].fetchCandleHistory({
        symbol: asset, timeframe, timeframeMs, startTime: Math.max(0, startTime), endTime, lane, userId, deadline,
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
  // `reason`: la fuente no tiene historia del periodo; otra puede tenerla (best-candles.service.js).
  if (before === candles.length) throw new ValidationError(`No hay velas cerradas de ${asset} en el periodo pedido`, { reason: 'no_history' });
  const start = Math.max(before, warmupBars);
  if (start >= candles.length) {
    throw new ValidationError(`No hay historia suficiente de ${asset} en ${timeframe}: hay ${candles.length} velas y ${warmupBars} son de calentamiento`, { reason: 'no_history' });
  }
  candles = withoutOverlaps(candles);
  const periodCandles = candles.slice(before);
  candles = candles.slice(start - warmupBars);
  const evaluated = candles.slice(warmupBars);
  assertCandleCount(evaluated.length, countLane);

  const actualFrom = evaluated[0].time;
  const actualTo = evaluated[evaluated.length - 1].closeTime;
  const { missing, possibleClosures } = findMissing(periodCandles, { from, end, datasource, asset, timeframe });
  const missingCandles = missing + (periodCandles.length - evaluated.length);
  const isFuture = to >= addBars(now, 1, timeframe);
  const set = {
    candles, actualFrom, actualTo, warmupBars, missingCandles, possibleClosures, partial: missingCandles > 0 || isFuture,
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

/** Guarda un conjunto cargado con `save: false` y devuelve su id. `meta`: { asset, timeframe, datasource }. */
async function saveCandleSet({ fingerprint, candles, actualFrom, actualTo }, { asset, timeframe, datasource }) {
  await yieldLoop();
  const { id } = await candleSetsRepository.save({
    fingerprint, asset, timeframe, datasource, from: actualFrom, to: actualTo, candles,
  });
  return id;
}

/**
 * Un conjunto ya guardado, para repetir una prueba con los mismos datos. Sin
 * `partial`, `missingCandles` ni `possibleClosures`: dependen de lo que se pidió. Las velas no tienen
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
  addBars,
  assertCandleCount,
  barsBetween,
  WARMUP_BARS,
  getCandleSet,
  loadCandleSet,
  saveCandleSet,
  // Solo para tests.
  _limits: limits,
};

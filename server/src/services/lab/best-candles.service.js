/**
 * Las velas de una prueba, de la fuente que más historia tenga del mismo par.
 *
 * Se piden a la fuente elegida. Si le faltan velas del periodo (su historia no llega tan
 * atrás, o no tiene ninguna), se mira el mismo par en las demás fuentes y se usa la que
 * menos velas deje sin evaluar. Que es el mismo par no se da por hecho por el nombre: se
 * comparan sus últimos cierres diarios, y solo vale si coinciden.
 *
 * Con otra fuente, el conjunto lleva `source`: { datasource, asset, requested, reason }.
 * Sin él, las velas son de la fuente pedida.
 */
const logger = require('../logger.service');
const { AppError, JobAbortedError, ValidationError } = require('../../errors/app-error');

const DAY_MS = 24 * 3_600_000;
const SOURCES = ['hyperliquid', 'binance', 'yahoo'];
// Sin «dex:» ni «@», y sin los k (kPEPE son 1000 PEPE: otro precio).
const CRYPTO = '[A-Z][A-Z0-9]{1,14}';
const TICKER = /^[A-Z]{1,5}$/;
// Cierres diarios que se comparan, los que deben coincidir en fecha y cuánto pueden separarse.
// Un perpetuo y su contado, o USDT y USD, se separan décimas; una acción y su perpetuo
// (que no cierra), algo más. Otro activo con el mismo nombre no se acerca ni de lejos.
const CHECK_DAYS = 45;
const MIN_COMMON_DAYS = 5;
const MAX_MEDIAN_GAP = 0.02;
// Parte del periodo que le tiene que faltar a la fuente pedida para mirar en otra: por
// unas velas sueltas no se cambia el perpetuo donde operará el bot por otro mercado.
const MIN_MISSING_SHARE = 0.01;
const VERDICT_TTL_MS = 6 * 3_600_000;
const MAX_VERDICTS = 500;

const verdicts = new Map(); // «fuente:activo|fuente:activo» → { at, same }

/** La criptomoneda de un símbolo cotizado en dólares, o null. */
function cryptoBase({ datasource, asset }) {
  const pattern = {
    hyperliquid: new RegExp(`^(${CRYPTO})$`),
    binance: new RegExp(`^(${CRYPTO})USDT$`),
    yahoo: new RegExp(`^(${CRYPTO})-USD$`),
  }[datasource];
  return pattern?.exec(asset)?.[1] ?? null;
}

const cryptoSymbol = (datasource, base) => ({ hyperliquid: base, binance: `${base}USDT`, yahoo: `${base}-USD` }[datasource]);

/**
 * El mismo par en las demás fuentes, por nombre: [{ datasource, asset }]. Solo dice dónde
 * mirar; que de verdad lo sea lo decide isSamePair.
 *   - Criptomonedas en dólares: BTC (Hyperliquid), BTCUSDT (Binance), BTC-USD (Yahoo).
 *   - Acciones de otro mercado de Hyperliquid: xyz:NVDA → NVDA (Yahoo).
 */
function samePairIn({ datasource, asset }) {
  const base = cryptoBase({ datasource, asset });
  if (base) return SOURCES.filter((source) => source !== datasource).map((source) => ({ datasource: source, asset: cryptoSymbol(source, base) }));
  if (datasource === 'hyperliquid' && asset.includes(':') && TICKER.test(asset.split(':')[1])) {
    return [{ datasource: 'yahoo', asset: asset.split(':')[1] }];
  }
  return [];
}

/** El perpetuo de Hyperliquid del mismo par, por nombre, o null. Para leer sus límites. */
function hyperliquidPairOf(pair) {
  if (pair.datasource === 'hyperliquid') return pair.asset;
  return samePairIn(pair).find(({ datasource }) => datasource === 'hyperliquid')?.asset ?? null;
}

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

/** Cuánto se separan los cierres de los días que tienen las dos series, o null si son pocos. */
function closeGap(a, b) {
  const byDay = new Map(a.map(({ time, close }) => [Math.floor(time / DAY_MS), close]));
  const gaps = b
    .filter(({ time }) => byDay.has(Math.floor(time / DAY_MS)))
    .map(({ time, close }) => Math.abs((close / byDay.get(Math.floor(time / DAY_MS))) - 1));
  return gaps.length >= MIN_COMMON_DAYS ? median(gaps) : null;
}

const keyOf = ({ datasource, asset }) => `${datasource}:${asset}`;

/**
 * Si dos símbolos de fuentes distintas son el mismo par, por sus últimos cierres diarios.
 * Sin días en común no se sabe, y no vale. El resultado se recuerda unas horas; un fallo
 * de la fuente al preguntar, no.
 */
async function isSamePair(a, b, { load, turn = {}, now = Date.now() }) {
  const key = [keyOf(a), keyOf(b)].sort().join('|');
  const known = verdicts.get(key);
  if (known && now - known.at < VERDICT_TTL_MS) return known.same;
  const closes = async (pair) => (await load({
    ...pair, timeframe: '1d', from: now - (CHECK_DAYS * DAY_MS), to: now, warmupBars: 0, isExtra: true, save: false, ...turn,
  })).candles;
  let same = false;
  try {
    const gap = closeGap(await closes(a), await closes(b));
    same = gap != null && gap <= MAX_MEDIAN_GAP;
  } catch (error) {
    if (error instanceof JobAbortedError) throw error;
    // Sin velas del símbolo, no es el mismo par; con la fuente caída, no se recuerda.
    if (!(error instanceof ValidationError)) return false;
  }
  verdicts.delete(key);
  verdicts.set(key, { at: now, same });
  while (verdicts.size > MAX_VERDICTS) verdicts.delete(verdicts.keys().next().value);
  return same;
}

/** La parte de las velas cerradas del periodo que no se evalúa, de 0 a 1. */
function missingShare({ candles, warmupBars = 0, missingCandles = 0 }) {
  const evaluated = Math.max(0, (candles?.length ?? 0) - warmupBars);
  return missingCandles > 0 ? missingCandles / (evaluated + missingCandles) : 0;
}

/** Lo que dice loadCandleSet cuando la fuente no tiene velas del periodo. */
const lacksHistory = (error) => error instanceof ValidationError && error.details?.reason === 'no_history';

/**
 * `load(request)`: candleSets.loadCandleSet. `persist(set, meta)`: guarda las de otra
 * fuente (candleSets.saveCandleSet); sin él, o con `save: false`, su `id` es null.
 *
 * Las de la fuente pedida se cargan y guardan como siempre: si están enteras, o les falta
 * menos del 1 % del periodo, no se mira nada más. Un fallo de la fuente (no responde, cupo) se propaga: solo se cambia de fuente
 * por falta de historia, nunca por un corte.
 */
async function loadBestCandleSet(request, { load, persist, signal } = {}) {
  const requested = { datasource: String(request.datasource || 'hyperliquid').trim().toLowerCase(), asset: String(request.asset ?? '').trim() };
  let primary = null;
  let failure = null;
  try {
    primary = await load(request);
  } catch (error) {
    if (!lacksHistory(error)) throw error;
    failure = error;
  }
  if (primary && !(missingShare(primary) > MIN_MISSING_SHARE)) return primary;

  const { userId, lane, now } = request;
  const turn = { ...(userId != null && { userId }), ...(lane && { lane }), ...(now != null && { now }) };
  let best = null;
  for (const pair of samePairIn(requested)) {
    if (signal?.aborted) throw new JobAbortedError();
    try {
      if (!await isSamePair(requested, pair, { load, turn, ...(now != null && { now }) })) continue;
      const set = await load({ ...request, ...pair, save: false });
      if (!best || set.missingCandles < best.set.missingCandles) best = { pair, set };
      if (!(set.missingCandles > 0)) break;
    } catch (error) {
      if (error instanceof JobAbortedError) throw error;
      // Otra fuente que no responde o no lo tiene no estropea la prueba: se sigue con lo que haya.
      if (!(error instanceof AppError)) throw error;
      logger.info('lab_other_source_skipped', { ...pair, code: error.code, error: error.message });
    }
  }
  if (!best || (primary && primary.missingCandles <= best.set.missingCandles)) {
    if (primary) return primary;
    throw failure;
  }
  const { pair, set } = best;
  const id = request.save !== false && persist
    ? await persist(set, { ...pair, timeframe: request.timeframe })
    : null;
  logger.info('lab_other_source_used', { requested: keyOf(requested), used: keyOf(pair), missing: set.missingCandles, requestedMissing: primary?.missingCandles ?? null });
  return {
    ...set,
    id,
    source: {
      ...pair,
      requested,
      // Las que faltaban en la fuente pedida; null si no tenía ninguna del periodo.
      requestedMissing: primary?.missingCandles ?? null,
    },
  };
}

module.exports = {
  cryptoBase,
  hyperliquidPairOf,
  isSamePair,
  loadBestCandleSet,
  samePairIn,
  // Solo para tests.
  _closeGap: closeGap,
  _resetVerdicts: () => verdicts.clear(),
};

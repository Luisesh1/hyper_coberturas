/**
 * Lo que necesita una simulación además de las velas del activo: funding, límites del
 * mercado y, si la estrategia las declara en `data.extra`, otras series de velas.
 */
const { HYPERLIQUID_MIN_ORDER_USD } = require('../../utils/hyperliquid-limits');
const { createHash } = require('node:crypto');
const hyperliquid = require('../marketdata-providers/hyperliquid.provider');
const candleSets = require('./candle-sets.service');
const { loadFunding } = require('./funding.service');
const { assertListed } = require('./listed-assets');
const { loadBestCandleSet } = require('./best-candles.service');
const { AppError, ExternalServiceError, JobAbortedError, ValidationError } = require('../../errors/app-error');

const MINUTE = 60_000;
/**
 * Velas de todas las series de `data.extra` juntas, con su calentamiento. Solo son
 * datos de entrada: en la reserva de memoria cuentan mucho menos que las evaluadas.
 */
const MAX_EXTRA_CANDLES = 20_000;
// En otras fuentes no se opera: sin orden mínima y con los decimales máximos del motor.
const NO_LIMITS = { szDecimals: 8, minOrderUsd: 0 };
const UNIVERSE_TTL_MS = 60 * MINUTE;
const UNIVERSE_WAIT_MS = { interactive: 10_000, batch: 2 * MINUTE };

const universes = new Map(); // mercado → { receivedAt, decimals: Map }

async function loadDecimals(dex, turn) {
  const known = universes.get(dex);
  if (known && Date.now() - known.receivedAt < UNIVERSE_TTL_MS) return known.decimals;
  let assets;
  try {
    assets = await hyperliquid.fetchUniverse({ dex }, { ...turn, deadline: turn.deadline ?? Date.now() + UNIVERSE_WAIT_MS[turn.lane] });
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new ExternalServiceError('No se pudieron obtener los límites del mercado de Hyperliquid', { cause: error.message });
  }
  const decimals = new Map(assets.map(({ name, szDecimals }) => [name, szDecimals]));
  const leverage = new Map(assets.map(({ name, maxLeverage }) => [name, Number(maxLeverage)]));
  universes.set(dex, { receivedAt: Date.now(), decimals, leverage });
  return decimals;
}

/** El apalancamiento máximo que admite Hyperliquid para el activo. */
async function loadMaxLeverage(asset, turn) {
  const dex = asset.includes(':') ? asset.split(':')[0] : undefined;
  await loadDecimals(dex, turn);
  const value = universes.get(dex)?.leverage?.get(asset);
  if (!(Number.isInteger(value) && value > 0)) throw new ValidationError(`Hyperliquid no da el apalancamiento máximo de ${asset}`);
  return value;
}

/** { szDecimals, minOrderUsd } del activo. En otro mercado de Hyperliquid, «mercado:ACTIVO». */
async function loadMarketLimits({ asset, datasource }, turn) {
  if (datasource !== 'hyperliquid') return NO_LIMITS;
  const dex = asset.includes(':') ? asset.split(':')[0] : undefined;
  const szDecimals = (await loadDecimals(dex, turn)).get(asset);
  if (!Number.isInteger(szDecimals)) throw new ValidationError(`Hyperliquid no da los decimales de ${asset}`);
  return { szDecimals, minOrderUsd: HYPERLIQUID_MIN_ORDER_USD };
}

/** Los activos de un mercado de Hyperliquid (`dex`: el de «mercado:ACTIVO»; sin él, el principal). */
async function listMarketAssets(dex, turn) {
  return [...(await loadDecimals(dex || undefined, turn)).keys()];
}

/**
 * Funding del periodo evaluado. Las demás fuentes no son de perpetuos de Hyperliquid:
 * no lo hay y el resultado lo dice, con `complete: false`.
 */
async function loadRunFunding({ asset, datasource }, { actualFrom, actualTo }, turn) {
  if (datasource !== 'hyperliquid') return { rates: [], complete: false };
  return loadFunding({ asset, from: actualFrom, to: actualTo, ...turn });
}

/** Cuántas velas hay que cargar como mucho para `data.extra`. ValidationError si son demasiadas. */
function countExtraCandles({ data: { extra, warmup } }, { actualFrom, actualTo }) {
  const count = extra.reduce((total, { timeframe }) => (
    total + warmup + candleSets.barsBetween(actualFrom, actualTo + 1, timeframe) + 1
  ), 0);
  if (count > MAX_EXTRA_CANDLES) {
    throw new ValidationError(`Las series de data.extra suman ${count} velas en ese periodo y el máximo es ${MAX_EXTRA_CANDLES}. Acorta el periodo o usa temporalidades mayores`);
  }
  return count;
}

/**
 * Las series de `data.extra`, en su orden y de una en una, con el calentamiento
 * delante. Sin `asset`, el del activo principal. `source`: si salen de otra fuente. `partial`: faltan velas del periodo
 * evaluado; de 5m Hyperliquid solo conserva 17 días. Que falte calentamiento no cuenta.
 */
async function loadExtraSeries({ data: { extra, warmup } }, { asset: mainAsset, datasource }, { actualFrom, actualTo }, { signal, ...turn }, { save }) {
  const sets = [];
  for (const { asset, timeframe } of extra) {
    if (signal?.aborted) throw new JobAbortedError();
    if (datasource === 'hyperliquid' && asset) assertListed(asset);
    const from = Math.max(0, candleSets.addBars(actualFrom, -warmup, timeframe));
    // Como las del activo: si a la fuente le falta historia, las del mismo par en otra.
    const { id, fingerprint, candles, missingCandles, source } = await loadBestCandleSet({
      asset: asset ?? mainAsset, timeframe, datasource, from, to: actualTo, warmupBars: 0, isExtra: true, save, ...turn,
    }, { load: candleSets.loadCandleSet, persist: candleSets.saveCandleSet, signal });
    const [first] = candles;
    const missingInside = missingCandles - candleSets.barsBetween(from, first.time, timeframe);
    sets.push({
      asset, timeframe, candles, candleSetId: id, fingerprint, partial: first.time > actualFrom || missingInside > 0, ...(source && { source }),
    });
  }
  return sets;
}

/** Lo que identifica estos datos: con otra huella, la misma prueba puede dar otro resultado. */
function fingerprintInputs({ market = null, funding, extraSets }) {
  return createHash('sha256')
    .update(JSON.stringify(['inputs-1', market, funding.complete, funding.rates.map(({ time, rate }) => [time, rate]), extraSets.map(({ fingerprint }) => fingerprint)]))
    .digest('hex');
}

const hasPartialSeries = (inputs) => Boolean(inputs?.extra?.some(({ partial }) => partial));

module.exports = {
  MAX_EXTRA_CANDLES, countExtraCandles, fingerprintInputs, hasPartialSeries, listMarketAssets, loadExtraSeries, loadMaxLeverage, loadMarketLimits, loadRunFunding,
  // Solo para tests.
  _resetUniverses: () => universes.clear(),
};

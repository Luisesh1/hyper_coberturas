const { ValidationError } = require('../errors/app-error');
const hyperliquidProvider = require('./marketdata-providers/hyperliquid.provider');
const binanceProvider = require('./marketdata-providers/binance.provider');
const yahooProvider = require('./marketdata-providers/yahoo.provider');

const PROVIDERS = {
  hyperliquid: hyperliquidProvider,
  binance: binanceProvider,
  yahoo: yahooProvider,
};
const DEFAULT_DATASOURCE = 'hyperliquid';

const cache = new Map();
const pairCache = new Map();
const CACHE_TTL_MS = 10_000;
const CACHE_MAX_ENTRIES = 500;
const BOT_CANDLES = 300; // las que pide bot.service.js

// Cada set barre lo caducado y recorta a CACHE_MAX_ENTRIES (las más antiguas
// primero: el Map conserva el orden de inserción).
function setCached(key, entry) {
  const now = Date.now();
  for (const [k, v] of cache) {
    if (now - v.createdAt < CACHE_TTL_MS) break;
    cache.delete(k);
  }
  cache.delete(key);
  cache.set(key, entry);
  while (cache.size > CACHE_MAX_ENTRIES) cache.delete(cache.keys().next().value);
}

const TIMEFRAME_TO_MS = {
  '1m': 60_000,
  '5m': 5 * 60_000,
  '15m': 15 * 60_000,
  '1h': 60 * 60_000,
  '4h': 4 * 60 * 60_000,
  '1d': 24 * 60 * 60_000,
  '1w': 7 * 24 * 60 * 60_000,
  '1M': 30 * 24 * 60 * 60_000, // aproximacion; Hyperliquid devuelve candles de mes real
};

function normalizeTimeframe(timeframe = '15m') {
  const normalized = String(timeframe || '15m').trim();
  if (!TIMEFRAME_TO_MS[normalized]) {
    throw new ValidationError(`timeframe invalido: ${normalized}`);
  }
  return normalized;
}

function normalizeAsset(asset = 'BTC') {
  const normalized = String(asset || 'BTC').trim();
  if (!normalized) throw new ValidationError('asset requerido');
  // hyperliquid/binance usan mayusculas; yahoo distingue mayus/minus (no forzar).
  return normalized;
}

function normalizeDatasource(ds) {
  const normalized = String(ds || DEFAULT_DATASOURCE).trim().toLowerCase();
  if (!PROVIDERS[normalized]) {
    throw new ValidationError(`datasource invalido: ${normalized}`);
  }
  return normalized;
}

function buildCacheKey(datasource, asset, timeframe, startTime, endTime) {
  return `${datasource}:${asset}:${timeframe}:${startTime}:${endTime}`;
}

function buildPairKey(datasource, asset, timeframe) {
  return `${datasource}:${asset}:${timeframe}`;
}

function resolvePeriod(timeframe, { limit = 200, startTime, endTime = Date.now() } = {}) {
  const normalizedLimit = Math.max(10, Math.min(1000, Number(limit) || 200));
  const end = Number(endTime) || Date.now();
  return { start: Number(startTime) || (end - (normalizedLimit * TIMEFRAME_TO_MS[timeframe])), end };
}

/** Cuántas velas puede devolver getCandles como mucho. Para reservar sitio antes de pedirlas. */
function estimateCandles(timeframe, { datasource, ...period } = {}) {
  const normalizedTimeframe = normalizeTimeframe(timeframe);
  const { start, end } = resolvePeriod(normalizedTimeframe, period);
  const { maxCandles = Infinity } = PROVIDERS[normalizeDatasource(datasource)];
  // Un mes corto dura menos que su valor en la tabla.
  return Math.min(maxCandles, Math.ceil(Math.max(0, end - start) / (TIMEFRAME_TO_MS[normalizedTimeframe] * 0.9)) + 1);
}

/**
 * `turn`: ({ lane, userId, deadline, signal }) para backtests. En Hyperliquid espera su turno y
 * cupo, sin estorbar a coberturas ni bots. No usa la caché: guardaría miles de velas.
 */
async function getCandles(asset, timeframe, {
  datasource,
  limit,
  startTime,
  endTime,
  force = false,
  turn,
} = {}) {
  const normalizedDs = normalizeDatasource(datasource);
  const normalizedAsset = normalizeAsset(asset);
  const normalizedTimeframe = normalizeTimeframe(timeframe);
  const timeframeMs = TIMEFRAME_TO_MS[normalizedTimeframe];
  const { start: normalizedStart, end: normalizedEnd } = resolvePeriod(normalizedTimeframe, { limit, startTime, endTime });
  const cacheKey = buildCacheKey(normalizedDs, normalizedAsset, normalizedTimeframe, normalizedStart, normalizedEnd);
  const cached = cache.get(cacheKey);

  if (!turn && !force && cached && (Date.now() - cached.createdAt) < CACHE_TTL_MS) {
    return cached.value;
  }

  const provider = PROVIDERS[normalizedDs];
  const rows = await provider.fetchCandles({
    symbol: normalizedAsset,
    timeframe: normalizedTimeframe,
    startTime: normalizedStart,
    endTime: normalizedEnd,
    ...(turn && { turn: { ...turn, timeframeMs } }),
  });

  const value = Array.isArray(rows) ? rows.slice().sort((a, b) => a.time - b.time) : [];
  if (turn) return value;
  setCached(cacheKey, { createdAt: Date.now(), value });
  // Es el respaldo de los bots: solo las últimas velas, nunca las de un periodo pedido, y
  // pedidas al menos tantas como ellos. Que lleguen menos es normal en un activo nuevo.
  if (!Number(startTime) && !Number(endTime) && Number(limit) >= BOT_CANDLES && value.length) {
    pairCache.set(buildPairKey(normalizedDs, normalizedAsset, normalizedTimeframe), {
      createdAt: Date.now(),
      value,
    });
  }
  return value;
}

/**
 * Si en el cupo de `datasource` cabe `weight` más sin pasar de la parte de `lane`
 * ('batch', 'interactive'). Las fuentes sin cupo propio siempre tienen sitio.
 */
function hasBudget(datasource, lane, weight = 0) {
  const provider = PROVIDERS[normalizeDatasource(datasource)];
  return typeof provider.hasBudget === 'function' ? provider.hasBudget(lane, weight) : true;
}

function getCachedCandles(asset, timeframe, { datasource, maxAgeMs = Infinity } = {}) {
  const normalizedDs = normalizeDatasource(datasource);
  const normalizedAsset = normalizeAsset(asset);
  const normalizedTimeframe = normalizeTimeframe(timeframe);
  const entry = pairCache.get(buildPairKey(normalizedDs, normalizedAsset, normalizedTimeframe));
  if (!entry) return null;
  if ((Date.now() - entry.createdAt) > maxAgeMs) return null;
  return entry.value;
}

async function getLatestClosedCandle(asset, timeframe, options = {}) {
  const candles = await getCandles(asset, timeframe, { limit: 5, ...options });
  const now = Date.now();
  const closed = candles.filter((candle) => candle.closeTime < now);
  return closed[closed.length - 1] || null;
}

module.exports = {
  TIMEFRAME_TO_MS,
  PROVIDERS,
  DEFAULT_DATASOURCE,
  estimateCandles,
  getCandles,
  getCachedCandles,
  getLatestClosedCandle,
  hasBudget,
  normalizeAsset,
  normalizeTimeframe,
  normalizeDatasource,
  // Solo para tests.
  _cacheSize: () => cache.size,
  _clearCache: () => cache.clear(),
};

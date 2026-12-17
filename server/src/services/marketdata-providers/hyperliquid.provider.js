const HyperliquidService = require('../hyperliquid.service');
const hlWeightBudget = require('../hl-weight-budget.service');
const KeyedLimiter = require('../../utils/keyed-limiter');
const { collectCandles } = require('./candle-history');
const { BacktestBusyError } = require('../../errors/app-error');

const client = new HyperliquidService();

const SUPPORTED_INTERVALS = new Set(['1m', '5m', '15m', '1h', '4h', '1d', '1w', '1M']);

/**
 * `candleSnapshot`, según la documentación de Hyperliquid (consultada el
 * 2026-12-17): solo conserva las 5000 velas más recientes de cada temporalidad
 * (1m: 3,5 días; 5m: 17; 15m: 52; 1h: 208; 4h: 2,3 años). Pesa 20 más 1 por cada
 * 60 velas devueltas, de 1200 por minuto. La nota general habla de 500 elementos
 * por respuesta: por eso una respuesta corta no significa que no haya más.
 */
const PAGE_CANDLES = 5000;
const ITEMS_PER_WEIGHT = 60;
// El cupo es de la IP, el mismo de las coberturas: el historial solo usa la mitad,
// como el repaso de ejecuciones de los bots, y con una petición a la vez.
const BUDGET_SHARE = 0.5;
const limits = { pollMs: 1_000, maxWaitMs: 2 * 60_000 };
const limiter = new KeyedLimiter({ maxConcurrent: 1 });

async function requestCandles({ symbol, timeframe, startTime, endTime }) {
  if (!SUPPORTED_INTERVALS.has(timeframe)) {
    throw new Error(`hyperliquid: timeframe ${timeframe} no soportado`);
  }
  return client.getCandleSnapshot({
    asset: symbol,
    interval: timeframe,
    startTime,
    endTime,
  });
}

function toCandle(c) {
  return {
    time: Number(c.t),
    closeTime: Number(c.T),
    open: Number(c.o),
    high: Number(c.h),
    low: Number(c.l),
    close: Number(c.c),
    volume: Number(c.v || 0),
    trades: Number(c.n || 0),
  };
}

/** Una sola petición, sin esperas: la usan los bots y las pantallas. */
async function fetchCandles(request) {
  const rows = await requestCandles(request);
  return Array.isArray(rows) ? rows.map(toCandle) : [];
}

async function waitForBudget(weight) {
  const deadline = Date.now() + limits.maxWaitMs;
  for (;;) {
    const { used, hardLimit } = hlWeightBudget.getSnapshot();
    if (used + weight <= hardLimit * BUDGET_SHARE) return;
    if (Date.now() >= deadline) {
      throw new BacktestBusyError('El cupo de consultas a Hyperliquid está ocupado. Vuelve a intentarlo en unos minutos.');
    }
    await new Promise((resolve) => setTimeout(resolve, limits.pollMs));
  }
}

async function fetchHistoryPage(request, timeframeMs) {
  const candles = Math.min(PAGE_CANDLES, Math.ceil((request.endTime - request.startTime) / timeframeMs) + 1);
  await waitForBudget(hlWeightBudget.getWeight('candleSnapshot') + Math.floor(candles / ITEMS_PER_WEIGHT));
  const rows = await requestCandles(request);
  // Tomarlo por «no hay velas» acortaría la historia en silencio.
  if (!Array.isArray(rows)) throw new Error('hyperliquid: la respuesta no es una lista de velas');
  const extraWeight = Math.floor(rows.length / ITEMS_PER_WEIGHT);
  if (extraWeight) hlWeightBudget.record('candleSnapshot', { weightOverride: extraWeight });
  return rows.map(toCandle);
}

/**
 * Todas las velas que hay entre dos instantes, en las páginas que hagan falta
 * (ver candle-history.js). Para simulaciones: cede el cupo de la API a lo demás y
 * puede tardar. Si se queda sin cupo, BacktestBusyError.
 */
function fetchCandleHistory({ symbol, timeframe, timeframeMs, startTime, endTime }) {
  return collectCandles({
    startTime,
    endTime,
    timeframeMs,
    pageCandles: PAGE_CANDLES,
    fetchPage: (page) => limiter.run('history', () => fetchHistoryPage({ symbol, timeframe, ...page }, timeframeMs)),
  });
}

module.exports = {
  name: 'hyperliquid',
  supportedIntervals: [...SUPPORTED_INTERVALS],
  fetchCandles,
  fetchCandleHistory,
  // Solo para tests.
  _limits: limits,
};

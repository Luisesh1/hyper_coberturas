const HyperliquidService = require('../hyperliquid.service');
const hlWeightBudget = require('../hl-weight-budget.service');
const { isHyperliquidRetryableError } = require('../external-service-helpers');
const { collectCandles } = require('./candle-history');
const { createHistoryQueue } = require('./history-queue');
const { BacktestBusyError, JobAbortedError } = require('../../errors/app-error');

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
// El cupo es de la IP, el mismo de las coberturas, que nunca esperan aquí. El
// historial no pasa de la mitad, como el repaso de ejecuciones de los bots, y los
// experimentos dejan además sitio a una página de la gráfica.
const BUDGET_SHARE = { interactive: 0.5, batch: 0.4 };
const MAX_ATTEMPTS = 4;
// `quotaPauseMs`: lo que se espera tras un 429 sin Retry-After. `patienceMs`: lo que
// cada página de un experimento cede el paso a la gráfica; una carga tiene hasta unas
// seis páginas y 2 min en total. `maxHoldMs`: lo que los experimentos pueden retener a
// la gráfica; es la ventana del cupo.
const limits = { pollMs: 1_000, retryMs: 1_000, quotaPauseMs: 10_000, patienceMs: 15_000, maxHoldMs: 60_000 };

const queue = createHistoryQueue({
  timeoutError: () => noQuota(),
  pollMs: () => limits.pollMs,
  patienceMs: () => limits.patienceMs,
  maxHoldMs: () => limits.maxHoldMs,
  hasBudget(lane, weight) {
    const { used, hardLimit } = hlWeightBudget.getSnapshot();
    return used + weight <= hardLimit * BUDGET_SHARE[lane];
  },
});

async function requestCandles({ symbol, timeframe, startTime, endTime, maxRetries }) {
  if (!SUPPORTED_INTERVALS.has(timeframe)) {
    throw new Error(`hyperliquid: timeframe ${timeframe} no soportado`);
  }
  return client.getCandleSnapshot({
    asset: symbol,
    interval: timeframe,
    startTime,
    endTime,
    maxRetries,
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

/**
 * Una sola petición. Sin esperas para los bots y las gráficas. Con `turn`
 * ({ lane, userId, deadline, signal }) espera su turno y el cupo, como el historial.
 */
async function fetchCandles({ turn, ...request }) {
  if (turn) return fetchHistoryPage(request, turn);
  const rows = await requestCandles(request);
  return Array.isArray(rows) ? rows.map(toCandle) : [];
}

const noQuota = () => new BacktestBusyError('El cupo de consultas a Hyperliquid está ocupado. Vuelve a intentarlo en unos minutos.');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** El cupo es común: tras un 429 se paran todas las peticiones de historial, no solo esta. */
function pauseOnQuota(error, attempt) {
  if (error.hlStatus !== 429) return;
  const seconds = Number(error.hlRetryAfter);
  queue.pause(seconds > 0 ? seconds * 1_000 : limits.quotaPauseMs * (2 ** attempt));
}

/** Espera lo que haga falta para repetir una petición fallida. Si repetirla no sirve, lanza. */
async function prepareRetry(error, { attempt, deadline }) {
  const isLast = attempt + 1 === MAX_ATTEMPTS;
  if (error.hlStatus === 429) {
    if (isLast) throw noQuota();
    return; // la cola ya está en pausa
  }
  const delay = limits.retryMs * (2 ** attempt);
  const isRetryable = error.hlStatus >= 500 || isHyperliquidRetryableError(error);
  if (!isRetryable || isLast || Date.now() + delay >= deadline) throw error;
  await sleep(delay);
}

/** Los reintentos los hace esto y no el cliente: cada uno vuelve a esperar cupo. */
async function fetchHistoryPage(request, { timeframeMs, lane, userId, deadline, signal }) {
  const candles = Math.min(PAGE_CANDLES, Math.ceil((request.endTime - request.startTime) / timeframeMs) + 1);
  const weight = hlWeightBudget.getWeight('candleSnapshot') + Math.floor(candles / ITEMS_PER_WEIGHT);
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await queue.run({ lane, weight, userId, deadline, signal }, async () => {
        const rows = await requestCandles({ ...request, maxRetries: 0 }).catch((error) => {
          pauseOnQuota(error, attempt);
          throw error;
        });
        // Tomarlo por «no hay velas» acortaría la historia en silencio.
        if (!Array.isArray(rows)) throw new Error('hyperliquid: la respuesta no es una lista de velas');
        const extraWeight = Math.floor(rows.length / ITEMS_PER_WEIGHT);
        if (extraWeight) hlWeightBudget.record('candleSnapshot', { weightOverride: extraWeight });
        return rows.map(toCandle);
      });
    } catch (error) {
      if (error instanceof BacktestBusyError || error instanceof JobAbortedError) throw error;
      await prepareRetry(error, { attempt, deadline });
    }
  }
}

/**
 * Todas las velas que hay entre dos instantes, en las páginas que hagan falta
 * (ver candle-history.js). Para simulaciones: cede el cupo de la API a lo demás y
 * puede tardar hasta `deadline` (ms), que vale para todas sus páginas. Si no le da
 * tiempo, BacktestBusyError. `lane`: 'interactive' pasa delante de 'batch' y alterna entre los `userId`.
 */
function fetchCandleHistory({
  symbol, timeframe, timeframeMs, startTime, endTime, lane = 'batch', userId, deadline = Date.now() + (2 * 60_000),
}) {
  return collectCandles({
    startTime,
    endTime,
    timeframeMs,
    pageCandles: PAGE_CANDLES,
    fetchPage: (page) => fetchHistoryPage({ symbol, timeframe, ...page }, { timeframeMs, lane, userId, deadline }),
  });
}

module.exports = {
  name: 'hyperliquid',
  maxCandles: PAGE_CANDLES,
  supportedIntervals: [...SUPPORTED_INTERVALS],
  fetchCandles,
  fetchCandleHistory,
  // Solo para tests.
  _limits: limits,
  _resetQueue: queue._reset,
};

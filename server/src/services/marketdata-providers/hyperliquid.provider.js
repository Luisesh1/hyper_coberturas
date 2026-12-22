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
// `fundingHistory`: 20 más 1 por cada 20 tasas. La documentación no dice el máximo por
// respuesta; son los 500 elementos de la nota general. Una tasa por hora.
const FUNDING_PAGE = 500;
const FUNDING_ITEMS_PER_WEIGHT = 20;
const HOUR_MS = 3_600_000;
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

/** Si cabe `weight` más en la parte del cupo de `lane`. */
function hasBudget(lane, weight = 0) {
  const { used, hardLimit } = hlWeightBudget.getSnapshot();
  return used + weight <= hardLimit * BUDGET_SHARE[lane];
}

const queue = createHistoryQueue({
  timeoutError: () => noQuota(),
  pollMs: () => limits.pollMs,
  patienceMs: () => limits.patienceMs,
  maxHoldMs: () => limits.maxHoldMs,
  hasBudget,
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

/**
 * Una petición a la API con su turno y su cupo. Los reintentos los hace esto y no el
 * cliente: cada uno vuelve a esperar cupo. `items`: los que se esperan como mucho;
 * `itemsPerWeight`: cuántos suman 1 de peso. `send` no debe reintentar.
 */
async function requestInTurn({ endpoint, items = 0, itemsPerWeight = Infinity, send }, { lane, userId, deadline, signal }) {
  const weight = hlWeightBudget.getWeight(endpoint) + Math.floor(items / itemsPerWeight);
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await queue.run({ lane, weight, userId, deadline, signal }, async () => {
        const response = await send().catch((error) => {
          pauseOnQuota(error, attempt);
          throw error;
        });
        const extraWeight = Array.isArray(response) ? Math.floor(response.length / itemsPerWeight) : 0;
        if (extraWeight) hlWeightBudget.record(endpoint, { weightOverride: extraWeight });
        return response;
      });
    } catch (error) {
      if (error instanceof BacktestBusyError || error instanceof JobAbortedError) throw error;
      await prepareRetry(error, { attempt, deadline });
    }
  }
}

async function fetchHistoryPage(request, { timeframeMs, ...turn }) {
  const items = Math.min(PAGE_CANDLES, Math.ceil((request.endTime - request.startTime) / timeframeMs) + 1);
  return requestInTurn({
    endpoint: 'candleSnapshot',
    items,
    itemsPerWeight: ITEMS_PER_WEIGHT,
    async send() {
      const rows = await requestCandles({ ...request, maxRetries: 0 });
      // Tomarlo por «no hay velas» acortaría la historia en silencio.
      if (!Array.isArray(rows)) throw new Error('hyperliquid: la respuesta no es una lista de velas');
      return rows;
    },
  }, turn).then((rows) => rows.map(toCandle));
}

/**
 * Funding de hasta FUNDING_PAGE horas, en el turno y con el cupo del historial. Cada
 * `time` es la hora en punto: la API añade unos milisegundos.
 */
async function fetchFundingPage({ asset, startTime, endTime }, turn) {
  const rows = await requestInTurn({
    endpoint: 'fundingHistory',
    items: Math.min(FUNDING_PAGE, Math.ceil((endTime - startTime) / HOUR_MS)),
    itemsPerWeight: FUNDING_ITEMS_PER_WEIGHT,
    async send() {
      const response = await client.getFundingHistory({ asset, startTime, endTime, maxRetries: 0 });
      if (!Array.isArray(response)) throw new Error('hyperliquid: la respuesta no es una lista de tasas de funding');
      return response;
    },
  }, turn);
  return rows
    .map(({ time, fundingRate }) => ({ time: Math.round(Number(time) / HOUR_MS) * HOUR_MS, rate: Number.parseFloat(fundingRate) }))
    .filter(({ time, rate }) => Number.isFinite(time) && Number.isFinite(rate));
}

/** Activos de un mercado con sus decimales, en el turno del historial. `dex`: ver getMeta. */
async function fetchUniverse({ dex }, turn) {
  const meta = await requestInTurn({ endpoint: 'meta', send: () => client.getMeta({ dex, maxRetries: 0 }) }, turn);
  if (!Array.isArray(meta?.universe)) throw new Error('hyperliquid: la respuesta no trae la lista de activos');
  return meta.universe;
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
  FUNDING_PAGE,
  fetchFundingPage,
  fetchUniverse,
  hasBudget,
  // Solo para tests.
  _limits: limits,
  _resetQueue: queue._reset,
};

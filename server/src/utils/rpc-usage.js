/**
 * rpc-usage.js
 *
 * ¿Quién gasta la cuota RPC?
 *
 * Cuenta cada peticion JSON-RPC que sale hacia un nodo (reintentos y failover
 * incluidos: es lo que cobra el proveedor) y la atribuye a su ORIGEN — la ruta
 * HTTP que la provoco, o `background` si la lanzo el motor (ticks de
 * cobertura, orquestadores, metricas). Cada `SUMMARY_EVERY_MS` deja un
 * `rpc_usage_summary` en el log y reinicia los contadores.
 *
 * Con esto se puede contestar con datos a "tener la pagina abierta dispara el
 * consumo": si las rutas HTTP apenas aparecen, el gasto es del motor y cerrar
 * la pestaña no cambia nada.
 *
 * Limite conocido: ethers agrupa en un batch las llamadas de una misma ventana
 * de pocos ms y el batch hereda el origen de la primera. Es una aproximacion,
 * suficiente para ver ordenes de magnitud.
 */

const { AsyncLocalStorage } = require('async_hooks');

const SUMMARY_EVERY_MS = 10 * 60_000;
const storage = new AsyncLocalStorage();

let counts = new Map(); // `${origin}|${endpoint}|${chainId}` -> { requests, methods: Map }
let windowStartedAt = Date.now();
let timer = null;
let logger = null;

/** `/api/lp-orchestrators/82/segments` -> `/api/lp-orchestrators/:id/segments` */
function normalizePath(path) {
  return String(path || '')
    .split('?')[0]
    .replace(/0x[0-9a-fA-F]{6,}/g, ':addr')
    .replace(/\/\d+(?=\/|$)/g, '/:id');
}

function runWithOrigin(origin, fn) {
  return storage.run({ origin }, fn);
}

function currentOrigin() {
  return storage.getStore()?.origin || 'background';
}

function ensureTimer() {
  if (timer) return;
  timer = setInterval(() => flush(), SUMMARY_EVERY_MS);
  timer.unref?.();
}

/** Registra lo que se acaba de mandar a `endpoint`. */
function record({ endpoint, chainId, payload }) {
  ensureTimer();
  const items = Array.isArray(payload) ? payload : [payload];
  const key = `${currentOrigin()}|${endpoint}|${chainId ?? '?'}`;
  let entry = counts.get(key);
  if (!entry) {
    entry = { requests: 0, methods: new Map() };
    counts.set(key, entry);
  }
  for (const item of items) {
    entry.requests += 1;
    const method = item?.method || '?';
    entry.methods.set(method, (entry.methods.get(method) || 0) + 1);
  }
}

function snapshot() {
  const rows = [];
  for (const [key, entry] of counts) {
    const [origin, endpoint, chainId] = key.split('|');
    rows.push({
      origin,
      endpoint,
      chainId,
      requests: entry.requests,
      methods: Object.fromEntries([...entry.methods].sort((a, b) => b[1] - a[1])),
    });
  }
  rows.sort((a, b) => b.requests - a.requests);
  const byOrigin = {};
  for (const row of rows) byOrigin[row.origin] = (byOrigin[row.origin] || 0) + row.requests;
  return {
    windowStartedAt,
    windowMs: Date.now() - windowStartedAt,
    total: rows.reduce((sum, r) => sum + r.requests, 0),
    byOrigin,
    rows,
  };
}

function flush() {
  const summary = snapshot();
  counts = new Map();
  windowStartedAt = Date.now();
  if (summary.total > 0) {
    (logger || require('../services/logger.service')).info('rpc_usage_summary', summary);
  }
  return summary;
}

function setLogger(next) { logger = next; }

module.exports = {
  SUMMARY_EVERY_MS,
  currentOrigin,
  flush,
  normalizePath,
  record,
  runWithOrigin,
  setLogger,
  snapshot,
};

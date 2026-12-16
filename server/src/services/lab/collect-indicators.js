const path = require('node:path');
const { Worker } = require('node:worker_threads');
const logger = require('../logger.service');

const WORKER_PATH = path.join(__dirname, 'indicator-usage.worker.js');
const MAX_SOURCE_LENGTH = 150_000; // una estrategia real ocupa unas decenas de miles
// Un código normal del tamaño máximo tarda unas décimas de segundo, también con
// la máquina cargada. Más de 1 s solo lo necesita uno hecho para atascar.
const TIMEOUT_MS = 1_000;
// Arrancar el hilo no depende del código recibido y no gasta su plazo.
const BOOT_TIMEOUT_MS = 5_000;
const STUCK_MS = 2_000;
const MAX_QUEUE = 8;
// Muy por encima de lo que necesita el código más denso del tamaño máximo (cabe
// en 64 MB). Que no se baje: un hilo que llega a su tope puede abortar el
// proceso entero, no solo el hilo. Lo que acota la memoria es el tamaño.
const RESOURCE_LIMITS = { maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 32, stackSizeMb: 4 };

/**
 * Un hilo por análisis. Resuelve siempre, con null si algo falla, y cuando el
 * hilo ya no existe. Si no muere al pedírselo, avisa con `onStuck(salida)`.
 */
function runWorker({ WorkerClass, workerPath, timeoutMs, stuckMs, source, onStuck }) {
  return new Promise((resolve) => {
    let worker;
    let timer = null;
    let done = false;
    const finish = (slugs, reason) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (reason) logger.warn('indicator_analysis_failed', { reason });
      const gone = Promise.resolve(worker?.terminate()).catch(() => {});
      const limit = setTimeout(() => { onStuck(gone); resolve(slugs); }, stuckMs);
      gone.then(() => { clearTimeout(limit); resolve(slugs); });
    };
    try {
      // Sin variables de entorno: no necesita ningún secreto.
      worker = new WorkerClass(workerPath, { env: {}, execArgv: [], resourceLimits: RESOURCE_LIMITS });
    } catch (error) {
      finish(null, error.message);
      return;
    }
    worker.on('message', (message) => {
      if (message !== 'ready') {
        finish(message.slugs);
        return;
      }
      clearTimeout(timer);
      timer = setTimeout(() => finish(null, 'timeout'), timeoutMs);
      worker.postMessage(source);
    });
    worker.on('error', (error) => finish(null, String(error?.message)));
    worker.on('messageerror', () => finish(null, 'messageerror'));
    worker.on('exit', () => finish(null, 'exit'));
    timer = setTimeout(() => finish(null, 'boot_timeout'), BOOT_TIMEOUT_MS);
  });
}

/**
 * Analiza de uno en uno: varias peticiones a la vez no ocupan más de un núcleo.
 * Con la cola llena, o con un hilo que no termina, responde null sin esperar.
 */
function createUsageReader({
  WorkerClass = Worker, workerPath = WORKER_PATH, timeoutMs = TIMEOUT_MS, stuckMs = STUCK_MS, maxQueue = MAX_QUEUE,
} = {}) {
  let stuck = false;
  const onStuck = (gone) => {
    stuck = true;
    logger.error('indicator_analysis_stuck', {});
    gone.then(() => { stuck = false; });
  };
  const run = (source) => (stuck ? null : runWorker({ WorkerClass, workerPath, timeoutMs, stuckMs, source, onStuck }));
  let waiting = 0;
  let last = Promise.resolve();

  /** Slugs literales que usa el código, o null si no se puede asegurar cuáles son. */
  return async function findUsedSlugs(source) {
    if (source.length > MAX_SOURCE_LENGTH || stuck) return null;
    if (waiting > maxQueue) {
      logger.warn('indicator_analysis_failed', { reason: 'queue_full' });
      return null;
    }
    waiting += 1;
    last = last.then(() => run(source)).finally(() => { waiting -= 1; });
    return last;
  };
}

const findUsedSlugs = createUsageReader();

/** Copia de los indicadores de `used`, ordenados por slug; todos si `used` es null. */
function selectIndicators(used, userIndicators) {
  const slugs = used && new Set(used);
  return userIndicators
    .filter(({ slug }) => !slugs || slugs.has(slug))
    .map(({ slug, scriptSource }) => ({ slug, scriptSource }))
    .sort((a, b) => (a.slug < b.slug ? -1 : 1));
}

/**
 * Los indicadores que usa `source`; todos si hay duda. Los slugs que no están en
 * `userIndicators` se omiten: avisar de ellos es cosa de quien guarda.
 */
async function collectIndicators(source, userIndicators) {
  return selectIndicators(await findUsedSlugs(source), userIndicators);
}

module.exports = { collectIndicators, createUsageReader, findUsedSlugs, selectIndicators };

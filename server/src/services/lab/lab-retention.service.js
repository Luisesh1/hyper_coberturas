const defaultConfig = require('../../config');
const defaultLogger = require('../logger.service');
const experimentsRepository = require('../../repositories/experiments.repository');
const candleSetsRepository = require('../../repositories/candle-sets.repository');

const DAY_MS = 24 * 3_600_000;
const LIMITS = { intervalMs: DAY_MS, initialDelayMs: 20 * 60_000, batchSize: 100, maxBatches: 200, pauseMs: 500 };

/**
 * Poda diaria del laboratorio: quita operaciones, curvas y velas de las pruebas
 * antiguas. Métricas y decisiones se quedan siempre, y también el detalle que es
 * evidencia de un bot sin archivar. En lotes pequeños y nunca lanza.
 */
function createLabRetentionService({
  experiments = experimentsRepository,
  candleSets = candleSetsRepository,
  config = defaultConfig.lab,
  logger = defaultLogger,
  limits = LIMITS,
} = {}) {
  let started = false;
  let timer = null;

  async function prune(pruneBatch, before, canContinue) {
    let total = 0;
    for (let batch = 0; batch < limits.maxBatches && canContinue(); batch += 1) {
      const count = await pruneBatch({ before, limit: limits.batchSize });
      total += count;
      if (count < limits.batchSize) break;
      await new Promise((resolve) => { setTimeout(resolve, limits.pauseMs); });
    }
    return total;
  }

  /** { runs, candleSets } podados, o null si falló. */
  async function runOnce({ now = Date.now(), canContinue = () => true } = {}) {
    const before = now - (config.retentionDays * DAY_MS);
    try {
      const summary = {
        runs: await prune(experiments.pruneRunDetails, before, canContinue),
        candleSets: await prune(candleSets.pruneCandles, before, canContinue),
      };
      logger.info('lab_pruned', summary);
      return summary;
    } catch (error) {
      logger.warn('lab_prune_failed', { error: error.message });
      return null;
    }
  }

  function schedule(delayMs) {
    timer = setTimeout(async () => {
      await runOnce({ canContinue: () => started });
      if (started) schedule(limits.intervalMs);
    }, delayMs);
    timer.unref();
  }

  function start() {
    if (started) return;
    started = true;
    schedule(limits.initialDelayMs);
  }

  function stop() {
    started = false;
    clearTimeout(timer);
  }

  return { runOnce, start, stop };
}

module.exports = createLabRetentionService();
module.exports.createLabRetentionService = createLabRetentionService;

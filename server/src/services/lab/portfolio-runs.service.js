/**
 * El paso final de una cartera: con todos sus tramos terminados, lee sus operaciones y
 * curvas, calcula el combinado (portfolio.js, puro) y lo guarda. Lo llama el trabajador
 * al terminar cada tramo y, por si el servidor se reinició entre el último tramo y este
 * paso, también al sondear la cola. Repetirlo da lo mismo: el combinado sale idéntico y
 * solo se guarda una vez (savePortfolio).
 *
 * Corre en el proceso del servidor, no en el ejecutor: es una pasada por las marcas de
 * los tramos, acotada por el límite de velas del experimento.
 */
const defaultRepository = require('../../repositories/experiments.repository');
const defaultVersions = require('./strategy-versions.service');
const defaultEvents = require('./lab-events');
const defaultLogger = require('../logger.service');
const runInputs = require('./run-inputs.service');
const { TIMEFRAME_TO_MS } = require('../market-data.service');
const { combinePortfolio } = require('./portfolio');
const { AppError, ValidationError } = require('../../errors/app-error');

const MB = 1024 * 1024;
// Como el detalle de una ejecución (experiments.repository.js).
const MAX_DETAIL_BYTES = 16 * MB;
// Fallos desconocidos seguidos antes de darla por fallida (con el sondeo cada 30 s, unos 5 minutos).
const MAX_RETRIES = 10;

function createPortfolioRuns({
  repository = defaultRepository,
  versions = defaultVersions,
  events = defaultEvents,
  logger = defaultLogger,
  loadMaxLeverage = (asset) => runInputs.loadMaxLeverage(asset, { lane: 'batch' }),
  maxRetries = MAX_RETRIES,
} = {}) {
  // Fallos pasajeros seguidos de cada cartera: uno que no pasa no se reintenta siempre.
  const retries = new Map();
  async function publish(experiment) {
    try {
      events.publish('updated', await repository.getExperiment(experiment.userId, experiment.id));
    } catch (error) {
      logger.warn('lab_event_failed', { experimentId: experiment.id, error: error.message });
    }
  }

  /**
   * Calcula y guarda el combinado de `experimentId` si toca. Devuelve 'saved', 'failed'
   * (sin combinado posible: queda fallida con el motivo), 'waiting' (algún tramo sin
   * terminar, o ya guardado) o 'retry' (falló algo pasajero: Hyperliquid, la base).
   */
  async function combine(experimentId) {
    const inputs = await repository.getPortfolioInputs(experimentId);
    if (!inputs) return 'waiting';
    const { experiment, legs } = inputs;
    if (experiment.status !== 'running' || experiment.portfolio || legs.some(({ status }) => status !== 'completed')) return 'waiting';
    try {
      const version = await versions.getVersion(experiment.userId, experiment.versionId);
      const meta = {};
      for (const asset of experiment.config.assets) meta[asset] = { maxLeverage: await loadMaxLeverage(asset) };
      const missing = legs.find((leg) => !Array.isArray(leg.operations) || !Array.isArray(leg.equitySeries));
      if (missing) throw new ValidationError(`Faltan las operaciones o la curva de ${missing.config?.asset ?? 'un activo'}: repite la prueba`);
      const combined = combinePortfolio(
        legs.map((leg) => ({
          asset: leg.config.asset,
          runId: leg.runId,
          reference: { sizingMode: leg.config.sizingMode, sizeUsd: leg.config.sizeUsd, pctEquity: leg.config.pctEquity },
          operations: leg.operations,
          equitySeries: leg.equitySeries,
        })),
        { ...experiment.config, intervalMs: TIMEFRAME_TO_MS[experiment.config.timeframe], contract: version.contract === 'v2' ? 'v2' : 'legacy' },
        meta,
      );
      const bytes = Buffer.byteLength(JSON.stringify(combined.detail));
      if (bytes > MAX_DETAIL_BYTES) {
        throw new ValidationError(`El combinado ocupa ${Math.ceil(bytes / MB)} MB y el máximo es ${MAX_DETAIL_BYTES / MB}. Prueba con un periodo más corto o menos activos.`);
      }
      const isSaved = await repository.savePortfolio(experimentId, combined);
      retries.delete(experimentId);
      if (isSaved) await publish(experiment);
      return isSaved ? 'saved' : 'waiting';
    } catch (error) {
      // Un fallo de Hyperliquid o de la base se repite en el siguiente sondeo; uno de los datos, no.
      const isFinal = error instanceof ValidationError || (error instanceof AppError && error.status < 500 && !error.requeue && error.code !== 'EXTERNAL_SERVICE_ERROR');
      // Hyperliquid ocupado o caído (AppError pasajero) no cuenta: espera lo que haga falta,
      // que los activos ya están calculados. Lo que cuenta es un fallo desconocido (datos rotos).
      const isKnownTransient = !isFinal && error instanceof AppError;
      const attempts = (retries.get(experimentId) || 0) + (isKnownTransient ? 0 : 1);
      if (!isFinal && (isKnownTransient || attempts < maxRetries)) {
        retries.set(experimentId, attempts);
        logger.warn('lab_portfolio_combine_retry', { experimentId, attempts, code: error.code, error: error.message });
        return 'retry';
      }
      retries.delete(experimentId);
      const message = isFinal ? String(error.message) : `No se ha podido combinar tras ${attempts} intentos: ${error.message}`;
      const isFailed = await repository.failPortfolio(experimentId, { code: (isFinal && error.code) || 'PORTFOLIO_FAILED', message: message.slice(0, 1_000) });
      if (isFailed) await publish(experiment);
      return 'failed';
    }
  }

  /** Las que se quedaron sin combinar (un reinicio entre el último tramo y el combinado). */
  async function combinePending() {
    for (const { id } of await repository.listPortfoliosToCombine()) await combine(id);
  }

  return { combine, combinePending };
}

module.exports = createPortfolioRuns();
module.exports.createPortfolioRuns = createPortfolioRuns;

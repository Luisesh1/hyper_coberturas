/**
 * El paso final de una cartera: con todos sus tramos terminados, lee sus operaciones y
 * curvas, calcula el combinado (portfolio.js, puro) y lo guarda. Lo llama el trabajador
 * al terminar cada tramo y, por si el servidor se reinició entre el último tramo y este
 * paso, también al sondear la cola. Repetirlo da lo mismo: el combinado sale idéntico y
 * solo se guarda una vez (savePortfolio).
 *
 * Corre en el proceso del servidor, no en el ejecutor: es una pasada por las marcas de
 * los tramos, acotada por el límite de velas del experimento. Solo lee la base: lo que
 * hace falta de Hyperliquid (el apalancamiento máximo de cada activo) lo guarda cada
 * tramo al correr, así que no espera a nadie con el hueco ocupado ni antes de reclamar.
 */
const defaultRepository = require('../../repositories/experiments.repository');
const defaultVersions = require('./strategy-versions.service');
const defaultEvents = require('./lab-events');
const defaultLogger = require('../logger.service');
const { TIMEFRAME_TO_MS } = require('../market-data.service');
const { combinePortfolio } = require('./portfolio');
const { AppError, ConflictError, ValidationError } = require('../../errors/app-error');

const MB = 1024 * 1024;
const hasDetail = (leg) => Array.isArray(leg.operations) && Array.isArray(leg.equitySeries);
// Como el detalle de una ejecución (experiments.repository.js).
const MAX_DETAIL_BYTES = 16 * MB;
// Fallos pasajeros seguidos (la base) antes de darla por fallida; uno por sondeo, cada 30 s.
const MAX_RETRIES = 3;

function createPortfolioRuns({
  repository = defaultRepository,
  versions = defaultVersions,
  events = defaultEvents,
  logger = defaultLogger,
  maxRetries = MAX_RETRIES,
} = {}) {
  // Fallos pasajeros seguidos de cada cartera: uno que no pasa no se reintenta siempre.
  // Está en memoria, en cada proceso: un reinicio la pone a 0 (como mucho, unos intentos
  // más) y una cartera cancelada deja su entrada hasta que el proceso acaba (no vuelve a
  // combinarse: solo se combinan las que siguen en marcha).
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
   * terminar, o ya guardado) o 'retry' (falló algo pasajero, como la base).
   */
  /** El combinado de lo guardado (sin escribir nada). ValidationError si no hay combinado posible. */
  async function compute({ experiment, legs }) {
    const version = await versions.getVersion(experiment.userId, experiment.versionId);
    // Lo que guardó cada tramo; si falta (Hyperliquid no lo daba), combinePortfolio dice de cuál.
    const meta = Object.fromEntries(legs.map((leg) => [leg.config.asset, { maxLeverage: leg.maxLeverage }]));
    const missing = legs.find((leg) => !hasDetail(leg));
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
    return combined;
  }

  async function combine(experimentId) {
    const inputs = await repository.getPortfolioInputs(experimentId);
    if (!inputs) return 'waiting';
    const { experiment, legs } = inputs;
    if (experiment.status !== 'running' || experiment.portfolio || legs.some(({ status }) => status !== 'completed')) return 'waiting';
    try {
      const combined = await compute(inputs);
      const isSaved = await repository.savePortfolio(experimentId, combined);
      retries.delete(experimentId);
      if (isSaved) await publish(experiment);
      return isSaved ? 'saved' : 'waiting';
    } catch (error) {
      // Un fallo de la base se repite en el siguiente sondeo, como mucho maxRetries veces; uno de los datos, no.
      const isFinal = error instanceof ValidationError || (error instanceof AppError && error.status < 500 && !error.requeue);
      const attempts = (retries.get(experimentId) || 0) + 1;
      if (!isFinal && attempts < maxRetries) {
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

  /**
   * «Calcular de nuevo» una cartera terminada o fallida: combina otra vez lo guardado, sin
   * repetir ninguna prueba por activo, y solo entonces sustituye el resultado. Nunca la
   * deja sin resultado: si falta un activo o su detalle (la retención lo vacía), ConflictError
   * PORTFOLIO_LEGS_INCOMPLETE; si el combinado falla, su error; en ambos casos sin tocar nada.
   * La cartera no pasa por 'running', así que el sondeo no compite con esto.
   */
  async function recombine(experimentId) {
    const inputs = await repository.getPortfolioInputs(experimentId);
    const { experiment, legs } = inputs;
    if (!['completed', 'failed'].includes(experiment.status)) {
      throw new ConflictError('La cartera sigue en marcha', { code: 'PORTFOLIO_LEGS_INCOMPLETE' });
    }
    const unfinished = legs.filter(({ status }) => status !== 'completed').map(({ config }) => config?.asset);
    if (unfinished.length) {
      throw new ConflictError(`Faltan activos por terminar (${unfinished.join(', ')}): lánzala de nuevo para calcularlos`, { code: 'PORTFOLIO_LEGS_INCOMPLETE' });
    }
    const pruned = legs.filter((leg) => !hasDetail(leg)).map(({ config }) => config?.asset);
    if (pruned.length) {
      throw new ConflictError(`${pruned.join(', ')}: su prueba ya no tiene detalle guardado (se borra pasado el periodo de retención). Lánzala de nuevo para calcularla`, { code: 'PORTFOLIO_LEGS_INCOMPLETE' });
    }
    const combined = await compute(inputs);
    if (!await repository.replacePortfolio(experimentId, combined)) {
      throw new ConflictError('La cartera ha cambiado mientras se combinaba: vuelve a intentarlo', { code: 'PORTFOLIO_LEGS_INCOMPLETE' });
    }
    await publish(experiment);
  }

  /** Las que se quedaron sin combinar (un reinicio entre el último tramo y el combinado). */
  async function combinePending() {
    for (const { id } of await repository.listPortfoliosToCombine()) await combine(id);
  }

  return { combine, combinePending, recombine };
}

module.exports = createPortfolioRuns();
module.exports.createPortfolioRuns = createPortfolioRuns;

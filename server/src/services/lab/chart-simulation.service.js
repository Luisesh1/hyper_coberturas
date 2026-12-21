/**
 * Simulación de una versión para verla en la gráfica. Sirve para explorar: no crea
 * experimento ni guarda nada, y admite cualquier fuente de velas.
 */
const candleSets = require('./candle-sets.service');
const simulation = require('./simulation.service');
const { hasPartialSeries } = require('./run-inputs.service');
const versionsService = require('./strategy-versions.service');
const { assertListed } = require('./listed-assets');
const { resolveRunConfig } = require('./run-config');
const { parse, simulateSchema } = require('../../schemas/lab.schema');
const { AppError, JobAbortedError } = require('../../errors/app-error');

// Usuarios con una en marcha en este proceso.
const active = new Set();

/**
 * Una a la vez por usuario: con otra en marcha, 409. Al abortar `signal` se para la
 * ejecución. Las velas que ya se estén pidiendo no se pueden parar, y ocupan el hueco
 * hasta que llegan: gastan el cupo de la API que usan las coberturas. `onLease`: ver withBacktestBudget.
 */
async function simulateForChart(userId, input, { signal, onLease } = {}) {
  const { versionId, config, params, overlays } = parse(simulateSchema, input);
  if (active.has(userId)) {
    throw new AppError('Ya tienes una simulación en marcha. Espera a que acabe.', { status: 409, code: 'SIMULATION_RUNNING' });
  }
  active.add(userId);
  try {
    const version = await versionsService.getVersion(userId, versionId);
    const ownParams = versionsService.normalizeParams(params ?? {}, 'params');
    const allParams = { ...version.params, ...ownParams };
    const runConfig = resolveRunConfig(config, version, ownParams);
    const { asset, timeframe, datasource, from, to } = runConfig;
    if (datasource === 'hyperliquid') assertListed(asset);

    if (signal?.aborted) throw new JobAbortedError();
    const candleSet = await candleSets.loadCandleSet({
      asset, timeframe, datasource, from, to, lane: 'interactive', userId, save: false, warmupBars: await simulation.getWarmupBars(version),
    });
    if (signal?.aborted) throw new JobAbortedError();

    // Sin comparativas: son dos ejecuciones más en el único hueco de pantalla, y la gráfica no las pinta.
    const {
      metrics, operations, equitySeries, overlays: lines, plots, funding, inputs, engineVersion,
    } = await simulation.simulate({
      version: { ...version, params: allParams }, config: runConfig, candleSet, lane: 'interactive', userId, overlayRequests: overlays, withBenchmarks: false, signal, onLease,
    });
    const { id: _id, candles: _candles, fingerprint, actualFrom, actualTo, partial, ...coverage } = candleSet;
    return {
      strategyId: version.strategyId, versionId: version.id, params: ownParams, config: runConfig,
      from, to, actualFrom, actualTo, partial: partial || hasPartialSeries(inputs), coverage, fingerprint, engineVersion,
      metrics, funding, operations, equitySeries, overlays: lines, ...(plots && { plots }),
    };
  } finally {
    active.delete(userId);
  }
}

module.exports = { simulateForChart };

/**
 * Cómo salen por la API los experimentos y sus ejecuciones: sin identificadores
 * internos, y con lo que el trabajador guarda dentro de las métricas en su sitio.
 */

const PREVIEW_POINTS = 200;

/** Primer y último punto siempre incluidos. */
function thin(points) {
  if (!Array.isArray(points)) return null;
  const step = Math.max(1, Math.ceil((points.length - 1) / (PREVIEW_POINTS - 1)));
  return points.filter((_, i) => i % step === 0 || i === points.length - 1);
}

/**
 * `actualFrom`, `actualTo` y `partial`: lo que de verdad se evaluó, o null si no ha
 * corrido. `coverage`: qué faltó. `metrics.undefinedMetrics`: por qué una métrica es
 * null. `funding`: { total, complete }; sin `complete` la prueba no vale como evidencia
 * para pasar a real. `inputs`: límites del mercado y otras series usadas. `reusedFromRunId`: la prueba idéntica de la que sale el resultado, o null.
 */
function presentRun({ userId: _userId, candleSetId: _candleSetId, metrics, ...run }) {
  const { coverage = null, benchmarks = null, funding = null, inputs = null, reusedFromRunId = null, ...values } = metrics ?? {};
  return { ...run, metrics: metrics && values, benchmarks, coverage, funding, inputs, reusedFromRunId };
}

/** Para comparar: sin operaciones y con la curva reducida a un dibujo. */
function presentComparedRun(run) {
  const { operations: _operations, equitySeries, benchmarks, ...rest } = presentRun(run);
  return {
    ...rest,
    benchmarks: benchmarks && Object.fromEntries(
      Object.entries(benchmarks).map(([key, { equitySeries: _curve, ...item }]) => [key, item]),
    ),
    equityPreview: thin(equitySeries),
  };
}

/** `runs` solo si vienen: crear y cancelar devuelven el experimento sin ellas. */
function presentExperiment({ userId: _userId, runs, ...experiment }) {
  return { ...experiment, ...(runs && { runs: runs.map(presentRun) }) };
}

module.exports = { presentComparedRun, presentExperiment, presentRun };

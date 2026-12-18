import { labApi, strategiesApi } from '../../../services/api';

/**
 * Todo lo que las capas piden al servidor, en un solo sitio. Si cambia el contrato de
 * /api/lab, se cambia aquí.
 */

const TEXTS = {
  NOT_FOUND: 'Ya no existe o no es tuya.',
  RATE_LIMITED: 'Has hecho muchas peticiones seguidas. Espera un minuto y vuelve a intentarlo.',
  EXTERNAL_SERVICE_ERROR: 'No se pudieron pedir las velas. Vuelve a intentarlo en unos minutos.',
  RUNNER_UNAVAILABLE: 'El servicio que ejecuta las estrategias no responde. Vuelve a intentarlo en unos minutos.',
  RUNNER_KILLED: 'El script se interrumpió antes de terminar, quizá por usar demasiada memoria. Simplifícalo o prueba con menos velas.',
  RUNNER_BUSY: 'La máquina está muy ocupada y el script no ha podido terminar. Vuelve a intentarlo en un momento.',
  INTERNAL_ERROR: 'Falló algo en el servidor. Vuelve a intentarlo.',
};
// Segundos entre intentos; la última espera se repite. Una petición frecuente gastaría el límite de toda la app.
const WAITS = {
  SIMULATION_RUNNING: [1, 2, 4, 5],
  BACKTEST_BUSY: [2, 4, 8, 15, 30],
  RATE_LIMITED: [15, 30, 60],
};

/** Los errores de entrada traen un texto en español que nombra el dato; el resto se elige por su código. */
export function describeError(error) {
  if (Number(error?.status) === 401) return 'Tu sesión ha caducado. Vuelve a entrar.';
  const fields = error?.details?.fields;
  if (fields?.length) return fields.map(({ message }) => message).join('. ');
  return TEXTS[error?.code] || error?.message || 'No se pudo completar. Vuelve a intentarlo.';
}

const cancelled = () => new DOMException('Cancelado', 'AbortError');

/** La promesa, o AbortError en cuanto se aborta, aunque la petición no llegue a enterarse. */
function untilAborted(promise, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(cancelled()); return; }
    const onAbort = () => reject(cancelled());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

function sleep(ms, signal) {
  let timer;
  return untilAborted(new Promise((resolve) => { timer = setTimeout(resolve, ms); }), signal).finally(() => clearTimeout(timer));
}

/** Insiste mientras el servidor esté ocupado, con esperas crecientes, hasta que se aborte. */
async function retryWhileBusy(call, { signal, onWait }) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await untilAborted(call(), signal);
    } catch (error) {
      const waits = WAITS[error?.code];
      if (signal.aborted || !waits) throw error;
      onWait?.();
      await sleep(waits[Math.min(attempt, waits.length - 1)] * 1000, signal);
    }
  }
}

/** Datos de capa comunes a una ejecución y a una simulación. */
function layerData({ strategyId, versionId, config, operations, from, to, actualFrom, actualTo, partial, coverage }) {
  return {
    strategyId, versionId, asset: config.asset, datasource: config.datasource ?? 'hyperliquid', timeframe: config.timeframe,
    from: from ?? config.from, to: to ?? config.to, actualFrom: actualFrom ?? null, actualTo: actualTo ?? null,
    partial: Boolean(partial), coverage: coverage ?? null, operations,
  };
}

/** Las operaciones de una capa y lo que las describe. Al abortar `signal`, el servidor para el cálculo. */
export async function loadLayer(layer, { signal, onWait }) {
  if (layer.origin === 'experiment') {
    const run = await retryWhileBusy(() => labApi.getRun(layer.runId, { signal }), { signal, onWait });
    if (run.status !== 'completed') throw new Error('Esta prueba no ha terminado. Ábrela en el Laboratorio para ver cómo va.');
    if (!Array.isArray(run.operations)) throw new Error('Las operaciones de esta prueba ya se borraron por antigüedad. Repítela en el Laboratorio para verlas.');
    return { ...layerData(run), experimentId: run.experimentId };
  }
  const { versionId, asset, datasource, timeframe, from, to } = layer;
  const result = await retryWhileBusy(
    () => labApi.simulate({ versionId, config: { asset, datasource, timeframe, from, to } }, { signal }),
    { signal, onWait },
  );
  return layerData(result);
}

/** Nombre de la estrategia y número de la versión, para una capa que llega solo con sus ids. */
export async function loadLayerName(versionId) {
  const version = await strategiesApi.getVersion(versionId);
  // Las archivadas no salen en la lista: se queda sin nombre.
  const strategy = (await strategiesApi.list()).find(({ id }) => String(id) === String(version.strategyId));
  return { strategyId: version.strategyId, number: version.number, name: strategy?.name };
}

export const loadStrategies = () => strategiesApi.list();

/** Versiones, de la más nueva a la más antigua. */
export async function loadVersions(strategyId) {
  return [...await strategiesApi.listVersions(strategyId)].sort((a, b) => b.number - a.number);
}

/** Ejecuciones terminadas, listas para elegir: `{ items, nextCursor }`. */
export async function loadFinishedRuns(cursor) {
  const { items, nextCursor } = await labApi.listExperiments({ status: 'completed', cursor });
  return {
    nextCursor,
    items: items.flatMap(({ runs, ...experiment }) => (runs ?? []).filter(({ status }) => status === 'completed').map((run) => ({
      runId: run.id, experimentId: experiment.id, strategyId: experiment.strategyId, versionId: experiment.versionId,
      hypothesis: experiment.hypothesis, asset: experiment.config.asset, datasource: 'hyperliquid', timeframe: experiment.config.timeframe,
      from: run.actualFrom ?? run.from, to: run.actualTo ?? run.to,
    }))),
  };
}

/** Vuelve a lanzar una simulación como prueba guardada, siempre con velas de Hyperliquid. */
export function saveAsExperiment({ versionId, timeframe, from, to }, asset) {
  return labApi.createExperiment({
    versionId, hypothesis: 'Desde la gráfica', config: { asset, datasource: 'hyperliquid', timeframe, from, to },
  });
}

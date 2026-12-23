/**
 * Alta, consulta y cancelación de experimentos. Las pruebas las hace el
 * trabajador (experiment-worker.service.js), que las saca de la cola.
 */
const { createHash } = require('node:crypto');
const { z } = require('zod');
const db = require('../../db');
const config = require('../../config');
const experimentsRepository = require('../../repositories/experiments.repository');
const agentActivity = require('../../repositories/agent-activity.repository');
const strategiesRepository = require('../../repositories/strategies.repository');
const strategiesService = require('../strategies.service');
const versionsService = require('./strategy-versions.service');
const marketData = require('../market-data.service');
const worker = require('./experiment-worker.service');
const labEvents = require('./lab-events');
const { assertListed } = require('./listed-assets');
const { resolveRunConfig } = require('./run-config');
const { describeVersion } = require('./strategy-definition');
const {
  RESERVED_PCT, expandSweep, reservePeriod, sweepSchema,
} = require('./sweeps');
const walkForward = require('./walk-forward');
const { PORTFOLIO_ASSETS, planPortfolio, portfolioProblems } = require('./portfolio-plan');
const KeyedLimiter = require('../../utils/keyed-limiter');
const { AppError, NotFoundError, ValidationError } = require('../../errors/app-error');

const STATUSES = ['pending', 'running', 'completed', 'failed', 'cancelled'];
const KINDS = ['single', 'sweep', 'walk_forward', 'portfolio'];
const MAX_HYPOTHESIS = 2_000;
const MAX_COMPARED = 5;

// Yahoo usa ^ y = (^NDX, GC=F, EURUSD=X).
const ASSET_NAME = /^[A-Za-z0-9:@_./^=-]{1,40}$/;
const amount = (max) => z.number().positive().max(max);
const optional = (schema) => schema.nullish();

// Estricto: un campo mal escrito o fuera de rango se rechaza, en vez de probar otra cosa en silencio.
const runConfigSchema = z.strictObject({
  asset: z.string().trim().regex(ASSET_NAME, 'no es un activo válido'),
  timeframe: z.enum(Object.keys(marketData.TIMEFRAME_TO_MS)),
  datasource: z.enum(Object.keys(marketData.PROVIDERS), `debe ser una de: ${Object.keys(marketData.PROVIDERS).join(', ')}`).default(marketData.DEFAULT_DATASOURCE),
  from: z.number().int().nonnegative(),
  to: z.number().int().nonnegative(),
  sizingMode: optional(z.enum(['usd', 'pct_equity'])),
  sizeUsd: optional(amount(1e9)),
  pctEquity: optional(amount(100)),
  leverage: optional(z.number().min(1).max(100)),
  marginMode: optional(z.enum(['cross', 'isolated'])),
  stopLossPct: optional(amount(100)),
  takeProfitPct: optional(amount(10_000)),
  feeBps: optional(z.number().min(0).max(1_000)),
  slippageBps: optional(z.number().min(0).max(1_000)),
});

const tradesLimit = optional(z.number().int().min(1).max(PORTFOLIO_ASSETS.max));
// Una cartera: los activos en `assets`, y su capital y límites (portfolio-plan.js).
const portfolioConfigSchema = runConfigSchema.omit({ asset: true }).extend({
  assets: z.array(z.string().trim().regex(ASSET_NAME, 'no es un activo válido')).max(PORTFOLIO_ASSETS.max),
  accountUsd: optional(amount(1e9)),
  maxOpenTrades: tradesLimit,
  maxRiskTrades: tradesLimit,
});

/** Binance no distingue mayúsculas y las demás fuentes sí: sus símbolos se guardan siempre igual. */
function withSourceNames(config) {
  if (config.datasource !== 'binance') return config;
  return {
    ...config,
    ...(config.asset != null && { asset: config.asset.toUpperCase() }),
    ...(config.assets && { assets: config.assets.map((asset) => asset.toUpperCase()) }),
  };
}

function parsePortfolioConfig(input) {
  const result = portfolioConfigSchema.safeParse(input);
  if (!result.success) {
    throw new ValidationError(result.error.issues.map(({ path, message }) => `config.${path.join('.')}: ${message}`).join('; ').slice(0, 1_000));
  }
  result.data = withSourceNames(result.data);
  const { from, to, timeframe } = result.data;
  if (from >= to) throw new ValidationError('config.from debe ser menor que config.to');
  if (from >= Date.now()) throw new ValidationError('El periodo pedido aún no ha empezado');
  const candles = Math.floor((to - from) / marketData.TIMEFRAME_TO_MS[timeframe]);
  const problems = portfolioProblems(result.data, { candles, maxCandles: config.lab.maxCandles });
  if (problems.length) {
    throw new ValidationError(problems.map(({ field, message }) => `config.${field}: ${message}`).join('; '), { fields: problems.map(({ field, message }) => ({ field: `config.${field}`, message })) });
  }
  return result.data;
}

function parseConfig(input, kind = 'single') {
  if (kind === 'portfolio') return parsePortfolioConfig(input);
  const result = runConfigSchema.safeParse(input);
  if (!result.success) {
    throw new ValidationError(result.error.issues.map(({ path, message }) => `config.${path.join('.')}: ${message}`).join('; ').slice(0, 1_000));
  }
  result.data = withSourceNames(result.data);
  const { from, to, timeframe } = result.data;
  if (from >= to) throw new ValidationError('config.from debe ser menor que config.to');
  if (from >= Date.now()) throw new ValidationError('El periodo pedido aún no ha empezado');
  const { maxCandles } = config.lab;
  const candles = Math.floor((to - from) / marketData.TIMEFRAME_TO_MS[timeframe]);
  if (candles > maxCandles) {
    throw new ValidationError(`Una prueba admite ${maxCandles} velas como máximo y el periodo pedido tiene ${candles}`);
  }
  return result.data;
}

function parseHypothesis(value) {
  if (value == null) return null;
  if (typeof value !== 'string' || value.length > MAX_HYPOTHESIS) {
    throw new ValidationError(`hypothesis debe ser un texto de ${MAX_HYPOTHESIS} caracteres como máximo`);
  }
  return value.trim() || null;
}

function requireId(value, message) {
  const id = strategiesService.parseId(value);
  if (!id) throw new NotFoundError(message);
  return id;
}

function assertRoom({ pending }) {
  const { maxPendingPerUser } = config.lab;
  if (pending >= maxPendingPerUser) {
    throw new AppError(
      `Ya tienes ${pending} experimentos en cola, el máximo es ${maxPendingPerUser}. Espera a que acabe alguno o cancélalo.`,
      { status: 429, code: 'EXPERIMENT_LIMIT' },
    );
  }
}

/** Los agentes, entre todos, ocupan como mucho la mitad de la cola: el resto es de la persona. */
function assertAgentRoom(pending) {
  const max = Math.max(1, Math.floor(config.lab.maxPendingPerUser / 2));
  if (pending >= max) {
    throw new AppError(
      `Los agentes ya tienen ${pending} experimentos en cola, el máximo es ${max}. Espera a que acabe alguno o cancélalo.`,
      { status: 429, code: 'EXPERIMENT_LIMIT' },
    );
  }
}

/** Id del que ya creó esta conexión con esa clave, o null. La misma clave con otra petición es un error. */
async function findRepeated(agent, requestHash, client) {
  const previous = await agentActivity.findExperiment(agent.grantId, agent.idempotencyKey, client);
  if (!previous) return null;
  if (previous.requestHash !== requestHash) {
    throw new AppError('Esa idempotencyKey ya se usó con otra petición: usa una nueva', { status: 409, code: 'IDEMPOTENCY_CONFLICT' });
  }
  return previous.experimentId;
}

/** Con `strategyId`, congela antes el borrador; si ya hay una versión igual, usa esa. */
async function resolveVersion(userId, { versionId, strategyId }) {
  if ((versionId == null) === (strategyId == null)) {
    throw new ValidationError('Indica versionId o strategyId, y solo uno de los dos');
  }
  return versionId != null
    ? versionsService.getVersion(userId, versionId)
    : versionsService.saveVersion(userId, strategyId);
}

/**
 * Las ejecuciones de un barrido o un walk-forward, y lo que se añade a su
 * configuración. Todo se comprueba aquí, antes de poner nada en la cola: un
 * parámetro fuera de rango o demasiadas combinaciones dan 400.
 *
 * Cuentan como UN experimento en el cupo de pendientes del usuario (20), con un
 * máximo de config.lab.maxCombinations ejecuciones de entrenamiento: el cupo
 * limita cuánto trabajo encola alguien, y el tope, cuánto cabe en uno solo.
 */
async function planRuns(kind, {
  runConfig, version, ownParams, ranges, windows, trainPct, repeat,
}) {
  if (kind === 'single') {
    if (ranges != null || windows != null || trainPct != null) throw new ValidationError('ranges, windows y trainPct solo valen en un barrido o un walk-forward');
    return { runs: [{ params: ownParams, from: runConfig.from, to: runConfig.to }], extra: {} };
  }
  if (kind === 'portfolio') {
    if (ranges != null || windows != null || trainPct != null) throw new ValidationError('ranges, windows y trainPct solo valen en un barrido o un walk-forward');
    return planPortfolio({ runConfig, version, ownParams, repeat });
  }
  const definition = await describeVersion(version);
  const combinations = expandSweep(sweepSchema(definition, version), ranges);
  const repeated = Object.keys(ranges).find((name) => Object.hasOwn(ownParams, name));
  if (repeated) throw new ValidationError(`El parámetro ${repeated} está a la vez en params y en ranges`);
  const paramSets = combinations.map((combination) => ({ ...ownParams, ...combination }));
  // Cada combinación pasa los mismos límites que una prueba suelta.
  for (const params of paramSets) resolveRunConfig(runConfig, version, params);

  const interval = marketData.TIMEFRAME_TO_MS[runConfig.timeframe];
  const { usable, reserved } = reservePeriod({ from: runConfig.from, to: runConfig.to, interval });
  if (kind === 'sweep') {
    if (windows != null || trainPct != null) throw new ValidationError('windows y trainPct solo valen en un walk-forward');
    return { runs: paramSets.map((params) => ({ params, from: usable.from, to: usable.to })), extra: { ranges, reserved } };
  }
  const built = walkForward.buildWindows({ ...usable, trainPct: trainPct ?? 70, windows, interval });
  const { maxCombinations } = config.lab;
  if (paramSets.length * built.length > maxCombinations) {
    throw new ValidationError(
      `Un walk-forward admite ${maxCombinations} pruebas de entrenamiento como máximo y este tiene ${paramSets.length * built.length}`,
      { combinations: paramSets.length * built.length, max: maxCombinations },
    );
  }
  const runs = built.flatMap(({ train }) => paramSets.map((params) => ({ params, from: train.from, to: train.to })));
  return { runs, extra: { ranges, reserved, windows: built, trainPct: trainPct ?? 70 } };
}

/**
 * Pone una prueba en la cola. `params`: los que cambian respecto a los de la
 * versión. `repeat: true` la calcula aunque haya un resultado idéntico guardado;
 * sin él se reutiliza, y `metrics.reusedFromRunId` lo dice.
 *
 * `kind`: 'single'; 'sweep', con `ranges` (sweeps.js); o 'walk_forward', con
 * `ranges`, `windows` y `trainPct` (walk-forward.js). Barridos y walk-forward no
 * usan el último 30 % del periodo: queda reservado y `config.reserved` lo dice.
 *
 * Guarda la configuración ya resuelta, con los valores por defecto: lo que se
 * registra es lo que se ejecutó.
 *
 * `agent`: { grantId, idempotencyKey } si lo pide un agente. Repetir la clave devuelve el
 * mismo experimento, también si la cola se ha llenado después. Los barridos de un agente
 * van por el mismo camino: su carril y el cupo de la persona.
 */
async function createExperiment(userId, {
  versionId, strategyId, hypothesis, kind = 'single', config: input, params, repeat = false, ranges, windows, trainPct,
} = {}, { agent } = {}) {
  if (!KINDS.includes(kind)) throw new ValidationError(`kind debe ser uno de: ${KINDS.join(', ')}`);
  if (typeof repeat !== 'boolean') throw new ValidationError('repeat debe ser true o false');
  const runConfig = parseConfig(input, kind);
  const note = parseHypothesis(hypothesis);
  const ownParams = versionsService.normalizeParams(params ?? {}, 'params');
  // Lo de un barrido solo entra si lo es: la huella de una prueba suelta no cambia.
  const sweepInput = kind === 'single' ? {} : { kind, ranges: ranges ?? null, windows: windows ?? null, trainPct: trainPct ?? null };
  const requestHash = agent && createHash('sha256')
    .update(versionsService.canonicalJson({ versionId, strategyId, note, runConfig, ownParams, repeat, ...sweepInput })).digest('hex');
  const repeatedId = agent && await findRepeated(agent, requestHash);
  if (repeatedId) return experimentsRepository.getExperiment(userId, repeatedId);
  // Lo de otras fuentes no está en la lista de Hyperliquid: si no existe, lo dice la prueba al pedir sus velas.
  if (runConfig.datasource === 'hyperliquid') for (const asset of runConfig.assets ?? [runConfig.asset]) assertListed(asset);

  // Guardar la versión puede tardar segundos: antes se mira si hay sitio, y el
  // límite que vale se comprueba después, en la misma transacción que el alta.
  assertRoom(await experimentsRepository.countActive(userId));
  const version = await resolveVersion(userId, { versionId, strategyId });
  const { runs, extra, config: portfolio } = await planRuns(kind, {
    runConfig, version, ownParams, ranges, windows, trainPct, repeat,
  });
  const resolved = portfolio ?? { ...resolveRunConfig(runConfig, version, ownParams), ...extra, ...(repeat && { repeat }) };

  const { experiment, twinId } = await db.transaction(async (client) => {
    const active = await experimentsRepository.lockUserQueue(client, userId);
    if (agent) {
      await agentActivity.lockLiveGrant(client, agent.grantId);
      // Otra vez, ya con el turno: la misma petición pudo llegar a la vez.
      const found = await findRepeated(agent, requestHash, client);
      if (found) return { twinId: found };
      assertAgentRoom(await agentActivity.countPending(userId, client));
    }
    assertRoom(active);
    await strategiesRepository.assertUsable(client, userId, version.strategyId);
    const created = await experimentsRepository.createExperiment(client, {
      userId, versionId: version.id, hypothesis: note, kind, config: resolved, runs,
    });
    if (agent) await agentActivity.linkExperiment(client, { ...agent, userId, experimentId: created.id, requestHash });
    return { experiment: created };
  });
  if (twinId) return experimentsRepository.getExperiment(userId, twinId);
  labEvents.publish('created', experiment);
  worker.wake();
  return experiment;
}

/**
 * Walk-forward: pone en la cola la prueba de cada ventana cuyo entrenamiento ya
 * acabó, con la combinación elegida. Lo llama el trabajador al terminar cada
 * ejecución; repetirlo no añade nada. Devuelve los ids de las ejecuciones creadas.
 */
async function advanceWalkForward(experimentId) {
  const added = await db.transaction(async (client) => {
    const { rows: [row] } = await client.query(
      "SELECT kind, config_json, status FROM experiments WHERE id = $1 AND kind = 'walk_forward' FOR NO KEY UPDATE",
      [experimentId],
    );
    if (!row || !['pending', 'running', 'completed'].includes(row.status)) return [];
    const runs = await experimentsRepository.listRunsOf(client, experimentId);
    return experimentsRepository.addRuns(client, experimentId, walkForward.plannedTests(row.config_json.windows, runs));
  });
  if (added.length) worker.wake();
  return added;
}

/**
 * Lo que necesita el formulario de un barrido: qué parámetros de la versión se pueden
 * barrer (con sus límites si es v2), cuántas combinaciones caben y qué parte del
 * periodo queda reservada.
 */
async function getSweepParams(userId, versionId) {
  const version = await versionsService.getVersion(userId, versionId);
  const definition = await describeVersion(version);
  return {
    contract: definition.contract === 'v2' ? 'v2' : 'legacy',
    params: sweepSchema(definition, version),
    maxCombinations: config.lab.maxCombinations,
    reservedPct: RESERVED_PCT,
  };
}

// Las altas de un usuario esperan unas a otras en la base: muchas a la vez dejarían sin
// conexiones (10 en total) a las coberturas. Aquí esperan sin ocupar ninguna.
const creations = new KeyedLimiter({ maxConcurrent: 3 });

/** createExperiment por turnos: lo que usan la web y los agentes. */
const enqueueExperiment = (userId, input, options) => creations.run(userId, () => createExperiment(userId, input, options));

/** Las métricas sin las curvas de las comparativas, que solo hacen falta al abrir una prueba. */
function withoutCurves(run) {
  if (!run.metrics?.benchmarks) return run;
  const benchmarks = Object.fromEntries(Object.entries(run.metrics.benchmarks)
    .map(([key, { equitySeries: _curve, ...rest }]) => [key, rest]));
  return { ...run, metrics: { ...run.metrics, benchmarks } };
}

/** Cuántos activos de una cartera han terminado su prueba, y el que falló, si alguno. */
function portfolioProgress(runs) {
  return {
    done: runs.filter(({ status }) => status === 'completed').length,
    total: runs.length,
    failedAsset: runs.find(({ status }) => status === 'failed')?.asset ?? null,
  };
}

async function withRuns(userId, experiments) {
  const runs = (await experimentsRepository.listRuns(userId, experiments.map(({ id }) => id))).map(withoutCurves);
  return experiments.map((experiment) => {
    const own = runs.filter(({ experimentId }) => experimentId === experiment.id);
    // De un walk-forward solo se informa de las pruebas: el entrenamiento sirve para elegir.
    const summary = experiment.kind === 'walk_forward' && { walkForward: walkForward.summarize(experiment.config.windows, own) };
    return { ...experiment, runs: own, ...summary, ...(experiment.kind === 'portfolio' && { progress: portfolioProgress(own) }) };
  });
}

/** Con `runs`: el resumen de sus ejecuciones, sin operaciones ni curvas (getRun). */
async function getExperiment(userId, experimentId) {
  const id = requireId(experimentId, 'Experimento no encontrado');
  const experiment = await experimentsRepository.getExperiment(userId, id);
  if (!experiment) throw new NotFoundError('Experimento no encontrado');
  return (await withRuns(userId, [experiment]))[0];
}

/** { items, nextCursor }, del más reciente al más antiguo. Cada uno con `runs`, como en getExperiment. */
async function listExperiments(userId, { strategyId, status, cursor } = {}) {
  if (status != null && !STATUSES.includes(status)) throw new ValidationError(`status debe ser uno de: ${STATUSES.join(', ')}`);
  const parsed = (value, name) => {
    if (value == null) return null;
    const id = strategiesService.parseId(value);
    if (!id) throw new ValidationError(`${name} no es válido`);
    return id;
  };
  const { items, nextCursor } = await experimentsRepository.listExperiments(userId, {
    strategyId: parsed(strategyId, 'strategyId'), status: status ?? null, cursor: parsed(cursor, 'cursor'),
  });
  return { items: await withRuns(userId, items), nextCursor };
}

/**
 * La curva de la cuenta y las operaciones combinadas de una cartera: { equitySeries,
 * operations }. NotFoundError si no es suya, no es una cartera o aún no tiene combinado.
 */
async function getPortfolioDetail(userId, experimentId) {
  const detail = await experimentsRepository.getPortfolioDetail(userId, requireId(experimentId, 'Experimento no encontrado'));
  if (!detail) throw new NotFoundError('Esta prueba no tiene resultado combinado');
  return detail;
}

/** Una ejecución con sus operaciones y su curva, que son null si se podaron. */
async function getRun(userId, runId) {
  const run = await experimentsRepository.getRun(userId, requireId(runId, 'Prueba no encontrada'));
  if (!run) throw new NotFoundError('Prueba no encontrada');
  return run;
}

/**
 * «Crear versión»: congela como versión nueva la combinación de una ejecución de
 * barrido o walk-forward ya completada (sus parámetros sobre los de la versión).
 * Si ya existe una versión igual, devuelve esa.
 */
async function createVersionFromRun(userId, runId) {
  const run = await getRunSummary(userId, runId);
  if (!['sweep', 'walk_forward'].includes(run.kind)) throw new ValidationError('Solo se crea una versión desde una combinación de un barrido o un walk-forward');
  if (run.kind === 'walk_forward') await assertLastWindowChoice(userId, run);
  if (run.kind === 'walk_forward' && ['failed', 'cancelled'].includes(run.status)) {
    throw new ValidationError('La prueba de la última ventana no terminó: repite el experimento para poder crear una versión');
  }
  if (run.status !== 'completed') throw new ValidationError('La combinación aún no tiene resultado');
  const version = await versionsService.getVersion(userId, run.versionId);
  return versionsService.deriveVersion(userId, run.versionId, { ...version.params, ...run.params });
}

/**
 * De un walk-forward solo vale lo que se pondría en real: la combinación que eligió el
 * entrenamiento de la última ventana, es decir, su prueba. Elegir entre las pruebas de
 * las ventanas, o entre las de entrenamiento, sería elegir con los datos de prueba.
 */
async function assertLastWindowChoice(userId, run) {
  const experiment = await experimentsRepository.getExperiment(userId, run.experimentId);
  const last = experiment?.config.windows?.at(-1);
  if (!last || walkForward.placeOf([last], run)?.phase !== 'test') {
    throw new ValidationError('De un walk-forward solo se crea la versión con la combinación que eligió el entrenamiento de la última ventana. Si su prueba falló, repite el experimento');
  }
}

async function getRunSummary(userId, runId) {
  const [run] = await experimentsRepository.getRuns(userId, [requireId(runId, 'Prueba no encontrada')]);
  if (!run) throw new NotFoundError('Prueba no encontrada');
  return run;
}

/**
 * Lo que estaba en marcha se para en el ejecutor. Uno ya terminado se devuelve tal cual.
 * `grantId`: la cancela un agente, y queda a su nombre.
 */
async function cancelExperiment(userId, experimentId, { grantId = null } = {}) {
  const id = requireId(experimentId, 'Experimento no encontrado');
  const experiment = await experimentsRepository.cancelExperiment(userId, id, { grantId });
  if (!experiment) throw new NotFoundError('Experimento no encontrado');
  if (experiment.status === 'cancelled') {
    worker.cancel(id);
    labEvents.publish('updated', experiment);
  }
  return experiment;
}

/**
 * «Calcular de nuevo» una cartera con todos sus activos terminados: vuelve a combinar lo
 * guardado, sin repetir ninguna prueba por activo, y sustituye el resultado solo con el
 * nuevo ya calculado. Si le falta algún activo o su detalle, ConflictError
 * (PORTFOLIO_LEGS_INCOMPLETE): entonces hay que lanzarla otra vez. Devuelve el experimento.
 */
async function recombinePortfolio(userId, experimentId) {
  const experiment = await getExperiment(userId, experimentId);
  if (experiment.kind !== 'portfolio') throw new ValidationError('Solo una cartera se puede volver a combinar');
  await require('./portfolio-runs.service').recombine(experiment.id);
  return getExperiment(userId, experiment.id);
}

const isDifferent = (values) => new Set(values.map((value) => JSON.stringify(value ?? null))).size > 1;

/**
 * Compara de 2 a 5 ejecuciones del usuario, en el orden pedido y sin sus
 * operaciones. `differences` dice qué no es igual en todas, para no comparar
 * resultados de periodos o datos distintos sin saberlo: `period` es el evaluado;
 * `data`, las velas; `config`, los campos de la configuración que cambian.
 */
async function compareRuns(userId, runIds) {
  if (!Array.isArray(runIds) || runIds.length < 2 || runIds.length > MAX_COMPARED) {
    throw new ValidationError(`Elige entre 2 y ${MAX_COMPARED} pruebas para comparar`);
  }
  const ids = runIds.map((id) => requireId(id, 'Prueba no encontrada'));
  if (new Set(ids).size !== ids.length) throw new ValidationError('Hay pruebas repetidas en la comparación');
  const runs = await experimentsRepository.getRuns(userId, ids);
  if (runs.length !== ids.length) throw new NotFoundError('Prueba no encontrada');
  const fields = [...new Set(runs.flatMap((run) => Object.keys(run.config)))].filter((key) => !['from', 'to', 'repeat'].includes(key));
  return {
    runs,
    differences: {
      version: isDifferent(runs.map((run) => run.versionId)),
      params: isDifferent(runs.map((run) => run.params)),
      period: isDifferent(runs.map((run) => [run.actualFrom ?? run.from, run.actualTo ?? run.to])),
      data: isDifferent(runs.map((run) => run.fingerprint)),
      engine: isDifferent(runs.map((run) => run.engineVersion)),
      config: fields.filter((key) => isDifferent(runs.map((run) => run.config[key]))),
    },
  };
}

module.exports = {
  advanceWalkForward, cancelExperiment, compareRuns, createExperiment, createVersionFromRun, enqueueExperiment, getExperiment, getPortfolioDetail, getRun,
  getSweepParams, listExperiments, recombinePortfolio,
};

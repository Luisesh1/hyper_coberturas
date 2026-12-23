/**
 * Herramientas que ve un agente. Cada una valida lo que recibe, llama al mismo servicio
 * que la web con el usuario de la concesión, y acota lo que devuelve.
 *
 * Los textos de la persona y de sus scripts (nombres, notas, código, errores) salen solo
 * como valores de un JSON. Aquí no entra nada que cree o active un bot real, mueva
 * dinero, cambie límites o lea claves. Una sombra opera con precios en vivo y dinero
 * simulado, sin cuenta; propose_live solo deja una solicitud que la persona aprueba o
 * rechaza en la web, con su sesión.
 */
const { z } = require('zod');
const config = require('../config');
const agentActivity = require('../repositories/agent-activity.repository');
const botsService = require('../services/bots.service');
const indicatorsService = require('../services/indicators.service');
const logger = require('../services/logger.service');
const strategiesService = require('../services/strategies.service');
const decisionsService = require('../services/lab/decisions.service');
const experimentsService = require('../services/lab/experiments.service');
const liveRequests = require('../services/lab/live-requests.service');
const shadowRuntime = require('../services/lab/shadow-runtime');
const versionsService = require('../services/lab/strategy-versions.service');
const { publicMessage } = require('../middleware/errorHandler');
const { chargeNewExperiment } = require('../middleware/new-experiments-limit');
const { chargeGateCheck } = require('../middleware/lab-gates-limit');
const { readInTurn } = require('../services/lab/result-reads');
const { presentComparedRun, presentExperiment } = require('../services/lab/run-view');
const { createExperimentSchema, parse } = require('../schemas/lab.schema');
const KeyedLimiter = require('../utils/keyed-limiter');
const { AppError, ValidationError } = require('../errors/app-error');
const { placeOf } = require('../services/lab/walk-forward');
const { MAX_RESULT_BYTES, clip, fit, pageById, pageItems, pageText } = require('./bounds');
const { agentGuide } = require('./guide');
const { runAsAgent } = require('../services/agent-work');

const KB = 1024;
const MAX_INT = 2_147_483_647;
const MAX_BLOCK = 3_000;

// Las validaciones de los agentes tienen un solo hueco en el ejecutor (carril agent, ver
// agent-work.js): una a la vez por persona y dos entre todas, para que nadie llene su cola.
const validations = new KeyedLimiter({ maxConcurrent: 2 });

// ── Piezas de los argumentos ─────────────────────────────────────────────────

const id = (description) => z.int().min(1).max(MAX_INT).describe(description);
const cursor = z.int().min(0).max(MAX_INT).optional().describe('El nextCursor de la página anterior.');
const paramsField = z.record(z.string(), z.unknown());
const code = z.string().trim().min(1).describe('JavaScript que exporta onBar(ctx), o evaluate(ctx) en el formato anterior. Ver get_strategy_guide.');
const instant = z.union([z.iso.date(), z.iso.datetime({ offset: true }), z.int().nonnegative()], 'debe ser una fecha como 2025-01-31 o 2025-01-31T00:00:00Z');
const sections = (values) => z.enum(values).default('overview');

const idempotencyKey = z.string().regex(/^[\w.:-]{1,100}$/, 'debe tener de 1 a 100 letras, números o . _ : -')
  .describe('Una distinta por prueba. Repetir la misma petición con la misma clave devuelve el experimento ya creado.');
/** El periodo y el tamaño de una prueba, de run_experiment y run_sweep. */
const experimentConfig = z.strictObject({
  asset: z.string().max(40).optional().describe('Como lo nombra la fuente: BTC en hyperliquid, BTCUSDT en binance, BTC-USD o ^NDX en yahoo. En una cartera, usa assets.'),
  datasource: z.enum(['hyperliquid', 'binance', 'yahoo']).optional()
    .describe('De dónde salen las velas; por defecto, hyperliquid. Si a la fuente le falta historia del periodo y el mismo par está en otra con más, se usa esa y metrics.coverage.source lo dice. Solo una prueba con velas de hyperliquid sirve para pasar a sombra o a real.'),
  assets: z.array(z.string().max(40)).max(12).optional()
    .describe('Cartera: de 2 a 12 activos que opera la misma estrategia con UNA cuenta cross compartida (una posición por activo a la vez). get_experiment da el resultado combinado en portfolio.'),
  accountUsd: z.number().optional().describe('Cartera con sizingMode usd: capital inicial de la cuenta (sizeUsd es entonces el valor fijo de cada entrada).'),
  maxOpenTrades: z.int().optional().describe('Cartera: máximo de operaciones abiertas a la vez. Sin él, solo limita el margen.'),
  maxRiskTrades: z.int().optional().describe('Cartera: máximo de operaciones en riesgo a la vez (su stop aún no pasó la entrada, o sin stop). ≤ maxOpenTrades.'),
  timeframe: z.string().max(10).describe('Por ejemplo 15m, 1h o 4h.'),
  from: instant.describe('Inicio, por ejemplo 2025-01-01.'),
  to: instant.describe('Fin.'),
  sizingMode: z.enum(['usd', 'pct_equity']).optional().describe('usd: valor fijo por entrada. pct_equity: % de la cuenta; en una cartera, del valor realizado (capital + lo ya cerrado).'),
  sizeUsd: z.number().optional().describe('Con usd, el valor de cada entrada; con pct_equity, el capital inicial.'),
  pctEquity: z.number().optional(),
  leverage: z.number().optional(),
  marginMode: z.enum(['cross', 'isolated']).optional(),
  stopLossPct: z.number().optional(),
  takeProfitPct: z.number().optional(),
  feeBps: z.number().optional().describe('Comisión por operación, en puntos básicos. Por defecto, 0.'),
  slippageBps: z.number().optional().describe('Deslizamiento por operación, en puntos básicos. Por defecto, 0.'),
});

const MAX_DEPTH = 32; // como los parámetros

/**
 * Postgres no admite \0 ni medio emoji: se rechaza aquí en vez de fallar al guardar.
 * Antes de bajar un nivel más de MAX_DEPTH, se rechaza: si no, se agotaría la pila.
 */
function assertStorable(value, depth = 0) {
  if (typeof value === 'string') {
    if (value.includes('\0') || !value.isWellFormed()) throw new ValidationError('Los argumentos contienen caracteres no válidos');
  } else if (value !== null && typeof value === 'object') {
    if (depth >= MAX_DEPTH) throw new ValidationError(`Los argumentos tienen más de ${MAX_DEPTH} niveles`);
    for (const [key, item] of Object.entries(value)) {
      assertStorable(key);
      assertStorable(item, depth + 1);
    }
  }
}

// ── Cómo sale cada cosa ──────────────────────────────────────────────────────

const iso = (ms) => (ms == null ? null : new Date(ms).toISOString());

const presentStrategy = (strategy) => ({
  id: strategy.id,
  name: clip(strategy.name, 200),
  description: clip(strategy.description, 500),
  assetUniverse: fit(strategy.assetUniverse, KB),
  timeframe: strategy.timeframe,
  createdAt: iso(strategy.createdAt),
  updatedAt: iso(strategy.updatedAt),
});

const presentVersion = (version) => ({
  id: version.id,
  strategyId: version.strategyId,
  number: version.number,
  parentVersionId: version.parentVersionId,
  changeNote: clip(version.changeNote, 500),
  createdAt: iso(version.createdAt),
});

/** Las ventanas de un walk-forward salen aparte, en `windows` (walkForwardView). */
const presentConfig = ({ from, to, reserved, windows: _windows, ...rest }) => ({
  ...rest, from: iso(from), to: iso(to), ...(reserved && { reserved: { from: iso(reserved.from), to: iso(reserved.to) } }),
});

/** Los límites de cada parte dejan sitio para las 5 de una comparación. */
const presentRun = (run) => ({
  runId: run.id,
  status: run.status,
  params: fit(run.params, 2 * KB),
  from: iso(run.actualFrom ?? run.from),
  to: iso(run.actualTo ?? run.to),
  partial: run.partial,
  metrics: fit(run.metrics, 4 * KB),
  benchmarks: fit(run.benchmarks, 3 * KB),
  coverage: fit(run.coverage, KB),
  reusedFromRunId: run.reusedFromRunId,
  error: run.error && { code: run.error.code, message: clip(run.error.message, 500) },
});

const presentExperimentData = ({ runs: _runs, ...experiment }) => ({
  id: experiment.id,
  kind: experiment.kind,
  strategyId: experiment.strategyId,
  versionId: experiment.versionId,
  status: experiment.status,
  hypothesis: clip(experiment.hypothesis, 2_000),
  config: presentConfig(experiment.config),
  createdAt: iso(experiment.createdAt),
  finishedAt: iso(experiment.finishedAt),
  // El combinado de una cartera: la cuenta compartida, cada activo y los avisos. Sin curva.
  ...(experiment.kind === 'portfolio' && { portfolio: presentPortfolio(experiment.portfolio) }),
});

/** Los extremos de una cartera con sus fechas en ISO. */
function isoExtremes(extremes) {
  if (!extremes) return extremes;
  const at = (item, key) => item && { ...item, [key]: iso(item[key]) };
  const recovery = extremes.longestRecovery;
  return {
    ...extremes,
    bestTrade: at(extremes.bestTrade, 'time'),
    worstTrade: at(extremes.worstTrade, 'time'),
    bestDay: at(extremes.bestDay, 'day'),
    worstDay: at(extremes.worstDay, 'day'),
    longestRecovery: recovery && { ...recovery, from: iso(recovery.from), to: iso(recovery.to) },
  };
}

function presentPortfolio(portfolio) {
  if (!portfolio) return null;
  if (portfolio.error) return { error: { code: portfolio.error.code, message: clip(portfolio.error.message, 500) } };
  const { metrics, account, period, coverage, assets, simpleSum, approximate, extremes, notices } = portfolio;
  return {
    metrics: fit(metrics, 4 * KB),
    account: { ...account, liquidation: account.liquidation && { ...account.liquidation, time: iso(account.liquidation.time) }, maxDrawdownAt: iso(account.maxDrawdownAt) },
    period: { from: iso(period.from), to: iso(period.to) },
    coverage: coverage.map(({ asset, from, to }) => ({ asset, from: iso(from), to: iso(to) })),
    assets: fit(assets, 6 * KB),
    simpleSum,
    approximate,
    extremes: fit(isoExtremes(extremes), 3 * KB),
    // Con sus datos (activo, fechas, tope, rechazos), y las fechas en ISO.
    notices: notices.map(({ code, message, ...data }) => ({
      code, message: clip(message, 500),
      ...Object.fromEntries(Object.entries(data).map(([key, value]) => [key, ['from', 'to', 'time'].includes(key) ? iso(value) : value])),
    })),
  };
}

const presentDecision = (decision) => ({
  id: decision.id,
  versionId: decision.versionId,
  decision: decision.decision,
  reason: clip(decision.reason, 2_000),
  experimentIds: decision.experimentIds,
  createdAt: iso(decision.createdAt),
});

/** Sin cuenta, dirección, saldo ni tamaño. Del error solo si lo hay: su texto puede llevarlos. */
const presentBot = (bot) => ({
  botId: bot.id,
  strategyId: bot.strategyId,
  strategyName: clip(bot.strategyName, 200),
  version: bot.version,
  hasPendingChanges: bot.hasPendingChanges,
  asset: bot.asset,
  timeframe: bot.timeframe,
  status: bot.status,
  pendingStop: bot.pendingStop,
  runtimeState: bot.runtime.state,
  hasError: bot.lastError !== null,
  hasPosition: bot.managedPosition != null,
  lastEvaluatedAt: iso(bot.lastEvaluatedAt),
});

/** Donde la persona ve la sombra y aprueba o rechaza el paso a real. */
const deployUrl = ({ strategyId, strategyVersionId, versionId, asset }) => `${config.agentOauth.issuer}/laboratorio/${strategyId}/despliegue`
  + `?version=${strategyVersionId ?? versionId}&activo=${encodeURIComponent(asset)}`;

/** Una sombra: sin cuenta (no tiene) y con lo que cuenta como evidencia para pasar a real. */
function summarizeGaps(gaps) {
  const ms = gaps.reduce((total, gap) => total + Math.max(0, Number(gap.to) - Number(gap.from)), 0);
  return {
    count: gaps.length,
    hours: Math.round((ms / 3_600_000) * 100) / 100,
    reasons: [...new Set(gaps.map(({ reason }) => String(reason ?? 'unknown').slice(0, 40)))].slice(0, 10),
  };
}

function presentShadowFor(bot) {
  const { evidence } = shadowRuntime.presentShadow(bot);
  return {
    shadowId: bot.id,
    strategyId: bot.strategyId,
    versionId: bot.strategyVersionId,
    versionNumber: bot.version.number,
    asset: bot.asset,
    timeframe: bot.timeframe,
    status: bot.status,
    equityUsd: bot.shadow.equityUsd,
    realizedPnl: bot.shadow.realizedPnl,
    hasPosition: bot.shadow.position != null,
    closedTrades: bot.shadow.closedTrades,
    evidence: {
      activeDays: Math.round((evidence.activeMs / 86_400_000) * 100) / 100,
      gapHours: Math.round((evidence.gapMs / 3_600_000) * 100) / 100,
      closedOperations: evidence.closedOperations,
      fundingComplete: evidence.fundingComplete,
    },
    // Periodos sin velas: no cuentan como evidencia. Los motivos, sin repetir.
    gaps: summarizeGaps(bot.shadow.gaps ?? []),
    hasError: bot.lastError !== null,
    startedAt: iso(bot.shadow.startedAt),
    stoppedAt: iso(bot.shadow.stoppedAt),
    // La detuvo una aplicación (esta u otra), no la persona.
    stoppedByApp: bot.shadow.stoppedBy != null,
    lastCandleAt: iso(bot.lastCandleAt),
    labUrl: deployUrl(bot),
  };
}

/** De la cuenta solo si vale: su detalle habla de la cuenta de la persona. */
const presentGate = ({ id: gateId, passed, waivable, detail }) => ({
  id: gateId, passed, waivable, ...(gateId !== 'account' && { detail: clip(detail, 500) }),
});

const presentIndicator = (indicator) => ({
  slug: indicator.slug,
  name: clip(indicator.name, 200),
  parameterSchema: fit(indicator.parameterSchema, 2 * KB),
});

function linksOf({ id: experimentId, strategyId }, [run]) {
  const { issuer } = config.agentOauth;
  return {
    labUrl: `${issuer}/laboratorio/${strategyId}/experimentos?prueba=${experimentId}`,
    chartUrl: run ? `${issuer}/trading-view?layer=experiment%3A${run.id}` : null,
  };
}

/** Las líneas que cambian, juntando las seguidas en bloques de MAX_BLOCK caracteres como mucho. */
function lineItems(lines, where) {
  const blocks = [];
  let last = null;
  for (const { type, line, aLine, bLine } of lines) {
    if (type === 'same') {
      last = null;
    } else if (last?.change === type && last.text.length + line.length < MAX_BLOCK) {
      last.text += `\n${line}`;
    } else {
      last = { ...where, change: type, fromLine: aLine, toLine: bLine, text: line };
      blocks.push(last);
    }
  }
  return blocks;
}

/** Solo lo que cambia, en una lista: parámetros, código e indicadores. */
function flattenDiff({ params, source, indicators }) {
  return [
    ...params.map(({ key, type, before, after }) => ({ part: 'params', key, change: type, before, after })),
    ...lineItems(source, { part: 'code' }),
    ...indicators.flatMap((item) => lineItems(item.source, { part: 'indicator', slug: item.slug })),
  ];
}

function presentChange({ text, key, before, after, ...item }) {
  if (item.part === 'params') return { ...item, key: clip(key, 200), before: fit(before, 2 * KB), after: fit(after, 2 * KB) };
  return { ...item, text: clip(text, MAX_BLOCK), ...(text.length > MAX_BLOCK && { truncated: true }) };
}

// ── Lo que hace cada una ─────────────────────────────────────────────────────

const STRATEGY_SECTIONS = {
  async overview(userId, strategy) {
    const [latest] = await versionsService.listVersions(userId, strategy.id);
    return {
      strategy: { ...presentStrategy(strategy), description: clip(strategy.description, 2_000) },
      params: fit(strategy.defaultParams, 8 * KB),
      code: pageText(strategy.scriptSource),
      latestVersion: latest ? presentVersion(latest) : null,
    };
  },
  code: (_userId, strategy, from) => ({ code: pageText(strategy.scriptSource, from) }),
  versions: async (userId, strategy, from) => pageItems(await versionsService.listVersions(userId, strategy.id), from, presentVersion),
  experiments: async (userId, strategy, from) => pageById(
    await experimentsService.listExperiments(userId, { strategyId: strategy.id, cursor: from || null }),
    (experiment) => {
      const { runs: all, walkForward, ...data } = presentExperiment(experiment);
      // De un walk-forward, solo sus pruebas: el entrenamiento no se informa.
      const runs = data.kind === 'walk_forward' ? walkForwardView({ walkForward }, all).runs : all;
      return {
        ...presentExperimentData(data),
        hypothesis: clip(data.hypothesis, 300),
        runs: runs.slice(0, 5).map((run) => ({ runId: run.id, status: run.status, metrics: fit(run.metrics, 2 * KB) })),
      };
    },
  ),
  decisions: async (userId, strategy, from) => pageById(
    await decisionsService.listDecisions(userId, strategy.id, from ? { cursor: from } : {}), presentDecision,
  ),
  indicators: async (userId, _strategy, from) => pageItems(await indicatorsService.listIndicators(userId), from, presentIndicator),
};

async function getStrategy({ userId }, { strategyId, section, cursor: from }) {
  // Primero la estrategia: de una ajena no se llega a leer nada más.
  const strategy = await strategiesService.getStrategy(userId, strategyId);
  return STRATEGY_SECTIONS[section](userId, strategy, from);
}

async function getVersion({ userId }, { versionId, section, indicator, cursor: from }) {
  const version = await versionsService.getVersion(userId, versionId);
  if (section === 'code') return { code: pageText(version.scriptSource, from) };
  if (section === 'params') return { paramsJson: pageText(JSON.stringify(version.params), from) };
  if (section === 'indicator') {
    const found = version.indicators.find(({ slug }) => slug === indicator);
    if (!found) throw new ValidationError('indicator debe ser el slug de uno de los indicadores de la versión');
    return { slug: found.slug, code: pageText(found.scriptSource, from) };
  }
  return {
    version: presentVersion(version),
    params: fit(version.params, 8 * KB),
    indicators: version.indicators.map(({ slug, scriptSource }) => ({ slug, totalChars: scriptSource.length })),
    code: pageText(version.scriptSource),
  };
}

async function diffVersions({ userId }, { fromVersionId, toVersionId, cursor: from }) {
  return pageItems(flattenDiff(await versionsService.diffVersions(userId, fromVersionId, toVersionId)), from, presentChange);
}

/**
 * De un walk-forward solo sale lo que se informa: por ventana, la combinación elegida
 * en su entrenamiento y la prueba que la sigue. Las de entrenamiento no salen.
 */
function walkForwardView({ walkForward = [] }, runs) {
  const tests = new Set(walkForward.map(({ run }) => run?.id).filter(Boolean));
  return {
    runs: runs.filter(({ id: runId }) => tests.has(runId)),
    windows: walkForward.map(({ index, train, test, params, run }) => ({
      index,
      train: { from: iso(train.from), to: iso(train.to) },
      test: { from: iso(test.from), to: iso(test.to) },
      params: fit(params, 2 * KB),
      testRunId: run?.id ?? null,
    })),
  };
}

async function getExperiment({ userId }, { experimentId, cursor: from }) {
  const { runs: all, walkForward, ...experiment } = presentExperiment(await experimentsService.getExperiment(userId, experimentId));
  const { runs, windows } = experiment.kind === 'walk_forward' ? walkForwardView({ walkForward }, all) : { runs: all };
  const page = pageItems(runs, from, presentRun);
  return {
    ...presentExperimentData(experiment), ...(windows && { windows }),
    runs: page.items, totalRuns: page.total, nextCursor: page.nextCursor, ...linksOf(experiment, runs),
  };
}

/** Una de entrenamiento de un walk-forward: su periodo no es el de ninguna prueba. */
const isTrainingRun = (run) => run.kind === 'walk_forward' && placeOf(run.config?.windows ?? [], run)?.phase !== 'test';

async function compareRuns({ userId, signal }, { runIds }) {
  // Lee las curvas, que pesan hasta 16 MB cada una: pasa por los mismos turnos que la web.
  return readInTurn({ userId, signal }, async () => {
    const { runs, differences } = await experimentsService.compareRuns(userId, runIds);
    if (runs.some(isTrainingRun)) {
      throw new ValidationError('Las pruebas de entrenamiento de un walk-forward no se comparan: solo sirven para elegir. Compara sus pruebas (get_experiment, windows[].testRunId)');
    }
    return {
      runs: runs.map((run) => ({ ...presentRun(presentComparedRun(run)), versionId: run.versionId, config: presentConfig(run.config) })),
      differences,
    };
  });
}

async function getBotStatus({ userId }, { botId, cursor: from }) {
  const bots = botId ? [await botsService.getBot(userId, botId)] : await botsService.listBots(userId);
  return pageItems(bots, from, presentBot);
}

async function createStrategy({ userId, grantId }, { code: scriptSource, params, ...input }) {
  const strategy = await validations.run(userId, () => strategiesService.createStrategy(userId, { ...input, scriptSource, defaultParams: params }, { grantId }));
  return { strategyId: strategy.id, ...presentStrategy(strategy) };
}

/** Lo que falte sale de `parentVersionId` o, sin él, del borrador, que aquí solo se lee. */
async function buildVersionContent(userId, { strategyId, code: scriptSource, params, parentVersionId }) {
  if (scriptSource === undefined && params === undefined && parentVersionId === undefined) return undefined;
  if (parentVersionId !== undefined) {
    const parent = await versionsService.getVersion(userId, parentVersionId);
    return {
      scriptSource: scriptSource ?? parent.scriptSource,
      params: params ?? parent.params,
      // Con código nuevo, los indicadores son los que use de los que hay ahora.
      ...(scriptSource === undefined && { indicators: parent.indicators }),
    };
  }
  const draft = await strategiesService.getStrategy(userId, strategyId);
  return { scriptSource: scriptSource ?? draft.scriptSource, params: params ?? draft.defaultParams };
}

async function saveVersion({ userId, grantId }, args) {
  const { strategyId, parentVersionId, changeNote } = args;
  return validations.run(userId, async () => {
    await strategiesService.getStrategy(userId, strategyId);
    const content = await buildVersionContent(userId, args);
    const version = await versionsService.saveVersion(userId, strategyId, { content, parentVersionId, changeNote, grantId });
    return { versionId: version.id, ...presentVersion(version) };
  });
}

async function validateStrategy({ userId }, { strategyId, code: scriptSource, params, asset, timeframe }) {
  if (strategyId === undefined && scriptSource === undefined) throw new ValidationError('Indica strategyId, code o los dos');
  const draftStrategy = { ...(scriptSource !== undefined && { scriptSource }), ...(params && { defaultParams: params }) };
  const result = await validations.run(userId, () => strategiesService.validateDraftStrategy(userId, { strategyId, draftStrategy, asset, timeframe }));
  return {
    valid: true, asset: result.asset, timeframe: result.timeframe, signal: fit(result.signal, 8 * KB), diagnostics: fit(result.diagnostics, 8 * KB),
    // En v2 decide con intenciones; las líneas de la gráfica no le sirven a un agente.
    ...(result.contract && { contract: result.contract, intents: fit(result.intents, 8 * KB) }),
  };
}

async function runExperiment({ userId, grantId }, { idempotencyKey, config: { from, to, ...runConfig }, ...input }) {
  const toMs = (value) => (typeof value === 'number' ? value : Date.parse(value));
  // Con `assets` es una cartera (run_sweep manda su propio kind, y ahí assets no vale).
  const kind = input.kind ?? (runConfig.assets ? 'portfolio' : undefined);
  const request = parse(createExperimentSchema, { ...input, ...(kind && { kind }), config: { ...runConfig, from: toMs(from), to: toMs(to) } });
  // Un reintento con la misma clave no es una prueba nueva: no gasta cupo.
  if (!await agentActivity.findExperiment(grantId, idempotencyKey)) await chargeNewExperiment(userId);
  const { id: experimentId } = await experimentsService.enqueueExperiment(userId, request, { agent: { grantId, idempotencyKey } });
  const { runs, ...experiment } = await experimentsService.getExperiment(userId, experimentId);
  return { experimentId, strategyId: experiment.strategyId, status: experiment.status, ...linksOf(experiment, runs) };
}

async function getSweepParams({ userId }, { versionId }) {
  return { versionId, ...await experimentsService.getSweepParams(userId, versionId) };
}

/**
 * Un barrido o un walk-forward: el mismo camino que run_experiment (cola del agente,
 * detrás de lo de la persona, y el cupo de pruebas nuevas de la persona: cuenta como una).
 */
async function runSweep(agent, input) {
  const launched = await runExperiment(agent, input);
  const { runs, config: resolved } = await experimentsService.getExperiment(agent.userId, launched.experimentId);
  const windows = resolved.windows?.length ?? 1;
  return { ...launched, kind: input.kind, combinations: Math.round(runs.filter((run) => !isTestRun(resolved, run)).length / windows) };
}

/** Una prueba de una ventana de walk-forward: las añade el trabajador al acabar el entrenamiento. */
const isTestRun = ({ windows = [] }, run) => windows.some(({ test }) => run.from === test.from && run.to === test.to);

async function cancelExperiment({ userId, grantId }, { experimentId }) {
  const { status } = await experimentsService.cancelExperiment(userId, experimentId, { grantId });
  return { experimentId, status };
}

async function recordDecision({ userId, grantId }, input) {
  const decision = await decisionsService.recordDecision(userId, input, { grantId });
  return { decisionId: decision.id, ...presentDecision(decision) };
}

async function startShadow({ userId, grantId }, { idempotencyKey, ...input }) {
  return presentShadowFor(await shadowRuntime.startShadow(userId, input, { agent: { grantId, idempotencyKey } }));
}

/** Las sombras de la persona, o una con shadowId (ajena o inexistente, NOT_FOUND). */
async function getShadows({ userId }, { shadowId, cursor: from }) {
  if (shadowId) return pageItems([await shadowRuntime.getShadow(userId, shadowId)], 0, presentShadowFor);
  // Por páginas en la base, de la más nueva a la más antigua: `nextCursor` es un id.
  return pageById(await shadowRuntime.listShadows(userId, { cursor: from || null, limit: 50 }), presentShadowFor);
}

async function stopShadow({ userId, grantId }, { shadowId }) {
  return presentShadowFor(await shadowRuntime.stopShadow(userId, shadowId, { agent: { grantId } }));
}

async function proposeLive({ userId, grantId }, { shadowId, sizeUsd, leverage, maxDailyLossUsd, note }) {
  // Devuelve los requisitos: gasta del cupo de comprobaciones de la persona.
  await chargeGateCheck(userId);
  const config = { ...(sizeUsd !== undefined && { sizeUsd }), ...(leverage !== undefined && { leverage }), ...(maxDailyLossUsd !== undefined && { maxDailyLossUsd }) };
  const { request, existing, ready, gates } = await liveRequests.proposeLive(userId, { shadowId, config, note }, { agent: { grantId } });
  return {
    requestId: request.id,
    status: request.status,
    existing,
    shadowId: request.shadowId,
    strategyId: request.strategyId,
    versionId: request.versionId,
    asset: request.asset,
    timeframe: request.timeframe,
    proposed: fit({ sizeUsd: request.config.sizeUsd, leverage: request.config.leverage, maxDailyLossUsd: request.config.maxDailyLossUsd }, KB),
    note: clip(request.note, 2_000),
    createdByThisApp: request.createdByGrantId === grantId,
    expiresAt: iso(request.expiresAt),
    ready,
    gates: gates.map(presentGate),
    labUrl: deployUrl(request),
  };
}

// ── Catálogo ─────────────────────────────────────────────────────────────────

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

/** `input`: estricto, un campo de más se rechaza. `audited`: escribe, y queda en mcp_audit_log. */
const TOOLS = {
  get_strategy_guide: {
    title: 'Guía de estrategias', scope: 'read', hints: READ,
    description: 'Cómo se escribe una estrategia (onBar con intenciones), qué indicadores hay, cómo se prueba y plantillas con su código. Es la misma guía que ve la persona en el Laboratorio. Léela antes de escribir código.',
    input: z.strictObject({}),
    run: agentGuide,
  },
  list_strategies: {
    title: 'Ver estrategias', scope: 'read', hints: READ,
    description: 'Las estrategias de la persona, sin su código.',
    input: z.strictObject({ cursor }),
    run: async ({ userId }, { cursor: from }) => pageItems(await strategiesService.listStrategies(userId), from, presentStrategy),
  },
  get_strategy: {
    title: 'Ver una estrategia', scope: 'read', hints: READ,
    description: 'El borrador de una estrategia y su historia. section: overview (datos, parámetros y principio del código), code (el código por páginas), versions, experiments, decisions o indicators (los indicadores propios que se pueden usar).',
    input: z.strictObject({
      strategyId: id('Id de la estrategia.'), section: sections(['overview', 'code', 'versions', 'experiments', 'decisions', 'indicators']), cursor,
    }),
    run: getStrategy,
  },
  get_version: {
    title: 'Ver una versión', scope: 'read', hints: READ,
    description: 'Una versión guardada, que nunca cambia. section: overview (datos, parámetros y principio del código), code, params (su JSON por páginas) o indicator (el código de uno, con su slug en indicator).',
    input: z.strictObject({
      versionId: id('Id de la versión.'), section: sections(['overview', 'code', 'params', 'indicator']), indicator: z.string().max(120).optional(), cursor,
    }),
    run: getVersion,
  },
  diff_versions: {
    title: 'Comparar dos versiones', scope: 'read', hints: READ,
    description: 'Qué parámetros, líneas de código e indicadores cambian de una versión a otra. fromLine y toLine: dónde empieza cada bloque en cada versión.',
    input: z.strictObject({ fromVersionId: id('La versión de partida.'), toVersionId: id('La versión a la que se llega.'), cursor }),
    run: diffVersions,
  },
  get_experiment: {
    title: 'Ver una prueba', scope: 'read', hints: READ,
    description: 'Estado y métricas de un experimento. Mientras esté pending o running, espera 15 segundos o más antes de volver a preguntar.',
    input: z.strictObject({ experimentId: id('Id del experimento.'), cursor }),
    run: getExperiment,
  },
  compare_runs: {
    title: 'Comparar pruebas', scope: 'read', hints: READ,
    description: 'Compara de 2 a 5 ejecuciones (runId, dentro de un experimento). differences dice qué no es igual en todas.',
    input: z.strictObject({ runIds: z.array(id('runId')).min(2).max(5) }),
    run: compareRuns,
  },
  get_bot_status: {
    title: 'Ver el estado de los bots', scope: 'read', hints: READ,
    description: 'Estado de los bots de la persona, o de uno con botId. Solo se consulta: no incluye cuenta, saldo ni tamaño.',
    input: z.strictObject({ botId: id('Id del bot.').optional(), cursor }),
    run: getBotStatus,
  },
  get_shadows: {
    title: 'Ver las sombras', scope: 'read', hints: READ,
    description: 'Las sombras de la persona (las suyas y las de sus aplicaciones), o una con shadowId: estado, periodos sin velas (gaps) y la evidencia que cuenta para pasar a real (días activos, operaciones cerradas, funding completo). Dinero simulado: sin cuenta ni órdenes.',
    input: z.strictObject({ shadowId: id('Id de la sombra.').optional(), cursor }),
    run: getShadows,
  },
  create_strategy: {
    title: 'Crear una estrategia', scope: 'research', hints: WRITE, audited: true,
    description: 'Crea una estrategia nueva con su borrador, después de ejecutar el código una vez. No la pone en ningún bot.',
    input: z.strictObject({
      name: z.string().trim().min(1).max(200),
      code,
      description: z.string().trim().max(2_000).optional(),
      assetUniverse: z.array(z.string().trim().min(1).max(40)).min(1).max(50).optional().describe('Activos para los que sirve, por ejemplo ["BTC"].'),
      timeframe: z.string().max(10).optional().describe('Por ejemplo 15m, 1h o 4h. Por defecto, 15m.'),
      params: paramsField.optional().describe('Lo que el código lee en ctx.params.'),
    }),
    run: createStrategy,
  },
  save_version: {
    title: 'Guardar una versión', scope: 'research', hints: { ...WRITE, idempotentHint: true }, audited: true,
    description: 'Guarda una versión fija de una estrategia. No cambia el borrador de la persona. El código o los parámetros que no indiques se toman de parentVersionId o, sin él, del borrador. Si ya hay una versión igual, devuelve esa.',
    input: z.strictObject({
      strategyId: id('Id de la estrategia.'),
      code: code.optional(),
      params: paramsField.optional().describe('Todos los parámetros de la versión: sustituyen a los de partida.'),
      parentVersionId: id('La versión de la que parte.').optional(),
      changeNote: z.string().max(500).optional().describe('Qué cambia y por qué.'),
    }),
    run: saveVersion,
  },
  validate_strategy: {
    title: 'Comprobar código', scope: 'research', hints: READ,
    description: 'Ejecuta el código una vez con las últimas velas, sin guardar nada. Devuelve la señal o el error del script. Con strategyId, lo que no indiques sale de su borrador.',
    input: z.strictObject({
      strategyId: id('Id de la estrategia.').optional(), code: code.optional(), params: paramsField.optional(),
      asset: z.string().max(40).optional(), timeframe: z.string().max(10).optional(),
    }),
    run: validateStrategy,
  },
  get_sweep_params: {
    title: 'Ver qué se puede barrer', scope: 'read', hints: READ,
    description: 'Qué parámetros de una versión admite run_sweep, con sus límites si los declara, cuántas combinaciones caben en un barrido y qué parte final del periodo queda reservada.',
    input: z.strictObject({ versionId: id('La versión.') }),
    run: getSweepParams,
  },
  run_experiment: {
    title: 'Probar una versión', scope: 'research', hints: { ...WRITE, idempotentHint: true }, audited: true,
    description: 'Pone en cola una prueba de una versión con velas históricas (de Hyperliquid, o de la fuente de config.datasource). Con config.assets (2 a 12) es una cartera: la misma estrategia en varios activos con una sola cuenta cross; cuenta como una prueba. Devuelve enlaces para que la persona la vea en el Laboratorio y en la gráfica.',
    input: z.strictObject({
      versionId: id('La versión que se prueba.'),
      idempotencyKey,
      hypothesis: z.string().max(2_000).optional().describe('Qué esperas que pase y por qué.'),
      config: experimentConfig,
      params: paramsField.optional().describe('Solo los que cambian respecto a los de la versión.'),
      repeat: z.boolean().optional().describe('true calcula de nuevo aunque ya haya un resultado idéntico.'),
    }),
    run: runExperiment,
  },
  run_sweep: {
    title: 'Barrer parámetros', scope: 'research', hints: { ...WRITE, idempotentHint: true }, audited: true,
    description: 'Pone en cola un barrido (kind sweep: una prueba por combinación) o un walk-forward (kind walk_forward: en cada ventana elige la combinación con más beneficio neto en el entrenamiento y solo prueba esa en el tramo siguiente). Ninguno usa el último 30 % del periodo. Mira antes get_sweep_params. Cuenta como una prueba nueva del cupo de la persona y espera detrás de las suyas. get_experiment da el resultado; de un walk-forward, solo las pruebas de cada ventana.',
    input: z.strictObject({
      versionId: id('La versión que se barre.'),
      idempotencyKey,
      kind: z.enum(['sweep', 'walk_forward']),
      ranges: z.record(z.string().max(40), z.unknown())
        .describe('Por parámetro, { "values": [...] } o { "from": 10, "to": 30, "step": 5 }. Solo los que cambian.'),
      windows: z.int().min(1).max(12).optional().describe('Walk-forward: cuántas ventanas seguidas, sin solaparse.'),
      trainPct: z.int().min(50).max(90).optional().describe('Walk-forward: qué parte de cada ventana es de entrenamiento. Por defecto, 70.'),
      hypothesis: z.string().max(2_000).optional().describe('Qué esperas que pase y por qué.'),
      config: experimentConfig,
      params: paramsField.optional().describe('Los que cambian respecto a los de la versión, iguales en todas las combinaciones.'),
      repeat: z.boolean().optional().describe('true calcula de nuevo aunque ya haya un resultado idéntico.'),
    }),
    run: runSweep,
  },
  cancel_experiment: {
    title: 'Cancelar una prueba', scope: 'research', hints: { ...WRITE, destructiveHint: true, idempotentHint: true }, audited: true,
    description: 'Cancela un experimento sin terminar, también si lo lanzó la persona. Uno ya terminado no cambia.',
    input: z.strictObject({ experimentId: id('Id del experimento.') }),
    run: cancelExperiment,
  },
  record_decision: {
    title: 'Anotar una decisión', scope: 'research', hints: WRITE, audited: true,
    description: 'Deja escrito si una versión sigue o se descarta, por qué y con qué pruebas. No se puede borrar y no activa nada.',
    input: z.strictObject({
      versionId: id('La versión sobre la que se decide.'),
      decision: z.enum(['continuar', 'descartar']),
      reason: z.string().max(2_000),
      experimentIds: z.array(id('Experimento que la apoya.')).max(50).optional(),
    }),
    run: recordDecision,
  },
  start_shadow: {
    title: 'Iniciar una sombra', scope: 'research', hints: { ...WRITE, idempotentHint: true }, audited: true,
    description: 'Pone una versión a operar en sombra: con las velas en vivo de Hyperliquid y dinero simulado, sin cuenta ni órdenes. Sirve de evidencia para pasar a real. La persona tiene 5 sombras activas como máximo, contando las suyas. Repetir la misma petición con la misma idempotencyKey devuelve la misma sombra.',
    input: z.strictObject({
      versionId: id('La versión que opera en sombra.'),
      idempotencyKey: idempotencyKey.describe('Una distinta por sombra. Repetir la misma petición con la misma clave devuelve la sombra ya creada.'),
      config: z.strictObject({
        asset: z.string().max(40).describe('Como en Hyperliquid, por ejemplo BTC.'),
        timeframe: z.string().max(10).describe('Por ejemplo 15m, 1h o 4h.'),
        sizingMode: z.enum(['usd', 'pct_equity']).optional(),
        sizeUsd: z.number().optional().describe('Con sizingMode usd (por defecto).'),
        pctEquity: z.number().optional().describe('Con sizingMode pct_equity: qué % del capital simulado.'),
        leverage: z.int().optional(),
        marginMode: z.enum(['cross', 'isolated']).optional(),
        stopLossPct: z.number().optional(),
        takeProfitPct: z.number().optional(),
        feeBps: z.number().optional().describe('Comisión por operación, en puntos básicos. Por defecto, la del Laboratorio.'),
        slippageBps: z.number().optional().describe('Deslizamiento por operación, en puntos básicos. Por defecto, el del Laboratorio.'),
      }),
      equityUsd: z.number().describe('Capital simulado, en USD.'),
    }),
    run: startShadow,
  },
  stop_shadow: {
    title: 'Detener una sombra', scope: 'research', hints: { ...WRITE, destructiveHint: true, idempotentHint: true }, audited: true,
    description: 'Detiene una sombra que inició esta aplicación; las de la persona o de otra aplicación solo las detiene la persona, desde la web (SHADOW_NOT_STARTED_BY_APP). Lo que hizo se conserva como evidencia. Una ya detenida no cambia. Solo sombras: un bot real no se toca desde aquí.',
    input: z.strictObject({ shadowId: id('Id de la sombra.') }),
    run: stopShadow,
  },
  propose_live: {
    title: 'Proponer pasar a real', scope: 'propose', hints: { ...WRITE, idempotentHint: true }, audited: true,
    description: 'Pide a la persona que una sombra pase a operar con dinero real. Solo deja una solicitud pendiente, que caduca a los 7 días: la persona la revisa, elige la cuenta y los valores, y la aprueba o la rechaza en la web, con su sesión. Desde aquí no se aprueba ni se crea o activa ningún bot. Si la sombra ya tiene una pendiente, devuelve esa. gates: qué requisitos cumple ahora; se vuelven a comprobar al aprobar.',
    input: z.strictObject({
      shadowId: id('La sombra que pasaría a real.'),
      sizeUsd: z.number().optional().describe('Tamaño que propones, en USD. Lo decide la persona.'),
      leverage: z.int().optional().describe('Apalancamiento que propones. Lo decide la persona.'),
      maxDailyLossUsd: z.number().optional().describe('Pérdida diaria máxima que propones, en USD. Lo decide la persona.'),
      note: z.string().max(2_000).optional().describe('Por qué crees que está lista, con qué pruebas.'),
    }),
    run: proposeLive,
  },
};

const findTool = (name) => (Object.hasOwn(TOOLS, name) ? TOOLS[name] : null);

/** Como lo pide tools/list. Salen todas, con el permiso que exige cada una: así se puede pedir. */
const CATALOG = Object.entries(TOOLS).map(([name, { title, description, scope, hints, input }]) => {
  const { $schema: _schema, ...inputSchema } = z.toJSONSchema(input, { io: 'input' });
  const securitySchemes = [{ type: 'oauth2', scopes: [scope] }];
  return { name, title, description, inputSchema, annotations: { title, ...hints }, securitySchemes, _meta: { securitySchemes } };
});

// ── Llamada ──────────────────────────────────────────────────────────────────

const reply = (data, extra) => ({ content: [{ type: 'text', text: JSON.stringify(data) }], ...extra });

/** Lo que se le cuenta de un error. De un fallo nuestro, nada. */
function describeError(error) {
  if (error instanceof AppError && error.status < 500) return { code: error.code, message: clip(error.message, 1_000) };
  if (error.code === 'RUNNER_UNAVAILABLE') return { code: error.code, message: publicMessage(error) };
  if (error.code === 'EXTERNAL_SERVICE_ERROR') return { code: error.code, message: 'Un servicio externo no responde. Vuelve a intentarlo más tarde.' };
  return { code: 'INTERNAL_ERROR', message: publicMessage(error) };
}

const AUDITED_IDS = ['strategyId', 'versionId', 'parentVersionId', 'experimentId', 'decisionId', 'shadowId', 'requestId'];

/** Los ids de lo tocado, y nada más: ni código ni textos. */
function auditDetails(...sources) {
  const details = {};
  for (const key of AUDITED_IDS) {
    const value = sources.map((source) => source?.[key]).findLast(Number.isInteger);
    if (value !== undefined) details[key] = value;
  }
  return details;
}

async function runAudited(tool, name, context, args) {
  const auditId = await agentActivity.startAudit({ userId: context.userId, grantId: context.grantId, tool: name, details: auditDetails(args) });
  const finish = (outcome) => agentActivity.finishAudit(auditId, outcome)
    .catch((error) => logger.error('mcp_audit_unfinished', { auditId, error: error.message }));
  try {
    const data = await tool.run(context, args);
    await finish({ details: auditDetails(args, data) });
    return data;
  } catch (error) {
    await finish({ errorCode: describeError(error).code, details: auditDetails(args) });
    throw error;
  }
}

/** `agent`: req.agent. `signal` se aborta si el cliente se va. Quien llama ya comprobó el permiso. */
async function callTool(name, args, { agent, signal }) {
  const tool = findTool(name);
  const { userId, grantId, scopes } = agent;
  if (!scopes.includes(tool.scope)) throw new Error(`${name} se llamó sin permiso`);
  const startedAt = Date.now();
  let errorCode = null;
  try {
    const context = { userId, grantId, signal };
    assertStorable(args);
    const input = parse(tool.input, args);
    const data = await runAsAgent({ userId, grantId }, () => (tool.audited ? runAudited(tool, name, context, input) : tool.run(context, input)));
    const result = reply(data);
    if (Buffer.byteLength(result.content[0].text) > MAX_RESULT_BYTES) throw new Error(`${name} devolvió más de ${MAX_RESULT_BYTES} bytes`);
    return result;
  } catch (error) {
    const described = describeError(error);
    errorCode = described.code;
    if (errorCode === 'INTERNAL_ERROR') logger.error('mcp_tool_error', { tool: name, error: error.message });
    return reply({ error: described }, { isError: true });
  } finally {
    logger.info('mcp_tool_call', { tool: name, userId, grantId, errorCode, durationMs: Date.now() - startedAt });
  }
}

module.exports = { CATALOG, callTool, findTool, reply };

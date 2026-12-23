/**
 * Entrada de la API del laboratorio. Todo es estricto y acotado: un campo mal
 * escrito o fuera de rango se rechaza, en vez de probar otra cosa en silencio.
 * Los servicios vuelven a comprobar lo suyo: también los usarán los agentes.
 */
const { z } = require('zod');
const config = require('../config');
const { CANDLE_LIMITS } = require('../services/lab/candle-sets.service');
const { PROVIDERS, TIMEFRAME_TO_MS } = require('../services/market-data.service');
const { ValidationError } = require('../errors/app-error');
const { cleanDisplayText } = require('../utils/display-text');
const { MAX_TRADES_LIMIT, PORTFOLIO_ASSETS, portfolioProblems } = require('../services/lab/portfolio-plan');

const MAX_TEXT = 2_000;
const MAX_ID = 9_223_372_036_854_775_807n; // bigint de Postgres
const MAX_PARAMS = 200;
const MAX_PARAM_NAME = 100;
const MAX_PARAMS_BYTES = 64 * 1024;
const MAX_PARAMS_DEPTH = 32;
const MAX_PARAMS_VALUES = 5_000;
const MAX_ROW_ID = 2_147_483_647; // integer de Postgres
const MAX_OVERLAYS = 10;
const MAX_EVIDENCE = 50;
const MIN_REASON = 3;
const MAX_SHOWN_ERRORS = 20;
const MAX_MESSAGE = 1_000;
// Los que no se ven ni se pueden escribir, y medio emoji suelto.
const CONTROL = /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u;
const CONTROL_IN_TEXT = /(?![\n\r\t])[\p{Cc}\p{Cs}]/u;

// Lo que no cuenta como escrito: espacios, marcas sueltas y caracteres en blanco.
const INVISIBLE = /[\s\p{Cc}\p{Cf}\p{Co}\p{Z}\p{M}\p{Default_Ignorable_Code_Point}\u2800]/gu;

const spanish = z.locales.es().localeError;

/** Los avisos más comunes, en claro; del resto, los de Zod en español. */
function describe(issue) {
  if (issue.code === 'unrecognized_keys') {
    return `campos desconocidos: ${issue.keys.slice(0, 5).map((key) => JSON.stringify(key.slice(0, 50))).join(', ')}`;
  }
  if (issue.input === undefined && ['invalid_type', 'invalid_value', 'invalid_union'].includes(issue.code)) return 'es obligatorio';
  return spanish(issue);
}

/** Los datos ya validados, o ValidationError con `details.fields: [{ field, message }]`. */
function parse(schema, input) {
  const result = schema.safeParse(input, { error: describe });
  if (result.success) return result.data;
  const fields = result.error.issues.slice(0, MAX_SHOWN_ERRORS).map(({ path, message }) => ({ field: path.join('.'), message }));
  const text = fields.map(({ field, message }) => (field ? `${field}: ${message}` : message)).join('; ');
  throw new ValidationError(text.slice(0, MAX_MESSAGE), { fields });
}

// ── Piezas ───────────────────────────────────────────────────────────────────

/** Número o texto, como llegue. Uno bien formado que no existe es un 404, no un 400. */
const id = z.custom(
  (value) => ['number', 'string'].includes(typeof value) && /^[1-9]\d{0,18}$/.test(String(value)) && BigInt(value) <= MAX_ID,
  { error: ({ input }) => (input === undefined ? 'es obligatorio' : 'no es un identificador válido') },
);

/** Para buscar o seguir una lista: uno mayor que cualquiera que exista no encuentra nada. */
const position = id.transform((value) => Math.min(Number(value), MAX_ROW_ID));

/** Cuenta antes de mirar cada elemento: una lista enorme no cuesta nada. */
const listOf = (item, notList, check) => check(z.array(z.unknown(), notList)).pipe(z.array(item));

/** Lo enseña la web a la persona: sin caracteres de dirección ni invisibles (cleanDisplayText). */
const text = () => z.string()
  .refine((value) => !CONTROL_IN_TEXT.test(value), 'contiene caracteres no válidos')
  .transform((value) => cleanDisplayText(value, { lines: true }).trim())
  .pipe(z.string().max(MAX_TEXT, `debe tener ${MAX_TEXT} caracteres como máximo`));

/** El primer problema de unos parámetros, o null. Recorre todos los niveles, hasta un máximo de valores. */
function findParamsProblem(params) {
  const isObject = params !== null && typeof params === 'object' && !Array.isArray(params);
  if (!isObject) return 'debe ser un objeto';
  if (Object.keys(params).length > MAX_PARAMS) return `admite ${MAX_PARAMS} parámetros como máximo`;
  const pending = [[params, 1]];
  let visited = 0;
  while (pending.length) {
    const [value, depth] = pending.pop();
    if (typeof value === 'number' && !Number.isFinite(value)) return 'contiene un número demasiado grande';
    if (value === null || typeof value !== 'object') continue;
    if (depth > MAX_PARAMS_DEPTH) return `tiene más de ${MAX_PARAMS_DEPTH} niveles anidados`;
    visited += Array.isArray(value) ? value.length : Object.keys(value).length;
    if (visited > MAX_PARAMS_VALUES) return `contiene más de ${MAX_PARAMS_VALUES} valores`;
    for (const [name, item] of Object.entries(value)) {
      if (!Array.isArray(value)) {
        if (!name || name.length > MAX_PARAM_NAME) return `los nombres deben tener entre 1 y ${MAX_PARAM_NAME} caracteres`;
        if (CONTROL.test(name)) return 'hay un nombre con caracteres de control';
      }
      pending.push([item, depth + 1]);
    }
  }
  return Buffer.byteLength(JSON.stringify(params)) > MAX_PARAMS_BYTES ? `ocupa más de ${MAX_PARAMS_BYTES / 1024} KB` : null;
}

const params = z.any().superRefine((value, ctx) => {
  if (value == null) return;
  const message = findParamsProblem(value);
  if (message) ctx.addIssue({ code: 'custom', message });
}).optional();

const instant = z.number('debe ser un instante en milisegundos').int('debe ser un instante en milisegundos').nonnegative('debe ser un instante en milisegundos');
const between = (min, max) => {
  const message = `debe ser un número entre ${min} y ${max}`;
  return z.number({ error: message }).min(min, message).max(max, message).nullish();
};
const upTo = (max) => {
  const message = `debe ser un número mayor que 0 y de ${max} como máximo`;
  return z.number({ error: message }).positive(message).max(max, message).nullish();
};
const oneOf = (values) => z.enum(values, { error: ({ input }) => (input === undefined ? 'es obligatorio' : `debe ser uno de: ${values.join(', ')}`) });

/** Acaba en la dirección de las fuentes de velas: nada que parezca una ruta. */
const isPath = (asset) => /\.\.|(^|\/)\.?(\/|$)/.test(asset);

/** Lo que depende de varios campos del periodo. */
function checkPeriod({ from, to, timeframe }, maxCandles, ctx, hint = '') {
  const fail = (field, message) => ctx.addIssue({ code: 'custom', path: ['config', field], message });
  const candles = Math.floor((to - from) / TIMEFRAME_TO_MS[timeframe]);
  if (from >= to) fail('to', 'debe ser posterior a from');
  else if (from >= Date.now()) fail('from', 'el periodo pedido aún no ha empezado');
  else if (candles > maxCandles) fail('from', `se admiten ${maxCandles} velas como máximo y el periodo pedido tiene ${candles}${hint}`);
}

const assetName = (pattern) => z.string().trim().regex(pattern, 'no es un activo válido').refine((value) => !isPath(value), 'no es un activo válido');
const tradesLimit = () => {
  const message = `debe ser un entero entre 1 y ${MAX_TRADES_LIMIT}`;
  return z.number({ error: message }).int(message).min(1, message).max(MAX_TRADES_LIMIT, message).nullish();
};

/** `portfolio`: admite además los campos de una cartera, y `asset` deja de ser obligatorio (lo mira quien la usa). */
const runConfig = ({ asset, datasource, portfolio = false }) => z.strictObject({
  asset: portfolio ? assetName(asset).optional() : assetName(asset),
  ...(portfolio && {
    assets: listOf(assetName(asset), 'debe ser una lista de activos', (list) => list.max(PORTFOLIO_ASSETS.max, `admite ${PORTFOLIO_ASSETS.max} activos como máximo`)).optional(),
    accountUsd: upTo(1e9),
    maxOpenTrades: tradesLimit(),
    maxRiskTrades: tradesLimit(),
  }),
  timeframe: oneOf(Object.keys(TIMEFRAME_TO_MS)),
  datasource,
  from: instant,
  to: instant,
  sizingMode: oneOf(['usd', 'pct_equity']).nullish(),
  sizeUsd: upTo(1e9),
  pctEquity: upTo(100),
  leverage: between(1, 100),
  marginMode: oneOf(['cross', 'isolated']).nullish(),
  stopLossPct: upTo(100),
  takeProfitPct: upTo(10_000),
  feeBps: between(0, 1_000),
  slippageBps: between(0, 1_000),
});

// ── Peticiones ───────────────────────────────────────────────────────────────

const createExperimentSchema = z.strictObject({
  versionId: id.nullish(),
  strategyId: id.nullish(),
  hypothesis: text().nullish(),
  kind: z.enum(['single', 'sweep', 'walk_forward', 'portfolio'], 'debe ser single, sweep, walk_forward o portfolio').optional(),
  // Se comprueban contra los parámetros de la estrategia al crear (sweeps.js).
  ranges: z.record(z.string().max(40), z.unknown(), 'debe ser un objeto').optional(),
  windows: z.number().int().min(1).max(12).optional(),
  trainPct: z.number().int().min(50).max(90).optional(),
  // Cualquier fuente de velas. Yahoo usa ^ y = en sus símbolos.
  config: runConfig({
    asset: /^[A-Za-z0-9:@_./^=-]{1,40}$/,
    datasource: oneOf(Object.keys(PROVIDERS)).optional(),
    portfolio: true,
  }),
  params,
  repeat: z.boolean('debe ser true o false').optional(),
}).superRefine((input, ctx) => {
  if ((input.versionId == null) === (input.strategyId == null)) {
    ctx.addIssue({ code: 'custom', path: ['versionId'], message: 'indica versionId o strategyId, y solo uno de los dos' });
  }
  const isMulti = input.kind === 'sweep' || input.kind === 'walk_forward';
  if (isMulti && (input.ranges == null || !Object.keys(input.ranges).length)) {
    ctx.addIssue({ code: 'custom', path: ['ranges'], message: 'indica al menos un parámetro que variar' });
  }
  if (input.kind === 'walk_forward' && input.windows == null) {
    ctx.addIssue({ code: 'custom', path: ['windows'], message: 'indica cuántas ventanas, de 1 a 12' });
  }
  const fail = (field, message) => ctx.addIssue({ code: 'custom', path: ['config', field], message });
  if (input.kind === 'portfolio') {
    if (input.ranges != null || input.windows != null || input.trainPct != null) {
      ctx.addIssue({ code: 'custom', path: ['kind'], message: 'una cartera no admite ranges, windows ni trainPct' });
    }
    const { from, to, timeframe } = input.config;
    const candles = Math.max(0, Math.floor((to - from) / TIMEFRAME_TO_MS[timeframe]));
    checkPeriod(input.config, Infinity, ctx);
    for (const { field, message } of portfolioProblems(input.config, { candles, maxCandles: config.lab.maxCandles })) fail(field, message);
    return;
  }
  if (input.config.asset == null) fail('asset', 'es obligatorio');
  for (const field of ['assets', 'accountUsd', 'maxOpenTrades', 'maxRiskTrades']) {
    if (input.config[field] != null) fail(field, 'solo vale en una cartera (kind portfolio)');
  }
  checkPeriod(input.config, config.lab.maxCandles, ctx);
});

const listExperimentsSchema = z.strictObject({
  strategyId: position.optional(),
  status: oneOf(['pending', 'running', 'completed', 'failed', 'cancelled']).optional(),
  cursor: position.optional(),
});

const pageSchema = z.strictObject({ cursor: position.optional() });

const compareRunsSchema = z.strictObject({
  runIds: listOf(id, 'debe ser una lista de 2 a 5 pruebas', (list) => list.min(2, 'elige 2 pruebas como mínimo').max(5, 'elige 5 pruebas como máximo')),
});

const decisionSchema = z.strictObject({
  versionId: id,
  decision: oneOf(['continuar', 'descartar']),
  reason: text().refine((value) => [...value.replace(INVISIBLE, '')].length >= MIN_REASON, `debe tener ${MIN_REASON} caracteres visibles como mínimo`),
  experimentIds: listOf(id, 'debe ser una lista de experimentos', (list) => list.max(MAX_EVIDENCE, `admite ${MAX_EVIDENCE} experimentos como máximo`)).default([]),
});

/** Solo una versión guardada: simular un borrador obligaría a guardarlo. Yahoo usa ^ y =. */
const simulateSchema = z.strictObject({
  versionId: id,
  config: runConfig({ asset: /^[A-Za-z0-9:@_./^=-]{1,40}$/, datasource: oneOf(Object.keys(PROVIDERS)) })
    // Los de Binance van siempre en mayúsculas; en Hyperliquid no (kPEPE).
    .transform((value) => (value.datasource === 'binance' ? { ...value, asset: value.asset.toUpperCase() } : value)),
  params,
  overlays: listOf(z.strictObject({
    id: z.string().regex(/^[\w:.-]{1,60}$/, 'debe tener de 1 a 60 letras, números o : . _ -'),
    kind: oneOf(['builtin', 'custom']),
    slug: z.string().regex(/^[A-Za-z0-9_-]{1,120}$/, 'no es un indicador válido'),
    params,
    pane: oneOf(['price', 'separate']).optional(),
  }), 'debe ser una lista', (list) => list.max(MAX_OVERLAYS, `admite ${MAX_OVERLAYS} líneas como máximo`)).default([]),
}).superRefine((input, ctx) => checkPeriod(input.config, CANDLE_LIMITS.interactive, ctx, '. Acorta el periodo o ejecútalo como experimento'));

/**
 * Una sombra (lab/shadow-runtime.js): la configuración de un bot, sin cuenta, y el
 * capital simulado. Sin 1M: un mes no dura siempre lo mismo y no se sabría qué vela
 * falta. Quién la inicia no va aquí: lo dice la sesión o la aplicación (MCP), no el cuerpo.
 */
const startShadowSchema = z.strictObject({
  versionId: id,
  config: z.strictObject({
    asset: z.string().trim().regex(/^[A-Za-z0-9:@_./-]{1,40}$/, 'no es un activo válido').refine((value) => !isPath(value), 'no es un activo válido'),
    timeframe: oneOf(Object.keys(TIMEFRAME_TO_MS).filter((timeframe) => timeframe !== '1M')),
    sizingMode: oneOf(['usd', 'pct_equity']).nullish(),
    sizeUsd: upTo(1e9),
    pctEquity: upTo(100),
    // Entero: así lo guarda bot_instances.
    leverage: z.number({ error: 'debe ser un entero entre 1 y 100' }).int('debe ser un entero entre 1 y 100').min(1, 'debe ser un entero entre 1 y 100').max(100, 'debe ser un entero entre 1 y 100').nullish(),
    marginMode: oneOf(['cross', 'isolated']).nullish(),
    stopLossPct: upTo(100),
    takeProfitPct: upTo(10_000),
    feeBps: between(0, 1_000),
    slippageBps: between(0, 1_000),
  }),
  equityUsd: z.number({ error: 'debe ser un número mayor que 0 y de 1000000000 como máximo' }).positive().max(1e9),
}).superRefine(({ config: shadow }, ctx) => {
  const fail = (field, message) => ctx.addIssue({ code: 'custom', path: ['config', field], message });
  if ((shadow.sizingMode ?? 'usd') === 'usd' && shadow.sizeUsd == null) fail('sizeUsd', 'es obligatorio con sizingMode usd');
  if (shadow.sizingMode === 'pct_equity' && shadow.pctEquity == null) fail('pctEquity', 'es obligatorio con sizingMode pct_equity');
});

const positiveUsd = (max) => {
  const message = `debe ser un número mayor que 0 y de ${max} como máximo`;
  return z.number({ error: message }).positive(message).max(max, message);
};
const leverageField = z.number({ error: 'debe ser un entero entre 1 y 100' }).int('debe ser un entero entre 1 y 100').min(1, 'debe ser un entero entre 1 y 100').max(100, 'debe ser un entero entre 1 y 100');

/**
 * Pedir que una sombra pase a real (lab/live-requests.service.js). `config`: lo que
 * propone quien la pide; quien aprueba decide los valores. Quién la pide no va aquí.
 */
const proposeLiveSchema = z.strictObject({
  shadowId: id,
  config: z.strictObject({
    accountId: id.nullish(),
    sizeUsd: upTo(1e9),
    leverage: leverageField.nullish(),
    maxDailyLossUsd: upTo(1e9),
  }).default({}),
  note: text().nullish(),
});

/** Un porcentaje mayor que 0 y hasta `max`, o null («sin»): la clave es obligatoria. */
const pctOrNone = (max) => {
  const message = `debe ser un número mayor que 0 y de ${max} como máximo, o null`;
  return z.number({ error: message }).positive(message).max(max, message).nullable();
};

/**
 * Aprobarla: la cuenta, el tamaño, el apalancamiento, la pérdida diaria máxima, el
 * margen, el stop loss y el take profit que acepta la persona, que lo confirma con
 * `confirm: true` (literal). El stop loss y el take profit se mandan siempre (null:
 * sin); sin stop loss hace falta además `acceptNoStopLoss: true`. `waiverReason`: si
 * no cumple los requisitos. El bot nace con la ejecución nueva, como la sombra.
 */
const approveLiveSchema = z.strictObject({
  accountId: id,
  sizeUsd: positiveUsd(1e9),
  leverage: leverageField,
  maxDailyLossUsd: positiveUsd(1e9),
  marginMode: oneOf(['cross', 'isolated']),
  stopLossPct: pctOrNone(100),
  takeProfitPct: pctOrNone(10_000),
  acceptNoStopLoss: z.literal(true, { error: 'debe ser true' }).optional(),
  waiverReason: text().nullish(),
  confirm: z.literal(true, { error: 'debe ser true: confirma la cuenta, el activo, el tamaño, el apalancamiento, la pérdida máxima, el margen y el SL/TP' }),
}).superRefine((input, ctx) => {
  if (input.maxDailyLossUsd > input.sizeUsd) {
    ctx.addIssue({ code: 'custom', path: ['maxDailyLossUsd'], message: 'no puede ser mayor que el tamaño' });
  }
  if (input.stopLossPct === null && input.acceptNoStopLoss !== true) {
    ctx.addIssue({ code: 'custom', path: ['acceptNoStopLoss'], message: 'debe ser true: confirma que el bot operará sin stop loss' });
  }
});

/**
 * Pedir más: los máximos nuevos de un bot real con máximos aprobados. Los aprueba la
 * persona después, con approveRaiseSchema, tal cual se pidieron.
 */
const raiseRequestSchema = z.strictObject({
  sizeUsd: positiveUsd(1e9),
  leverage: leverageField,
  maxDailyLossUsd: positiveUsd(1e9),
  note: text().nullish(),
}).superRefine((input, ctx) => {
  if (input.maxDailyLossUsd > input.sizeUsd) {
    ctx.addIssue({ code: 'custom', path: ['maxDailyLossUsd'], message: 'no puede ser mayor que el tamaño' });
  }
});

const approveRaiseSchema = z.strictObject({
  confirm: z.literal(true, { error: 'debe ser true: confirma los máximos nuevos del bot' }),
});

const rejectLiveSchema = z.strictObject({
  reason: text().refine((value) => [...value.replace(INVISIBLE, '')].length >= MIN_REASON, `debe tener ${MIN_REASON} caracteres visibles como mínimo`),
});

module.exports = {
  approveLiveSchema,
  approveRaiseSchema,
  raiseRequestSchema,
  compareRunsSchema,
  createExperimentSchema,
  decisionSchema,
  listExperimentsSchema,
  pageSchema,
  parse,
  proposeLiveSchema,
  rejectLiveSchema,
  simulateSchema,
  startShadowSchema,
};

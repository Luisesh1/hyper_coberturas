/**
 * Entrada de la API del laboratorio. Todo es estricto y acotado: un campo mal
 * escrito o fuera de rango se rechaza, en vez de probar otra cosa en silencio.
 * Los servicios vuelven a comprobar lo suyo: también los usarán los agentes.
 */
const { z } = require('zod');
const { PROVIDERS, TIMEFRAME_TO_MS } = require('../services/market-data.service');
const { ValidationError } = require('../errors/app-error');

const MAX_TEXT = 2_000;
const MAX_ID = 9_223_372_036_854_775_807n; // bigint de Postgres
const MAX_PARAMS = 200;
const MAX_PARAM_NAME = 100;
const MAX_PARAMS_BYTES = 64 * 1024;
const MAX_PARAMS_DEPTH = 32;
const MAX_OVERLAYS = 10;
const MAX_EVIDENCE = 50;
const MAX_SHOWN_ERRORS = 20;
const MAX_MESSAGE = 1_000;
// Los que no se ven ni se pueden escribir, y medio emoji suelto.
const CONTROL = /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u;
const CONTROL_IN_TEXT = /(?![\n\r\t])[\p{Cc}\p{Cs}]/u;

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

const text = (min) => z.string()
  .refine((value) => !CONTROL_IN_TEXT.test(value), 'contiene caracteres no válidos')
  .trim()
  .min(min, `debe tener ${min} caracteres como mínimo`)
  .max(MAX_TEXT, `debe tener ${MAX_TEXT} caracteres como máximo`);

/** El primer problema de unos parámetros, o null. Recorre todos los niveles. */
function findParamsProblem(params) {
  const isObject = params !== null && typeof params === 'object' && !Array.isArray(params);
  if (!isObject) return 'debe ser un objeto';
  if (Object.keys(params).length > MAX_PARAMS) return `admite ${MAX_PARAMS} parámetros como máximo`;
  const pending = [[params, 1]];
  while (pending.length) {
    const [value, depth] = pending.pop();
    if (typeof value === 'number' && !Number.isFinite(value)) return 'contiene un número demasiado grande';
    if (value === null || typeof value !== 'object') continue;
    if (depth > MAX_PARAMS_DEPTH) return `tiene más de ${MAX_PARAMS_DEPTH} niveles anidados`;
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

const runConfig = ({ asset, datasource }) => z.strictObject({
  asset: z.string().trim().regex(asset, 'no es un activo válido'),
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
  hypothesis: text(0).nullish(),
  kind: z.literal('single', 'solo admite single por ahora').optional(),
  config: runConfig({
    asset: /^[A-Za-z0-9:@_./-]{1,40}$/,
    datasource: z.literal('hyperliquid', 'los experimentos solo usan velas de hyperliquid').optional(),
  }),
  params,
  repeat: z.boolean('debe ser true o false').optional(),
});

const listExperimentsSchema = z.strictObject({
  strategyId: id.optional(),
  status: oneOf(['pending', 'running', 'completed', 'failed', 'cancelled']).optional(),
  cursor: id.optional(),
});

const pageSchema = z.strictObject({ cursor: id.optional() });

const compareRunsSchema = z.strictObject({
  runIds: z.array(id, 'debe ser una lista de 2 a 5 pruebas').min(2, 'elige 2 pruebas como mínimo').max(5, 'elige 5 pruebas como máximo'),
});

const decisionSchema = z.strictObject({
  versionId: id,
  decision: oneOf(['continuar', 'descartar']),
  reason: text(3),
  experimentIds: z.array(id, 'debe ser una lista de experimentos').max(MAX_EVIDENCE, `admite ${MAX_EVIDENCE} experimentos como máximo`).default([]),
});

/** Solo una versión guardada: simular un borrador obligaría a guardarlo. Yahoo usa ^ y =. */
const simulateSchema = z.strictObject({
  versionId: id,
  config: runConfig({ asset: /^[A-Za-z0-9:@_./^=-]{1,40}$/, datasource: oneOf(Object.keys(PROVIDERS)) }),
  params,
  overlays: z.array(z.strictObject({
    id: z.string().regex(/^[\w:.-]{1,60}$/, 'debe tener de 1 a 60 letras, números o : . _ -'),
    kind: oneOf(['builtin', 'custom']),
    slug: z.string().regex(/^[A-Za-z0-9_-]{1,120}$/, 'no es un indicador válido'),
    params,
    pane: oneOf(['price', 'separate']).optional(),
  }), 'debe ser una lista').max(MAX_OVERLAYS, `admite ${MAX_OVERLAYS} líneas como máximo`).default([]),
});

module.exports = {
  compareRunsSchema,
  createExperimentSchema,
  decisionSchema,
  listExperimentsSchema,
  pageSchema,
  parse,
  simulateSchema,
};

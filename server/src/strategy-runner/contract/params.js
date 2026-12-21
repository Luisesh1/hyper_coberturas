/**
 * Lo que declara una estrategia `v2`: `data`, `params` y `plots`. Lo valida el
 * motor sobre el JSON que manda el proceso de la estrategia. Lanza con un mensaje
 * en español para quien la escribe.
 */
const MAX_EXTRA_SERIES = 4;
const DEFAULT_WARMUP = 300;
// Un bot en real recibe como máximo 1000 velas (market-data resolvePeriod): con más,
// la prueba vería una ventana que el bot no tiene.
const MAX_WARMUP = 1_000;
const MAX_PARAMS = 50;
const MAX_OPTIONS = 50;
const MAX_PLOTS = 10;
const MAX_TEXT = 100;
const TIMEFRAMES = ['1m', '5m', '15m', '1h', '4h', '1d', '1w', '1M'];
const PANES = ['price', 'separate'];

const NAME = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;
const ASSET = /^[A-Za-z0-9][A-Za-z0-9:@._/-]{0,29}$/;
const COLOR = /^#[0-9a-fA-F]{6}$/;

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const isNumber = (value) => typeof value === 'number' && Number.isFinite(value);

function fail(message) {
  throw new Error(message);
}

function assertFields(value, allowed, where) {
  if (!isObject(value)) fail(`${where} debe ser un objeto`);
  const unknown = Object.keys(value).find((key) => !allowed.includes(key));
  if (unknown !== undefined) fail(`${where} tiene un campo que no existe: ${unknown.slice(0, 40)}`);
}

/** Entradas de un mapa con nombres válidos y un máximo. */
function readEntries(value, max, where) {
  if (value === undefined) return [];
  if (!isObject(value)) fail(`${where} debe ser un objeto`);
  const entries = Object.entries(value);
  if (entries.length > max) fail(`${where} admite ${max} como máximo y declara ${entries.length}`);
  for (const [name] of entries) {
    // Los nombres de Object.prototype se confundirían con campos heredados.
    if (!NAME.test(name) || name in Object.prototype) fail(`${where}: el nombre "${name.slice(0, 40)}" no es válido`);
  }
  return entries;
}

function readData(value = {}) {
  assertFields(value, ['extra', 'warmup'], 'data');
  const { extra = [], warmup = DEFAULT_WARMUP } = value;
  if (!Array.isArray(extra)) fail('data.extra debe ser una lista');
  if (extra.length > MAX_EXTRA_SERIES) fail(`data.extra admite ${MAX_EXTRA_SERIES} series como máximo y declara ${extra.length}`);
  if (!Number.isInteger(warmup) || warmup < 1 || warmup > MAX_WARMUP) fail(`data.warmup debe ser un entero de 1 a ${MAX_WARMUP}: en real solo se cargan ${MAX_WARMUP} velas`);
  const series = extra.map((item, index) => {
    const where = `data.extra[${index}]`;
    assertFields(item, ['asset', 'timeframe'], where);
    const { asset, timeframe } = item;
    if (asset !== undefined && (typeof asset !== 'string' || !ASSET.test(asset))) fail(`${where}.asset no es válido`);
    if (!TIMEFRAMES.includes(timeframe)) fail(`${where}.timeframe debe ser una de: ${TIMEFRAMES.join(', ')}`);
    return { ...(asset !== undefined && { asset }), timeframe };
  });
  const keys = series.map(({ asset, timeframe }) => `${asset ?? ''}|${timeframe}`);
  if (new Set(keys).size !== keys.length) fail('data.extra repite una serie');
  return { extra: series, warmup };
}

/** Motivo por el que `value` no vale para `definition`, o null. */
function checkParam(definition, value) {
  const { type, min, max, options } = definition;
  if (type === 'boolean') return typeof value === 'boolean' ? null : 'debe ser true o false';
  if (type === 'choice') return options.includes(value) ? null : `debe ser una de: ${options.join(', ')}`;
  if (!isNumber(value)) return 'debe ser un número';
  if (type === 'integer' && !Number.isInteger(value)) return 'debe ser un número entero';
  if (min !== undefined && value < min) return `debe ser ${min} como mínimo`;
  if (max !== undefined && value > max) return `debe ser ${max} como máximo`;
  return null;
}

function readParam(name, value) {
  const where = `params.${name}`;
  if (!isObject(value)) fail(`${where} debe ser un objeto`);
  const { type } = value;
  if (type === 'number' || type === 'integer') {
    assertFields(value, ['type', 'default', 'min', 'max', 'step'], where);
    for (const key of ['min', 'max', 'step']) {
      if (value[key] !== undefined && !isNumber(value[key])) fail(`${where}.${key} debe ser un número`);
    }
    if (value.min > value.max) fail(`${where}: min no puede ser mayor que max`);
    if (value.step <= 0) fail(`${where}.step debe ser mayor que 0`);
  } else if (type === 'boolean') {
    assertFields(value, ['type', 'default'], where);
  } else if (type === 'choice') {
    assertFields(value, ['type', 'default', 'options'], where);
    const { options } = value;
    const isOption = (option) => isNumber(option) || (typeof option === 'string' && option.length > 0 && option.length <= MAX_TEXT);
    if (!Array.isArray(options) || !options.length || options.length > MAX_OPTIONS || !options.every(isOption)
      || new Set(options).size !== options.length) {
      fail(`${where}.options debe tener de 1 a ${MAX_OPTIONS} textos o números distintos`);
    }
  } else {
    fail(`${where}.type debe ser number, integer, boolean o choice`);
  }
  const problem = checkParam(value, value.default);
  if (problem) fail(`${where}.default ${problem}`);
  return { ...value };
}

function readPlot(name, value) {
  const where = `plots.${name}`;
  assertFields(value, ['pane', 'color'], where);
  if (!PANES.includes(value.pane)) fail(`${where}.pane debe ser ${PANES.join(' o ')}`);
  if (value.color !== undefined && (typeof value.color !== 'string' || !COLOR.test(value.color))) fail(`${where}.color debe ser como #1a2b3c`);
  return { ...value };
}

/**
 * Definición completa de un módulo: { contract, data, params, plots }. `raw` es lo
 * que devuelve describeModule (runtime-v2.js). Un módulo `legacy` no declara nada.
 */
function readDefinition(raw) {
  const { hasOnBar, hasEvaluate } = raw ?? {};
  if (hasOnBar === true && hasEvaluate === true) fail('La estrategia debe exportar onBar(ctx) o evaluate(ctx), no las dos');
  if (hasEvaluate === true) return { contract: 'legacy', data: readData(), params: {}, plots: {} };
  if (hasOnBar !== true) fail('La estrategia debe exportar onBar(ctx) o async function evaluate(ctx)');
  const read = (entries, readOne) => Object.fromEntries(entries.map(([name, value]) => [name, readOne(name, value)]));
  return {
    contract: 'v2',
    data: readData(raw.data),
    params: read(readEntries(raw.params, MAX_PARAMS, 'params'), readParam),
    plots: read(readEntries(raw.plots, MAX_PLOTS, 'plots'), readPlot),
  };
}

const LEGACY_DEFINITION = Object.freeze(readDefinition({ hasEvaluate: true }));

/** Valores con los que corre: los dados, y el inicial de los que falten. */
function resolveParams(definitions, values) {
  const given = values ?? {};
  if (!isObject(given)) fail('Los parámetros deben ser un objeto');
  const unknown = Object.keys(given).find((name) => !Object.hasOwn(definitions, name));
  if (unknown !== undefined) fail(`La estrategia no tiene el parámetro ${unknown.slice(0, 40)}`);
  return Object.fromEntries(Object.entries(definitions).map(([name, definition]) => {
    const value = given[name] === undefined ? definition.default : given[name];
    const problem = checkParam(definition, value);
    if (problem) fail(`El parámetro ${name} ${problem}`);
    return [name, value];
  }));
}

module.exports = {
  DEFAULT_WARMUP, LEGACY_DEFINITION, MAX_EXTRA_SERIES, MAX_PLOTS, MAX_WARMUP, TIMEFRAMES, checkParam, readDefinition, resolveParams,
};

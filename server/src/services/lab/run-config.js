/**
 * Configuración con la que corre una prueba: la pedida, completada con los valores por
 * defecto y con los parámetros de la estrategia que también dicen tamaño y costes
 * (resolveExecution). Esos parámetros pasan los mismos límites que la configuración: si
 * no, `sizeUsd: "abc"` daría métricas falsas con apariencia de buenas.
 */
const { resolveExecution } = require('../backtest-execution');
const { ValidationError } = require('../../errors/app-error');

const LIMITS = {
  sizeUsd: { max: 1e9, isPositive: true },
  feeBps: { max: 1_000 },
  slippageBps: { max: 1_000 },
};

const describeLimit = ({ max, isPositive }) => (
  isPositive ? `debe ser un número mayor que 0 y de ${max} como máximo` : `debe ser un número entre 0 y ${max}`
);

function isWithin(value, { max, isPositive }) {
  const isNumeric = typeof value === 'number' || (typeof value === 'string' && value.trim() !== '');
  const number = isNumeric ? Number(value) : NaN;
  return number <= max && (isPositive ? number > 0 : number >= 0);
}

/** El parámetro que usaría resolveExecution para cada campo: [campo, nombre]. Los que no mira no cuentan. */
function usedParams(config, params) {
  const used = ['feeBps', 'slippageBps'].filter((name) => config[name] == null && params[name] != null).map((name) => [name, name]);
  if (params.useFullEquity === true || config.sizeUsd == null) {
    // Vacío o 0 es «sin definir», como en resolveExecution.
    const name = ['sizeUsd', 'size'].find((key) => params[key]);
    if (name) used.push(['sizeUsd', name]);
  }
  return used;
}

/**
 * `config`: RunConfig ya validada. `ownParams`: los que cambian respecto a los de la
 * versión. ValidationError, con `details.fields`, si uno de ellos no vale. En una
 * versión v2 los parámetros no dicen ni tamaño ni costes.
 */
function resolveRunConfig(config, { contract, params: versionParams }, ownParams = {}) {
  const params = contract === 'v2' ? {} : { ...versionParams, ...ownParams };
  const fields = usedParams(config, params)
    .filter(([field, name]) => !isWithin(params[name], LIMITS[field]))
    .map(([field, name]) => ({
      field: `params.${name}`,
      message: `${describeLimit(LIMITS[field])}${Object.hasOwn(ownParams, name) ? '' : '. Es el valor que trae la versión: cámbialo en los parámetros'}`,
    }));
  if (fields.length) throw new ValidationError(fields.map(({ field, message }) => `${field}: ${message}`).join('; '), { fields });
  const { asset, timeframe, datasource, from, to } = config;
  const defined = Object.fromEntries(Object.entries(config).filter(([, value]) => value != null));
  return { asset, timeframe, datasource, from, to, ...resolveExecution(defined, params) };
}

module.exports = { resolveRunConfig };

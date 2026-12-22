/**
 * Barridos: una prueba por cada combinación de parámetros, sobre el mismo periodo.
 *
 * - `ranges`: { nombre: { values: [...] } | { from, to, step } }. Solo se nombran
 *   los parámetros que cambian; el resto queda como en la versión.
 * - Todo se comprueba al crear: un parámetro que la estrategia no tiene, un valor
 *   fuera de su rango o más combinaciones de las admitidas (config.lab.maxCombinations,
 *   200) se rechazan con ValidationError (400) antes de poner nada en la cola.
 * - El último 30 % del periodo queda reservado (reservePeriod): ninguna prueba del
 *   barrido lo usa, para poder comprobar después la combinación elegida con datos
 *   que no han servido para elegirla.
 */
const config = require('../../config');
const { checkParam } = require('../../strategy-runner/contract/params');
const { ValidationError } = require('../../errors/app-error');

const RESERVED_PCT = 30;
// Valores de un rango { from, to, step }: así no se reserva memoria por un paso diminuto.
const MAX_VALUES_PER_PARAM = 1_000;
const DECIMALS = 10;

const isNumber = (value) => typeof value === 'number' && Number.isFinite(value);
const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const clean = (value) => Number(value.toFixed(DECIMALS));

/**
 * El periodo útil y el reservado: el último `pct` % (RESERVED_PCT), ajustado a velas enteras
 * de `interval` ms. { usable: { from, to }, reserved: { from, to } }; `to` no se incluye.
 */
function reservePeriod({ from, to, interval = 1, pct = RESERVED_PCT }) {
  const candles = Math.floor((to - from) / interval);
  const usableCandles = Math.floor((candles * (100 - pct)) / 100);
  if (usableCandles < 1 || usableCandles >= candles) {
    throw new ValidationError(`El periodo es demasiado corto para reservar su último ${pct} %`);
  }
  const cut = from + (usableCandles * interval);
  return { usable: { from, to: cut }, reserved: { from: cut, to } };
}

/** Cuántos valores da un rango, sin crearlos. */
function countValues(name, range) {
  if (!isObject(range)) throw new ValidationError(`ranges.${name} debe ser { values } o { from, to, step }`);
  if (range.values !== undefined) {
    const extra = Object.keys(range).filter((key) => key !== 'values');
    if (extra.length || !Array.isArray(range.values) || !range.values.length) {
      throw new ValidationError(`ranges.${name}.values debe ser una lista con algún valor`);
    }
    if (new Set(range.values.map((value) => JSON.stringify(value))).size !== range.values.length) {
      throw new ValidationError(`ranges.${name}.values repite un valor`);
    }
    return range.values.length;
  }
  const { from, to, step } = range;
  const extra = Object.keys(range).filter((key) => !['from', 'to', 'step'].includes(key));
  if (extra.length || ![from, to, step].every(isNumber) || step <= 0 || from > to) {
    throw new ValidationError(`ranges.${name} debe tener from ≤ to y un step mayor que 0`);
  }
  return Math.floor(((to - from) / step) + 1e-9) + 1;
}

function valuesOf(range) {
  if (range.values !== undefined) return range.values;
  const count = countValues('', range);
  return Array.from({ length: count }, (_, index) => clean(range.from + (index * range.step)));
}

/**
 * Las combinaciones del barrido, en orden: la primera variable de `ranges` cambia
 * más despacio. Cada una solo lleva los parámetros de `ranges`.
 * `paramsSchema`: los `params` que declara la estrategia (contract/params.js).
 */
function expandSweep(paramsSchema, ranges, { max = config.lab.maxCombinations } = {}) {
  if (!isObject(ranges) || !Object.keys(ranges).length) {
    throw new ValidationError('Indica al menos un parámetro que variar');
  }
  const entries = Object.entries(ranges);
  let total = 1;
  for (const [name, range] of entries) {
    if (!Object.hasOwn(paramsSchema ?? {}, name)) throw new ValidationError(`La estrategia no tiene el parámetro ${String(name).slice(0, 40)}`);
    const count = countValues(name, range);
    if (count > MAX_VALUES_PER_PARAM) {
      throw new ValidationError(`ranges.${name} da ${count} valores y el máximo es ${MAX_VALUES_PER_PARAM}`);
    }
    total *= count;
  }
  if (total > max) {
    throw new ValidationError(`Un barrido admite ${max} combinaciones como máximo y este tiene ${total}`, { combinations: total, max });
  }

  const columns = entries.map(([name, range]) => {
    const values = valuesOf(range);
    for (const value of values) {
      const problem = checkParam(paramsSchema[name], value);
      if (problem) throw new ValidationError(`ranges.${name}: el valor ${JSON.stringify(value).slice(0, 40)} ${problem}`);
    }
    return [name, values];
  });
  return columns.reduce(
    (combinations, [name, values]) => combinations.flatMap((combination) => values.map((value) => ({ ...combination, [name]: value }))),
    [{}],
  );
}

/**
 * Los parámetros que se pueden barrer en una versión: los que declara una v2, o
 * en una legacy los suyos que son números o booleanos (sin límites).
 */
function sweepSchema(definition, version) {
  if (definition?.contract === 'v2') return definition.params;
  const entries = Object.entries(version.params ?? {})
    .filter(([, value]) => isNumber(value) || typeof value === 'boolean')
    .map(([name, value]) => [name, { type: typeof value === 'boolean' ? 'boolean' : 'number', default: value }]);
  return Object.fromEntries(entries);
}

module.exports = {
  MAX_VALUES_PER_PARAM, RESERVED_PCT, expandSweep, reservePeriod, sweepSchema,
};

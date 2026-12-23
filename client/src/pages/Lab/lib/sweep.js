/**
 * Barridos y walk-forward en pantalla: el formulario, cuántas combinaciones salen y
 * qué parte del periodo queda reservada. El servidor lo vuelve a comprobar todo
 * (server/src/services/lab/sweeps.js); aquí se cuenta igual para avisar antes.
 */

const MINUTE = 60_000;
const DURATION = { '1m': MINUTE, '5m': 5 * MINUTE, '15m': 15 * MINUTE, '1h': 60 * MINUTE, '4h': 240 * MINUTE, '1d': 1440 * MINUTE, '1w': 10080 * MINUTE };
const isRange = (spec) => spec.type === 'integer' || spec.type === 'number';
const text = (value) => (value === undefined || value === null ? '' : String(value));

/** Un parámetro por clave, sin variar ninguno: el usuario elige cuáles. */
export function blankSweep(schema, params = {}) {
  return Object.fromEntries(Object.entries(schema || {}).map(([name, spec]) => {
    const current = params[name] ?? spec.default;
    if (isRange(spec)) {
      const step = spec.step ?? (spec.type === 'integer' ? 1 : '');
      return [name, { on: false, from: text(current), to: text(current), step: text(step) }];
    }
    return [name, { on: false, values: current === undefined ? [] : [current] }];
  }));
}

/** Los valores de cada parámetro que se varía, o null si están a medias. */
function countOne(item) {
  if (item.values) return item.values.length;
  const [from, to, step] = [item.from, item.to, item.step].map((value) => (String(value).trim() === '' ? NaN : Number(value)));
  if (![from, to, step].every(Number.isFinite) || step <= 0 || from > to) return null;
  return Math.floor(((to - from) / step) + 1e-9) + 1;
}

/** Cuántas combinaciones da: el producto de los que se varían. 0 si no se varía ninguno; null si alguno está mal. */
export function countCombinations(form) {
  const on = Object.values(form || {}).filter((item) => item.on);
  if (!on.length) return 0;
  let total = 1;
  for (const item of on) {
    const count = countOne(item);
    if (!count) return null;
    total *= count;
  }
  return total;
}

/** Lo que se envía: `ranges` del experimento. */
export function toRanges(form) {
  return Object.fromEntries(Object.entries(form).filter(([, item]) => item.on).map(([name, item]) => [
    name, item.values ? { values: item.values } : { from: Number(item.from), to: Number(item.to), step: Number(item.step) },
  ]));
}

/** Motivos por campo (`ranges.<nombre>`) o del conjunto (`sweep`). */
export function sweepProblems(form, { schema = {}, max }) {
  const problems = {};
  const on = Object.entries(form || {}).filter(([, item]) => item.on);
  if (!on.length) return { sweep: 'Elige al menos un parámetro que variar' };
  for (const [name, item] of on) {
    const spec = schema[name] || {};
    if (item.values) {
      if (!item.values.length) problems[`ranges.${name}`] = 'Elige al menos un valor';
      continue;
    }
    const [from, to, step] = [item.from, item.to, item.step].map((value) => (String(value).trim() === '' ? NaN : Number(value)));
    if (![from, to, step].every(Number.isFinite)) problems[`ranges.${name}`] = 'Escribe el inicio, el final y el paso';
    else if (step <= 0) problems[`ranges.${name}`] = 'El paso tiene que ser mayor que 0';
    else if (from > to) problems[`ranges.${name}`] = 'El inicio no puede ser mayor que el final';
    else if ((spec.min !== undefined && from < spec.min) || (spec.max !== undefined && to > spec.max)) {
      problems[`ranges.${name}`] = `Tiene que estar entre ${spec.min ?? '−∞'} y ${spec.max ?? '∞'}`;
    } else if (spec.type === 'integer' && ![from, step].every(Number.isInteger)) problems[`ranges.${name}`] = 'Solo números enteros';
  }
  if (Object.keys(problems).length) return problems;
  const total = countCombinations(form);
  if (total > max) return { sweep: `${total} combinaciones: el máximo es ${max}. Usa un paso mayor o menos valores.` };
  return {};
}

/**
 * El periodo útil y el reservado (el último `pct` %), en velas enteras, como el
 * servidor. null si es demasiado corto o la temporalidad no tiene duración fija.
 */
export function reservedSplit({ from, to }, timeframe, pct) {
  const interval = DURATION[timeframe];
  if (!interval || !(to > from)) return null;
  const candles = Math.floor((to - from) / interval);
  const usable = Math.floor((candles * (100 - pct)) / 100);
  if (usable < 1 || usable >= candles) return null;
  const cut = from + (usable * interval);
  return { usable: { from, to: cut }, reserved: { from: cut, to } };
}

const ORDER = { completed: 0, running: 1, pending: 2, failed: 3, cancelled: 4 };

/** Las combinaciones de un barrido, de mejor a peor resultado neto; sin resultado, al final. */
export function rankRuns(runs = []) {
  return [...runs].sort((a, b) => {
    const byStatus = (ORDER[a.status] ?? 9) - (ORDER[b.status] ?? 9);
    if (byStatus) return byStatus;
    return (b.metrics?.netPnl ?? -Infinity) - (a.metrics?.netPnl ?? -Infinity) || a.id - b.id;
  });
}

/** «period = 14, mode = a». */
export const describeParams = (params = {}) => Object.entries(params).map(([key, value]) => `${key} = ${JSON.stringify(value)}`).join(', ');

export const KIND_LABELS = { single: 'Prueba', sweep: 'Barrido', walk_forward: 'Walk-forward', portfolio: 'Cartera' };
export const isMultiRun = (experiment) => experiment?.kind === 'sweep' || experiment?.kind === 'walk_forward';

/**
 * Para la lista: cuántas combinaciones (o ventanas) y la cifra que la resume: la mejor
 * combinación de un barrido, o la suma de las pruebas de un walk-forward. null si aún no hay.
 */
export function sweepSummary(experiment) {
  const runs = experiment.runs || [];
  if (experiment.kind === 'walk_forward') {
    const tests = (experiment.walkForward || []).map(({ run }) => run).filter((run) => run?.status === 'completed');
    return {
      count: (experiment.walkForward || []).length, unit: ['ventana', 'ventanas'], valueLabel: 'Pruebas',
      value: tests.length ? tests.reduce((total, run) => total + (run.metrics?.netPnl ?? 0), 0) : null,
    };
  }
  const [best] = rankRuns(runs);
  return { count: runs.length, unit: ['combinación', 'combinaciones'], valueLabel: 'Mejor', value: best?.status === 'completed' ? best.metrics?.netPnl ?? null : null };
}

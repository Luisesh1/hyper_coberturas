/**
 * Contrato `v2` en el proceso de la estrategia: arma `ctx` y llama a `onBar`.
 *
 *   ctx = { bar, candles(limit, ref?), indicators, position, equity,
 *           barsSinceEntry, params, state, plot(nombre, valor) }
 *
 * `ref` es una serie de `data.extra`: { asset?, timeframe }. `state` es JSON, se
 * guarda entre velas y en real sobrevive a un reinicio; las variables del módulo
 * no. Los errores de aquí son para quien escribe la estrategia: el motor vuelve a
 * validar lo que recibe.
 */
const { createSeriesView } = require('./series-view');

const MAX_STATE_BYTES = 16 * 1024;
const MAX_STATE_DEPTH = 8; // el mismo que admite schemas.js en lo que devuelve un bot

/** Una función o un símbolo desaparecen al pasar a JSON: quedarían los valores por defecto, sin aviso. */
function assertDeclarable(value, path, depth = 0) {
  if (['function', 'symbol'].includes(typeof value)) throw new Error(`${path} debe ser un valor, no una función`);
  if (typeof value !== 'object' || value === null || depth >= MAX_STATE_DEPTH) return;
  for (const key of Object.keys(value)) assertDeclarable(value[key], `${path}.${key.slice(0, 40)}`, depth + 1);
}

/** Lo que declara el módulo, sin validar: lo hace el motor (params.js). */
function describeModule(exports) {
  const hasOnBar = typeof exports?.onBar === 'function';
  if (hasOnBar) for (const name of ['data', 'params', 'plots']) assertDeclarable(exports[name], name);
  return {
    hasOnBar,
    hasEvaluate: typeof exports?.evaluate === 'function',
    data: exports?.data,
    params: exports?.params,
    plots: exports?.plots,
  };
}

/** JSON.stringify callaría lo que no es JSON: un Map quedaría en {} y un NaN en null. */
function assertJson(value, path, depth = 0) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`${path} es ${value}: state solo admite números finitos`);
    return;
  }
  if (depth >= MAX_STATE_DEPTH) throw new Error(`${path}: state admite ${MAX_STATE_DEPTH} niveles como máximo y no puede contenerse a sí mismo`);
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) assertJson(value[index], `${path}[${index}]`, depth + 1);
    return;
  }
  const prototype = typeof value === 'object' ? Object.getPrototypeOf(value) : undefined;
  if (prototype !== null && (prototype === undefined || Object.getPrototypeOf(prototype) !== null)) {
    throw new Error(`${path} no se puede guardar: state solo admite números, textos, booleanos, null, listas y objetos simples`);
  }
  for (const key of Object.keys(value)) {
    // Un campo undefined desaparece al guardar, igual que si no estuviera.
    if (value[key] !== undefined) assertJson(value[key], `${path}.${key}`, depth + 1);
  }
}

function serializeState(state) {
  if (typeof state !== 'object' || state === null || Array.isArray(state)) throw new Error('state debe ser un objeto');
  assertJson(state, 'state');
  const text = JSON.stringify(state);
  const bytes = Buffer.byteLength(text);
  if (bytes > MAX_STATE_BYTES) {
    throw new Error(`state ocupa ${Math.ceil(bytes / 1024)} KB y el máximo es ${MAX_STATE_BYTES / 1024} KB: guarda solo lo necesario entre velas`);
  }
  return text;
}

function createV2Runtime({ exports, indicators }) {
  let setup = null; // { params, definition }
  let main = null;
  let extras = [];

  function findSeries(ref) {
    if (ref === undefined) return main;
    const index = setup.definition.data.extra.findIndex(({ asset, timeframe }) => timeframe === ref?.timeframe && asset === ref?.asset);
    if (index === -1) throw new Error('Esa serie no está declarada en data.extra');
    return extras[index];
  }

  /** `message.setup` solo llega con la primera vela. */
  async function evaluate(message) {
    if (message.setup) {
      setup = message.setup;
      const { warmup, extra } = setup.definition.data;
      main = createSeriesView(warmup);
      extras = extra.map(() => createSeriesView(warmup));
    }
    main.push(message.candles);
    message.extra.forEach((candles, index) => extras[index].push(candles));

    const plots = {};
    const ctx = {
      bar: main.last(1)[0],
      candles: (limit, ref) => findSeries(ref).last(limit),
      indicators: { ...indicators },
      position: message.position,
      equity: message.equity,
      barsSinceEntry: message.barsSinceEntry,
      params: { ...setup.params },
      state: JSON.parse(message.state),
      plot(name, value) {
        if (!Object.hasOwn(setup.definition.plots, name)) throw new Error(`La línea "${String(name).slice(0, 40)}" no está declarada en plots`);
        // Sin valor (calentamiento de un indicador), la línea tiene un hueco.
        if (value == null || Number.isNaN(value)) return;
        if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`plot("${name}") necesita un número`);
        plots[name] = value;
      },
    };
    const intents = await exports.onBar(ctx);
    return { intents: intents ?? [], state: serializeState(ctx.state), plots };
  }

  return { evaluate };
}

module.exports = { MAX_STATE_BYTES, createV2Runtime, describeModule };

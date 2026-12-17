/**
 * Lado de la estrategia: compila y evalúa el código del usuario en un proceso
 * propio (strategy-child.js). Solo conoce lo que el motor le manda, vela a vela,
 * y nada de lo que hay aquí es de fiar para el motor: un script puede salir de su
 * contexto de `vm` y cambiar cualquier cosa de este proceso.
 *
 * Mensajes: { seq, op, … }. Respuesta: { seq, … } o { seq, error }.
 *   load      compila el código; devuelve { description }
 *   evaluate  velas nuevas y posición; devuelve { signal } (legacy) o
 *             { intents, state, plots } (v2)
 *   compute   un indicador propio sobre la serie que se le pasa; { output }
 */
const vm = require('node:vm');
const { BUILTIN_INDICATORS } = require('../services/indicator-library');
const { createV2Runtime, describeModule } = require('./contract/runtime-v2');

const MAX_ERROR_LENGTH = 2_000;

function clone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function buildSignalHelpers() {
  return {
    hold(meta = {}) {
      return { type: 'hold', ...meta };
    },
    long(meta = {}) {
      return { type: 'long', ...meta };
    },
    short(meta = {}) {
      return { type: 'short', ...meta };
    },
    close(meta = {}) {
      return { type: 'close', ...meta };
    },
  };
}

function createContext(extra = {}) {
  return vm.createContext({
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    JSON,
    Date,
    console: {
      log: () => {},
      warn: () => {},
      error: () => {},
    },
    ...extra,
  }, {
    codeGeneration: {
      strings: false,
      wasm: false,
    },
  });
}

/**
 * `Date` y `Math` para que un script dé siempre lo mismo con las mismas velas:
 * la hora actual es la que se fije en cada vela, y el azar sale de una semilla.
 */
function createDeterministicGlobals() {
  let now = 0;
  let seed = 0x9e3779b9;
  const LabDate = new Proxy(Date, {
    construct: (target, args, newTarget) => Reflect.construct(target, args.length ? args : [now], newTarget),
    apply: () => new Date(now).toString(),
    get: (target, key) => (key === 'now' ? () => now : Reflect.get(target, key)),
  });
  // mulberry32
  const random = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let mixed = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
  const LabMath = Object.defineProperties({}, { ...Object.getOwnPropertyDescriptors(Math), random: { value: random } });
  return { globals: { Date: LabDate, Math: LabMath }, setNow: (time) => { now = time; } };
}

function compileModule(source, { filename, timeout = 1000, extraContext = {} } = {}) {
  const module = { exports: {} };
  const context = createContext({
    module,
    exports: module.exports,
    ...extraContext,
  });
  const wrapped = `(function (module, exports) {\n${source}\n})`;
  const script = new vm.Script(wrapped, { filename });
  const factory = script.runInContext(context, { timeout });
  factory(module, module.exports);
  return module.exports;
}

function compileIndicators(indicators = [], timeout = 1000, extraContext = {}) {
  const custom = new Map();
  for (const indicator of indicators) {
    const exports = compileModule(indicator.scriptSource, {
      filename: `indicator:${indicator.slug}`,
      timeout,
      extraContext,
    });
    if (typeof exports.compute !== 'function') {
      throw new Error(`El indicador ${indicator.slug} debe exportar compute(input, params)`);
    }
    custom.set(indicator.slug, exports.compute);
  }
  return custom;
}

function buildIndicators(customIndicators) {
  return {
    ...BUILTIN_INDICATORS,
    custom(slug, input, params = {}) {
      const compute = customIndicators.get(slug);
      if (!compute) throw new Error(`Indicador custom no encontrado: ${slug}`);
      return compute(clone(input), clone(params));
    },
  };
}

/** `ctx` de una estrategia `evaluate(ctx)`. */
function buildLegacyContext(baseContext, customIndicators) {
  const indicators = buildIndicators(customIndicators);

  // market se sustituye justo abajo: clonar el historico completo en cada vela es coste puro.
  const { market: _market, ...restContext } = baseContext;
  return {
    ...clone(restContext),
    indicators,
    market: {
      candles({ limit } = {}) {
        if (!limit) return clone(baseContext.market.candles);
        return clone(baseContext.market.candles.slice(-Number(limit)));
      },
      currentCandle() {
        const candles = baseContext.market.candles || [];
        return clone(candles[candles.length - 1] || null);
      },
      lastPrice() {
        const candles = baseContext.market.candles || [];
        return candles.length ? Number(candles[candles.length - 1].close) : null;
      },
    },
    account: {
      ...clone(baseContext.account),
      currentPosition: clone(baseContext.account?.position || null),
      position() {
        return clone(baseContext.account?.position || null);
      },
    },
  };
}

function createStrategyHost() {
  let legacy = null; // { exports, context, history }
  let v2 = null;
  let customIndicators = new Map();
  let clock = null;

  const operations = {
    load({ source, contract, indicators, timeout, deterministic, now, context }) {
      // Con el contrato v2 el reloj es siempre el de la vela, también en real.
      clock = deterministic || contract === 'v2' ? createDeterministicGlobals() : null;
      clock?.setNow(now);
      customIndicators = compileIndicators(indicators, timeout, clock?.globals);
      if (source === undefined) return {};
      const exports = compileModule(source, {
        filename: 'strategy', timeout, extraContext: { signal: buildSignalHelpers(), ...clock?.globals },
      });
      const description = describeModule(exports);
      if (contract === 'v2') {
        v2 = createV2Runtime({ exports, indicators: buildIndicators(customIndicators) });
      } else {
        legacy = { exports, context, history: [] };
      }
      return { description };
    },

    async evaluate(message) {
      clock?.setNow(message.now);
      if (v2) return v2.evaluate(message);
      for (const candle of message.candles) legacy.history.push(candle);
      const ctx = buildLegacyContext({
        ...legacy.context,
        market: { candles: legacy.history },
        account: message.account,
      }, customIndicators);
      return { signal: clone(await legacy.exports.evaluate(ctx)) };
    },

    compute({ slug, input, params }) {
      return { output: clone(customIndicators.get(slug)(clone(input), clone(params))) };
    },
  };

  /** Atiende un mensaje del motor y devuelve la respuesta en JSON. No lanza. */
  return async function handle(line) {
    const { seq, op, ...message } = JSON.parse(line);
    try {
      return JSON.stringify({ seq, ...await operations[op](message) });
    } catch (error) {
      let text = 'Error al ejecutar script';
      try { text = String(error?.message || error).slice(0, MAX_ERROR_LENGTH); } catch { /* su error también falla */ }
      return JSON.stringify({ seq, error: text });
    }
  };
}

module.exports = { createStrategyHost };

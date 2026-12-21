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
'use strict';

const vm = require('node:vm');
const { BUILTIN_INDICATORS } = require('../services/indicator-library');
const { createV2Runtime, describeModule } = require('./contract/runtime-v2');

const MAX_ERROR_LENGTH = 2_000;

// Las originales: un script puede cambiar las de este proceso.
const { parse, stringify } = JSON;

function clone(value) {
  return value == null ? value : parse(stringify(value));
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

/** Descriptores de propiedades como las nativas: no salen al enumerar. */
const hidden = (values) => Object.fromEntries(Object.entries(values)
  .map(([key, value]) => [key, { value, writable: true, configurable: true, enumerable: false }]));

/**
 * Copia de una clase con su propio prototipo: desde ella no se llega a la original.
 * `construct(args, newTarget)` crea la instancia; `members` sustituye métodos.
 */
function isolateClass(Original, { construct, call, statics = {}, members = {} }) {
  function Copy(...args) {
    return new.target ? construct(args, new.target) : call(args, Copy);
  }
  const { prototype: _prototype, ...originalStatics } = Object.getOwnPropertyDescriptors(Original);
  Object.defineProperties(Copy, { ...originalStatics, ...hidden(statics) });
  Copy.prototype = Object.create(Object.prototype, Object.getOwnPropertyDescriptors(Original.prototype));
  Object.defineProperties(Copy.prototype, { ...hidden({ constructor: Copy }), ...members });
  return Copy;
}

/**
 * `Date`, `Math` e `Intl` para que un script dé siempre lo mismo con las mismas
 * velas: la hora actual es la que se fije en cada vela, y el azar sale de una
 * semilla. Solo para simulaciones: los bots y la pantalla de backtesting usan los
 * de siempre.
 */
function createDeterministicGlobals() {
  let now = 0;
  let seed = 0x9e3779b9;
  const LabDate = isolateClass(Date, {
    construct: (args, newTarget) => Reflect.construct(Date, args.length ? args : [now], newTarget),
    call: () => new Date(now).toString(),
    statics: { now: () => now },
  });

  const RealFormat = Intl.DateTimeFormat;
  const { get: getFormat } = Object.getOwnPropertyDescriptor(RealFormat.prototype, 'format');
  const formats = new WeakMap();
  const LabFormat = isolateClass(RealFormat, {
    construct: (args, newTarget) => Reflect.construct(RealFormat, args, newTarget),
    call: (args, Copy) => new Copy(...args),
    members: {
      // Como el original: la misma función en cada lectura, ligada a su formato.
      format: {
        configurable: true,
        get() {
          if (!formats.has(this)) {
            const format = getFormat.call(this);
            formats.set(this, (date) => format(date === undefined ? now : date));
          }
          return formats.get(this);
        },
      },
      formatToParts: {
        configurable: true,
        writable: true,
        value: function formatToParts(date) {
          return RealFormat.prototype.formatToParts.call(this, date === undefined ? now : date);
        },
      },
    },
  });

  // mulberry32
  const random = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let mixed = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
  const copyWith = (original, changes) => Object.defineProperties({}, {
    ...Object.getOwnPropertyDescriptors(original), ...hidden(changes),
  });
  return {
    globals: { Date: LabDate, Math: copyWith(Math, { random }), Intl: copyWith(Intl, { DateTimeFormat: LabFormat }) },
    setNow: (time) => { now = time; },
  };
}

function compileModule(source, { filename, timeout = 1000, extraContext = {}, lockedGlobals = {} } = {}) {
  const module = { exports: {} };
  const context = createContext({
    module,
    exports: module.exports,
    ...extraContext,
    ...lockedGlobals,
  });
  // Borrar una global del sandbox dejaría ver la original del contexto.
  for (const name of Object.keys(lockedGlobals)) Object.defineProperty(context, name, { configurable: false });
  const wrapped = `(function (module, exports) {\n${source}\n})`;
  const script = new vm.Script(wrapped, { filename });
  const factory = script.runInContext(context, { timeout });
  factory(module, module.exports);
  return module.exports;
}

function compileIndicators(indicators = [], timeout = 1000, lockedGlobals = {}) {
  const custom = new Map();
  for (const indicator of indicators) {
    const exports = compileModule(indicator.scriptSource, {
      filename: `indicator:${indicator.slug}`,
      timeout,
      lockedGlobals,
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

const CANDLE_KEYS = 'time,closeTime,open,high,low,close,volume,trades';
const copyStandardCandle = (c) => ({
  time: c.time, closeTime: c.closeTime, open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume, trades: c.trades,
});
const copyFlatCandle = (c) => ({ ...c });
const isFlat = (candle) => candle !== null && typeof candle === 'object' && !Array.isArray(candle)
  && Object.values(candle).every((value) => value === null || typeof value !== 'object');

/**
 * Velas recibidas hasta ahora por una estrategia legacy. Cada llamada entrega
 * objetos nuevos: cambiarlos no altera lo que se vea después. Se copian uno a uno
 * porque pasar el histórico por JSON en cada vela es casi todo el coste.
 */
function createMarket() {
  const history = [];
  let copy = copyStandardCandle;
  const last = () => history[history.length - 1];
  return {
    push(candles) {
      for (const candle of candles) {
        history.push(candle);
        if (copy === copyStandardCandle && Object.keys(candle ?? {}).join() !== CANDLE_KEYS) copy = copyFlatCandle;
        if (copy !== clone && !isFlat(candle)) copy = clone;
      }
    },
    view: {
      candles: ({ limit } = {}) => (limit ? history.slice(-Number(limit)) : history).map((candle) => copy(candle)),
      currentCandle: () => (history.length ? copy(last()) : null),
      lastPrice: () => (history.length ? Number(last().close) : null),
    },
  };
}

/** `ctx` de una estrategia `evaluate(ctx)`. */
function buildLegacyContext({ context, market, account, customIndicators }) {
  return {
    ...clone(context),
    indicators: buildIndicators(customIndicators),
    market: { ...market },
    account: {
      ...clone(account),
      currentPosition: clone(account?.position || null),
      position: () => clone(account?.position || null),
    },
  };
}

function createStrategyHost() {
  let legacy = null; // { exports, context, market }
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
        filename: 'strategy', timeout, extraContext: { signal: buildSignalHelpers() }, lockedGlobals: clock?.globals,
      });
      const description = describeModule(exports);
      if (contract === 'v2') {
        v2 = createV2Runtime({ exports, indicators: buildIndicators(customIndicators) });
      } else {
        legacy = { exports, context, market: createMarket() };
      }
      return { description };
    },

    async evaluate(message) {
      clock?.setNow(message.now);
      if (v2) return v2.evaluate(message);
      legacy.market.push(message.candles);
      const ctx = buildLegacyContext({
        context: legacy.context, market: legacy.market.view, account: message.account, customIndicators,
      });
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

module.exports = { compileModule, createMarket, createStrategyHost };

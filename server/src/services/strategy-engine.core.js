// Estricto también para que una estrategia que mire la pila de llamadas no alcance
// estas funciones ni sus argumentos.
'use strict';

const vm = require('node:vm');
const { BUILTIN_INDICATORS } = require('./indicator-library');
const { ENGINE_VERSION } = require('../strategy-runner/engine-version');

const DEFAULT_PRECISION = 8;

// Las estrategias comparten los objetos nativos de este proceso y pueden cambiarlos:
// si el motor pasara velas futuras por una función cambiada, las verían. Por eso se
// guardan aquí las originales y el histórico se prepara antes de cargar su código.
const { parse, stringify } = JSON;
const { max, min, trunc } = Math;

function round(value, digits = DEFAULT_PRECISION) {
  if (value == null || Number.isNaN(Number(value))) return null;
  return Number(Number(value).toFixed(digits));
}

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

function defaultMarket(baseContext) {
  return {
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
 * El mercado que ve la estrategia en cada vela de un backtest. Da lo mismo que
 * defaultMarket, sin pasar por JSON en cada llamada: pasa una vez y luego copia
 * objeto a objeto. Cada llamada entrega objetos nuevos, así que cambiarlos no
 * altera los datos del motor ni lo que se vea después. Hay que llamarla antes de
 * ejecutar código de la estrategia, y lo que devuelve solo toca velas ya pasadas.
 */
function createBacktestMarket(candles) {
  let source = clone(candles);
  let copy = copyFlatCandle;
  if (!source.every(isFlat)) {
    source = source.map((candle) => stringify(candle));
    copy = (text) => parse(text);
  } else if (source.every((candle) => Object.keys(candle).join() === CANDLE_KEYS)) {
    copy = copyStandardCandle;
  }
  return (index) => ({
    candles({ limit } = {}) {
      const count = index + 1;
      // El mismo principio que slice(-limit).
      const offset = limit ? trunc(-Number(limit)) || 0 : 0;
      const start = offset < 0 ? max(0, count + offset) : min(offset, count);
      const result = [];
      for (let i = start; i < count; i += 1) result[i - start] = copy(source[i]);
      return result;
    },
    currentCandle: () => copy(source[index]),
    lastPrice: () => Number(candles[index].close),
  });
}

function buildRuntimeContext(baseContext = {}, customIndicators = new Map(), market = defaultMarket(baseContext)) {
  const signal = buildSignalHelpers();
  const indicators = {
    ...BUILTIN_INDICATORS,
    custom(slug, input, params = {}) {
      const compute = customIndicators.get(slug);
      if (!compute) throw new Error(`Indicador custom no encontrado: ${slug}`);
      return compute(clone(input), clone(params));
    },
  };

  // market se sustituye justo abajo: clonar el historico completo en cada vela es coste puro.
  const { market: _market, ...restContext } = baseContext;
  return {
    ctx: {
      ...clone(restContext),
      indicators,
      market,
      account: {
        ...clone(baseContext.account),
        currentPosition: clone(baseContext.account?.position || null),
        position() {
          return clone(baseContext.account?.position || null);
        },
      },
    },
    signal,
  };
}

function normalizeNumber(value, fallback = null) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

function normalizePercent(value) {
  const numeric = normalizeNumber(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return null;
  return numeric;
}

function normalizeRateFromBps(value) {
  const numeric = normalizeNumber(value, 0);
  if (!Number.isFinite(numeric) || numeric < 0) return 0;
  return numeric / 10_000;
}

function applySlippage(rawPrice, side, action, slippageRate) {
  const price = Number(rawPrice);
  if (!Number.isFinite(price)) return null;
  if (!slippageRate) return price;

  if (action === 'open') {
    return side === 'long'
      ? round(price * (1 + slippageRate))
      : round(price * (1 - slippageRate));
  }

  return side === 'long'
    ? round(price * (1 - slippageRate))
    : round(price * (1 + slippageRate));
}

function buildBacktestMetrics(trades = [], equitySeries = [], drawdownSeries = [], candleCount = 0) {
  let wins = 0;
  let grossProfit = 0;
  let grossLoss = 0;
  let netPnl = 0;
  let bestTrade = null;
  let worstTrade = null;
  let feePaid = 0;
  let slippagePaid = 0;
  let longTrades = 0;
  let shortTrades = 0;
  let longWins = 0;
  let shortWins = 0;
  let winTotal = 0;
  let lossTotal = 0;
  let barsHeldTotal = 0;

  for (const trade of trades) {
    const pnl = Number(trade.pnl || 0);
    const fees = Number(trade.fees || 0);
    const slippage = Number(trade.slippage || 0);
    const barsHeld = Number(trade.barsHeld || 0);
    netPnl += pnl;
    feePaid += fees;
    slippagePaid += slippage;
    barsHeldTotal += barsHeld;
    if (pnl >= 0) {
      wins += 1;
      grossProfit += pnl;
      winTotal += pnl;
    } else {
      grossLoss += Math.abs(pnl);
      lossTotal += Math.abs(pnl);
    }
    if (trade.side === 'long') {
      longTrades += 1;
      if (pnl >= 0) longWins += 1;
    }
    if (trade.side === 'short') {
      shortTrades += 1;
      if (pnl >= 0) shortWins += 1;
    }
    bestTrade = bestTrade == null ? pnl : Math.max(bestTrade, pnl);
    worstTrade = worstTrade == null ? pnl : Math.min(worstTrade, pnl);
  }

  const maxDrawdown = drawdownSeries.reduce(
    (acc, point) => Math.max(acc, Number(point.value || 0)),
    0
  );

  return {
    trades: trades.length,
    winRate: trades.length ? Number(((wins / trades.length) * 100).toFixed(2)) : 0,
    netPnl: round(netPnl, 4) || 0,
    maxDrawdown: round(maxDrawdown, 4) || 0,
    profitFactor: grossLoss === 0 ? round(grossProfit, 4) || 0 : round(grossProfit / grossLoss, 4),
    expectancy: trades.length ? round(netPnl / trades.length, 4) : 0,
    avgTrade: trades.length ? round(netPnl / trades.length, 4) : 0,
    grossProfit: round(grossProfit, 4) || 0,
    grossLoss: round(grossLoss, 4) || 0,
    avgWin: wins ? round(winTotal / wins, 4) : 0,
    avgLoss: trades.length - wins ? round(lossTotal / (trades.length - wins), 4) : 0,
    bestTrade: round(bestTrade ?? 0, 4) || 0,
    worstTrade: round(worstTrade ?? 0, 4) || 0,
    longTrades,
    shortTrades,
    winRateLong: longTrades ? Number(((longWins / longTrades) * 100).toFixed(2)) : 0,
    winRateShort: shortTrades ? Number(((shortWins / shortTrades) * 100).toFixed(2)) : 0,
    feePaid: round(feePaid, 4) || 0,
    slippagePaid: round(slippagePaid, 4) || 0,
    exposurePct: candleCount ? round((barsHeldTotal / candleCount) * 100, 4) || 0 : 0,
    avgBarsInTrade: trades.length ? round(barsHeldTotal / trades.length, 4) : 0,
    endingEquity: equitySeries.length ? round(equitySeries[equitySeries.length - 1].value, 4) || 0 : 0,
  };
}

/** Lo que devuelve evaluate(), tal como lo recibe un bot: sin objeto, es hold. */
function readSignal(value) {
  const signal = clone(value);
  return signal && typeof signal === 'object' && !Array.isArray(signal) ? signal : { type: 'hold' };
}

function signalToSide(type) {
  return type === 'long' || type === 'short' ? type : null;
}

/** Sin los puntos del calentamiento, las primeras `warmupBars` velas. */
function normalizeOverlayOutput(slug, output, candles, warmupBars) {
  if (!Array.isArray(output)) return [];
  if (!output.length) return [];

  const firstNonNull = output.find((item) => item != null);
  if (firstNonNull == null || typeof firstNonNull === 'number') {
    return [{
      id: `${slug}:value`,
      label: slug,
      points: output.map((value, index) => ({
        time: candles[index]?.closeTime || candles[index]?.time || null,
        value: value == null ? null : Number(value),
      })).slice(warmupBars).filter((item) => item.time != null),
    }];
  }

  if (typeof firstNonNull === 'object') {
    const keys = Object.keys(firstNonNull).filter((key) => Number.isFinite(Number(firstNonNull[key])));
    return keys.map((key) => ({
      id: `${slug}:${key}`,
      label: `${slug} ${key}`,
      points: output.map((value, index) => ({
        time: candles[index]?.closeTime || candles[index]?.time || null,
        value: value?.[key] == null ? null : Number(value[key]),
      })).slice(warmupBars).filter((item) => item.time != null),
    }));
  }

  return [];
}

function buildOverlayResults(candles, overlayRequests, customIndicators, warmupBars) {
  if (!Array.isArray(overlayRequests) || !overlayRequests.length) return [];

  return overlayRequests.map((request, index) => {
    const kind = request?.kind === 'custom' ? 'custom' : 'builtin';
    const slug = String(request?.slug || '').trim();
    if (!slug) {
      return {
        id: `overlay-${index}`,
        kind,
        slug: '',
        pane: request?.pane || 'price',
        series: [],
        error: 'slug requerido',
      };
    }

    try {
      let output;
      if (kind === 'custom') {
        const compute = customIndicators.get(slug);
        if (!compute) throw new Error(`Indicador custom no encontrado: ${slug}`);
        output = compute(clone(candles), clone(request?.params || {}));
      } else {
        const indicator = BUILTIN_INDICATORS[slug];
        if (typeof indicator !== 'function') throw new Error(`Indicador builtin no soportado: ${slug}`);
        output = indicator(clone(candles), clone(request?.params || {}));
      }

      return {
        id: request?.id || `overlay-${index}`,
        kind,
        slug,
        pane: request?.pane || 'price',
        params: clone(request?.params || {}),
        series: normalizeOverlayOutput(slug, output, candles, warmupBars),
      };
    } catch (error) {
      return {
        id: request?.id || `overlay-${index}`,
        kind,
        slug,
        pane: request?.pane || 'price',
        params: clone(request?.params || {}),
        series: [],
        error: String(error.message).slice(0, 500),
      };
    }
  });
}

function buildPositionRisk(position, stopLossPct, takeProfitPct) {
  if (!position) return null;
  const entry = Number(position.entryPrice);
  if (!Number.isFinite(entry)) return null;

  const stopPrice = stopLossPct
    ? position.side === 'long'
      ? entry * (1 - (stopLossPct / 100))
      : entry * (1 + (stopLossPct / 100))
    : null;
  const takeProfitPrice = takeProfitPct
    ? position.side === 'long'
      ? entry * (1 + (takeProfitPct / 100))
      : entry * (1 - (takeProfitPct / 100))
    : null;

  return {
    stopPrice: stopPrice == null ? null : round(stopPrice),
    takeProfitPrice: takeProfitPrice == null ? null : round(takeProfitPrice),
  };
}

function resolveRiskExit(position, candle) {
  if (!position || !position.risk) return null;
  const high = Number(candle.high);
  const low = Number(candle.low);
  if (!Number.isFinite(high) || !Number.isFinite(low)) return null;

  if (position.side === 'long') {
    const stopHit = Number.isFinite(position.risk.stopPrice) && low <= position.risk.stopPrice;
    const takeHit = Number.isFinite(position.risk.takeProfitPrice) && high >= position.risk.takeProfitPrice;
    if (stopHit && takeHit) return { reason: 'stop_loss', rawPrice: position.risk.stopPrice };
    if (stopHit) return { reason: 'stop_loss', rawPrice: position.risk.stopPrice };
    if (takeHit) return { reason: 'take_profit', rawPrice: position.risk.takeProfitPrice };
    return null;
  }

  const stopHit = Number.isFinite(position.risk.stopPrice) && high >= position.risk.stopPrice;
  const takeHit = Number.isFinite(position.risk.takeProfitPrice) && low <= position.risk.takeProfitPrice;
  if (stopHit && takeHit) return { reason: 'stop_loss', rawPrice: position.risk.stopPrice };
  if (stopHit) return { reason: 'stop_loss', rawPrice: position.risk.stopPrice };
  if (takeHit) return { reason: 'take_profit', rawPrice: position.risk.takeProfitPrice };
  return null;
}

function resolvePartialFill(position, candle) {
  const plan = position && position.partialPlan;
  if (!plan || plan.filled) return null;
  const targetPrice = Number(plan.targetPrice);
  if (!Number.isFinite(targetPrice)) return null;
  const high = Number(candle.high);
  const low = Number(candle.low);
  if (!Number.isFinite(high) || !Number.isFinite(low)) return null;
  if (position.side === 'long' && high >= targetPrice) {
    return { rawPrice: targetPrice, qtyPercent: plan.qtyPercent || 50 };
  }
  if (position.side === 'short' && low <= targetPrice) {
    return { rawPrice: targetPrice, qtyPercent: plan.qtyPercent || 50 };
  }
  return null;
}

function replacePoint(series, point) {
  if (!point) return series;
  if (!series.length || series[series.length - 1].time !== point.time) {
    series.push(point);
    return series;
  }
  series[series.length - 1] = point;
  return series;
}

function estimateOpenEquity(realizedPnl, position, candleClose, feeRate, slippageRate) {
  if (!position) return round(realizedPnl, 4) || 0;

  const exitPrice = applySlippage(candleClose, position.side, 'close', slippageRate);
  const direction = position.side === 'long' ? 1 : -1;
  const gross = (Number(exitPrice) - Number(position.entryPrice)) * direction * Number(position.qty);
  const estimatedExitFee = Number(position.qty) * Number(exitPrice) * feeRate;
  return round(realizedPnl + gross - Number(position.entryFee || 0) - estimatedExitFee, 4) || 0;
}

async function runValidation(payload) {
  const customIndicators = compileIndicators(payload.customIndicators, payload.timeout);
  const { ctx, signal } = buildRuntimeContext(payload.context, customIndicators);
  const exports = compileModule(payload.source, {
    filename: 'strategy:validate',
    timeout: payload.timeout,
    extraContext: { signal },
  });
  if (typeof exports.evaluate !== 'function') {
    throw new Error('La estrategia debe exportar async function evaluate(ctx)');
  }
  const result = await exports.evaluate(ctx);
  return {
    signal: clone(result),
    diagnostics: {
      candles: Array.isArray(payload.context?.market?.candles) ? payload.context.market.candles.length : 0,
      positionSide: payload.context?.account?.position?.side || null,
    },
  };
}

async function runIndicatorValidation(payload) {
  const exports = compileModule(payload.source, {
    filename: `indicator:${payload.slug || 'validate'}`,
    timeout: payload.timeout,
  });
  if (typeof exports.compute !== 'function') {
    throw new Error('El indicador debe exportar function compute(input, params)');
  }
  const output = exports.compute(clone(payload.input), clone(payload.params || {}));
  return { sample: clone(output) };
}

/**
 * `warmupBars`: las primeras velas que la estrategia ve pero en las que no se
 * evalúa. No salen en el resultado ni en las métricas. `entryIndex` y
 * `candleIndex` cuentan desde la primera vela recibida, también con calentamiento:
 * es la posición que la estrategia ve en ctx.market.candles().
 * `deterministic`: ver createDeterministicGlobals. El resultado dice además qué motor lo hizo.
 */
async function runBacktest(payload) {
  const candles = Array.isArray(payload.baseContext?.market?.candles)
    ? payload.baseContext.market.candles
    : [];
  const warmupBars = Math.min(candles.length, Math.max(0, Math.trunc(Number(payload.warmupBars)) || 0));
  const clock = payload.deterministic ? createDeterministicGlobals() : null;
  clock?.setNow(candles[warmupBars]?.closeTime ?? 0);
  // Nada de lo que siga, hasta acabar el bucle, debe pasar `candles` a otra función.
  const marketAt = createBacktestMarket(candles);
  const { market: _market, ...contextWithoutMarket } = payload.baseContext ?? {};

  const customIndicators = compileIndicators(payload.customIndicators, payload.timeout, clock?.globals);
  const signal = buildSignalHelpers();
  const exports = compileModule(payload.source, {
    filename: 'strategy:backtest',
    timeout: payload.timeout,
    extraContext: { signal },
    lockedGlobals: clock?.globals,
  });
  if (typeof exports.evaluate !== 'function') {
    throw new Error('La estrategia debe exportar async function evaluate(ctx)');
  }

  const params = payload.baseContext?.params || {};
  const sizingMode = ['usd', 'qty', 'pct_equity'].includes(payload.sizingMode) ? payload.sizingMode : 'usd';
  const leverage = Math.max(1, normalizeNumber(payload.leverage, 1));
  const marginMode = payload.marginMode === 'isolated' ? 'isolated' : 'cross';
  const sizeUsdBase = Math.max(0, normalizeNumber(payload.sizeUsd, normalizeNumber(params.sizeUsd, normalizeNumber(params.size, 100))));
  const tradeSizeBase = Math.max(0, normalizeNumber(payload.tradeSize, normalizeNumber(params.size, 1)));
  const pctEquity = Math.max(0.1, Math.min(100, normalizeNumber(payload.pctEquity, 10)));
  const stopLossPct = normalizePercent(payload.stopLossPct);
  const takeProfitPct = normalizePercent(payload.takeProfitPct);
  const feeRate = normalizeRateFromBps(payload.feeBps);
  const slippageRate = normalizeRateFromBps(payload.slippageBps);

  const trades = [];
  const signals = [];
  const positionSegments = [];
  const equitySeries = [];
  const drawdownSeries = [];
  let position = null;
  let realizedPnl = 0;
  let peakEquity = 0;
  // Identidad y niveles de riesgo de la posicion abierta. Van fuera de `position`
  // porque esta se copia en el contexto que ve la estrategia en cada vela.
  let positionCount = 0;
  let positionId = null;
  let riskLog = [];

  // Un tramo nuevo solo cuando el stop o el take profit cambian de precio: el
  // historial crece con los cambios de nivel, no con las velas.
  function trackRisk(time) {
    const stopPrice = position.risk?.stopPrice ?? null;
    const takeProfitPrice = position.risk?.takeProfitPrice ?? null;
    const last = riskLog[riskLog.length - 1];
    if (last && last.stopPrice === stopPrice && last.takeProfitPrice === takeProfitPrice) return;
    if (last) last.to = time;
    if (stopPrice == null && takeProfitPrice == null) return;
    riskLog.push({ from: time, to: null, stopPrice, takeProfitPrice });
  }

  function snapshotRisk(exitTime) {
    return riskLog.map((segment, index) => ({
      ...segment,
      to: index === riskLog.length - 1 && segment.to == null ? exitTime : segment.to,
    }));
  }

  function openPosition(positionSide, candle, signalMeta = {}) {
    const referencePrice = Number(candle.close);
    const fillPrice = applySlippage(referencePrice, positionSide, 'open', slippageRate);
    const sizeMultiplier = Number(signalMeta.sizeMultiplier);
    const multiplier = Number.isFinite(sizeMultiplier) && sizeMultiplier > 0 ? sizeMultiplier : 1;
    let effectiveSize;
    if (sizingMode === 'pct_equity') {
      const currentEquity = sizeUsdBase + realizedPnl;
      effectiveSize = Math.max(1, currentEquity * (pctEquity / 100)) * multiplier;
    } else {
      effectiveSize = sizeUsdBase * multiplier;
    }
    const qty = sizingMode === 'qty'
      ? tradeSizeBase * multiplier
      : effectiveSize / fillPrice;
    const sizeUsd = qty * fillPrice;
    const entryFee = sizeUsd * feeRate;

    position = {
      side: positionSide,
      entryPrice: fillPrice,
      entryTime: candle.closeTime,
      entryIndex: Number(signalMeta.candleIndex),
      qty: round(qty),
      sizeUsd: round(sizeUsd, 4),
      marginUsed: round(sizeUsd / leverage, 4),
      leverage,
      marginMode,
      entryFee: round(entryFee, 6),
      entrySlippage: round(Math.abs(fillPrice - referencePrice) * qty, 6),
      risk: null,
      partialPlan: null,
    };
    position.risk = buildPositionRisk(position, stopLossPct, takeProfitPct);
    positionCount += 1;
    positionId = `pos-${positionCount}`;
    riskLog = [];
    trackRisk(position.entryTime);

    const innerMeta = signalMeta && typeof signalMeta.meta === 'object' && signalMeta.meta ? signalMeta.meta : {};
    const partialTargetRaw = signalMeta.partialTarget ?? innerMeta.partialTarget;
    const partialTarget = Number(partialTargetRaw);
    if (Number.isFinite(partialTarget) && partialTarget > 0) {
      const requestedPercent = Number(signalMeta.partialPercent ?? innerMeta.partialPercent);
      const qtyPercent = Number.isFinite(requestedPercent) && requestedPercent > 0 && requestedPercent < 100
        ? requestedPercent
        : 50;
      const beFlagRaw = signalMeta.breakEvenAfterPartial ?? innerMeta.breakEvenAfterPartial;
      position.partialPlan = {
        targetPrice: round(partialTarget, 6),
        qtyPercent,
        breakEvenAfterPartial: beFlagRaw !== false,
        filled: false,
      };
    }
  }

  function processPartialFill(fill, candle, candleIndex) {
    if (!position) return null;
    const plan = position.partialPlan;
    if (!plan || plan.filled) return null;
    const fillPrice = applySlippage(fill.rawPrice, position.side, 'close', slippageRate);
    if (!Number.isFinite(fillPrice)) return null;
    const fraction = Math.max(0, Math.min(1, fill.qtyPercent / 100));
    const partialQty = Number(position.qty) * fraction;
    const remainQty = Number(position.qty) - partialQty;
    const direction = position.side === 'long' ? 1 : -1;
    const grossPnl = (fillPrice - Number(position.entryPrice)) * direction * partialQty;
    const exitNotional = partialQty * Number(fillPrice);
    const exitFee = exitNotional * feeRate;
    const entryFeeShare = Number(position.entryFee || 0) * fraction;
    const fees = entryFeeShare + exitFee;
    const pnl = round(grossPnl - fees, 4) || 0;
    realizedPnl += pnl;
    const slippageCost = Math.abs(fillPrice - Number(fill.rawPrice)) * partialQty;
    const entrySlippageShare = Number(position.entrySlippage || 0) * fraction;
    const trade = {
      side: position.side,
      entryPrice: round(position.entryPrice, 6),
      exitPrice: round(fillPrice, 6),
      entryTime: position.entryTime,
      exitTime: candle.closeTime,
      openedAt: position.entryTime,
      closedAt: candle.closeTime,
      qty: round(partialQty, 8),
      sizeUsd: round(partialQty * Number(position.entryPrice), 4),
      marginUsed: round((partialQty * Number(position.entryPrice)) / leverage, 4),
      leverage,
      marginMode,
      reason: 'partial_atr',
      fees: round(fees, 6) || 0,
      slippage: round(entrySlippageShare + slippageCost, 6) || 0,
      barsHeld: Math.max(1, candleIndex - Number(position.entryIndex) + 1),
      pnl,
      equity: round(realizedPnl, 4) || 0,
      equityAfter: round(realizedPnl, 4) || 0,
      meta: { kind: 'partial', partialPercent: fill.qtyPercent },
      positionId,
      riskHistory: snapshotRisk(candle.closeTime),
    };
    trades.push(trade);
    positionSegments.push({
      side: position.side,
      entryTime: position.entryTime,
      exitTime: candle.closeTime,
      entryPrice: round(position.entryPrice, 6),
      exitPrice: round(fillPrice, 6),
      pnl,
      reason: 'partial_atr',
    });

    position.qty = round(remainQty);
    position.sizeUsd = round(remainQty * Number(position.entryPrice), 4);
    position.marginUsed = round(position.sizeUsd / leverage, 4);
    position.entryFee = round(Number(position.entryFee || 0) - entryFeeShare, 6);
    position.entrySlippage = round(Number(position.entrySlippage || 0) - entrySlippageShare, 6);
    plan.filled = true;

    if (plan.breakEvenAfterPartial) {
      position.risk = position.risk || {};
      position.risk.stopPrice = round(Number(position.entryPrice));
      trackRisk(candle.closeTime);
    }
    return trade;
  }

  function closePosition(reason, rawPrice, candle, extra = {}) {
    if (!position) return null;

    const fillPrice = applySlippage(rawPrice, position.side, 'close', slippageRate);
    const direction = position.side === 'long' ? 1 : -1;
    const grossPnl = (fillPrice - Number(position.entryPrice)) * direction * Number(position.qty);
    const exitNotional = Number(position.qty) * Number(fillPrice);
    const exitFee = exitNotional * feeRate;
    const fees = Number(position.entryFee || 0) + exitFee;
    const pnl = round(grossPnl - fees, 4) || 0;
    realizedPnl += pnl;
    const exitIndex = Number(extra.candleIndex);
    const barsHeld = Math.max(1, (Number.isFinite(exitIndex) ? exitIndex : position.entryIndex) - Number(position.entryIndex) + 1);
    const trade = {
      side: position.side,
      entryPrice: round(position.entryPrice, 6),
      exitPrice: round(fillPrice, 6),
      entryTime: position.entryTime,
      exitTime: candle.closeTime,
      openedAt: position.entryTime,
      closedAt: candle.closeTime,
      qty: round(position.qty, 8),
      sizeUsd: round(position.sizeUsd, 4),
      marginUsed: round(position.marginUsed, 4),
      leverage,
      marginMode,
      reason,
      fees: round(fees, 6) || 0,
      slippage: round(Number(position.entrySlippage || 0) + (Math.abs(fillPrice - Number(rawPrice)) * Number(position.qty)), 6) || 0,
      barsHeld,
      pnl,
      equity: round(realizedPnl, 4) || 0,
      equityAfter: round(realizedPnl, 4) || 0,
      meta: clone(extra.meta || {}),
      positionId,
      riskHistory: snapshotRisk(candle.closeTime),
    };
    trades.push(trade);
    positionSegments.push({
      side: position.side,
      entryTime: position.entryTime,
      exitTime: candle.closeTime,
      entryPrice: round(position.entryPrice, 6),
      exitPrice: round(fillPrice, 6),
      pnl,
      reason,
    });
    position = null;
    positionId = null;
    riskLog = [];
    return trade;
  }

  for (let index = warmupBars; index < candles.length; index += 1) {
    const candle = candles[index];
    clock?.setNow(candle.closeTime);

    if (position && index > position.entryIndex) {
      const partialFill = resolvePartialFill(position, candle);
      if (partialFill) {
        processPartialFill(partialFill, candle, index);
      }
      if (position) {
        const riskExit = resolveRiskExit(position, candle);
        if (riskExit) {
          closePosition(riskExit.reason, riskExit.rawPrice, candle, { meta: { kind: 'risk' }, candleIndex: index });
        }
      }
    }

    const positionForCtx = position
      ? { ...position, entryBarsAgo: index - Number(position.entryIndex) }
      : null;
    const runtime = buildRuntimeContext({
      ...contextWithoutMarket,
      account: { position: positionForCtx },
      params,
    }, customIndicators, marketAt(index));
    const currentSignal = readSignal(await exports.evaluate(runtime.ctx));
    const signalType = signalToSide(currentSignal.type) || (currentSignal.type === 'close' ? 'close' : 'hold');
    const signalMeta = { ...currentSignal, candleIndex: index };
    const signalRow = {
      time: candle.time,
      closeTime: candle.closeTime,
      type: signalType,
      meta: signalMeta,
      action: 'hold',
      price: Number(candle.close),
    };

    if (signalType === 'close') {
      if (position) {
        closePosition('signal_close', candle.close, candle, { meta: signalMeta, candleIndex: index });
        signalRow.action = 'close';
      } else {
        signalRow.action = 'close_skip';
      }
    } else if (signalType === 'long' || signalType === 'short') {
      if (position && position.side === signalType) {
        signalRow.action = 'skip_same_side';
      } else {
        if (position && position.side !== signalType) {
          closePosition('signal_reverse', candle.close, candle, { meta: signalMeta, candleIndex: index });
          signalRow.action = 'reverse';
        } else {
          signalRow.action = signalType === 'long' ? 'open_long' : 'open_short';
        }
        openPosition(signalType, candle, signalMeta);
      }
    }

    signals.push(signalRow);

    const equityValue = estimateOpenEquity(realizedPnl, position, candle.close, feeRate, slippageRate);
    peakEquity = Math.max(peakEquity, equityValue);
    replacePoint(equitySeries, { time: candle.closeTime, value: equityValue });
    replacePoint(drawdownSeries, { time: candle.closeTime, value: round(peakEquity - equityValue, 4) || 0 });
  }

  if (position) {
    const lastCandle = candles[candles.length - 1];
    closePosition('end_of_range', lastCandle.close, lastCandle, {
      meta: { kind: 'range_end' },
      candleIndex: candles.length - 1,
    });
    const lastEquity = round(realizedPnl, 4) || 0;
    peakEquity = Math.max(peakEquity, lastEquity);
    replacePoint(equitySeries, { time: lastCandle.closeTime, value: lastEquity });
    replacePoint(drawdownSeries, { time: lastCandle.closeTime, value: round(peakEquity - lastEquity, 4) || 0 });
  }

  const overlays = buildOverlayResults(candles, payload.overlayRequests, customIndicators, warmupBars);

  return {
    metrics: buildBacktestMetrics(trades, equitySeries, drawdownSeries, candles.length - warmupBars),
    candles: clone(warmupBars ? candles.slice(warmupBars) : candles),
    trades,
    signals,
    positionSegments,
    equitySeries,
    drawdownSeries,
    overlays,
    assumptions: {
      entryMode: 'close_with_slippage',
      stopTpMode: 'intrabar_next_candle',
      sameCandleConflictPolicy: 'stop_first',
    },
    ...(payload.deterministic && { engineVersion: ENGINE_VERSION }),
  };
}

module.exports = {
  buildRuntimeContext,
  compileIndicators,
  compileModule,
  createBacktestMarket,
  runBacktest,
  runIndicatorValidation,
  runValidation,
};

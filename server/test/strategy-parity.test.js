/**
 * Paridad entre los tres ejecutores de una estrategia, con las mismas velas:
 *
 * - histórico: strategy-engine.core runBacktest, tal cual;
 * - vela a vela: el simulador recibe cada vela por separado y se guarda y recupera
 *   entre una y otra (snapshot/restore), como lo haría la sombra;
 * - operador: live-operator con un Hyperliquid de mentira que ejecuta al mismo
 *   precio: a mercado al cierre de la vela y los SL/TP a su precio de disparo (o a
 *   la apertura si la vela abre más allá). La estrategia recibe la posición y el
 *   capital como en bot-parity.mixin.js (strategyPosition, liveSizing).
 *
 * Sin comisiones, deslizamiento ni funding en los tres. Deben coincidir: lo que
 * responde la estrategia en cada vela, las acciones del reductor, las ejecuciones
 * (vela, lado, cantidad, precio y por qué) y los niveles de SL/TP en cada vela.
 *
 * Diferencias admitidas, con su motivo:
 * - PRICE_STEP: Hyperliquid redondea el precio de disparo a 5 cifras (formatPrice);
 *   el simulador sale al nivel exacto. Con precios de 5 cifras enteras, un SL/TP en
 *   % o un objetivo parcial de una estrategia legacy sale hasta 0,5 por debajo o por
 *   encima. Las velas tienen sus extremos en n + 0,4995: con esta semilla, el
 *   redondeo no cambia si se toca o no (no lo garantiza: un nivel con decimales
 *   entre ,4995 y ,5 lo cambiaría). Las estrategias v2 ponen niveles enteros: coinciden.
 * - partial_target_slippage: el mismo con 2 pb de deslizamiento, y el Hyperliquid de
 *   mentira ejecuta con ese mismo impacto (a 8 decimales). Así la entrada no es el
 *   cierre, y un SL/TP calculado desde el cierre y no desde la ejecución se nota.
 *   SIZE_AT_MID: el bot calcula la cantidad con el precio medio antes de enviar la
 *   orden; el histórico, con el precio ya deslizado. Con 2 pb, unos 8e-7 de 0,0039.
 * - QTY_STEP: el histórico legacy no redondea al paso del activo (no tiene límites de
 *   mercado); el operador sí. Con szDecimals 8, hasta un paso de diferencia.
 * - END_OF_RANGE: el histórico cierra al final lo que quede abierto; el operador no.
 * - SESSION: vela a vela y el operador preguntan a la estrategia en una sola sesión
 *   (como el histórico), no cargándola en cada vela como el bot. Que cargarla de
 *   nuevo con la ventana del bot (300 velas) da lo mismo se comprueba cada
 *   FRESH_EVERY velas y en la vela tras cada entrada, reducción o parcial, salvo en
 *   las partial_target: cuenta todas las velas
 *   recibidas, y el histórico le da toda la serie mientras que el bot solo le da
 *   las 300 últimas. Ahí el bot abre en otras velas: es una diferencia real entre
 *   el histórico y el bot en las estrategias legacy, pendiente de decidir.
 * - sqzmom_ema55 cuesta unos 4 ms por vela y ejecutor: se evalúan sus 300 últimas.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const core = require('../src/services/strategy-engine.core');
const { JobAbortedError, ValidationError } = require('../src/errors/app-error');
const TradingService = require('../src/services/trading.service');
const balanceCacheService = require('../src/services/balance-cache.service');
const { executeActions } = require('../src/services/lab/live-operator');
const { liveSizing, strategyPosition, toOperatorPosition } = require('../src/services/bot-parity.mixin');
const { legacyToIntents } = require('../src/strategy-runner/contract/legacy-adapter');
const { findCrossedLevel, normalizeSizing, reduceIntents } = require('../src/strategy-runner/contract/reducer');
const { createSimulator, round } = require('../src/strategy-runner/simulator');
const { formatPrice } = require('../src/utils/format');
const { STRATEGY_SOURCE: SQZMOM_SOURCE, getDefaultParams: getSqzmomParams } = require('../src/scripts/seed-sqzmom-ema55-strategy');
const {
  CUSTOM_SOURCE, EMA_SOURCE, MEAN5_INDICATOR, PARTIAL_SOURCE,
} = require('./helpers/golden-strategies');
const { createFakeExchange } = require('./helpers/fake-exchange');
const { createAsk, runValidation } = require('./helpers/strategy-engine');

const HOUR = 3_600_000;
const COUNT = 1_000;
const WARMUP = 100;
const LIVE_WINDOW = 300;
const FRESH_EVERY = 50;
const EXTREME = 0.4995;
const PRICE_STEP = 0.5;
const QTY_STEP = 1e-8;
const MARKET_LEGACY = { szDecimals: 8, minOrderUsd: 10 };
const MARKET_V2 = { szDecimals: 5, minOrderUsd: 10 };

/** Generador con semilla: las mismas velas en cada ejecución. */
function seeded(seed) {
  let value = seed >>> 0;
  return () => {
    value = (value + 0x6D2B79F5) >>> 0;
    let next = Math.imul(value ^ (value >>> 15), 1 | value);
    next = (next + Math.imul(next ^ (next >>> 7), 61 | next)) ^ next;
    return ((next ^ (next >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Velas de 1 h en torno a 50.000: cierres enteros y el resto en n + 0,4995. Un 5 %
 * abre con un hueco (1,2 % a 3,2 %) y un 4 % es muy amplia: toca el SL y el TP.
 */
function buildCandles() {
  const random = seeded(20261215);
  const start = Date.UTC(2025, 0, 1);
  let previous = 50_000;
  return Array.from({ length: COUNT }, (_, index) => {
    const roll = random();
    const isGap = roll < 0.05;
    const isWide = roll > 0.96;
    const jump = isGap ? (random() < 0.5 ? -1 : 1) * previous * (0.012 + (random() * 0.02)) : (random() - 0.5) * 0.002 * previous;
    const open = Math.floor(previous + jump) + EXTREME;
    const pull = (50_000 - previous) * 0.002;
    const close = Math.round(open + pull + ((random() - 0.5) * 0.012 * previous));
    const reach = () => Math.floor(previous * (isWide ? 0.02 + (random() * 0.015) : random() * 0.004));
    const high = Math.floor(Math.max(open, close)) + reach() + EXTREME;
    const low = Math.ceil(Math.min(open, close)) - 1 - reach() + EXTREME;
    previous = close;
    return {
      time: start + (index * HOUR), closeTime: start + ((index + 1) * HOUR) - 1, open, high, low, close, volume: 100 + index,
    };
  });
}

// Cruce de medias: en % del capital, invierte, cierra la mitad a las 5 velas y
// sube el stop detrás del precio. Guarda en `state` cuántas velas ha visto.
const V2_CROSS_SOURCE = `module.exports.data = { warmup: 40 };
module.exports.onBar = function onBar(ctx) {
  ctx.state.seen = (ctx.state.seen || 0) + 1;
  const c = ctx.candles(30);
  if (c.length < 22) return [];
  const sma = (n, back) => {
    let sum = 0;
    for (let i = c.length - n - back; i < c.length - back; i += 1) sum += c[i].close;
    return sum / n;
  };
  const close = ctx.bar.close;
  const pos = ctx.position;
  const up = sma(5, 1) <= sma(20, 1) && sma(5, 0) > sma(20, 0);
  const down = sma(5, 1) >= sma(20, 1) && sma(5, 0) < sma(20, 0);
  const enter = (side) => ({
    kind: pos ? 'reverse' : 'open',
    side,
    size: { equityPct: 30 },
    stop: Math.round(side === 'long' ? close * 0.985 : close * 1.015),
    takeProfit: Math.round(side === 'long' ? close * 1.03 : close * 0.97),
    reason: 'cruce',
  });
  if (up && (!pos || pos.side !== 'long')) return [enter('long')];
  if (down && (!pos || pos.side !== 'short')) return [enter('short')];
  if (!pos) return [];
  if (ctx.barsSinceEntry === 5) return [{ kind: 'close', fraction: 0.5, reason: 'mitad' }];
  if (ctx.barsSinceEntry > 5 && pos.stop != null) {
    const trail = Math.round(pos.side === 'long' ? close * 0.99 : close * 1.01);
    if (pos.side === 'long' ? trail > pos.stop : trail < pos.stop) return [{ kind: 'protect', stop: trail, reason: 'sigue' }];
  }
  return [];
};`;

// Ruptura con salida parcial y break-even: cierra el 40 % al ganar un 1,2 % y lleva
// el stop a la entrada; a las 40 velas, fuera.
const V2_PARTIAL_SOURCE = `module.exports.data = { warmup: 30 };
module.exports.onBar = function onBar(ctx) {
  const c = ctx.candles(25);
  if (c.length < 25) return [];
  const close = ctx.bar.close;
  const pos = ctx.position;
  if (!pos) {
    ctx.state.partial = false;
    const before = c.slice(0, -1);
    const top = Math.max(...before.map((item) => item.high));
    const bottom = Math.min(...before.map((item) => item.low));
    const enter = (side) => [{
      kind: 'open',
      side,
      size: { usd: 400 },
      stop: Math.round(side === 'long' ? close * 0.98 : close * 1.02),
      takeProfit: Math.round(side === 'long' ? close * 1.04 : close * 0.96),
      reason: 'ruptura',
    }];
    if (close > top) return enter('long');
    if (close < bottom) return enter('short');
    return [];
  }
  const gain = pos.side === 'long' ? (close / pos.entryPrice) - 1 : 1 - (close / pos.entryPrice);
  if (!ctx.state.partial && gain > 0.012) {
    ctx.state.partial = true;
    return [{ kind: 'close', fraction: 0.4, reason: 'parcial' }, { kind: 'protect', stop: pos.entryPrice, reason: 'break_even' }];
  }
  if (ctx.barsSinceEntry >= 40) return [{ kind: 'close', reason: 'tiempo' }];
  return [];
};`;

// Más velas en posición de las que carga el bot: sale por tiempo a las 350.
const V2_LONG_HOLD_SOURCE = `module.exports.data = { warmup: 20 };
module.exports.onBar = function onBar(ctx) {
  if (!ctx.position) return [{ kind: 'open', side: 'long', size: { usd: 300 }, reason: 'entra' }];
  if (ctx.barsSinceEntry >= 350) return [{ kind: 'close', reason: 'tiempo' }];
  return [];
};`;

const LEGACY = { contract: 'legacy', market: MARKET_LEGACY, priceTolerance: PRICE_STEP, qtyTolerance: QTY_STEP };
const V2 = { contract: 'v2', market: MARKET_V2, priceTolerance: 0, qtyTolerance: 0 };

const CASES = {
  ema_9_21: { ...LEGACY, source: EMA_SOURCE, bot: { sizingMode: 'usd', sizeUsd: 100, leverage: 1 } },
  sqzmom_ema55: {
    ...LEGACY, warmup: 700, source: SQZMOM_SOURCE, params: getSqzmomParams(), bot: { sizingMode: 'usd', sizeUsd: 100, leverage: 2 },
  },
  partial_target_sl_tp: {
    ...LEGACY,
    source: PARTIAL_SOURCE,
    fresh: false,
    bot: {
      sizingMode: 'usd', sizeUsd: 200, leverage: 3, stopLossPct: 1.5, takeProfitPct: 2,
    },
  },
  partial_target_slippage: {
    ...LEGACY,
    // El redondeo de Hyperliquid del disparo, más el impacto sobre él.
    priceTolerance: PRICE_STEP * (1 + (2 / 10_000)),
    qtyTolerance: 1e-6, // SIZE_AT_MID
    source: PARTIAL_SOURCE,
    fresh: false,
    slippageBps: 2,
    bot: {
      sizingMode: 'usd', sizeUsd: 200, leverage: 3, stopLossPct: 1.5, takeProfitPct: 2,
    },
  },
  custom_indicator: {
    ...LEGACY, source: CUSTOM_SOURCE, indicators: [MEAN5_INDICATOR], bot: { sizingMode: 'pct_equity', pctEquity: 20, leverage: 1 },
  },
  v2_cross: { ...V2, source: V2_CROSS_SOURCE, bot: { sizingMode: 'usd', sizeUsd: 1_000, leverage: 2 } },
  v2_partial_break_even: { ...V2, source: V2_PARTIAL_SOURCE, bot: { sizingMode: 'usd', sizeUsd: 1_000, leverage: 2 } },
  v2_long_hold: {
    ...V2, source: V2_LONG_HOLD_SOURCE, timeExits: 2, bot: { sizingMode: 'usd', sizeUsd: 1_000, leverage: 1 },
  },
};

const isV2 = (spec) => spec.contract === 'v2';
const warmupOf = (spec) => spec.warmup ?? WARMUP;
// El capital inicial del histórico: sizeUsd, o 100 si no lo hay.
const baseEquity = (spec) => spec.bot.sizeUsd ?? 100;

function payloadOf(spec, candles) {
  const { bot } = spec;
  return {
    source: spec.source,
    ...(isV2(spec) && { contract: 'v2', market: spec.market }),
    baseContext: { market: { candles }, account: { position: null }, params: spec.params ?? {} },
    customIndicators: spec.indicators ?? [],
    sizingMode: bot.sizingMode,
    sizeUsd: bot.sizeUsd,
    pctEquity: bot.pctEquity,
    leverage: bot.leverage,
    stopLossPct: bot.stopLossPct,
    takeProfitPct: bot.takeProfitPct,
    feeBps: 0,
    slippageBps: spec.slippageBps ?? 0,
    warmupBars: warmupOf(spec),
  };
}

/** Lo que el histórico da al simulador (strategy-engine.core runBacktest), con estos valores. */
function simulatorSizing(spec) {
  const { bot } = spec;
  const sizing = isV2(spec)
    ? { contract: 'v2', ...bot, ...spec.market }
    : { contract: 'legacy', ...bot, sizeUsd: baseEquity(spec), tradeSize: 1, pctEquity: bot.pctEquity ?? 10 };
  const { leverage: _leverage, ...rest } = sizing;
  return { ...normalizeSizing(rest), equity: baseEquity(spec), leverage: bot.leverage, marginMode: 'cross' };
}

/** Un `ask` que anota lo que responde la estrategia en cada vela. */
function recordingAsk() {
  const ask = createAsk();
  const replies = [];
  const recorded = async (type, message, options) => {
    const reply = await ask(type, message, options);
    if (type === 'evaluate') replies.push(reply.signal ?? { intents: reply.intents, state: reply.state, plots: reply.plots });
    return reply;
  };
  return { ask: recorded, replies };
}

/** La estrategia en una sesión: carga una vez y recibe cada vela al cerrarse. */
async function openSession(spec, candles, ask) {
  const payload = payloadOf(spec, candles);
  const definition = await core.loadDefinition(ask, payload, {
    now: candles[warmupOf(spec)].closeTime,
    ...(!isV2(spec) && { context: { params: spec.params ?? {} } }),
  });
  const onBar = isV2(spec) && core.createBarSession(ask, { definition, params: spec.params ?? {} });
  return {
    definition,
    visible: (index) => (index === warmupOf(spec) ? candles.slice(0, index + 1) : [candles[index]]),
    onBar,
  };
}

const viaOf = (reason) => ({ stop_loss: 'sl', take_profit: 'tp', partial_atr: 'partial' }[reason] ?? 'market');

/** Entradas y salidas de las operaciones del simulador, en orden. */
function simulatorEvents(trades, indexOf) {
  const events = [];
  for (const trade of trades) {
    events.push({
      index: indexOf(trade.entryTime), type: 'open', side: trade.side, qty: trade.qty, price: trade.entryPrice, via: 'market',
    });
    for (const fill of trade.fills ?? [{ ...trade, time: trade.exitTime, price: trade.exitPrice }]) {
      if (fill.reason === 'end_of_range') continue;
      events.push({
        index: indexOf(fill.time), type: 'exit', side: trade.side, qty: fill.qty, price: fill.price, via: viaOf(fill.reason), entryPrice: trade.entryPrice,
      });
    }
  }
  // Al invertir, la salida va antes que la entrada de la misma vela.
  return events.sort((a, b) => (a.index - b.index) || ((a.type === 'open') - (b.type === 'open')));
}

async function runHistorical(spec, candles) {
  const { ask, replies } = recordingAsk();
  const result = await core.runBacktest(payloadOf(spec, candles), ask);
  return { replies, result };
}

/** El simulador vela a vela, guardado y recuperado en cada una. */
async function runStepped(spec, candles) {
  const { ask, replies } = recordingAsk();
  const session = await openSession(spec, candles, ask);
  const sizing = simulatorSizing(spec);
  const costs = { slippageRate: (spec.slippageBps ?? 0) / 10_000 };
  const fresh = () => createSimulator({ sizing, costs, firstIndex: warmupOf(spec) });
  const trades = [];
  const steps = [];
  const touches = [];
  let saved = null;
  for (let index = warmupOf(spec); index < candles.length; index += 1) {
    const candle = candles[index];
    const simulator = fresh();
    if (saved) simulator.restore(saved);
    const touch = touchOf(simulator.position, candle);
    if (touch) touches.push({ index, ...touch });
    trades.push(...simulator.onCandle(candle));
    const { position } = simulator;
    let intents;
    let meta;
    if (isV2(spec)) {
      ({ intents } = await session.onBar({
        candles: session.visible(index).slice(-session.definition.data.warmup),
        position: position && {
          side: position.side,
          qty: position.qty,
          entryPrice: position.entryPrice,
          entryTime: position.entryTime,
          stop: position.risk.stopPrice,
          takeProfit: position.risk.takeProfitPrice,
        },
        equity: round(baseEquity(spec) + simulator.estimatePnl(candle.close), 4),
        barsSinceEntry: position ? index - position.entryIndex : null,
      }));
    } else {
      const reply = await ask('evaluate', {
        candles: session.visible(index),
        account: { position: position && { ...position, entryBarsAgo: index - position.entryIndex } },
        now: candle.closeTime,
      });
      const signal = reply.signal && typeof reply.signal === 'object' ? structuredClone(reply.signal) : { type: 'hold' };
      intents = legacyToIntents(signal, position);
      meta = { ...signal, candleIndex: index };
    }
    const { actions, rejected } = simulator.reduce(intents, candle);
    const { failed, trades: closed } = simulator.apply(actions, candle, meta);
    trades.push(...closed);
    const risk = simulator.position?.risk;
    steps.push({
      index, actions, rejected, failed, levels: risk ? { stop: risk.stopPrice, takeProfit: risk.takeProfitPrice } : null,
    });
    saved = simulator.snapshot();
  }
  const last = fresh();
  last.restore(saved);
  trades.push(...last.closeAll('end_of_range', candles[candles.length - 1], { kind: 'range_end' }));
  return {
    replies, trades, steps, touches,
  };
}

/**
 * La vela toca a la vez el stop y un objetivo (TP o parcial) sin hueco: debe
 * ganar el stop. Devuelve { kind } o null.
 */
function touchOf(position, candle) {
  if (!position) return null;
  const { side, risk, partialPlan } = position;
  const target = partialPlan && !partialPlan.filled ? partialPlan.targetPrice : risk.takeProfitPrice;
  const atOpen = findCrossedLevel({ stop: risk.stopPrice, takeProfit: target }, side, candle.open);
  if (atOpen) return { kind: 'gap' };
  const [worst, best] = side === 'long' ? [candle.low, candle.high] : [candle.high, candle.low];
  const stopHit = findCrossedLevel({ stop: risk.stopPrice }, side, worst) !== null;
  const targetHit = target != null && findCrossedLevel({ takeProfit: target }, side, best) !== null;
  return stopHit && targetHit ? { kind: 'both' } : null;
}

/** El bot con el operador y un Hyperliquid de mentira que ejecuta al precio dado. */
async function runOperator(t, spec, candles) {
  t.mock.method(balanceCacheService, 'refreshSnapshot', async () => {});
  const { ask, replies } = recordingAsk();
  const session = await openSession(spec, candles, ask);
  const exchange = createFakeExchange({
    asset: 'ETH',
    szDecimals: spec.market.szDecimals,
    mid: candles[warmupOf(spec)].close,
    impact: (spec.slippageBps ?? 0) / 10_000,
    exactPrices: Boolean(spec.slippageBps),
  });
  const trading = new TradingService(1, { id: 3, alias: 'bots' }, exchange.hl, { notifyTradeOpen() {}, notifyTradeClose() {} });
  const market = await trading.getMarketLimits({ asset: 'ETH' });
  assert.deepEqual(market, spec.market);
  const bot = {
    id: 77, accountId: 3, asset: 'ETH', marginMode: 'cross', ...spec.bot,
  };
  const contract = isV2(spec) ? 'v2' : 'legacy';
  const store = { state: null, managed: null };
  const hooks = {
    save: async (state) => { store.state = structuredClone(state); },
    setManaged: async (record) => { store.managed = record; },
    beginEntry: async ({ record }) => { store.managed = record; return true; },
    readPosition: async () => exchange.position(),
  };
  const fills = exchange.state.fills;
  const steps = [];
  let strategyState = {};

  // La cuenta como la ve el bot: capital inicial, lo cerrado y lo abierto al precio.
  const equityAt = (price) => {
    const held = exchange.state.position;
    const gross = held ? (price - held.entryPx) * (held.side === 'long' ? 1 : -1) * held.qty : 0;
    return round(baseEquity(spec) + exchange.state.realizedPnl + gross, 4);
  };
  const accountPosition = () => {
    const held = exchange.position();
    return held && {
      asset: 'ETH', side: held.side, size: held.qty, entryPrice: held.entryPrice,
    };
  };
  const setPrice = (price) => {
    exchange.state.mid = price;
    exchange.state.mark = price;
  };
  const operate = (candle, actions, extra = {}) => executeActions({
    bot,
    actions,
    candle,
    trading,
    position: toOperatorPosition(accountPosition(), store.managed),
    market,
    equity: equityAt(exchange.state.mid),
    managed: store.managed,
    state: store.state,
    hooks,
    ...extra,
  });

  const partialCloid = () => {
    const partial = store.state?.protection?.partial;
    return partial && !partial.filled ? partial.ref?.cloid ?? null : null;
  };
  const trigger = (kind) => exchange.state.triggers.find((item) => (kind === 'partial'
    ? item.cloid === partialCloid()
    : item.kind === kind && item.cloid !== partialCloid()));
  const fire = (item, price, via) => {
    exchange.fire((other) => other === item, { price });
    fills[fills.length - 1].kind = via;
  };

  /** Lo que hace Hyperliquid durante la vela, en el orden del simulador. */
  async function duringCandle(candle) {
    const held = exchange.position();
    if (!held) return;
    const { side } = held;
    const crosses = (level, price, kind) => level != null && findCrossedLevel({ [kind]: level }, side, price) !== null;
    // El bot ve la parcial ejecutada y pasa el SL/TP al resto, al precio de entonces.
    const afterPartial = async (price) => {
      setPrice(price);
      await operate(candle, [], { pendingOnly: true });
    };
    const sl = trigger('sl');
    const tp = trigger('tp');
    const partial = trigger('partial');
    const atOpen = findCrossedLevel({ stop: sl?.triggerPx, takeProfit: tp?.triggerPx }, side, candle.open);
    if (atOpen) return fire(atOpen === 'stop' ? sl : tp, candle.open, atOpen === 'stop' ? 'sl' : 'tp');
    if (partial && crosses(partial.triggerPx, candle.open, 'takeProfit')) {
      fire(partial, candle.open, 'partial');
      await afterPartial(candle.open);
    }
    const [worst, best] = side === 'long' ? [candle.low, candle.high] : [candle.high, candle.low];
    const stopInside = () => {
      const item = trigger('sl');
      if (!item || !crosses(item.triggerPx, worst, 'stop')) return false;
      fire(item, item.triggerPx, 'sl');
      return true;
    };
    if (stopInside()) return null;
    const target = trigger('partial');
    if (target && crosses(target.triggerPx, best, 'takeProfit')) {
      fire(target, target.triggerPx, 'partial');
      await afterPartial(target.triggerPx);
      if (!exchange.position() || stopInside()) return null;
    }
    const takeProfit = trigger('tp');
    if (takeProfit && crosses(takeProfit.triggerPx, best, 'takeProfit')) fire(takeProfit, takeProfit.triggerPx, 'tp');
    return null;
  }

  let tagged = 0;
  let changedLast = false;
  let freshChecks = 0;
  for (let index = warmupOf(spec); index < candles.length; index += 1) {
    const candle = candles[index];
    await duringCandle(candle);
    // Sin posición en Hyperliquid, el bot da por cerrada la suya (bot-managed-position).
    if (!exchange.position()) store.managed = null;
    setPrice(candle.close);

    const held = accountPosition();
    const closedCandles = candles.slice(0, index + 1);
    // Como el bot: solo las últimas velas (BASE_CANDLES o el calentamiento de la v2).
    const liveWindow = closedCandles.slice(-Math.max(LIVE_WINDOW, session.definition?.data.warmup ?? 0));
    const seen = strategyPosition({
      contract, position: held, managed: store.managed, protection: store.state?.protection, closedCandles: liveWindow, interval: HOUR,
    });
    // Recargarla también justo después de una entrada, una reducción o una parcial.
    const isFreshCandle = (index - warmupOf(spec)) % FRESH_EVERY === 0
      || fills.slice(tagged).some(({ kind }) => kind === 'partial') || changedLast;
    const equity = equityAt(candle.close);
    let intents;
    if (isV2(spec)) {
      const before = strategyState;
      const result = await session.onBar({
        candles: session.visible(index).slice(-session.definition.data.warmup),
        position: seen.position,
        equity,
        barsSinceEntry: seen.barsSinceEntry,
      });
      ({ intents } = result);
      strategyState = result.state;
      if (spec.fresh !== false && isFreshCandle) {
        const again = await runValidation({
          contract: 'v2',
          source: spec.source,
          context: {
            market: { candles: closedCandles.slice(-Math.max(LIVE_WINDOW, session.definition.data.warmup)) },
            position: seen.position,
            equity,
            barsSinceEntry: seen.barsSinceEntry,
            params: spec.params ?? {},
            state: before,
          },
        });
        assert.deepEqual({ intents: again.intents, state: again.state }, { intents, state: strategyState }, `vela ${index}: cargada de nuevo`);
        freshChecks += 1;
      }
    } else {
      const reply = await ask('evaluate', { candles: session.visible(index), account: { position: seen.position }, now: candle.closeTime });
      if (spec.fresh !== false && isFreshCandle) {
        const again = await runValidation({
          source: spec.source,
          customIndicators: spec.indicators ?? [],
          context: { market: { candles: closedCandles.slice(-LIVE_WINDOW) }, account: { position: seen.position }, params: spec.params ?? {} },
        });
        assert.deepEqual(again.signal, reply.signal, `vela ${index}: cargada de nuevo`);
        freshChecks += 1;
      }
      intents = legacyToIntents(reply.signal, held && { side: held.side });
    }

    const { actions, rejected } = reduceIntents(held && { side: held.side }, intents, liveSizing(bot, {
      contract, price: Number(candle.close), equity, market,
    }));
    const result = await operate(candle, actions);
    changedLast = fills.length > tagged;
    for (const fill of fills.slice(tagged)) fill.index = index;
    tagged = fills.length;
    const protection = store.state?.protection;
    const position = exchange.position();
    steps.push({
      index,
      actions,
      rejected,
      failed: result.failed,
      levels: position && protection ? { stop: protection.stop, takeProfit: protection.takeProfit } : null,
      position,
      triggers: exchange.state.triggers.filter((item) => item.cloid !== partialCloid()),
      warnings: result.results.filter((item) => item.status === 'warning'),
    });
  }

  const events = [];
  let entry = null;
  for (const fill of fills) {
    const side = fill.isBuy === fill.opening ? 'long' : 'short';
    if (fill.opening) entry = fill.price;
    events.push({
      index: fill.index,
      type: fill.opening ? 'open' : 'exit',
      side,
      qty: fill.qty,
      price: fill.price,
      via: fill.kind,
      ...(!fill.opening && { entryPrice: entry }),
    });
  }
  return {
    replies, steps, events, freshChecks,
  };
}

function assertClose(actual, expected, tolerance, message) {
  if (tolerance === 0) assert.equal(actual, expected, message);
  else assert.ok(Math.abs(actual - expected) <= tolerance + 1e-9, `${message}: ${actual} frente a ${expected}`);
}

function assertSameEvents(actual, expected, spec) {
  assert.equal(actual.length, expected.length, 'el mismo número de ejecuciones');
  expected.forEach((event, at) => {
    const other = actual[at];
    const where = `ejecución ${at} (vela ${event.index})`;
    assert.deepEqual(
      { index: other.index, type: other.type, side: other.side, via: other.via },
      { index: event.index, type: event.type, side: event.side, via: event.via },
      where,
    );
    assertClose(other.qty, event.qty, spec.qtyTolerance, `${where}: cantidad`);
    // A mercado, al cierre: el mismo precio. Un SL/TP legacy, redondeado por Hyperliquid.
    assertClose(other.price, event.price, event.via === 'market' ? 0 : spec.priceTolerance, `${where}: precio`);
  });
}

const candles = buildCandles();
const indexOf = (time) => candles.findIndex((candle) => candle.closeTime === time);
const coverage = {
  gaps: 0, both: 0, partials: 0, breakEven: 0, reduces: 0, protects: 0, reverses: 0,
};

test('las velas: con huecos, velas que tocan SL y TP a la vez, y precios de 5 cifras', () => {
  assert.equal(candles.length, COUNT);
  assert.ok(candles.every(({ close }) => Number.isInteger(close) && close >= 10_000 && close < 99_999));
  assert.ok(candles.every((candle) => candle.low <= Math.min(candle.open, candle.close) && candle.high >= Math.max(candle.open, candle.close)));
  assert.ok(candles.every(({ open, high, low }) => [open, high, low].every((price) => Math.abs((price % 1) - EXTREME) < 1e-6)));
});

for (const [name, spec] of Object.entries(CASES)) {
  test(`paridad ${name}: histórico, vela a vela y operador`, async (t) => {
    const historical = await runHistorical(spec, candles);
    const stepped = await runStepped(spec, candles);
    const operator = await runOperator(t, spec, candles);

    // 1. Lo que responde la estrategia en cada vela.
    assert.equal(historical.replies.length, COUNT - warmupOf(spec));
    assert.ok(historical.result.trades.length >= 3, `${historical.result.trades.length} operaciones`);
    assert.deepEqual(stepped.replies, historical.replies, 'vela a vela: las mismas respuestas');
    assert.deepEqual(operator.replies, historical.replies, 'operador: las mismas respuestas');

    // 2. Las acciones del reductor.
    if (isV2(spec)) {
      const fromHistorical = historical.result.signals.map(({ meta }) => meta.actions);
      assert.deepEqual(stepped.steps.map(({ actions }) => actions), fromHistorical);
    }
    operator.steps.forEach((step, at) => {
      const expected = stepped.steps[at];
      assert.deepEqual(
        { actions: step.actions, rejected: step.rejected },
        { actions: expected.actions, rejected: expected.rejected },
        `vela ${step.index}: las mismas acciones`,
      );
      assert.deepEqual(step.failed, [], `vela ${step.index}: el operador no falla`);
      assert.deepEqual(step.warnings, [], `vela ${step.index}: sin avisos`);
      assert.deepEqual(expected.failed, [], `vela ${step.index}: el simulador no falla`);
    });

    // 3. Las operaciones: el histórico y vela a vela, idénticas.
    assert.deepEqual(stepped.trades, historical.result.trades);

    // 4. Las ejecuciones del operador, las del simulador (sin el cierre al final).
    const expectedEvents = simulatorEvents(stepped.trades, indexOf);
    assertSameEvents(operator.events, expectedEvents, spec);
    if (spec.timeExits) {
      const exits = expectedEvents.filter(({ type, via }) => type === 'exit' && via === 'market');
      assert.ok(exits.length >= spec.timeExits, `salidas por tiempo: ${exits.length}`);
    }
    if (spec.fresh !== false) assert.ok(operator.freshChecks >= 15, `recargas: ${operator.freshChecks}`);

    // 5. Los niveles en cada vela, y en Hyperliquid redondeados y por toda la posición.
    operator.steps.forEach((step, at) => {
      const expected = stepped.steps[at].levels;
      const where = `vela ${step.index}`;
      assert.equal(Boolean(step.levels), Boolean(expected), `${where}: con o sin posición`);
      if (!expected) return;
      assert.deepEqual(step.levels, expected, `${where}: SL/TP`);
      const placed = Object.fromEntries(step.triggers.map((item) => [item.kind, item]));
      for (const [kind, level] of [['sl', expected.stop], ['tp', expected.takeProfit]]) {
        if (level == null) {
          assert.equal(placed[kind], undefined, `${where}: sin ${kind}`);
          continue;
        }
        assert.equal(placed[kind]?.triggerPx, Number(formatPrice(level)), `${where}: ${kind} en Hyperliquid`);
        assert.equal(placed[kind].size, step.position.qty, `${where}: ${kind} por toda la posición`);
      }
      assert.equal(step.triggers.length, Object.keys(placed).length, `${where}: un solo SL y un solo TP`);
    });

    // Lo que ha pasado, para comprobar abajo que se ha probado cada caso.
    for (const { index, kind } of stepped.touches) {
      const exits = expectedEvents.filter((event) => event.index === index && event.type === 'exit');
      if (kind === 'both') {
        coverage.both += 1;
        assert.equal(exits[0]?.via, 'sl', `vela ${index}: SL y objetivo tocados, gana el stop`);
      } else {
        coverage.gaps += 1;
        // A la apertura, con el deslizamiento si lo hay.
        const slip = (candles[index].open * (spec.slippageBps ?? 0)) / 10_000;
        assert.ok(Math.abs(exits[0].price - candles[index].open) <= slip + 1e-6, `vela ${index}: el hueco se ejecuta a la apertura`);
      }
    }
    for (const event of expectedEvents) {
      if (event.via === 'partial') coverage.partials += 1;
      if (event.type === 'exit' && event.via === 'sl' && event.price === event.entryPrice) coverage.breakEven += 1;
    }
    for (const { actions } of stepped.steps) {
      coverage.reduces += actions.filter(({ type }) => type === 'reduce').length;
      coverage.protects += actions.filter(({ type }) => type === 'set_protection').length;
      coverage.reverses += actions.some(({ type }) => type === 'close') && actions.some(({ type }) => type === 'open') ? 1 : 0;
    }
  });
}

test('la prueba cubre huecos, SL y TP en la misma vela, parciales y break-even', () => {
  assert.ok(coverage.gaps >= 1, `huecos: ${coverage.gaps}`);
  assert.ok(coverage.both >= 1, `SL y objetivo en la misma vela: ${coverage.both}`);
  assert.ok(coverage.partials >= 1, `salidas parciales legacy: ${coverage.partials}`);
  assert.ok(coverage.breakEven >= 2, `salidas en break-even: ${coverage.breakEven}`);
  assert.ok(coverage.reduces >= 2, `cierres de una parte (v2): ${coverage.reduces}`);
  assert.ok(coverage.protects >= 2, `cambios de stop (v2): ${coverage.protects}`);
  assert.ok(coverage.reverses >= 1, `inversiones: ${coverage.reverses}`);
});

test('el histórico avisa si la estrategia decidiría otra cosa con las velas que tendrá en vivo', async () => {
  const counted = { ...CASES.partial_target_sl_tp, warmup: 100 };
  const messages = [];
  const ask = createAsk({ onMessage: (message) => messages.push(message.op) });
  const result = await core.runBacktest({ ...payloadOf(counted, candles), liveWindowCheck: true }, ask);
  assert.equal(result.warnings.length, 1);
  const [warning] = result.warnings;
  assert.equal(warning.message, 'Esta estrategia usa más historial del que tendrá en vivo; en vivo puede abrir en otras velas.');
  assert.ok(warning.checked > 12 && warning.checked <= 20, `${warning.checked} velas repetidas`);
  assert.ok(warning.differing >= 1);
  assert.equal(warning.window, LIVE_WINDOW);
  // Acotado: una carga por vela repetida, y las mismas operaciones que sin la comprobación.
  assert.equal(messages.filter((op) => op === 'load').length, 1 + warning.checked);
  const plain = await core.runBacktest(payloadOf(counted, candles), createAsk());
  assert.equal(plain.warnings, undefined);
  assert.deepEqual(result.trades, plain.trades);

  // Lo marca: sin aviso no es lo mismo que sin comprobar.
  assert.equal(result.liveWindowChecked, true);
  assert.equal(plain.liveWindowChecked, undefined);

  // Las que solo miran las últimas velas no avisan, pero quedan comprobadas.
  for (const name of ['custom_indicator']) {
    const quiet = await core.runBacktest({ ...payloadOf(CASES[name], candles), liveWindowCheck: true }, createAsk());
    assert.equal(quiet.warnings, undefined, name);
    assert.equal(quiet.liveWindowChecked, true, name);
  }
});

test('la comprobación de la ventana no convierte un trabajo parado en un aviso', async () => {
  const counted = { ...CASES.partial_target_sl_tp, warmup: 100 };
  class Gone extends Error {}
  for (const failure of [() => new JobAbortedError(), () => new Gone('sin estrategia'), () => new ValidationError('El resultado del script supera el máximo')]) {
    let loads = 0;
    let asked = 0;
    const real = createAsk();
    // La primera carga es la del histórico; desde la segunda, la comprobación.
    const ask = async (op, ...rest) => {
      if (op === 'load') loads += 1;
      if (loads > 1) {
        asked += 1;
        throw failure();
      }
      return real(op, ...rest);
    };
    await assert.rejects(core.runBacktest({ ...payloadOf(counted, candles), liveWindowCheck: true }, ask), failure().constructor);
    assert.equal(asked, 1, 'se para en la primera, sin repetir las 20');
  }
  // Un fallo del propio script sí cuenta como «decide otra cosa».
  let loads = 0;
  const real = createAsk();
  const failing = async (op, ...rest) => {
    if (op === 'load') loads += 1;
    if (loads > 1 && op === 'evaluate') throw new Error('TypeError: no hay tantas velas');
    return real(op, ...rest);
  };
  const result = await core.runBacktest({ ...payloadOf(counted, candles), liveWindowCheck: true }, failing);
  assert.equal(result.warnings[0].differing, result.warnings[0].checked);
});

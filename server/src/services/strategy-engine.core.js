/**
 * Motor: recorre las velas, simula la posición y calcula el resultado. No ejecuta
 * código de usuario: se lo pide vela a vela al proceso de la estrategia con `ask`
 * (strategy-client.js) y trata lo que contesta como dato no fiable.
 */
const { ENGINE_VERSION } = require('../strategy-runner/engine-version');
const { BUILTIN_INDICATORS } = require('./indicator-library');
const { RESULT_LIMITS, tooLarge } = require('../strategy-runner/safe-json');
const { legacyToIntents } = require('../strategy-runner/contract/legacy-adapter');
const { readDefinition, resolveParams } = require('../strategy-runner/contract/params');
const { MESSAGES } = require('../strategy-runner/contract/intents');
const {
  checkAction, findCrossedLevel, normalizeSizing, planReduction, reduceIntents, resolveLevel, resolveOpenSize, splitQuantity,
} = require('../strategy-runner/contract/reducer');
const { MAX_STATE_BYTES } = require('../strategy-runner/contract/runtime-v2');
const { createSeriesCursor } = require('../strategy-runner/contract/series-view');
const { StrategyGoneError } = require('../strategy-runner/strategy-client');

const DEFAULT_PRECISION = 8;
// Tramos de SL/TP que se guardan por operación: los últimos.
const MAX_RISK_SEGMENTS = 1_000;

function round(value, digits = DEFAULT_PRECISION) {
  if (value == null || Number.isNaN(Number(value))) return null;
  return Number(Number(value).toFixed(digits));
}

function clone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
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

/**
 * Los propios los calcula el proceso de la estrategia, cuando ya no queda nada que
 * decidir: reciben la serie entera.
 */
async function buildOverlayResults(candles, overlayRequests, { ask, indicators = [] }, warmupBars) {
  if (!Array.isArray(overlayRequests) || !overlayRequests.length) return [];

  const buildOne = async (request, index) => {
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
        if (!indicators.some((indicator) => indicator.slug === slug)) throw new Error(`Indicador custom no encontrado: ${slug}`);
        ({ output } = await ask('compute', { slug, input: candles, params: request?.params || {} }, { limits: 'backtest' }));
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
      if (error instanceof StrategyGoneError) throw error;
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
  };

  const results = [];
  for (const [index, request] of overlayRequests.entries()) results.push(await buildOne(request, index));
  return results;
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

/** Lo que necesita el proceso de la estrategia para compilar. Nada más de `payload`. */
function loadStrategy(ask, payload, extra = {}) {
  const { source, contract, customIndicators: indicators, timeout, deterministic } = payload;
  return ask('load', { source, contract, indicators, timeout, deterministic: Boolean(deterministic), ...extra });
}

/**
 * Compila la estrategia y comprueba su contrato. `v2` solo se acepta si lo pide
 * quien llama: un bot que no sepa ejecutarlo lo tomaría por un hold continuo.
 */
async function loadDefinition(ask, payload, extra) {
  const { description } = await loadStrategy(ask, payload, extra);
  if (payload.contract !== 'v2') {
    if (description?.hasEvaluate !== true) throw new Error('La estrategia debe exportar async function evaluate(ctx)');
    return null;
  }
  const definition = readDefinition(description);
  if (definition.contract !== 'v2') throw new Error('La estrategia debe exportar onBar(ctx)');
  return definition;
}

async function runDescription(payload, ask) {
  const { description } = await loadStrategy(ask, { ...payload, deterministic: true }, { now: 0 });
  return readDefinition(description);
}

/** Lo que una estrategia legacy ve en `ctx` además de las velas y la posición. */
function restContext({ market: _market, account: _account, ...rest } = {}) {
  return rest;
}

/** Series de `data.extra`, en el mismo orden en que se declaran. */
function openExtraSeries({ data }, series = []) {
  return data.extra.map(({ asset, timeframe }, index) => {
    const found = series[index];
    if (!Array.isArray(found?.candles) || found.timeframe !== timeframe || (found.asset ?? null) !== (asset ?? null)) {
      throw new Error(`Faltan las velas de ${asset ? `${asset} ` : ''}${timeframe} que declara data.extra`);
    }
    return createSeriesCursor(found.candles);
  });
}

/** Pregunta a una estrategia `v2` en cada vela. Valida su estado y sus líneas. */
function createBarSession(ask, { definition, params, extraSeries, state = {} }) {
  const cursors = openExtraSeries(definition, extraSeries);
  let setup = { definition, params: resolveParams(definition.params, params) };
  let savedState = JSON.stringify(state);

  function readState(text) {
    if (typeof text !== 'string' || Buffer.byteLength(text) > MAX_STATE_BYTES) throw new Error('La estrategia devolvió un state no válido');
    const value = JSON.parse(text);
    if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('La estrategia devolvió un state no válido');
    return value;
  }

  function readPlots(plots) {
    const entries = Object.entries(plots ?? {});
    const isValid = ([name, value]) => Object.hasOwn(definition.plots, name) && typeof value === 'number';
    if (!entries.every(isValid)) throw new Error('La estrategia devolvió una línea no válida');
    return entries;
  }

  return async function onBar({ candles, position, equity, barsSinceEntry }) {
    const { closeTime } = candles[candles.length - 1];
    const reply = await ask('evaluate', {
      candles,
      extra: cursors.map((cursor) => cursor.advance(closeTime).slice(-definition.data.warmup)),
      position,
      equity,
      barsSinceEntry,
      state: savedState,
      now: closeTime,
      ...(setup && { setup }),
    });
    setup = null;
    const result = { intents: reply.intents, state: readState(reply.state), plots: readPlots(reply.plots) };
    savedState = reply.state;
    return result;
  };
}

async function runV2Validation(payload, ask) {
  const { market, position = null, equity = null, barsSinceEntry = null, params, state, extraSeries } = payload.context ?? {};
  const candles = market?.candles;
  if (!Array.isArray(candles) || !candles.length) throw new Error('No hay velas para evaluar la estrategia');
  const definition = await loadDefinition(ask, payload, { now: candles[candles.length - 1].closeTime });
  const onBar = createBarSession(ask, { definition, params, extraSeries, state });
  const result = await onBar({ candles: candles.slice(-definition.data.warmup), position, equity, barsSinceEntry });
  return {
    contract: 'v2',
    intents: result.intents,
    state: result.state,
    plots: Object.fromEntries(result.plots),
    diagnostics: { candles: candles.length, positionSide: position?.side || null },
  };
}

/** Una sola evaluación: la del editor al guardar y la de un bot en cada vela. */
async function runValidation(payload, ask) {
  if (payload.contract === 'v2') return runV2Validation(payload, ask);
  const { context } = payload;
  await loadDefinition(ask, payload, { now: 0, context: restContext(context) });
  const candles = context?.market?.candles;
  const { signal } = await ask('evaluate', { candles: candles ?? [], account: context?.account, now: 0 });
  return {
    signal,
    diagnostics: {
      candles: Array.isArray(candles) ? candles.length : 0,
      positionSide: context?.account?.position?.side || null,
    },
  };
}

async function runIndicatorValidation(payload, ask) {
  const slug = payload.slug || 'validate';
  try {
    await ask('load', { indicators: [{ slug, scriptSource: payload.source }], timeout: payload.timeout, now: 0 });
  } catch (error) {
    if (error.message.startsWith(`El indicador ${slug} debe exportar`)) throw new Error('El indicador debe exportar function compute(input, params)');
    throw error;
  }
  const { output } = await ask('compute', { slug, input: payload.input, params: payload.params || {} }, { limits: 'indicator' });
  return { sample: output };
}

/** Señal de una vela `v2`, para la lista y la gráfica: lo último que cambió la posición. */
function describeActions(actions, rejected) {
  const opening = actions.findLastIndex(({ type }) => type === 'open');
  const closing = actions.findLastIndex(({ type }) => type === 'close');
  if (closing > opening) return { type: 'close', action: 'close' };
  if (opening !== -1) {
    const { side } = actions[opening];
    return { type: side, action: closing === -1 ? `open_${side}` : 'reverse' };
  }
  return { type: 'hold', action: actions.at(-1)?.type ?? (rejected.length ? 'rejected' : 'hold') };
}

/** Señal de una vela `legacy`, con los nombres de siempre. */
function describeLegacyAction(actions, rejected) {
  const [first, second] = actions;
  if (second) return 'reverse';
  if (first) return first.type === 'open' ? `open_${first.side}` : 'close';
  return { no_position: 'close_skip', same_side: 'skip_same_side' }[rejected[0]?.code] ?? (rejected.length ? 'open_skip' : 'hold');
}

/**
 * `ask`: canal con el proceso de la estrategia (strategy-client.js).
 * `warmupBars`: las primeras velas que la estrategia ve pero en las que no se
 * evalúa. No salen en el resultado ni en las métricas. `entryIndex` y
 * `candleIndex` cuentan desde la primera vela recibida, también con calentamiento:
 * es la posición que la estrategia ve en ctx.market.candles().
 * `deterministic`: ver createDeterministicGlobals en strategy-host.js. El resultado
 * dice además qué motor lo hizo.
 * `contract: 'v2'`: usa `onBar`; `extraSeries` son las series de `data.extra` y
 * `market`, los límites del activo: { szDecimals, minOrderUsd }.
 */
async function runBacktest(payload, ask) {
  const candles = Array.isArray(payload.baseContext?.market?.candles)
    ? payload.baseContext.market.candles
    : [];
  const warmupBars = Math.min(candles.length, Math.max(0, Math.trunc(Number(payload.warmupBars)) || 0));
  const isV2 = payload.contract === 'v2';
  const definition = await loadDefinition(ask, payload, {
    now: candles[warmupBars]?.closeTime ?? 0,
    ...(!isV2 && { context: { ...restContext(payload.baseContext), params: payload.baseContext?.params || {} } }),
  });

  const params = payload.baseContext?.params || {};
  // En v2 los parámetros son solo de la estrategia: uno llamado `size` no es el tamaño.
  const { sizeUsd: paramSizeUsd, size: paramSize } = isV2 ? {} : params;
  const onBar = isV2 && createBarSession(ask, { definition, params, extraSeries: payload.extraSeries });
  const sizingMode = ['usd', 'qty', 'pct_equity'].includes(payload.sizingMode) ? payload.sizingMode : 'usd';
  const leverage = Math.max(1, normalizeNumber(payload.leverage, 1));
  const marginMode = payload.marginMode === 'isolated' ? 'isolated' : 'cross';
  const sizeUsdBase = Math.max(0, normalizeNumber(payload.sizeUsd, normalizeNumber(paramSizeUsd, normalizeNumber(paramSize, 100))));
  const tradeSizeBase = Math.max(0, normalizeNumber(payload.tradeSize, normalizeNumber(paramSize, 1)));
  const pctEquity = Math.max(0.1, Math.min(100, normalizeNumber(payload.pctEquity, 10)));
  const stopLossPct = normalizePercent(payload.stopLossPct);
  const takeProfitPct = normalizePercent(payload.takeProfitPct);
  const feeRate = normalizeRateFromBps(payload.feeBps);
  const slippageRate = normalizeRateFromBps(payload.slippageBps);

  // En v2 la configuración va tal cual: lo que no vale impide abrir, no se corrige.
  const sizing = normalizeSizing(isV2 ? {
    contract: 'v2',
    sizingMode: payload.sizingMode,
    sizeUsd: sizeUsdBase,
    tradeSize: tradeSizeBase,
    pctEquity: payload.pctEquity ?? pctEquity,
    stopLossPct: payload.stopLossPct,
    takeProfitPct: payload.takeProfitPct,
    ...payload.market,
  } : {
    contract: 'legacy', sizingMode, sizeUsd: sizeUsdBase, tradeSize: tradeSizeBase, pctEquity, stopLossPct, takeProfitPct,
  });
  if (isV2 && (sizing.szDecimals === undefined || sizing.minOrderUsd === undefined)) {
    throw new Error('Faltan los límites del mercado: decimales del tamaño y orden mínima');
  }

  const trades = [];
  const signals = [];
  const plotPoints = new Map(Object.keys(definition?.plots ?? {}).map((name) => [name, []]));
  let signalBytes = 0;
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
    if (riskLog.length > MAX_RISK_SEGMENTS) riskLog.shift();
  }

  function snapshotRisk(exitTime) {
    return riskLog.map((segment, index) => ({
      ...segment,
      to: index === riskLog.length - 1 && segment.to == null ? exitTime : segment.to,
    }));
  }

  /** Devuelve el código del motivo si, al precio de ejecución, no se puede abrir. */
  function openPosition(action, candle, candleIndex) {
    const referencePrice = Number(candle.close);
    const fillPrice = applySlippage(referencePrice, action.side, 'open', slippageRate);
    const { qty, usd: sizeUsd, code } = resolveOpenSize(action.size, { ...sizing, price: fillPrice, equity: sizeUsdBase + realizedPnl });
    if (code) return code;
    const entryFee = sizeUsd * feeRate;

    position = {
      side: action.side,
      entryPrice: fillPrice,
      entryTime: candle.closeTime,
      entryIndex: candleIndex,
      qty: round(qty),
      sizeUsd: round(sizeUsd, 4),
      marginUsed: round(sizeUsd / leverage, 4),
      leverage,
      marginMode,
      entryFee: round(entryFee, 6),
      entrySlippage: round(Math.abs(fillPrice - referencePrice) * qty, 6),
      risk: {
        stopPrice: resolveLevel('stop', action.stop, action.side, fillPrice),
        takeProfitPrice: resolveLevel('takeProfit', action.takeProfit, action.side, fillPrice),
      },
      partialPlan: action.partial ? {
        targetPrice: action.partial.price,
        qtyPercent: action.partial.percent,
        breakEvenAfterPartial: action.partial.breakEven,
        filled: false,
      } : null,
    };
    positionCount += 1;
    positionId = `pos-${positionCount}`;
    riskLog = [];
    trackRisk(position.entryTime);

    // La ejecución pudo pasar un nivel propio. En legacy salta en la vela siguiente.
    const crossed = isV2 && findCrossedLevel({ stop: position.risk.stopPrice, takeProfit: position.risk.takeProfitPrice }, action.side, fillPrice);
    if (crossed) {
      const reason = crossed === 'stop' ? 'stop_loss' : 'take_profit';
      closePosition(reason, fillPrice, candle, { meta: { kind: 'risk' }, candleIndex });
    }
    return null;
  }

  /** Cierra `partialQty` y deja `remainQty`. `fraction`: qué parte de los costes de entrada le toca. */
  function reducePosition({ rawPrice, partialQty, remainQty, fraction, reason, meta }, candle, candleIndex) {
    const fillPrice = applySlippage(rawPrice, position.side, 'close', slippageRate);
    const direction = position.side === 'long' ? 1 : -1;
    const grossPnl = (fillPrice - Number(position.entryPrice)) * direction * partialQty;
    const exitNotional = partialQty * Number(fillPrice);
    const exitFee = exitNotional * feeRate;
    const entryFeeShare = Number(position.entryFee || 0) * fraction;
    const fees = entryFeeShare + exitFee;
    const pnl = round(grossPnl - fees, 4) || 0;
    realizedPnl += pnl;
    const slippageCost = Math.abs(fillPrice - Number(rawPrice)) * partialQty;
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
      reason,
      fees: round(fees, 6) || 0,
      slippage: round(entrySlippageShare + slippageCost, 6) || 0,
      barsHeld: Math.max(1, candleIndex - Number(position.entryIndex) + 1),
      pnl,
      equity: round(realizedPnl, 4) || 0,
      equityAfter: round(realizedPnl, 4) || 0,
      meta,
      positionId,
      // En v2 puede haber muchas por operación: el historial va solo en la última salida.
      riskHistory: isV2 ? [] : snapshotRisk(candle.closeTime),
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

    position.qty = round(remainQty);
    position.sizeUsd = round(remainQty * Number(position.entryPrice), 4);
    position.marginUsed = round(position.sizeUsd / leverage, 4);
    position.entryFee = round(Number(position.entryFee || 0) - entryFeeShare, 6);
    position.entrySlippage = round(Number(position.entrySlippage || 0) - entrySlippageShare, 6);
  }

  function processPartialFill(fill, candle, candleIndex) {
    const plan = position.partialPlan;
    if (!Number.isFinite(applySlippage(fill.rawPrice, position.side, 'close', slippageRate))) return;
    const fraction = fill.qtyPercent / 100;
    const { closed: partialQty, remaining: remainQty } = splitQuantity(position.qty, fraction);
    reducePosition({
      rawPrice: fill.rawPrice,
      partialQty,
      remainQty,
      fraction,
      reason: 'partial_atr',
      meta: { kind: 'partial', partialPercent: fill.qtyPercent },
    }, candle, candleIndex);
    plan.filled = true;

    if (plan.breakEvenAfterPartial) {
      position.risk = position.risk || {};
      position.risk.stopPrice = round(Number(position.entryPrice));
      trackRisk(candle.closeTime);
    }
  }

  function closePosition(reason, rawPrice, candle, extra = {}) {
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
  }

  /** Cierre de una parte según los límites del mercado. Devuelve el código si se omite. */
  function applyReduction({ fraction, reason }, candle, candleIndex, meta) {
    const plan = planReduction(position.qty, fraction, { ...sizing, price: Number(candle.close) });
    if (plan.type === 'skip') return plan.code;
    if (plan.type === 'close') {
      closePosition(reason, candle.close, candle, { meta, candleIndex });
      return null;
    }
    reducePosition({
      rawPrice: candle.close, partialQty: plan.qty, remainQty: plan.remaining, fraction: plan.qty / position.qty, reason, meta,
    }, candle, candleIndex);
    return null;
  }

  function setProtection({ stop, takeProfit }, candle) {
    if (stop) position.risk.stopPrice = round(stop.price);
    if (takeProfit) position.risk.takeProfitPrice = round(takeProfit.price);
    trackRisk(candle.closeTime);
    return null;
  }

  /**
   * Aplica en orden lo que decidió el reductor, con las reglas de su cabecera.
   * Devuelve las que no se pudieron aplicar. `signalMeta`: solo en legacy.
   */
  function applyActions(actions, candle, candleIndex, signalMeta) {
    const failed = [];
    for (const action of actions) {
      const { type, reason, intentIndex } = action;
      const meta = signalMeta ?? { kind: 'intent', intentIndex };
      let code = checkAction(action, { position, isConfirmed: true });
      if (code === null) {
        if (type === 'open') code = openPosition(action, candle, candleIndex);
        else if (type === 'reduce') code = applyReduction(action, candle, candleIndex, meta);
        else if (type === 'set_protection') code = setProtection(action, candle);
        else closePosition(reason, candle.close, candle, { meta, candleIndex });
      }
      if (code) failed.push({ index: intentIndex, kind: type, code, message: MESSAGES[code] });
    }
    return failed;
  }

  const reduce = (intents, candle) => reduceIntents(position && { side: position.side }, intents, {
    ...sizing, price: Number(candle.close), equity: sizeUsdBase + realizedPnl,
  });

  /** Pregunta a una estrategia legacy y aplica su señal. Devuelve la fila de la vela. */
  async function evaluateLegacy(visible, candle, index) {
    const positionForCtx = position
      ? { ...position, entryBarsAgo: index - Number(position.entryIndex) }
      : null;
    const reply = await ask('evaluate', {
      candles: visible, account: { position: positionForCtx }, now: candle.closeTime,
    }, {
      onBytes(bytes) {
        signalBytes += bytes;
        if (signalBytes > RESULT_LIMITS.backtest.bytes) throw tooLarge('backtest');
      },
    });
    const currentSignal = readSignal(reply.signal);
    const { actions, rejected } = reduce(legacyToIntents(currentSignal, position), candle);
    const meta = { ...currentSignal, candleIndex: index };
    applyActions(actions, candle, index, meta);
    return {
      type: ['long', 'short', 'close'].includes(currentSignal.type) ? currentSignal.type : 'hold',
      meta,
      action: describeLegacyAction(actions, rejected),
    };
  }

  async function evaluateV2(visible, candle, index) {
    const { intents, plots } = await onBar({
      candles: visible.slice(-definition.data.warmup),
      position: position && {
        side: position.side,
        qty: position.qty,
        entryPrice: position.entryPrice,
        entryTime: position.entryTime,
        stop: position.risk.stopPrice,
        takeProfit: position.risk.takeProfitPrice,
      },
      equity: round(sizeUsdBase + estimateOpenEquity(realizedPnl, position, candle.close, feeRate, slippageRate), 4),
      barsSinceEntry: position ? index - position.entryIndex : null,
    });
    for (const [name, value] of plots) plotPoints.get(name).push({ time: candle.closeTime, value });
    const { actions, rejected } = reduce(intents, candle);
    const failed = applyActions(actions, candle, index);
    const { type, action } = describeActions(actions, rejected);
    return { type, meta: { actions, rejected, ...(failed.length && { failed }), candleIndex: index }, action };
  }

  for (let index = warmupBars; index < candles.length; index += 1) {
    const candle = candles[index];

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

    // Nunca antes de tiempo: la estrategia recibe cada vela al cerrarse.
    const visible = index === warmupBars ? candles.slice(0, index + 1) : [candle];
    const { type, meta, action } = await (isV2 ? evaluateV2 : evaluateLegacy)(visible, candle, index);
    const signalRow = {
      time: candle.time,
      closeTime: candle.closeTime,
      type,
      meta,
      action,
      price: Number(candle.close),
    };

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

  const overlays = await buildOverlayResults(candles, payload.overlayRequests, { ask, indicators: payload.customIndicators }, warmupBars);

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
    ...(isV2 && {
      contract: 'v2',
      plots: Object.entries(definition.plots).map(([name, { pane, color }]) => ({
        name, pane, ...(color && { color }), points: plotPoints.get(name),
      })),
    }),
  };
}

module.exports = {
  MAX_RISK_SEGMENTS,
  runBacktest,
  runDescription,
  runIndicatorValidation,
  runValidation,
};

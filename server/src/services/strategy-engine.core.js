/**
 * Motor: recorre las velas, simula la posición y calcula el resultado. No ejecuta
 * código de usuario: se lo pide vela a vela al proceso de la estrategia con `ask`
 * (strategy-client.js) y trata lo que contesta como dato no fiable.
 */
const { ENGINE_VERSION } = require('../strategy-runner/engine-version');
const { BUILTIN_INDICATORS } = require('./indicator-library');
const { RESULT_LIMITS, tooLarge } = require('../strategy-runner/safe-json');
const { legacyToIntents } = require('../strategy-runner/contract/legacy-adapter');
const { DEFAULT_WARMUP, readDefinition, resolveParams } = require('../strategy-runner/contract/params');
const { normalizeSizing } = require('../strategy-runner/contract/reducer');
const { MAX_STATE_BYTES } = require('../strategy-runner/contract/runtime-v2');
const { readAnswerIntents } = require('../strategy-runner/contract/answer-limits');
const { assertClosedSeries, createSeriesCursor } = require('../strategy-runner/contract/series-view');
const { createSimulator, round } = require('../strategy-runner/simulator');
const { StrategyGoneError } = require('../strategy-runner/strategy-client');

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

function replacePoint(series, point) {
  if (!point) return series;
  if (!series.length || series[series.length - 1].time !== point.time) {
    series.push(point);
    return series;
  }
  series[series.length - 1] = point;
  return series;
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
    assertClosedSeries(found.candles, `${asset ? `${asset} ` : ''}${timeframe}`, timeframe);
    return createSeriesCursor(found.candles);
  });
}

/** Las tasas que tocan en cada vela: las que van desde la anterior hasta su cierre. Van en orden. */
function openFunding({ rates = [] } = {}, from = 0) {
  let next = rates.findIndex(({ time }) => time >= from);
  if (next === -1) next = rates.length;
  return (closeTime) => {
    const start = next;
    while (next < rates.length && rates[next].time <= closeTime) next += 1;
    return rates.slice(start, next);
  };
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
    const result = { intents: readAnswerIntents(reply.intents), state: readState(reply.state), plots: readPlots(reply.plots) };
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
 * `funding`: { rates: [{ time, rate }], complete }, en orden y a la hora en punto. Sin él,
 * el resultado dice que no está completo.
 * Cómo se ejecuta cada acción: ver simulator.js.
 */
// Velas que recibe una estrategia legacy en un bot (bot.service.js): las 300 últimas.
const LIVE_LEGACY_WINDOW = DEFAULT_WARMUP;
const WINDOW_SAMPLES = 20;
// De ellas, como mucho, las de justo después de una entrada o una salida parcial.
const WINDOW_SAMPLES_AFTER_CHANGE = 8;
const LIVE_WINDOW_WARNING = 'Esta estrategia usa más historial del que tendrá en vivo; en vivo puede abrir en otras velas.';

/**
 * El histórico da a una estrategia legacy todas las velas desde el principio; un bot,
 * solo las LIVE_LEGACY_WINDOW últimas. Guarda unas pocas velas (WINDOW_SAMPLES, fijas:
 * repartidas por el periodo y las de justo después de un cambio de posición) con lo
 * que decidió la estrategia, para repetirlas al final con la ventana del bot.
 */
function createWindowCheck(candles, from) {
  const start = Math.max(from, LIVE_LEGACY_WINDOW);
  const spread = WINDOW_SAMPLES - WINDOW_SAMPLES_AFTER_CHANGE;
  const span = candles.length - start;
  const spaced = new Set(span > 0 ? Array.from({ length: Math.min(spread, span) }, (_, k) => start + Math.floor((k * span) / spread)) : []);
  const samples = [];
  let afterChange = 0;
  return {
    note(index, position, signal, isAfterChange) {
      if (index < start) return;
      const isSpaced = spaced.has(index);
      if (!isSpaced && !(isAfterChange && afterChange < WINDOW_SAMPLES_AFTER_CHANGE)) return;
      if (!isSpaced) afterChange += 1;
      samples.push({ index, position: clone(position), signal: JSON.stringify(signal) });
    },
    samples,
  };
}

/** Repite las velas guardadas con la ventana del bot. Devuelve el aviso, o null si deciden igual. */
async function checkLiveWindow(ask, payload, candles, samples) {
  let differing = 0;
  for (const { index, position, signal } of samples) {
    const candle = candles[index];
    try {
      await loadStrategy(ask, payload, {
        now: candle.closeTime, context: { ...restContext(payload.baseContext), params: payload.baseContext?.params || {} },
      });
      const reply = await ask('evaluate', {
        candles: candles.slice(index + 1 - LIVE_LEGACY_WINDOW, index + 1), account: { position }, now: candle.closeTime,
      });
      if (JSON.stringify(readSignal(reply.signal)) !== signal) differing += 1;
    } catch (error) {
      // Solo un fallo del script (un Error tal cual, el de la estrategia) cuenta: con menos
      // velas falla, y en vivo tampoco decidiría lo mismo. Un trabajo parado, una
      // estrategia que ya no está o un límite superado no son una diferencia.
      if (error?.constructor !== Error) throw error;
      differing += 1;
    }
  }
  return differing ? {
    code: 'LIVE_WINDOW_HISTORY', message: LIVE_WINDOW_WARNING, checked: samples.length, differing, window: LIVE_LEGACY_WINDOW,
  } : null;
}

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
  // Solo si se pide (los laboratorios): en v2 la ventana ya es la misma en vivo.
  const windowCheck = !isV2 && payload.liveWindowCheck === true ? createWindowCheck(candles, warmupBars) : null;
  let partialSeen = false;
  const sizingMode = ['usd', 'qty', 'pct_equity'].includes(payload.sizingMode) ? payload.sizingMode : 'usd';
  const leverage = Math.max(1, normalizeNumber(payload.leverage, 1));
  const marginMode = payload.marginMode === 'isolated' ? 'isolated' : 'cross';
  const sizeUsdBase = Math.max(0, normalizeNumber(payload.sizeUsd, normalizeNumber(paramSizeUsd, normalizeNumber(paramSize, 100))));
  const tradeSizeBase = Math.max(0, normalizeNumber(payload.tradeSize, normalizeNumber(paramSize, 1)));
  const pctEquity = Math.max(0.1, Math.min(100, normalizeNumber(payload.pctEquity, 10)));
  const stopLossPct = normalizePercent(payload.stopLossPct);
  const takeProfitPct = normalizePercent(payload.takeProfitPct);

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

  const simulator = createSimulator({
    sizing: { ...sizing, equity: sizeUsdBase, leverage, marginMode },
    costs: { feeRate: normalizeRateFromBps(payload.feeBps), slippageRate: normalizeRateFromBps(payload.slippageBps) },
    firstIndex: warmupBars,
  });
  const nextRates = openFunding(payload.funding, candles[warmupBars]?.time);
  const trades = [];
  const signals = [];
  const plotPoints = new Map(Object.keys(definition?.plots ?? {}).map((name) => [name, []]));
  let signalBytes = 0;
  const equitySeries = [];
  const drawdownSeries = [];
  let peakEquity = 0;

  function trackEquity(candle) {
    const value = simulator.estimatePnl(candle.close);
    peakEquity = Math.max(peakEquity, value);
    replacePoint(equitySeries, { time: candle.closeTime, value });
    replacePoint(drawdownSeries, { time: candle.closeTime, value: round(peakEquity - value, 4) || 0 });
  }

  /** Pregunta a una estrategia legacy y aplica su señal. Devuelve la fila de la vela. */
  async function evaluateLegacy(visible, candle, index) {
    const { position } = simulator;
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
    if (windowCheck) {
      const partialNow = Boolean(position?.partialPlan?.filled);
      const isAfterChange = Boolean(position) && (index - position.entryIndex === 1 || (partialNow && !partialSeen));
      partialSeen = partialNow;
      windowCheck.note(index, positionForCtx, currentSignal, isAfterChange);
    }
    const { actions, rejected } = simulator.reduce(legacyToIntents(currentSignal, position), candle);
    const meta = { ...currentSignal, candleIndex: index };
    const { failed, trades: closed } = simulator.apply(actions, candle, meta);
    trades.push(...closed);
    const done = actions.filter(({ type, intentIndex }) => !failed.some((item) => item.kind === type && item.index === intentIndex));
    return {
      type: ['long', 'short', 'close'].includes(currentSignal.type) ? currentSignal.type : 'hold',
      meta,
      action: describeLegacyAction(done, [...rejected, ...failed]),
    };
  }

  async function evaluateV2(visible, candle, index) {
    const { position } = simulator;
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
      equity: round(sizeUsdBase + simulator.estimatePnl(candle.close), 4),
      barsSinceEntry: position ? index - position.entryIndex : null,
    });
    for (const [name, value] of plots) plotPoints.get(name).push({ time: candle.closeTime, value });
    const { actions, rejected } = simulator.reduce(intents, candle);
    const { failed, trades: closed } = simulator.apply(actions, candle);
    trades.push(...closed);
    const { type, action } = describeActions(actions, rejected);
    return { type, meta: { actions, rejected, ...(failed.length && { failed }), candleIndex: index }, action };
  }

  for (let index = warmupBars; index < candles.length; index += 1) {
    const candle = candles[index];

    trades.push(...simulator.onCandle(candle, nextRates(candle.closeTime)));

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

    trackEquity(candle);
  }

  if (simulator.position) {
    const lastCandle = candles[candles.length - 1];
    trades.push(...simulator.closeAll('end_of_range', lastCandle, { kind: 'range_end' }));
    trackEquity(lastCandle);
  }

  const overlays = await buildOverlayResults(candles, payload.overlayRequests, { ask, indicators: payload.customIndicators }, warmupBars);
  // Al final: vuelve a cargar la estrategia, y lo de arriba ya no la necesita.
  const windowWarning = windowCheck?.samples.length ? await checkLiveWindow(ask, payload, candles, windowCheck.samples) : null;

  return {
    metrics: buildBacktestMetrics(trades, equitySeries, drawdownSeries, candles.length - warmupBars),
    candles: clone(warmupBars ? candles.slice(warmupBars) : candles),
    trades,
    signals,
    positionSegments: trades.map(({ side, entryTime, exitTime, entryPrice, exitPrice, pnl, reason }) => ({
      side, entryTime, exitTime, entryPrice, exitPrice, pnl, reason,
    })),
    equitySeries,
    drawdownSeries,
    overlays,
    assumptions: {
      entryMode: 'close_with_slippage',
      stopTpMode: 'intrabar_next_candle',
      gapMode: 'fill_at_open',
      sameCandleConflictPolicy: 'stop_first',
    },
    funding: {
      total: round(trades.reduce((total, trade) => total + trade.funding, 0), 6) || 0,
      complete: payload.funding?.complete === true,
    },
    ...(payload.deterministic && { engineVersion: ENGINE_VERSION }),
    ...(windowWarning && { warnings: [windowWarning] }),
    // Sin aviso no quiere decir lo mismo si no se comprobó.
    ...(windowCheck && { liveWindowChecked: true }),
    ...(isV2 && {
      contract: 'v2',
      plots: Object.entries(definition.plots).map(([name, { pane, color }]) => ({
        name, pane, ...(color && { color }), points: plotPoints.get(name),
      })),
    }),
  };
}

module.exports = {
  buildBacktestMetrics,
  // Para quien pregunta vela a vela con un mismo proceso (la sombra, la prueba de paridad).
  createBarSession,
  loadDefinition,
  runBacktest,
  runDescription,
  runIndicatorValidation,
  runValidation,
};

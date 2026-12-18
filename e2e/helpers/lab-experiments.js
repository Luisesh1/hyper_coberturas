/** Las pruebas del Laboratorio simuladas: cola, resultados, comparación, decisiones y ensayo. */
const HOUR = 3_600_000;
const T0 = Date.UTC(2025, 9, 1);
const BARS = 1_400;
const TO = T0 + BARS * HOUR;

/** Siempre la misma serie para la misma semilla. */
function walk(seed, length, step) {
  let state = seed;
  let value = 0;
  return Array.from({ length }, () => {
    state = (state * 16807) % 2147483647;
    value += (state / 2147483647 - 0.47) * step;
    return value;
  });
}

const CONFIG = {
  asset: 'BTC', timeframe: '1h', datasource: 'hyperliquid', from: T0, to: TO, sizingMode: 'usd', sizeUsd: 100, leverage: 5, marginMode: 'cross',
  stopLossPct: 1.5, takeProfitPct: 3, feeBps: 4.5, slippageBps: 2,
};
const METRICS = { netPnl: 943.2, maxDrawdown: 490, winRate: 37, trades: 94, profitFactor: 1.38, expectancy: 10.03, feePaid: 42.3, slippagePaid: 18.8, undefinedMetrics: {} };

const equity = (metrics, seed, length = 200) => {
  const points = walk(seed, length, 60);
  const last = points.at(-1);
  return points.map((value, i) => ({ time: T0 + Math.round((i * (TO - T0)) / (length - 1)), value: value + ((metrics.netPnl - last) * i) / (length - 1) }));
};
const run = (id, metrics, extra = {}) => ({
  id, experimentId: id - 300, ordinal: 0, params: {}, status: 'completed', attempts: 1, from: T0, to: TO, actualFrom: T0, actualTo: TO, partial: false,
  coverage: { warmupBars: 300, missingCandles: 0 }, metrics: { ...METRICS, ...metrics },
  benchmarks: { buyHold: { metrics: { ...METRICS, netPnl: 310.5, trades: 1, winRate: 100, maxDrawdown: 720 } }, noCosts: { metrics: { ...METRICS, netPnl: (metrics?.netPnl ?? METRICS.netPnl) + 61.1 } } },
  reusedFromRunId: null, error: null, createdAt: TO, startedAt: TO, finishedAt: TO, ...extra,
});
const experiment = (id, versionId, hypothesis, metrics, extra = {}) => ({
  id, strategyId: 11, versionId, hypothesis, kind: 'single', status: 'completed', config: CONFIG, createdAt: TO + id * 60_000, startedAt: TO, finishedAt: TO,
  runs: [run(id + 300, metrics, extra.run)], ...Object.fromEntries(Object.entries(extra).filter(([key]) => key !== 'run')),
});
const operations = () => Array.from({ length: 60 }, (_, i) => {
  const side = i % 3 ? 'long' : 'short';
  const time = T0 + i * 23 * HOUR;
  const price = 60_000 + Math.round(walk(7, 60, 900)[i]);
  const pnl = Math.round((walk(11, 60, 90)[i] % 40) * 100) / 100;
  return {
    id: `op-${i}`, side, status: 'closed', qty: 0.01, entry: { time, price, reason: 'cruce' }, stop: [], takeProfit: [], fees: 0.4, funding: 0, pnl,
    exits: [{ time: time + 9 * HOUR, price: price + (side === 'long' ? pnl : -pnl) * 10, qty: 0.01, reason: ['stop_loss', 'take_profit', 'signal_reverse'][i % 3], pnl }],
  };
});

const candles = (count = 300) => walk(5, count, 400).map((value, i, all) => {
  const open = 60_000 + (all[i - 1] || 0);
  const close = 60_000 + value;
  return { time: T0 + i * HOUR, closeTime: T0 + (i + 1) * HOUR - 1, open, close, high: Math.max(open, close) + 90, low: Math.min(open, close) - 90, volume: 10 + (i % 7) };
});

function trial() {
  const list = candles();
  const trades = [[20, 48, 18.4, 'signal_reverse'], [60, 91, -7.25, 'stop_loss'], [120, 170, 31, 'take_profit']].map(([from, to, pnl, reason], i) => ({
    side: i % 2 ? 'short' : 'long', entryTime: list[from].time, exitTime: list[to].time, entryPrice: list[from].close, exitPrice: list[to].close, qty: 0.0017, sizeUsd: 100, pnl, reason,
  }));
  return {
    config: { strategyId: 11, asset: 'BTC', timeframe: '1h', datasource: 'hyperliquid', params: { fastPeriod: 9 } },
    metrics: { ...METRICS, netPnl: 42.15, trades: 3, winRate: 66.67, profitFactor: 6.8, maxDrawdown: 7.25, expectancy: 14.05, feePaid: 0.27, slippagePaid: 0.12 },
    candles: list, trades, positionSegments: trades, signals: trades.map((trade) => ({ closeTime: trade.entryTime, type: trade.side, action: `open_${trade.side}`, price: trade.entryPrice })),
    equitySeries: list.map(({ time }, i) => ({ time, value: i < 48 ? 0 : i < 91 ? 18.4 : i < 170 ? 11.15 : 42.15 })), drawdownSeries: list.map(({ time }) => ({ time, value: 0 })),
    overlays: [
      { id: 'a', kind: 'builtin', slug: 'ema', pane: 'price', series: [{ id: 'ema:value', label: 'EMA 9', points: list.map(({ time, close }) => ({ time, value: close - 60 })) }] },
      { id: 'b', kind: 'builtin', slug: 'rsi', pane: 'separate', series: [], error: 'faltan velas' },
    ],
    assumptions: { entrada: 'al cierre de la vela' }, benchmarks: { buyHold: { label: 'Buy & Hold', metrics: { ...METRICS, netPnl: 12 }, equitySeries: [] } },
  };
}

function createLabState() {
  return {
    indicators: [{ id: 7, name: 'Compresión de volatilidad', slug: 'sqzmom', parameterSchema: { defaults: { period: 20 } }, scriptSource: 'module.exports.compute = ({ closes, params }) => closes.map((close) => close - params.period);' }],
    experiments: [
      experiment(35, 103, 'Con salida por tendencia aguanta mejor los laterales', null, { status: 'running', run: { status: 'running', metrics: null, benchmarks: null, actualFrom: null, actualTo: null } }),
      experiment(34, 103, 'Un stop más amplio reduce la caída', { netPnl: 943.2 }),
      experiment(33, 102, 'Con EMA 55 en vez de 21', { netPnl: -212.4, winRate: 31, maxDrawdown: 688, profitFactor: 0.9, trades: 120 }, {
        run: { partial: true, actualFrom: T0 + 200 * HOUR, coverage: { warmupBars: 300, missingCandles: 12 }, reusedFromRunId: 300 },
      }),
      experiment(32, 101, 'Punto de partida', { netPnl: 105, trades: 12, profitFactor: null, undefinedMetrics: { profitFactor: 'no_losses' }, winRate: 100, maxDrawdown: 0 }),
      experiment(31, 101, 'Primer intento', null, { status: 'failed', run: { status: 'failed', metrics: null, benchmarks: null, error: { code: 'VALIDATION_ERROR', message: 'fast is not defined' } } }),
    ],
    decisions: [{ id: 5, strategyId: 11, versionId: 101, decision: 'descartar', reason: 'Muy pocas operaciones para fiarse', experimentIds: [32], createdAt: TO }],
    waiting: null,
    sockets: [],
    isBusyOnce: false,
    differences: { version: true, params: false, period: false, data: false, engine: false, config: ['stopLossPct'] },
  };
}

/** Avisa por el WebSocket, como el servidor. */
function emit(state, item, event = 'updated') {
  const message = JSON.stringify({ type: 'lab_event', event, experiment: { id: item.id, strategyId: item.strategyId, versionId: item.versionId, kind: 'single', status: item.status }, run: { id: item.runs[0].id, status: item.runs[0].status } });
  state.sockets.forEach((socket) => socket.send(message));
}

/** Termina una prueba en marcha, con su aviso. */
function finish(state, id, metrics) {
  const item = state.experiments.find((one) => one.id === id);
  Object.assign(item, { status: 'completed', runs: [run(id + 300, metrics)] });
  emit(state, item);
}

const withoutRuns = ({ runs: _runs, ...item }) => item;
const runOf = (state, id) => state.experiments.flatMap(({ runs }) => runs).find((item) => item.id === id);

/** Responde a una petición del Laboratorio; lo que no conoce recibe una lista vacía. */
function answerLab(state, { at, method, body, url, send, fail }) {
  let m;
  if (at === '/backtesting/simulate') return send(trial());
  if (at === '/market/candles') return send(candles(BARS));
  if (at === '/lab/experiments' && method === 'GET') {
    const strategyId = Number(url.searchParams.get('strategyId'));
    const status = url.searchParams.get('status');
    return send({ items: state.experiments.filter((item) => (!strategyId || item.strategyId === strategyId) && (!status || item.status === status)), nextCursor: null, queue: { waiting: state.waiting } });
  }
  if (at === '/lab/experiments') {
    const id = state.experiments[0].id + 1;
    const item = {
      id, strategyId: 11, versionId: body.versionId, hypothesis: body.hypothesis || null, kind: 'single', status: 'pending', config: { ...CONFIG, ...body.config }, createdAt: Date.now(),
      startedAt: null, finishedAt: null, runs: [run(id + 300, null, { status: 'pending', metrics: null, benchmarks: null, actualFrom: null, actualTo: null })],
    };
    state.experiments.unshift(item);
    emit(state, item, 'created');
    return send(withoutRuns(item), 201);
  }
  if ((m = at.match(/^\/lab\/experiments\/(\d+)(\/cancel)?$/))) {
    const item = state.experiments.find(({ id }) => id === Number(m[1]));
    if (!item) return fail(404, 'No encontrado');
    if (!m[2]) return send(item);
    item.status = 'cancelled';
    item.runs[0].status = 'cancelled';
    return send(withoutRuns(item));
  }
  if ((m = at.match(/^\/lab\/runs\/(\d+)$/))) {
    if (state.isBusyOnce) { state.isBusyOnce = false; return fail(429, 'ocupado', 'BACKTEST_BUSY'); }
    const item = runOf(state, Number(m[1]));
    const points = (metrics, seed) => ({ metrics, equitySeries: equity(metrics, seed) });
    return send({
      ...item, strategyId: 11, versionId: 103, kind: 'single', config: CONFIG, operations: operations(), equitySeries: equity(item.metrics, item.id, 600),
      benchmarks: { buyHold: points(item.benchmarks.buyHold.metrics, 3), noCosts: points(item.benchmarks.noCosts.metrics, item.id) },
    });
  }
  if (at === '/lab/runs/compare') {
    const runs = body.runIds.map((id) => ({ ...runOf(state, id), equityPreview: equity(runOf(state, id).metrics, id) }));
    return send({ runs: runs.map((item) => ({ ...item, versionId: state.experiments.find(({ id }) => id === item.experimentId).versionId })), differences: state.differences });
  }
  if (/^\/lab\/strategies\/\d+\/decisions$/.test(at)) {
    const strategyId = Number(at.split('/')[3]);
    if (method === 'GET') return send({ items: state.decisions.filter((item) => item.strategyId === strategyId), nextCursor: null });
    const decision = { id: 90 + state.decisions.length, strategyId, createdAt: Date.now(), ...body };
    state.decisions.unshift(decision);
    return send(decision, 201);
  }
  return send([]);
}

module.exports = { answerLab, createLabState, finish };

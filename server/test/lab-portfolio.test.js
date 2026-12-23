/**
 * Cartera: la repetición de las operaciones de cada tramo sobre una sola cuenta
 * (lab/portfolio.js). Función pura: tramos hechos a mano y, para comparar con una
 * prueba de un activo, el motor de verdad con una estrategia que no mira el tamaño.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { combinePortfolio } = require('../src/services/lab/portfolio');
const engineCore = require('./helpers/strategy-engine');
const { operationsFromBacktest } = require('../src/services/lab/operations');
const { ValidationError } = require('../src/errors/app-error');

const H = 3_600_000;
const T0 = 1_700_000_000_000;
const at = (i) => T0 + (i * H);
const round = (value, digits = 4) => Number(value.toFixed(digits));
const close = (actual, expected, tolerance = 1e-6) => assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} ≠ ${expected}`);

/**
 * Un tramo como lo deja el motor: operaciones (operations.js) y curva de PnL con el
 * cierre estimado de la posición abierta en cada vela. `prices[i]`: cierre de la vela i
 * (marca at(i)). `trades`: [{ side, from, to, funding, stops }]; `stops`: [[desde, precio]], el
 * stop desde esa vela (como levelSegments de operations.js). Sin deslizamiento.
 */
function leg(asset, {
  prices, trades = [], ref = 100, feeRate = 0, start = 0, runId = 1,
}) {
  const dir = (side) => (side === 'long' ? 1 : -1);
  const operations = trades.map(({ side, from, to, funding = 0, stops = [] }, index) => {
    const entry = prices[from];
    const qty = ref / entry;
    const exitPrice = prices[to];
    const fees = (ref * feeRate) + (qty * exitPrice * feeRate);
    const pnl = round((dir(side) * qty * (exitPrice - entry)) - fees + funding);
    return {
      id: `pos-${index + 1}`, side, entry: { time: at(from), price: entry, reason: null },
      exits: [{ time: at(to), price: exitPrice, qty: round(qty, 8), reason: 'signal', pnl }],
      qty: round(qty, 8),
      stop: stops.map(([since, price], n) => ({ from: at(since), to: at(stops[n + 1]?.[0] ?? to), price })),
      takeProfit: [], fees: round(fees, 6), funding, pnl, status: 'closed',
    };
  });
  const equitySeries = [];
  for (let i = start; i < prices.length; i += 1) {
    let value = 0;
    trades.forEach(({ side, from, to, funding = 0 }, index) => {
      if (to <= i) value += operations[index].pnl;
      else if (from <= i) {
        const qty = ref / prices[from];
        value += (dir(side) * qty * (prices[i] - prices[from])) - (ref * feeRate) - (qty * prices[i] * feeRate) + ((funding * (i - from)) / (to - from));
      }
    });
    equitySeries.push({ time: at(i), value: round(value) });
  }
  return { asset, runId, reference: { sizingMode: 'usd', sizeUsd: ref, pctEquity: null }, operations, equitySeries };
}

const META = (assets, maxLeverage = 50) => Object.fromEntries(assets.map((asset) => [asset, { maxLeverage }]));
const CONFIG = (assets, extra = {}) => ({
  assets, sizingMode: 'pct_equity', sizeUsd: 1_000, pctEquity: 50, leverage: 1, intervalMs: H, contract: 'legacy', ...extra,
});
const flat = (count, price = 100) => Array.from({ length: count }, () => price);

test('escala el resultado, las comisiones y el funding por tamaño combinado / tamaño del tramo', () => {
  const btc = leg('BTC', { prices: [100, 110, 120], trades: [{ side: 'long', from: 0, to: 2, funding: -0.5 }], feeRate: 0.001 });
  const { summary, detail } = combinePortfolio([btc], CONFIG(['BTC'], { sizingMode: 'usd', sizeUsd: 300, accountUsd: 1_000 }), META(['BTC']));
  const [operation] = detail.operations;
  close(operation.pnl, 3 * 19.28, 1e-4);
  close(operation.fees, 3 * 0.22, 1e-6);
  close(operation.funding, -1.5, 1e-9);
  assert.equal(operation.asset, 'BTC');
  assert.equal(operation.sizeUsd, 300);
  close(summary.account.finalUsd, 1_057.84, 1e-4);
  close(summary.metrics.netPnl, 57.84, 1e-4);
  assert.equal(summary.metrics.trades, 1);
  assert.deepEqual(detail.equitySeries.map(({ time }) => time), [at(0), at(1), at(2)]);
  assert.equal(detail.equitySeries.at(-1).value, 1_057.84);
});

test('en % del patrimonio, cada entrada se dimensiona con la cuenta compartida de ese momento', () => {
  const btc = leg('BTC', { prices: [100, 200, 200, 200], trades: [{ side: 'long', from: 0, to: 1 }] });
  const eth = leg('ETH', { prices: [50, 50, 50, 100], trades: [{ side: 'long', from: 2, to: 3 }] });
  const { summary, detail } = combinePortfolio([btc, eth], CONFIG(['BTC', 'ETH']), META(['BTC', 'ETH']));
  // 50 % de 1.000 en BTC (+100 %): +500. Luego 50 % de 1.500 en ETH (+100 %): +750.
  assert.deepEqual(detail.operations.map(({ asset, sizeUsd, pnl }) => [asset, sizeUsd, pnl]), [['BTC', 500, 500], ['ETH', 750, 750]]);
  assert.equal(summary.account.finalUsd, 2_250);
  // Cada uno por separado sobre su propio capital: +500 y +500. Se enseña al lado, rotulado.
  assert.deepEqual(summary.assets.map(({ asset, netPnl, independent }) => [asset, netPnl, independent.netPnl]), [['BTC', 500, 500], ['ETH', 750, 500]]);
  assert.deepEqual(summary.simpleSum, { netPnl: 1_000, trades: 2 });
  // Lo que aporta cada activo, marca a marca, suma el resultado de la cuenta.
  assert.deepEqual(detail.assetSeries.map(({ asset, points }) => [asset, points.map(({ value }) => value)]), [['BTC', [0, 500, 500, 500]], ['ETH', [0, 0, 0, 750]]]);
});

test('en USD fijos, el tamaño no depende del patrimonio y el capital es accountUsd', () => {
  const btc = leg('BTC', { prices: [100, 200, 200, 200], trades: [{ side: 'long', from: 0, to: 1 }] });
  const eth = leg('ETH', { prices: [50, 50, 50, 100], trades: [{ side: 'long', from: 2, to: 3 }] });
  const { summary, detail } = combinePortfolio([btc, eth], CONFIG(['BTC', 'ETH'], { sizingMode: 'usd', sizeUsd: 200, accountUsd: 1_000 }), META(['BTC', 'ETH']));
  assert.deepEqual(detail.operations.map(({ sizeUsd, pnl }) => [sizeUsd, pnl]), [[200, 200], [200, 200]]);
  assert.equal(summary.account.initialUsd, 1_000);
  assert.equal(summary.account.finalUsd, 1_400);
});

test('una entrada sin margen libre no se abre: 4 activos al 100 % y 1x, solo cabe la primera', () => {
  const assets = ['BTC', 'ETH', 'SOL', 'ADA'];
  const legs = assets.map((asset, index) => leg(asset, { prices: [100, 101], trades: [{ side: 'long', from: 0, to: 1 }], runId: index + 1 }));
  const { summary, detail } = combinePortfolio(legs, CONFIG(assets, { pctEquity: 100 }), META(assets));
  assert.deepEqual(detail.operations.map(({ asset }) => asset), ['BTC']);
  assert.equal(summary.account.rejectedEntries, 3);
  assert.deepEqual(summary.assets.map(({ rejectedEntries }) => rejectedEntries), [0, 1, 1, 1]);
  assert.equal(summary.account.peakMarginPct, 100);
  assert.ok(summary.notices.some(({ code }) => code === 'margin_rejections'));
  // Con 4x caben las cuatro: cada una pide un cuarto del patrimonio.
  const roomy = combinePortfolio(legs, CONFIG(assets, { pctEquity: 100, leverage: 4 }), META(assets));
  assert.equal(roomy.detail.operations.length, 4);
  assert.equal(roomy.summary.account.rejectedEntries, 0);
  assert.equal(roomy.summary.account.maxOpenPositions, 4);
});

test('el apalancamiento no pasa del máximo del activo en Hyperliquid', () => {
  const legs = ['BTC', 'ETH'].map((asset) => leg(asset, { prices: [100, 101], trades: [{ side: 'long', from: 0, to: 1 }] }));
  const { summary } = combinePortfolio(legs, CONFIG(['BTC', 'ETH'], { pctEquity: 100, leverage: 4 }), { BTC: { maxLeverage: 40 }, ETH: { maxLeverage: 1 } });
  // ETH a 1x pide todo el patrimonio, y BTC ya usa un cuarto.
  assert.equal(summary.account.rejectedEntries, 1);
  assert.ok(summary.notices.some(({ code, asset }) => code === 'leverage_capped' && asset === 'ETH'));
  // Queda guardado con qué tope y qué apalancamiento se calculó cada uno.
  assert.deepEqual(summary.assets.map(({ asset, maxLeverage, leverage }) => [asset, maxLeverage, leverage]), [['BTC', 40, 4], ['ETH', 1, 1]]);
});

test('varias entradas en la misma marca van en el orden de assets de la petición', () => {
  const legs = ['BTC', 'ETH'].map((asset) => leg(asset, { prices: [100, 101], trades: [{ side: 'long', from: 0, to: 1 }] }));
  const first = combinePortfolio(legs, CONFIG(['ETH', 'BTC'], { pctEquity: 100 }), META(['BTC', 'ETH']));
  assert.deepEqual(first.detail.operations.map(({ asset }) => asset), ['ETH']);
  const second = combinePortfolio(legs, CONFIG(['BTC', 'ETH'], { pctEquity: 100 }), META(['BTC', 'ETH']));
  assert.deepEqual(second.detail.operations.map(({ asset }) => asset), ['BTC']);
});

test('el monto en % sale del valor realizado: una posición abierta que gana no agranda la siguiente', () => {
  const btc = leg('BTC', { prices: [100, 200, 200, 200], trades: [{ side: 'long', from: 0, to: 3 }] });
  const eth = leg('ETH', { prices: [50, 50, 50, 100], trades: [{ side: 'long', from: 2, to: 3 }] });
  const { detail, summary } = combinePortfolio([btc, eth], CONFIG(['BTC', 'ETH'], { leverage: 2 }), META(['BTC', 'ETH']));
  // En la vela 2 la cuenta vale 1.500 con lo no realizado, pero lo realizado sigue en 1.000.
  assert.deepEqual(detail.operations.map(({ asset, sizeUsd }) => [asset, sizeUsd]), [['BTC', 500], ['ETH', 500]]);
  assert.equal(summary.account.finalUsd, 2_000);
});

test('con el máximo de abiertas alcanzado, la entrada se rechaza y se cuenta por su motivo', () => {
  const assets = ['BTC', 'ETH', 'SOL'];
  const legs = assets.map((asset) => leg(asset, { prices: flat(3), trades: [{ side: 'long', from: 0, to: 2 }] }));
  const { summary, detail } = combinePortfolio(legs, CONFIG(assets, { pctEquity: 10, maxOpenTrades: 2 }), META(assets));
  assert.deepEqual(detail.operations.map(({ asset }) => asset), ['BTC', 'ETH']);
  assert.deepEqual(summary.account.rejected, { margin: 0, maxOpen: 1, maxRisk: 0 });
  assert.equal(summary.account.rejectedEntries, 1);
  assert.equal(summary.account.maxOpenPositions, 2);
  assert.deepEqual(summary.assets.map(({ rejected }) => rejected.maxOpen), [0, 0, 1]);
});

test('con el máximo en riesgo alcanzado, se rechaza; sin stop siempre está en riesgo', () => {
  const assets = ['BTC', 'ETH', 'SOL'];
  const legs = [
    leg('BTC', { prices: flat(3), trades: [{ side: 'long', from: 0, to: 2, stops: [[0, 95]] }] }),
    leg('ETH', { prices: flat(3), trades: [{ side: 'long', from: 0, to: 2 }] }), // sin stop
    leg('SOL', { prices: flat(3), trades: [{ side: 'long', from: 0, to: 2, stops: [[0, 90]] }] }),
  ];
  const { summary, detail } = combinePortfolio(legs, CONFIG(assets, { pctEquity: 10, maxOpenTrades: 10, maxRiskTrades: 2 }), META(assets));
  assert.deepEqual(detail.operations.map(({ asset }) => asset), ['BTC', 'ETH']);
  assert.deepEqual(summary.account.rejected, { margin: 0, maxOpen: 0, maxRisk: 1 });
  assert.equal(summary.account.maxRiskPositions, 2);
});

test('un stop que pasa la entrada libera un hueco de riesgo, también en la misma marca de la entrada', () => {
  const btc = leg('BTC', { prices: flat(6), trades: [{ side: 'long', from: 0, to: 5, stops: [[0, 95], [2, 100]] }] });
  // Corto: deja de estar en riesgo con el stop en la entrada o por debajo.
  const eth = leg('ETH', { prices: flat(6), trades: [{ side: 'short', from: 1, to: 5, stops: [[1, 105], [3, 99]] }] });
  const sol = leg('SOL', { prices: flat(6), trades: [{ side: 'long', from: 1, to: 2 }, { side: 'long', from: 2, to: 3 }, { side: 'long', from: 3, to: 5 }] });
  const assets = ['BTC', 'ETH', 'SOL'];
  const { summary, detail } = combinePortfolio([btc, eth, sol], CONFIG(assets, { pctEquity: 10, maxRiskTrades: 1 }), META(assets));
  // Vela 1: BTC en riesgo, ETH y SOL rechazadas. Vela 2: el stop de BTC llega a la entrada y
  // SOL entra en esa misma vela. Vela 3: SOL cierra y vuelve a entrar en la misma vela.
  assert.deepEqual(detail.operations.map(({ asset, entry }) => [asset, entry.time]), [['BTC', at(0)], ['SOL', at(2)], ['SOL', at(3)]]);
  assert.deepEqual(summary.account.rejected, { margin: 0, maxOpen: 0, maxRisk: 2 });
  const shortOnly = combinePortfolio([eth, sol], CONFIG(['ETH', 'SOL'], { pctEquity: 10, maxRiskTrades: 1 }), META(['ETH', 'SOL']));
  // ETH entra en la 1 y SOL se rechaza en la 2; el corto deja de estar en riesgo en la 3 (stop 99 ≤ entrada 100).
  assert.deepEqual(shortOnly.detail.operations.map(({ asset, entry }) => [asset, entry.time]), [['ETH', at(1)], ['SOL', at(3)]]);
});

test('una salida en la misma marca libera margen antes de las entradas', () => {
  const btc = leg('BTC', { prices: [100, 100, 100], trades: [{ side: 'long', from: 0, to: 1 }] });
  const eth = leg('ETH', { prices: [100, 100, 100], trades: [{ side: 'long', from: 1, to: 2 }] });
  const { detail, summary } = combinePortfolio([btc, eth], CONFIG(['BTC', 'ETH'], { pctEquity: 100 }), META(['BTC', 'ETH']));
  assert.deepEqual(detail.operations.map(({ asset }) => asset), ['BTC', 'ETH']);
  assert.equal(summary.account.rejectedEntries, 0);
});

test('usa el periodo común: lo de antes y lo que empieza antes no cuenta, y lo dice', () => {
  const btc = leg('BTC', {
    prices: [100, 110, 120, 130, 140, 150],
    trades: [{ side: 'long', from: 0, to: 1 }, { side: 'long', from: 1, to: 3 }, { side: 'long', from: 3, to: 4 }],
  });
  const ada = leg('ADA', { prices: flat(6, 1), start: 2 });
  const { summary, detail } = combinePortfolio([btc, ada], CONFIG(['BTC', 'ADA']), META(['BTC', 'ADA']));
  assert.deepEqual(summary.period, { from: at(2), to: at(5) });
  assert.deepEqual(detail.operations.map(({ entry }) => entry.time), [at(3)]);
  assert.equal(detail.equitySeries[0].time, at(2));
  assert.deepEqual(summary.coverage, [{ asset: 'BTC', from: at(0), to: at(5) }, { asset: 'ADA', from: at(2), to: at(5) }]);
  const notice = summary.notices.find(({ code }) => code === 'common_period');
  assert.equal(notice.asset, 'ADA');
  assert.equal(notice.from, at(2));
  assert.match(notice.message, /ADA solo tiene datos desde/);
});

test('lo que sigue abierto al final del periodo común se cierra con su valor de ese momento', () => {
  const btc = leg('BTC', { prices: [100, 100, 100, 110, 130, 150], trades: [{ side: 'long', from: 2, to: 5 }] });
  const ada = leg('ADA', { prices: flat(4, 1) });
  const { summary, detail } = combinePortfolio([btc, ada], CONFIG(['BTC', 'ADA']), META(['BTC', 'ADA']));
  assert.equal(summary.period.to, at(3));
  const [operation] = detail.operations;
  assert.equal(operation.exits.at(-1).reason, 'end_of_period');
  assert.equal(operation.exits.at(-1).time, at(3));
  // 50 % de 1.000 en BTC, que sube un 10 %.
  close(operation.pnl, 50, 1e-6);
  assert.equal(summary.account.finalUsd, 1_050);
});

test('sin datos de un activo en el periodo, error con su nombre', () => {
  const btc = leg('BTC', { prices: flat(3) });
  assert.throws(() => combinePortfolio([btc, { ...leg('ADA', { prices: flat(3) }), equitySeries: [] }], CONFIG(['BTC', 'ADA']), META(['BTC', 'ADA'])), (error) => (
    error instanceof ValidationError && /ADA/.test(error.message)
  ));
  const late = leg('ADA', { prices: flat(9), start: 5 });
  assert.throws(() => combinePortfolio([btc, late], CONFIG(['BTC', 'ADA']), META(['BTC', 'ADA'])), /ADA/);
});

test('liquidación: con el patrimonio bajo el margen de mantenimiento se cierra todo en 0 y no entra nada más', () => {
  const btc = leg('BTC', {
    prices: [100, 95, 84, 90, 100, 100], ref: 1_000, trades: [{ side: 'long', from: 0, to: 3 }],
  });
  const eth = leg('ETH', { prices: flat(6), trades: [{ side: 'long', from: 4, to: 5 }] });
  const config = CONFIG(['BTC', 'ETH'], { sizingMode: 'usd', sizeUsd: 5_000, accountUsd: 1_000, leverage: 10 });
  const { summary, detail } = combinePortfolio([btc, eth], config, META(['BTC', 'ETH'], 10));
  // A 84: -800 sobre 1.000; el mantenimiento es 5.000 × 0,84 / 20 = 210. Los 200 que quedan se pierden.
  assert.deepEqual(summary.account.liquidation, { time: at(2), fraction: 1, forfeitedUsd: 200 });
  assert.equal(summary.account.finalUsd, 0);
  assert.equal(detail.equitySeries.find(({ time }) => time === at(2)).value, 0);
  assert.ok(detail.equitySeries.filter(({ time }) => time > at(2)).every(({ value }) => value === 0));
  assert.deepEqual(detail.operations.map(({ asset, exits }) => [asset, exits.at(-1).reason]), [['BTC', 'liquidation']]);
  close(summary.metrics.netPnl, -1_000, 1e-6);
  assert.equal(summary.account.skippedAfterLiquidation, 1);
  assert.deepEqual([summary.account.maxDrawdownPct, summary.account.maxDrawdownAt, summary.account.signals], [100, at(2), 2]);
  assert.ok(summary.notices.some(({ code }) => code === 'liquidation'));
});

test('mismo resultado byte a byte al repetirlo, sin tocar lo que recibe', () => {
  const legs = [
    leg('BTC', { prices: [100, 103, 99, 104, 101, 108], trades: [{ side: 'long', from: 0, to: 2 }, { side: 'short', from: 2, to: 5 }], feeRate: 0.00045 }),
    leg('ETH', { prices: [10, 10.3, 10.1, 9.7, 9.9, 10.4], trades: [{ side: 'short', from: 1, to: 3 }, { side: 'long', from: 3, to: 5 }], feeRate: 0.00045 }),
  ];
  const before = JSON.stringify(legs);
  const config = CONFIG(['BTC', 'ETH'], { leverage: 3, pctEquity: 37 });
  const first = JSON.stringify(combinePortfolio(legs, config, META(['BTC', 'ETH'])));
  assert.equal(JSON.stringify(combinePortfolio(structuredClone(legs), { ...config }, META(['BTC', 'ETH']))), first);
  assert.equal(JSON.stringify(legs), before);
});

test('las métricas tienen las mismas definiciones que una prueba suelta y dicen por qué falta una', () => {
  const { summary } = combinePortfolio([leg('BTC', { prices: flat(3) })], CONFIG(['BTC']), META(['BTC']));
  assert.equal(summary.metrics.trades, 0);
  assert.equal(summary.metrics.profitFactor, null);
  assert.equal(summary.metrics.undefinedMetrics.profitFactor, 'no_trades');
  assert.equal(summary.metrics.slippagePaid, null);
  assert.equal(summary.metrics.undefinedMetrics.slippagePaid, 'not_tracked');
});

test('si la estrategia elige su propio tamaño, el combinado se marca como aproximado', () => {
  const btc = leg('BTC', { prices: [100, 110, 120], trades: [{ side: 'long', from: 0, to: 1 }] });
  btc.operations[0].qty = 0.5; // 50 USD con un tramo de 100
  const { summary } = combinePortfolio([btc], CONFIG(['BTC']), META(['BTC']));
  assert.equal(summary.approximate.sizesVary, true);
  assert.ok(summary.notices.some(({ code }) => code === 'approximate'));
  const fine = combinePortfolio([leg('BTC', { prices: [100, 110] })], CONFIG(['BTC']), META(['BTC']));
  assert.equal(fine.summary.approximate.sizesVary, false);
  // En v2 la estrategia ve el patrimonio de su tramo, no el de la cuenta: siempre se avisa.
  const v2 = combinePortfolio([leg('BTC', { prices: [100, 110] })], CONFIG(['BTC'], { contract: 'v2' }), META(['BTC']));
  assert.equal(v2.summary.approximate.seesOwnEquity, true);
});

// ── Contra el motor ──────────────────────────────────────────────────────────

const SOURCE = `module.exports.evaluate = async (ctx) => {
  const n = ctx.market.candles().length;
  const position = ctx.account.position();
  if (n % 7 === 0) return position ? signal.close() : signal.long();
  if (n % 11 === 0) return position && position.side === 'short' ? signal.close() : signal.short();
  return signal.hold();
};`;
const candles = (count) => Array.from({ length: count }, (_, i) => {
  const base = 100 + (10 * Math.sin(i / 9)) + (i / 20);
  return {
    time: at(i), closeTime: at(i + 1) - 1, open: base, high: base * 1.012, low: base * 0.988, close: base * (1 + (0.003 * Math.cos(i))), volume: 1,
  };
});
const runEngine = (execution) => engineCore.runBacktest({
  source: SOURCE, baseContext: { market: { candles: candles(320) }, account: {}, params: {} }, warmupBars: 20,
  feeBps: 4.5, slippageBps: 2, stopLossPct: 3, leverage: 1, ...execution,
});
const legFromEngine = async (asset, execution) => {
  const result = await runEngine(execution);
  return { result, leg: { asset, runId: 1, reference: { sizingMode: 'usd', sizeUsd: execution.sizeUsd, pctEquity: null }, operations: operationsFromBacktest(result), equitySeries: result.equitySeries } };
};

test('el orden de las comprobaciones es abiertas, riesgo y margen', () => {
  const assets = ['BTC', 'ETH'];
  const legs = assets.map((asset) => leg(asset, { prices: flat(2), trades: [{ side: 'long', from: 0, to: 1 }] }));
  const { summary } = combinePortfolio(legs, CONFIG(assets, { pctEquity: 100, maxOpenTrades: 1, maxRiskTrades: 1 }), META(assets));
  assert.deepEqual(summary.account.rejected, { margin: 0, maxOpen: 1, maxRisk: 0 });
  const risk = combinePortfolio(legs, CONFIG(assets, { pctEquity: 100, maxRiskTrades: 1 }), META(assets));
  assert.deepEqual(risk.summary.account.rejected, { margin: 0, maxOpen: 0, maxRisk: 1 });
});

test('una «cartera» de un activo da lo mismo que la prueba de ese activo, en USD y en % del patrimonio', async () => {
  const { leg: tramo } = await legFromEngine('BTC', { sizingMode: 'usd', sizeUsd: 100 });
  assert.ok(tramo.operations.length > 10);
  for (const [execution, config] of [
    [{ sizingMode: 'usd', sizeUsd: 250 }, { sizingMode: 'usd', sizeUsd: 250, accountUsd: 1_000 }],
    [{ sizingMode: 'pct_equity', sizeUsd: 1_000, pctEquity: 25 }, { sizingMode: 'pct_equity', sizeUsd: 1_000, pctEquity: 25 }],
  ]) {
    const single = (await runEngine(execution)).metrics;
    const { summary } = combinePortfolio([tramo], CONFIG(['BTC'], config), META(['BTC']));
    for (const key of ['netPnl', 'maxDrawdown', 'expectancy', 'grossProfit', 'grossLoss', 'feePaid', 'endingEquity']) {
      close(summary.metrics[key], single[key], 0.01);
    }
    for (const key of ['trades', 'winRate', 'longTrades', 'shortTrades', 'avgBarsInTrade']) assert.equal(summary.metrics[key], single[key], key);
    // La exposición de la cartera es el % de marcas con algo abierto. La de una prueba suelta suma
    // las velas de cada operación, y la vela en que una cierra y otra abre cuenta dos veces: nunca menos.
    assert.ok(summary.metrics.exposurePct > 0 && summary.metrics.exposurePct <= single.exposurePct, 'exposurePct');
    close(summary.metrics.profitFactor, single.profitFactor, 1e-3);
    assert.equal(summary.account.rejectedEntries, 0);
  }
});

// ── Extremos y rachas ────────────────────────────────────────────────────────

const usdConfig = (assets) => CONFIG(assets, { sizingMode: 'usd', sizeUsd: 100, accountUsd: 1_000 });

test('extremos y rachas: mayor ganancia y pérdida con su activo y fecha, medias, rachas, días, recuperación y tiempo abierta', () => {
  const btc = leg('BTC', {
    prices: [100, 120, 120, 90, 90, 110],
    trades: [{ side: 'long', from: 0, to: 1 }, { side: 'long', from: 2, to: 3, funding: -1 }, { side: 'long', from: 4, to: 5 }],
    feeRate: 0.001,
  });
  const eth = leg('ETH', { prices: [50, 50, 50, 50, 40, 40], trades: [{ side: 'short', from: 3, to: 4 }] });
  const { summary, detail } = combinePortfolio([btc, eth], usdConfig(['BTC', 'ETH']), META(['BTC', 'ETH']));
  const { extremes } = summary;
  const pnls = detail.operations.map(({ pnl }) => pnl);
  assert.deepEqual([extremes.bestTrade.asset, extremes.bestTrade.time], ['BTC', at(5)]);
  assert.equal(extremes.bestTrade.pnl, Math.max(...pnls));
  assert.deepEqual([extremes.worstTrade.asset, extremes.worstTrade.time, extremes.worstTrade.pnl], ['BTC', at(3), Math.min(...pnls)]);
  // Las mismas definiciones que una prueba suelta.
  assert.equal(extremes.avgWin, summary.metrics.avgWin);
  close(extremes.avgWin, (pnls[0] + pnls[2] + pnls[3]) / 3, 1e-3);
  close(extremes.avgLoss, -pnls[1], 1e-3);
  // Cierres: gana, pierde, gana (ETH), gana.
  assert.deepEqual([extremes.maxWinStreak, extremes.maxLossStreak], [2, 1]);
  assert.equal(extremes.avgTimeOpenMs, H);
  close(extremes.feesPaid, detail.operations.reduce((total, { fees }) => total + fees, 0), 1e-4);
  assert.equal(extremes.funding, -1);
  // Días UTC: at(0) y at(1) son del 14 nov 2023; el resto, del 15.
  assert.deepEqual(extremes.bestDay, { day: Date.UTC(2023, 10, 14), pnl: pnls[0] });
  assert.equal(extremes.worstDay.day, Date.UTC(2023, 10, 15));
  close(extremes.worstDay.pnl, detail.equitySeries.at(-1).value - detail.equitySeries[1].value, 1e-4);
  // Por debajo del máximo de la vela 1 (en la 2 ya resta la comisión de entrar) hasta la 5.
  assert.deepEqual(extremes.longestRecovery, { ms: 4 * H, from: at(1), to: at(5), recovered: true });
  assert.deepEqual(extremes.undefinedMetrics, {});
  // La curva de caídas: cuánto por debajo del máximo anterior.
  const dip = detail.drawdownSeries.find(({ time }) => time === at(3));
  close(dip.value, Math.max(...detail.equitySeries.slice(0, 4).map(({ value }) => value)) - detail.equitySeries[3].value, 1e-4);
  assert.ok(dip.pct > 0);
  assert.equal(detail.drawdownSeries.at(-1).value, 0);
});

test('sin operaciones, solo ganadas o una sola: cada cifra tiene valor o su motivo, nunca NaN', () => {
  const none = combinePortfolio([leg('BTC', { prices: flat(3) }), leg('ETH', { prices: flat(3) })], usdConfig(['BTC', 'ETH']), META(['BTC', 'ETH'])).summary.extremes;
  assert.deepEqual([none.bestTrade, none.worstTrade, none.avgWin, none.avgLoss, none.maxWinStreak, none.maxLossStreak, none.avgTimeOpenMs], [null, null, null, null, null, null, null]);
  assert.deepEqual(none.undefinedMetrics, {
    bestTrade: 'no_trades', worstTrade: 'no_trades', maxWinStreak: 'no_trades', maxLossStreak: 'no_trades', avgTimeOpenMs: 'no_trades', avgWin: 'no_trades', avgLoss: 'no_trades',
  });
  assert.deepEqual([none.bestDay.pnl, none.worstDay.pnl, none.longestRecovery.ms, none.feesPaid, none.funding], [0, 0, 0, 0, 0]);

  const wins = combinePortfolio([leg('BTC', { prices: [100, 110, 120], trades: [{ side: 'long', from: 0, to: 1 }, { side: 'long', from: 1, to: 2 }] })], usdConfig(['BTC']), META(['BTC'])).summary.extremes;
  assert.deepEqual([wins.maxWinStreak, wins.maxLossStreak, wins.avgLoss, wins.undefinedMetrics.avgLoss], [2, 0, null, 'no_losses']);

  const single = combinePortfolio([leg('BTC', { prices: [100, 90], trades: [{ side: 'long', from: 0, to: 1 }] })], usdConfig(['BTC']), META(['BTC'])).summary.extremes;
  assert.deepEqual([single.maxWinStreak, single.maxLossStreak, single.bestTrade.pnl, single.worstTrade.pnl], [0, 1, -10, -10]);
  assert.deepEqual([single.avgWin, single.undefinedMetrics.avgWin], [null, 'no_wins']);
  assert.deepEqual(single.longestRecovery, { ms: H, from: at(0), to: null, recovered: false });
  for (const value of [none, wins, single].flatMap((item) => Object.values(item))) assert.ok(!Number.isNaN(value));
});

test('con liquidación a mitad: la peor operación es la liquidada y la cuenta no se recupera', () => {
  const btc = leg('BTC', { prices: [100, 95, 84, 90, 100, 100], ref: 1_000, trades: [{ side: 'long', from: 0, to: 3 }] });
  const eth = leg('ETH', { prices: flat(6), trades: [{ side: 'long', from: 4, to: 5 }] });
  const config = CONFIG(['BTC', 'ETH'], { sizingMode: 'usd', sizeUsd: 5_000, accountUsd: 1_000, leverage: 10 });
  const { summary, detail } = combinePortfolio([btc, eth], config, META(['BTC', 'ETH'], 10));
  const { extremes } = summary;
  assert.deepEqual([extremes.worstTrade.asset, extremes.worstTrade.time], ['BTC', at(2)]);
  close(extremes.worstTrade.pnl, -1_000, 1e-6);
  assert.equal(extremes.longestRecovery.recovered, false);
  assert.equal(detail.drawdownSeries.at(-1).pct, 100);
});

test('una vela con hueco que cierra la posición bajo cero liquida la cuenta en 0, y lo de después no es un rechazo', () => {
  // 40.000 de nocional sobre 10.000: el largo sale en 70 de golpe y perdería 12.000.
  const a = leg('A', { prices: [100, 100, 100, 70, 70, 70], trades: [{ side: 'long', from: 1, to: 3 }], ref: 40_000 });
  const b = leg('B', { prices: flat(6, 10), trades: [{ side: 'long', from: 4, to: 5 }], ref: 40_000, runId: 2 });
  const { summary, detail } = combinePortfolio([a, b], CONFIG(['A', 'B'], { sizingMode: 'usd', sizeUsd: 40_000, accountUsd: 10_000, leverage: 10 }), META(['A', 'B']));
  // Llega a 0 a 10.000/12.000 del hueco: a 75, entre 100 y 70.
  assert.deepEqual(summary.account.liquidation, { time: at(3), fraction: 0.833333, forfeitedUsd: 0 });
  assert.equal(summary.account.finalUsd, 0);
  assert.equal(summary.account.returnPct, -100);
  assert.deepEqual(summary.account.rejected, { margin: 0, maxOpen: 0, maxRisk: 0 });
  assert.equal(summary.account.skippedAfterLiquidation, 1);
  assert.ok(detail.equitySeries.every(({ value }) => value >= 0));
  const [operation] = detail.operations;
  assert.equal(operation.exits.at(-1).reason, 'liquidation');
  close(operation.exits.at(-1).price, 75, 1e-6);
  close(operation.pnl, -10_000, 1e-6);
});

test('la exposición es el % de marcas con algo abierto, aunque haya varias a la vez', () => {
  const a = leg('A', { prices: flat(5, 1), trades: [{ side: 'long', from: 0, to: 4 }] });
  const b = leg('B', { prices: flat(5, 1), trades: [{ side: 'long', from: 0, to: 4 }], runId: 2 });
  const both = combinePortfolio([a, b], CONFIG(['A', 'B'], { sizingMode: 'usd', sizeUsd: 100, accountUsd: 10_000 }), META(['A', 'B']));
  assert.equal(both.summary.metrics.exposurePct, 100);
  const c = leg('A', { prices: flat(5, 1), trades: [{ side: 'long', from: 0, to: 1 }] });
  const d = leg('B', { prices: flat(5, 1), trades: [], runId: 2 });
  const some = combinePortfolio([c, d], CONFIG(['A', 'B'], { sizingMode: 'usd', sizeUsd: 100, accountUsd: 10_000 }), META(['A', 'B']));
  assert.equal(some.summary.metrics.exposurePct, 40); // abierta en las marcas 0 y 1 de 5
});

test('lo cerrado al final del periodo o por liquidación cuenta sus comisiones y su funding', () => {
  // Sigue abierta al final: la comisión de entrada (1) ya está en su resultado y debe constar.
  const a = leg('A', { prices: [100, 100, 110, 110, 110, 110, 120], trades: [{ side: 'long', from: 1, to: 6, funding: -6 }], ref: 1_000, feeRate: 0.001 });
  const cut = { ...a, equitySeries: a.equitySeries.slice(0, 6) };
  const { summary, detail } = combinePortfolio([cut], CONFIG(['A'], { sizingMode: 'usd', sizeUsd: 1_000, accountUsd: 10_000, feeBps: 10 }), META(['A']));
  const [operation] = detail.operations;
  const [exit] = operation.exits;
  assert.equal(exit.reason, 'end_of_period');
  // Su valor en la marca 5: 10 × (110 − 100) − 1 de entrada − 1.1 de salida estimada − 4.8 de funding (4 de 5 velas).
  close(operation.pnl, 93.1, 1e-4);
  close(exit.price, 110, 1e-6);
  close(operation.fees, 2.1, 1e-6);
  close(operation.funding, -4.8, 1e-6);
  close(summary.metrics.feePaid, 2.1, 1e-6);
  close(summary.extremes.feesPaid, 2.1, 1e-6);
  close(summary.extremes.funding, -4.8, 1e-6);
  close(summary.assets[0].feePaid, 2.1, 1e-6);
});

test('un stop que vuelve al lado de la pérdida cuenta otra vez en riesgo, sin cerrar nada: el pico puede pasar del límite', () => {
  const a = leg('A', { prices: flat(6), trades: [{ side: 'long', from: 0, to: 5, stops: [[0, 95], [2, 101], [4, 95]] }] });
  const b = leg('B', { prices: flat(6, 10), trades: [{ side: 'long', from: 3, to: 5, stops: [[3, 9]] }], runId: 2 });
  const { summary } = combinePortfolio([a, b], CONFIG(['A', 'B'], { pctEquity: 30, maxRiskTrades: 1 }), META(['A', 'B']));
  // En la marca 3 A está protegida y B entra; en la 4 A vuelve a estar en riesgo y son dos.
  assert.equal(summary.account.rejected.maxRisk, 0);
  assert.equal(summary.metrics.trades, 2);
  assert.equal(summary.account.maxRiskPositions, 2);
});

test('con useFullEquity en la versión, pedir valor fijo dice por qué no se puede', () => {
  const { planPortfolio } = require('../src/services/lab/portfolio-plan');
  const runConfig = { assets: ['BTC', 'ETH'], timeframe: '1h', from: 1, to: 2, sizingMode: 'usd', sizeUsd: 100, accountUsd: 1_000 };
  assert.throws(() => planPortfolio({ runConfig, version: { params: { useFullEquity: true, sizeUsd: 1_000 } }, ownParams: {} }), (error) => {
    assert.ok(error instanceof ValidationError);
    assert.match(error.message, /useFullEquity/);
    return true;
  });
});

test('liquidada con otra abierta: todo se cierra donde la cuenta llega a 0, nadie gana lo que no ganó y todo cuadra con la cuenta', () => {
  // G pierde 12.000 de golpe en una cuenta de 10.000; K sigue abierta y plana.
  const g = leg('G', { prices: [100, 100, 100, 60, 60, 60], trades: [{ side: 'long', from: 1, to: 3, stops: [[1, 95]] }], ref: 30_000 });
  const k = leg('K', { prices: flat(6, 10), trades: [{ side: 'long', from: 2, to: 5 }], ref: 30_000, runId: 2 });
  const { summary, detail } = combinePortfolio([g, k], CONFIG(['G', 'K'], { sizingMode: 'usd', sizeUsd: 30_000, accountUsd: 10_000, leverage: 10 }), META(['G', 'K']));
  assert.deepEqual(summary.account.liquidation, { time: at(3), fraction: 0.833333, forfeitedUsd: 0 });
  close(detail.operations.find(({ asset }) => asset === 'G').exits.at(-1).price, 66.666667, 1e-6);
  assert.equal(summary.account.finalUsd, 0);
  const byId = Object.fromEntries(detail.operations.map((operation) => [operation.asset, operation]));
  close(byId.G.pnl, -10_000, 1e-6);
  assert.equal(byId.G.exits.at(-1).reason, 'liquidation');
  close(byId.K.pnl, 0, 1e-6); // su valor en la marca, sin ganancia regalada
  assert.equal(byId.K.exits.at(-1).reason, 'liquidation');
  close(detail.operations.reduce((total, { pnl }) => total + pnl, 0), summary.account.finalUsd - summary.account.initialUsd, 1e-6);
  assert.ok(summary.assets.every(({ netPnl }) => netPnl >= -10_000 - 1e-6));
  assert.ok(!(summary.extremes.bestTrade?.pnl > 0));
});

test('una vela con hueco que deja la cuenta justo en 0 también la liquida', () => {
  const g = leg('G', { prices: [100, 100, 100, 60, 60, 60], trades: [{ side: 'long', from: 1, to: 3 }], ref: 25_000 });
  const k = leg('K', { prices: flat(6, 10), trades: [{ side: 'long', from: 4, to: 5 }], ref: 25_000, runId: 2 });
  const { summary } = combinePortfolio([g, k], CONFIG(['G', 'K'], { sizingMode: 'usd', sizeUsd: 25_000, accountUsd: 10_000, leverage: 10 }), META(['G', 'K']));
  assert.deepEqual(summary.account.liquidation, { time: at(3), fraction: 1, forfeitedUsd: 0 });
  assert.deepEqual(summary.account.rejected, { margin: 0, maxOpen: 0, maxRisk: 0 });
  assert.equal(summary.account.skippedAfterLiquidation, 1);
});

test('una vela con hueco liquida donde la cuenta llega a 0: se cierra todo a ese precio y la suma cuadra', () => {
  // C pierde 4.000 en la marca 2, cubierto por lo que gana B abierta (+5.000). En la 3 B cae de 150
  // a 95: la cuenta pasa de 2.000 a −3.500. Llega a 0 a 2.000/5.500 del movimiento: B a 130.
  const c = leg('C', { prices: [100, 100, 60, 60, 60], trades: [{ side: 'long', from: 1, to: 2 }], ref: 10_000 });
  const config = CONFIG(['B', 'C'], { sizingMode: 'usd', sizeUsd: 10_000, accountUsd: 1_000, leverage: 50 });
  for (const exitPrice of [95, 101]) { // 101: B aún sale ganando, pero la cuenta queda bajo 0
    const b = leg('B', { prices: [100, 100, 150, exitPrice, exitPrice], trades: [{ side: 'long', from: 1, to: 3 }], ref: 10_000, runId: 2 });
    const { summary, detail } = combinePortfolio([b, c], config, META(['B', 'C']));
    assert.equal(summary.account.liquidation.time, at(3));
    close(summary.account.liquidation.fraction, 2_000 / (2_000 - (1_000 - 4_000 + (100 * (exitPrice - 100)))), 1e-6);
    assert.equal(summary.account.liquidation.forfeitedUsd, 0);
    assert.equal(summary.account.finalUsd, 0);
    const byAsset = Object.fromEntries(detail.operations.map((operation) => [operation.asset, operation]));
    close(byAsset.B.exits.at(-1).price, 130, 1e-6);
    assert.equal(byAsset.B.exits.at(-1).reason, 'liquidation');
    close(byAsset.B.pnl, 3_000, 1e-4);
    close(byAsset.C.pnl, -4_000, 1e-4);
    assert.equal(byAsset.C.exits.at(-1).reason, 'signal');
    close(detail.operations.reduce((total, { pnl }) => total + pnl, 0), summary.account.finalUsd - summary.account.initialUsd, 1e-4);
    close(summary.metrics.netPnl, -1_000, 1e-4);
    close(detail.assetSeries.reduce((total, { points }) => total + points.at(-1).value, 0), -1_000, 1e-4);
  }
});

test('liquidación por mantenimiento: se cierra al precio de la marca y lo que queda se pierde como comisión de liquidación', () => {
  const btc = leg('BTC', { prices: [100, 95, 84, 90, 100, 100], ref: 1_000, trades: [{ side: 'long', from: 0, to: 3 }] });
  const config = CONFIG(['BTC'], { sizingMode: 'usd', sizeUsd: 5_000, accountUsd: 1_000, leverage: 10 });
  const { summary, detail } = combinePortfolio([btc], config, META(['BTC'], 10));
  // A 84 la cuenta tiene 200 y el mantenimiento es 210: se cierra a 84 y esos 200 se pierden.
  assert.deepEqual(summary.account.liquidation, { time: at(2), fraction: 1, forfeitedUsd: 200 });
  const [operation] = detail.operations;
  close(operation.exits.at(-1).price, 84, 1e-6);
  close(operation.pnl, -1_000, 1e-6);
  close(operation.fees, 200, 1e-6);
});

/** Generador con semilla (mulberry32): mismos números para la misma semilla. */
function seeded(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function scenario(seed) {
  const random = seeded(seed);
  const pick = (list) => list[Math.floor(random() * list.length)];
  const between = (low, high) => low + (random() * (high - low));
  const count = 1 + Math.floor(random() * 4);
  const assets = ['A', 'B', 'C', 'D'].slice(0, count);
  const length = 6 + Math.floor(random() * 35);
  const feeRate = pick([0, 0.00045, 0.001]);
  const ref = pick([1_000, 5_000, 20_000]);
  const series = {};
  const trap = count >= 2 && random() < 0.35;
  const gapAt = 3 + Math.floor(random() * (length - 4));
  const lossAt = 1 + Math.floor(random() * (gapAt - 1));
  const legs = assets.map((asset, index) => {
    const prices = [between(20, 200)];
    // Tendencias que dan ganancias grandes abiertas, y huecos que las deshacen.
    const drift = pick([0, 0, 0.1, -0.1]);
    for (let i = 1; i < length; i += 1) {
      const gap = random() < 0.2 ? between(-0.6, 0.6) : between(-0.05, 0.05);
      prices.push(Math.max(1, prices[i - 1] * (1 + gap + drift)));
    }
    const trades = [];
    for (let i = 0; i < length;) {
      if (random() < 0.45) {
        const to = Math.min(length - 1, i + Math.floor(random() * 10));
        const side = random() < 0.5 ? 'long' : 'short';
        const entry = prices[i];
        const stops = random() < 0.7 ? [[i, entry * (side === 'long' ? pick([0.95, 1.01]) : pick([1.05, 0.99]))]] : [];
        trades.push({ side, from: i, to, funding: random() < 0.5 ? between(-0.01, 0.01) * ref : 0, stops });
        i = random() < 0.3 ? to : to + 1;
        if (i === to && to === length - 1) break;
      } else i += 1;
    }
    if (trap && index < 2) {
      // Una cae y sale con pérdida cubierta por lo que gana la otra abierta; luego un hueco
      // se lleva esa ganancia (el caso que una vez dejó la suma sin cuadrar).
      const rise = between(0.05, 0.2);
      const fall = between(0.3, 0.95);
      for (let i = 1; i < length; i += 1) {
        if (index === 0) prices[i] = i < gapAt ? prices[i - 1] * (1 + rise) : (i === gapAt ? prices[i - 1] * (1 - fall) : prices[i - 1]);
        else prices[i] = i === lossAt ? prices[i - 1] * (1 - between(0.2, 0.6)) : prices[i - 1];
      }
      trades.length = 0;
      trades.push(index === 0 ? { side: 'long', from: 0, to: Math.min(length - 1, gapAt + (random() < 0.5 ? 0 : 1)) } : { side: 'long', from: 0, to: lossAt });
    }
    series[asset] = prices;
    return leg(asset, { prices, trades, ref, feeRate, start: random() < 0.2 ? 1 : 0, runId: index + 1 });
  });
  const usd = random() < 0.5;
  const config = CONFIG(assets, {
    sizingMode: usd ? 'usd' : 'pct_equity',
    sizeUsd: usd ? pick([1_000, 5_000, 20_000]) : pick([1_000, 10_000]),
    accountUsd: usd ? pick([1_000, 2_000, 5_000]) : undefined,
    pctEquity: pick([25, 100, 500, 2_000]),
    leverage: pick([1, 5, 20, 50, 50]),
    maxOpenTrades: random() < 0.3 ? 2 : null,
    maxRiskTrades: random() < 0.3 ? 1 : null,
    feeBps: feeRate * 10_000,
  });
  const meta = Object.fromEntries(assets.map((asset) => [asset, { maxLeverage: pick([3, 10, 50, 50]) }]));
  if (trap) {
    Object.assign(config, { sizingMode: 'usd', sizeUsd: pick([5_000, 20_000]), accountUsd: 1_000, leverage: 50, maxOpenTrades: null, maxRiskTrades: null });
    meta.A.maxLeverage = 50;
    meta.B.maxLeverage = 50;
  }
  return { legs, config, meta, series };
}

test('propiedad: en muchas carteras generadas la suma cuadra, la cuenta no baja de 0 y lo liquidado sale entre dos marcas', () => {
  let liquidated = 0;
  let midCandle = 0;
  for (let seed = 1; seed <= 600; seed += 1) {
    const { legs, config, meta, series } = scenario(seed);
    const first = combinePortfolio(legs, config, meta);
    const again = combinePortfolio(legs, config, meta);
    assert.equal(JSON.stringify(again), JSON.stringify(first), `semilla ${seed}: no es determinista`);
    const { summary, detail } = first;
    const where = `semilla ${seed}`;
    const sum = detail.operations.reduce((total, { pnl }) => total + pnl, 0);
    const tolerance = 1e-3 + (detail.operations.length * 1e-4);
    assert.ok(Math.abs(sum - (summary.account.finalUsd - summary.account.initialUsd)) <= tolerance, `${where}: Σ ${sum} ≠ ${summary.account.finalUsd - summary.account.initialUsd}`);
    assert.ok(summary.account.finalUsd >= 0, `${where}: final ${summary.account.finalUsd}`);
    assert.ok(detail.equitySeries.every(({ value }) => value >= 0), `${where}: curva bajo 0`);
    if (!summary.account.liquidation) continue;
    liquidated += 1;
    if (summary.account.liquidation.fraction < 1) midCandle += 1;
    assert.equal(summary.account.finalUsd, 0, where);
    const markIndex = Math.round((summary.account.liquidation.time - at(0)) / H);
    for (const operation of detail.operations) {
      const exit = operation.exits.at(-1);
      if (exit.reason !== 'liquidation') continue;
      const prices = series[operation.asset];
      const entered = operation.entry.time === summary.account.liquidation.time;
      const ends = [prices[markIndex], entered ? prices[markIndex] : prices[markIndex - 1]];
      const [low, high] = [Math.min(...ends), Math.max(...ends)];
      const slack = 1e-6 * high;
      assert.ok(exit.price >= low - slack && exit.price <= high + slack, `${where}: ${operation.asset} a ${exit.price}, fuera de [${low}, ${high}]`);
    }
  }
  // Que el generador de verdad pruebe la liquidación, también a mitad de vela.
  assert.ok(liquidated >= 50, `solo ${liquidated} liquidadas`);
  assert.ok(midCandle >= 20, `solo ${midCandle} a mitad de vela`);
});

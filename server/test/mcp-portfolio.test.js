/**
 * Carteras por MCP: run_experiment con config.assets y get_experiment con el combinado.
 * Contra Postgres desechable (TEST_DATABASE_URL), sin red ni ejecutor.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const experiments = require('../src/repositories/experiments.repository');
const runInputs = require('../src/services/lab/run-inputs.service');
const { createPortfolioRuns } = require('../src/services/lab/portfolio-runs.service');
const { DATABASE_URL, PERIOD, start } = require('./helpers/mcp-harness');

const skip = !DATABASE_URL && 'TEST_DATABASE_URL no definido';
const { asset: _asset, ...BASE } = PERIOD;
const T = Date.UTC(2025, 0, 2);

test('run_experiment con assets lanza una cartera y get_experiment devuelve el combinado', { skip }, async (t) => {
  const { ana, connect } = await start(t);
  // El combinado no pregunta a Hyperliquid: cada tramo guardó su apalancamiento máximo.
  t.mock.method(runInputs, 'loadMaxLeverage', async () => { throw new Error('el combinado no debe llamar a Hyperliquid'); });
  const { ok, fails } = await connect(ana, ['read', 'research']);
  const config = { ...BASE, assets: ['BTC', 'ETH'], sizingMode: 'usd', sizeUsd: 100, accountUsd: 1_000, leverage: 2, maxOpenTrades: 2, maxRiskTrades: 1 };
  const launched = await ok('run_experiment', { versionId: 1001, idempotencyKey: 'cartera-1', config });
  assert.equal(launched.status, 'pending');
  const pending = await ok('get_experiment', { experimentId: launched.experimentId });
  assert.deepEqual([pending.kind, pending.config.assets, pending.config.maxRiskTrades, pending.portfolio], ['portfolio', ['BTC', 'ETH'], 1, null]);

  for (let i = 0; i < 2; i += 1) {
    const run = await experiments.claimNextRun({});
    const pnl = run.config.asset === 'BTC' ? 10 : -4;
    await experiments.finishRun(run.id, run.leaseToken, {
      status: 'completed',
      metrics: { netPnl: pnl, trades: 1, inputs: { maxLeverage: 20 } },
      operations: [{
        id: 'p1', side: 'long', entry: { time: T + 3_600_000, price: 100, reason: null }, exits: [{ time: T + 7_200_000, price: 100 + pnl, qty: 1, reason: 's', pnl }],
        qty: 1, stop: [], takeProfit: [], fees: 0, funding: 0, pnl, status: 'closed',
      }],
      equitySeries: [0, 1, 2].map((n) => ({ time: T + (n * 3_600_000), value: n === 2 ? pnl : 0 })),
    });
  }
  await createPortfolioRuns({ logger: { warn() {} }, events: { publish() {} } }).combine(launched.experimentId);
  const done = await ok('get_experiment', { experimentId: launched.experimentId });
  assert.equal(done.status, 'completed');
  // Las dos entran a la vez sin stop (en riesgo): con máximo 1 en riesgo, ETH no se abre.
  assert.deepEqual(done.portfolio.account.rejected, { margin: 0, maxOpen: 0, maxRisk: 1 });
  assert.equal(done.portfolio.account.finalUsd, 1_010);
  assert.deepEqual(done.portfolio.assets.map(({ asset, netPnl }) => [asset, netPnl]), [['BTC', 10], ['ETH', 0]]);
  assert.match(done.portfolio.period.from, /^2025-01-02T/);
  assert.ok(done.portfolio.notices.some(({ code, message }) => code === 'margin_rejections' && /en riesgo/.test(message)));
  assert.equal('equitySeries' in done.portfolio, false);
  // Todas las fechas en ISO, también las de los extremos; los avisos con sus datos.
  assert.match(done.portfolio.extremes.bestTrade.time, /^2025-01-02T02:/);
  assert.match(done.portfolio.extremes.bestDay.day, /^2025-01-02T00:00/);
  assert.deepEqual(done.portfolio.notices.find(({ code }) => code === 'margin_rejections').rejected, { margin: 0, maxOpen: 0, maxRisk: 1 });
  assert.equal(done.portfolio.assets[0].maxLeverage, 20);

  const bad = await fails('run_experiment', { versionId: 1001, idempotencyKey: 'cartera-2', config: { ...config, assets: ['BTC'] } });
  assert.match(bad.message, /de 2 a 12 activos/);
});

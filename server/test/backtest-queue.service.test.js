const test = require('node:test');
const assert = require('node:assert/strict');

const backtestingService = require('../src/services/backtesting.service');
const queue = require('../src/services/backtest-queue.service');

const read = (stored) => JSON.parse(Buffer.concat(stored.chunks).toString());

test('enqueue + waitForJob ejecuta el backtest exactamente una vez', async (t) => {
  const originalSimulate = backtestingService.simulateBacktest;
  let executions = 0;
  backtestingService.simulateBacktest = async () => {
    executions += 1;
    return { metrics: { trades: 2 } };
  };
  t.after(() => {
    backtestingService.simulateBacktest = originalSimulate;
    queue.stop();
  });

  const { jobId } = queue.enqueue(901, { strategyId: 11, asset: 'BTC', timeframe: '15m' });
  const job = await queue.waitForJob(jobId, 901, { timeoutMs: 1_000 });

  assert.equal(job.status, 'completed');
  assert.equal(read(job.result).metrics.trades, 2);
  assert.equal(executions, 1);
});

test('los resultados guardados ceden su memoria, el más antiguo entregado primero', async (t) => {
  const { withBacktestBudget } = require('../src/services/backtest-budget');
  const originalSimulate = backtestingService.simulateBacktest;
  // Cada resultado ocupa 90 MB una vez guardado: caben dos, no tres.
  const filler = 'x'.repeat(90 * 1024 * 1024);
  backtestingService.simulateBacktest = (_userId, _input, options) => (
    withBacktestBudget(Array(9_000).fill({}), options, async () => ({ metrics: { trades: 1 }, filler })));
  t.after(() => { backtestingService.simulateBacktest = originalSimulate; });

  const run = async (userId) => {
    const { jobId } = queue.enqueue(userId, { asset: 'BTC', scriptSource: 'x' });
    const job = await queue.waitForJob(jobId, userId, { timeoutMs: 5_000 });
    job.result?.open()(); // una entrega completa
    return job;
  };
  const first = await run(911);
  const second = await run(912);
  assert.equal(first.status, 'completed');
  assert.equal(second.status, 'completed');
  assert.equal((await run(913)).status, 'completed');

  // Si ni descartándolo todo cabe el nuevo, no se descarta nada.
  let finish;
  const running = withBacktestBudget(Array(4_000).fill({}), {}, () => new Promise((resolve) => { finish = resolve; }));
  await assert.rejects(withBacktestBudget(Array(20_000).fill({}), { waitMs: 50 }, async () => 'no'), { code: 'BACKTEST_BUSY' });
  assert.equal(queue.getJob(second.id, 912).status, 'completed');
  finish();
  await running;

  // Mientras alguien lo recibe, tampoco.
  const close = queue.getJob(second.id, 912).result.open();
  await assert.rejects(withBacktestBudget(Array(20_000).fill({}), { waitMs: 50 }, async () => 'no'), { code: 'BACKTEST_BUSY' });
  assert.equal(queue.getJob(second.id, 912).status, 'completed');
  close();

  const lost = queue.getJob(first.id, 911);
  assert.equal(lost.status, 'failed');
  assert.match(lost.error, /Vuelve a ejecutar/);
  assert.equal(queue.getJob(second.id, 912).status, 'completed');
  assert.equal('result' in queue.getUserJobs(912)[0], false);
});

test('sin memoria libre, un backtest espera y luego falla con un 429 claro', async () => {
  const { withBacktestBudget } = require('../src/services/backtest-budget');
  const big = Array(20_000).fill({});
  let finish;
  const running = withBacktestBudget(big, {}, () => new Promise((resolve) => { finish = resolve; }));
  await assert.rejects(withBacktestBudget(big, { waitMs: 50 }, async () => 'no'), {
    status: 429, code: 'BACKTEST_BUSY', message: /demasiados backtests/,
  });
  // Uno pequeño cabe aunque haya uno grande esperando.
  const waiting = withBacktestBudget(big, { waitMs: 5_000 }, async () => 'después');
  assert.equal(await withBacktestBudget(Array(100).fill({}), { waitMs: 50 }, async () => 'pequeño'), 'pequeño');
  finish();
  await running;
  assert.equal(await waiting, 'después');
  await assert.rejects(withBacktestBudget(Array(20_001).fill({}), {}, async () => 'no'), { code: 'VALIDATION_ERROR' });
  // Un fallo también devuelve la reserva.
  await assert.rejects(withBacktestBudget(big, {}, async () => { throw new Error('corte'); }), /corte/);
  assert.equal(await withBacktestBudget(big, { waitMs: 50 }, async () => 'libre'), 'libre');
});

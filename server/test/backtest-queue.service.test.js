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

test('quien espera en pantalla recibe la memoria antes que la cola, sin dejarla sin sitio para siempre', async (t) => {
  const { withBacktestBudget } = require('../src/services/backtest-budget');
  const flush = async () => { for (let i = 0; i < 5; i += 1) await new Promise(setImmediate); };
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const order = [];
  const finish = {};
  const launch = (name, candles, options) => withBacktestBudget(Array(candles).fill({}), options, () => {
    order.push(name);
    return new Promise((resolve) => { finish[name] = resolve; });
  }).catch((error) => order.push(`${name}: ${error.code}`));
  const queued = { waitMs: 300_000 };
  const onScreen = { waitMs: 10_000, onScreen: true };

  const all = [launch('ocupa', 20_000, {}), launch('cola', 10_000, queued), launch('pantalla', 15_000, onScreen)];
  await flush();
  assert.deepEqual(order, ['ocupa']);
  // La cola llegó antes y los dos no caben juntos.
  finish.ocupa();
  await flush();
  assert.deepEqual(order, ['ocupa', 'pantalla']);

  // Mientras la cola es paciente, lo que se pide en pantalla sigue entrando…
  t.mock.timers.tick(119_000);
  all.push(launch('otra', 1_000, onScreen));
  await flush();
  assert.equal(order.at(-1), 'otra');
  // …y a los dos minutos le toca a ella.
  t.mock.timers.tick(1_000);
  all.push(launch('tarde', 1_000, onScreen));
  await flush();
  assert.equal(order.at(-1), 'otra');
  finish.pantalla();
  await flush();
  assert.deepEqual(order.slice(-2), ['cola', 'tarde']);

  for (const name of ['otra', 'cola', 'tarde']) finish[name]();
  await Promise.all(all);
});

test('quien deja de esperar en pantalla deja pasar a la cola, y muchos en pantalla no la echan', async () => {
  const { withBacktestBudget } = require('../src/services/backtest-budget');
  const candles = (count) => Array(count).fill({});
  let finish;
  const running = withBacktestBudget(candles(12_000), {}, () => new Promise((resolve) => { finish = resolve; }));
  const crowd = Array.from({ length: 20 }, () => assert.rejects(
    withBacktestBudget(candles(15_000), { waitMs: 100, onScreen: true }, async () => 'no'), { code: 'BACKTEST_BUSY' },
  ));
  // Cabría ya, pero tiene delante a los de pantalla.
  const queued = withBacktestBudget(candles(5_000), { waitMs: 5_000 }, async () => 'cola');
  assert.equal(await Promise.race([queued, new Promise((resolve) => { setTimeout(resolve, 30, 'espera'); })]), 'espera');
  await Promise.all(crowd);
  assert.equal(await queued, 'cola');
  finish();
  await running;
});

test('la cola no pide prioridad de pantalla', async (t) => {
  const { mock } = t.mock.method(backtestingService, 'simulateBacktest', async () => ({ metrics: {} }));
  const { jobId } = queue.enqueue(921, {});
  await queue.waitForJob(jobId, 921, { timeoutMs: 1_000 });
  assert.equal(mock.calls[0].arguments[2].onScreen, undefined);
});

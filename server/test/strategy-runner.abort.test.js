/** Abortar un trabajo del ejecutor, en el proceso embebido y por el socket real. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createRunnerClient } = require('../src/strategy-runner/client');
const { withBacktestBudget } = require('../src/services/backtest-budget');
const strategyEngine = require('../src/services/strategy-engine.service');
const { JobAbortedError } = require('../src/errors/app-error');
const { HOLD, backtestJob, job, startRunnerProcess } = require('./helpers/strategy-runner');

const SPIN = 'for (;;) {}';
const spin = (signal) => backtestJob(SPIN, { lane: 'batch', timeoutMs: 60_000, signal });
const quick = (signal) => job(HOLD, { lane: 'batch', signal });

const childrenOf = (pid) => {
  const pids = [];
  for (const task of fs.readdirSync(`/proc/${pid}/task`)) {
    pids.push(...fs.readFileSync(`/proc/${pid}/task/${task}/children`, 'utf8').trim().split(' ').filter(Boolean));
  }
  return pids;
};

async function until(check, ms, message) {
  const deadline = Date.now() + ms;
  while (!check()) {
    assert.ok(Date.now() < deadline, message);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const isAborted = (error) => {
  assert.ok(error instanceof JobAbortedError, `${error.code}: ${error.message}`);
  assert.equal(error.code, 'JOB_ABORTED');
  return true;
};

const MODES = {
  embedded: async () => ({ ...createRunnerClient({ mode: 'embedded' }), pid: process.pid }),
  socket: async (t) => {
    const runner = await startRunnerProcess(t);
    return { runJob: runner.runJob, pid: runner.child.pid };
  },
};

for (const [mode, start] of Object.entries(MODES)) {
  test(`${mode}: abortar mata al hijo y deja libre el hueco`, async (t) => {
    const { runJob, pid } = await start(t);
    const controller = new AbortController();
    const running = runJob(spin(controller.signal));
    running.catch(() => {});
    await until(() => childrenOf(pid).length === 1, 5_000, 'el hijo no arrancó');
    await new Promise((resolve) => setTimeout(resolve, 300)); // ya dentro del bucle del script
    controller.abort();
    await assert.rejects(running, isAborted);
    await until(() => childrenOf(pid).length === 0, 2_000, 'el hijo sigue vivo');
    // `batch` tiene un solo hueco: si no se hubiera liberado, esto esperaría.
    const started = Date.now();
    await runJob(quick());
    assert.ok(Date.now() - started < 5_000);
  });

  test(`${mode}: abortar uno que espera hueco no toca al que corre`, async (t) => {
    const { runJob, pid } = await start(t);
    const first = new AbortController();
    const second = new AbortController();
    const running = runJob(spin(first.signal));
    running.catch(() => {});
    await until(() => childrenOf(pid).length === 1, 5_000, 'el hijo no arrancó');
    const [child] = childrenOf(pid);
    const waiting = runJob(spin(second.signal));
    waiting.catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 100));
    second.abort();
    await assert.rejects(waiting, isAborted);
    assert.deepEqual(childrenOf(pid), [child]);
    first.abort();
    await assert.rejects(running, isAborted);
  });

  test(`${mode}: abortar antes de empezar o después de acabar no hace daño`, async (t) => {
    const { runJob, pid } = await start(t);
    await assert.rejects(runJob(quick(AbortSignal.abort())), isAborted);
    assert.deepEqual(childrenOf(pid), []);
    const controller = new AbortController();
    const result = await runJob(quick(controller.signal));
    controller.abort();
    assert.deepEqual(await runJob(quick()), result);
  });

  test(`${mode}: con señal sin abortar, el plazo y los fallos del script son los de siempre`, async (t) => {
    const { runJob } = await start(t);
    const { signal } = new AbortController();
    await assert.rejects(runJob(job(SPIN, { timeoutMs: 300, signal })), { code: 'VALIDATION_ERROR', message: /timeout/ });
    await assert.rejects(runJob(job("throw new Error('mío')", { signal })), { code: 'VALIDATION_ERROR', message: /mío/ });
    await assert.rejects(runJob(job(SPIN, { timeoutMs: 300 })), { code: 'VALIDATION_ERROR', message: /timeout/ });
  });
}

test('sin ejecutor, abortar mientras insiste en conectar no pasa por RUNNER_UNAVAILABLE', async () => {
  const { runJob } = createRunnerClient({ mode: 'socket', socketPath: '/no/existe.sock', liveSocketPath: '/no/existe.sock' });
  await assert.rejects(runJob(quick()), { code: 'RUNNER_UNAVAILABLE' });
  await assert.rejects(runJob(quick(new AbortController().signal)), { code: 'RUNNER_UNAVAILABLE' });
  await assert.rejects(runJob(quick(AbortSignal.abort())), isAborted);
});

const bars = (count) => Array.from({ length: count }, () => ({}));

test('quien espera memoria y se cancela deja la cola al momento, y no molesta a los demás', async () => {
  let free;
  const holder = withBacktestBudget(bars(20_000), {}, () => new Promise((resolve) => { free = resolve; }));
  await new Promise(setImmediate);
  const controller = new AbortController();
  let ran = 0;
  const run = async () => { ran += 1; return 'hecho'; };
  const cancelled = withBacktestBudget(bars(20_000), { waitMs: 5_000, signal: controller.signal }, run);
  const next = withBacktestBudget(bars(20_000), { waitMs: 5_000 }, run);
  const viaEngine = strategyEngine.simulateBacktest({ source: HOLD, baseContext: { market: { candles: bars(20_000) } }, signal: controller.signal });
  const started = Date.now();
  controller.abort();
  await assert.rejects(cancelled, isAborted);
  await assert.rejects(viaEngine, isAborted);
  await assert.rejects(withBacktestBudget(bars(1), { signal: controller.signal }, run), isAborted);
  assert.ok(Date.now() - started < 1_000);
  assert.equal(ran, 0);
  free();
  await holder;
  assert.deepEqual([await next, ran], ['hecho', 1]);
});

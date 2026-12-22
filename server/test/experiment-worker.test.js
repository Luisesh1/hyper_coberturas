/**
 * Trabajador de experimentos contra Postgres real (TEST_DATABASE_URL, desechable).
 * El ejecutor y las velas son dobles, salvo en la prueba de punta a punta.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const config = require('../src/config');
const db = require('../src/db');
const httpClient = require('../src/shared/platform/http/http-client');
const hlWeightBudget = require('../src/services/hl-weight-budget.service');
const marketData = require('../src/services/market-data.service');
const repository = require('../src/repositories/experiments.repository');
const strategyEngine = require('../src/services/strategy-engine.service');
const versions = require('../src/services/lab/strategy-versions.service');
const service = require('../src/services/lab/experiments.service');
const singleton = require('../src/services/lab/experiment-worker.service');
const { getCandleSet } = require('../src/services/lab/candle-sets.service');
const { simulate } = require('../src/services/lab/simulation.service');
const {
  AppError, BacktestBusyError, ExternalServiceError, RunnerRequeueError, RunnerUnavailableError, ValidationError,
} = require('../src/errors/app-error');
const {
  CONFIG, FAST, HOUR, LAB, RESULT, at, enqueue, fakeWorker, onlyRun, setup, until, untilStatus, workers,
} = require('./helpers/experiments-lab');
const { jobProcesses } = require('./helpers/strategy-runner');

const DATABASE_URL = process.env.TEST_DATABASE_URL;
const skip = !DATABASE_URL && 'TEST_DATABASE_URL no definido';
const asset = (name) => ({ config: { ...CONFIG, asset: name } });
const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

// ── Camino normal ────────────────────────────────────────────────────────────

test('ejecuta, guarda el resultado con sus comparativas y avisa a su dueño', { skip }, async (t) => {
  await setup(t, DATABASE_URL);
  const { worker, sim } = fakeWorker(t);
  const curve = Array.from({ length: 20_000 }, (_, i) => ({ time: i, value: i }));
  let wasAborted;
  sim.run = async ({ signal }) => { wasAborted = signal.aborted; return { ...RESULT, benchmarks: { buyHold: { metrics: { netPnl: 1 }, equitySeries: curve } } }; };
  const { id } = await enqueue(1, { runs: [{ params: { period: 20 }, from: CONFIG.from, to: CONFIG.to }] });
  worker.start();
  await untilStatus(1, id, 'completed');
  const run = await onlyRun(1, id);
  assert.deepEqual([run.status, run.attempts, run.metrics.netPnl, run.operations, run.engineVersion], ['completed', 1, 5, RESULT.operations, 'legacy-1']);
  assert.deepEqual([run.actualFrom, run.actualTo, run.partial], [CONFIG.from, CONFIG.to - 1, false]);
  assert.deepEqual(run.metrics.coverage, { warmupBars: 300 });
  const { equitySeries } = run.metrics.benchmarks.buyHold;
  assert.ok(equitySeries.length <= 201 && equitySeries.length > 150, `${equitySeries.length} puntos`);
  assert.deepEqual([equitySeries[0], equitySeries.at(-1)], [curve[0], curve.at(-1)]);
  const [call] = sim.calls;
  assert.deepEqual([call.lane, call.version.params, wasAborted], ['batch', { period: 20 }, false]);
  await until(() => sim.events.length === 2);
  assert.deepEqual(sim.events.map(({ userId, run: r }) => [userId, r.id, r.status]), [[1, run.id, 'running'], [1, run.id, 'completed']]);
});

test('no pasa de `concurrency` a la vez y carga las velas de una en una', { skip }, async (t) => {
  await setup(t, DATABASE_URL);
  const { worker, sim } = fakeWorker(t);
  let active = 0;
  let max = 0;
  sim.run = async () => {
    active += 1;
    max = Math.max(max, active);
    await until(() => max === 2); // la primera espera a que entre otra
    await pause(20);
    active -= 1;
    return RESULT;
  };
  const ids = [];
  for (const name of ['A', 'B', 'C', 'D', 'E', 'F']) ids.push((await enqueue(1, asset(name))).id);
  worker.start();
  for (const id of ids) await untilStatus(1, id, 'completed');
  assert.deepEqual([max, sim.maxLoads, sim.calls.length], [2, 1, 6]);
});

test('en reposo sondea cada vez menos, y un alta lo despierta', { skip }, async (t) => {
  await setup(t, DATABASE_URL);
  let claims = 0;
  const { worker } = fakeWorker(t, {
    timings: { pollMinMs: 10, pollMaxMs: 60_000 },
    repository: { ...repository, claimNextRun: (options) => { claims += 1; return repository.claimNextRun(options); } },
  });
  worker.start();
  await pause(600);
  assert.ok(claims >= 3 && claims <= 8, `${claims} sondeos`);
  await worker.stop();
  // Otro que no miraría la cola en un minuto: solo el alta puede despertarlo antes
  // de que untilStatus se canse (10 s). Sin cota de reloj, que con la máquina cargada falla.
  const { worker: sleepy } = fakeWorker(t, { timings: { pollMinMs: 60_000, pollMaxMs: 60_000 } });
  sleepy.start();
  t.mock.method(singleton, 'wake', sleepy.wake);
  const { id } = await service.createExperiment(1, { versionId: 1001, config: CONFIG });
  await untilStatus(1, id, 'completed');
});

test('si reclamar da null con trabajo pendiente, sigue intentándolo', { skip }, async (t) => {
  await setup(t, DATABASE_URL);
  let nulls = 3;
  const { worker } = fakeWorker(t, {
    repository: { ...repository, claimNextRun: async (options) => (nulls-- > 0 ? null : repository.claimNextRun(options)) },
  });
  const { id } = await enqueue(1);
  worker.start();
  await untilStatus(1, id, 'completed');
});

// ── Cancelar, perder la reserva y reiniciar ──────────────────────────────────

test('cancelar en marcha aborta la simulación y queda cancelled, aunque el resultado llegue tarde', { skip }, async (t) => {
  await setup(t, DATABASE_URL);
  const { worker, sim } = fakeWorker(t);
  let release;
  sim.run = (input, call) => (call === 1 ? sim.hang(input) : new Promise((resolve) => { release = () => resolve(RESULT); }));
  t.mock.method(singleton, 'cancel', worker.cancel);
  const first = await enqueue(1, asset('A'));
  const second = await enqueue(1, asset('B'));
  worker.start();
  await until(() => sim.calls.length === 2);
  for (const { id } of [first, second]) assert.equal((await service.cancelExperiment(1, id)).status, 'cancelled');
  release();
  await until(() => worker.status().running === 0);
  assert.equal(sim.aborted, 1);
  for (const { id } of [first, second]) {
    const run = await onlyRun(1, id);
    assert.deepEqual([run.status, run.metrics, run.operations], ['cancelled', null, null]);
  }
  assert.equal(sim.events.some(({ run }) => ['completed', 'failed', 'pending'].includes(run.status)), false);
});

test('cancelar desde otro proceso también lo para: al renovar ve que ya no es suya', { skip }, async (t) => {
  await setup(t, DATABASE_URL);
  const { worker, sim } = fakeWorker(t);
  sim.run = sim.hang;
  const { id } = await enqueue(1);
  worker.start();
  await until(() => sim.calls.length === 1);
  await repository.cancelExperiment(1, id);
  await until(() => sim.aborted === 1 && worker.status().running === 0);
  assert.equal((await onlyRun(1, id)).status, 'cancelled');
});

test('un proceso muerto a mitad: otro la recupera, y el resultado tardío del primero se descarta', { skip }, async (t) => {
  await setup(t, DATABASE_URL);
  const { id } = await enqueue(1);
  // El primero reclama y muere sin renovar.
  const dead = await repository.claimNextRun({ leaseMs: 50 });
  const { worker, sim } = fakeWorker(t);
  worker.start();
  await untilStatus(1, id, 'completed');
  assert.equal(await repository.finishRun(dead.id, dead.leaseToken, { ...RESULT, metrics: { netPnl: -1 }, status: 'completed' }), false);
  const run = await onlyRun(1, id);
  assert.deepEqual([run.metrics.netPnl, run.attempts, sim.calls.length], [5, 2, 1]);
  assert.deepEqual(sim.events.filter(({ run: r }) => r.status === 'completed').length, 1);
});

test('tras tres muertes queda failed, y se avisa', { skip }, async (t) => {
  await setup(t, DATABASE_URL);
  const { id } = await enqueue(1);
  for (let i = 1; i <= 3; i += 1) await repository.claimNextRun({ now: i * 1_000, leaseMs: 10 });
  const { worker, sim } = fakeWorker(t);
  worker.start();
  await untilStatus(1, id, 'failed');
  await until(() => sim.events.length);
  assert.deepEqual(sim.events.map(({ run }) => [run.status, run.errorCode]), [['failed', 'LEASE_EXPIRED']]);
  assert.equal(sim.calls.length, 0);
});

test('dos procesos a la vez: cada prueba se hace una sola vez', { skip }, async (t) => {
  await setup(t, DATABASE_URL);
  const [a, b] = [fakeWorker(t), fakeWorker(t)];
  const ids = [];
  for (let i = 0; i < 12; i += 1) ids.push((await enqueue((i % 2) + 1, asset(`A${i}`))).id);
  for (const { sim } of [a, b]) sim.run = async () => { await pause(20); return RESULT; };
  a.worker.start();
  b.worker.start();
  for (const [i, id] of ids.entries()) await untilStatus((i % 2) + 1, id, 'completed');
  assert.equal(a.sim.calls.length + b.sim.calls.length, 12);
  assert.ok(a.sim.calls.length && b.sim.calls.length);
  const runs = [...await repository.listRuns(1, ids), ...await repository.listRuns(2, ids)];
  assert.deepEqual(new Set(runs.map(({ attempts }) => attempts)), new Set([1]));
});

test('al parar, lo que está en marcha vuelve a la cola sin gastar intento', { skip }, async (t) => {
  await setup(t, DATABASE_URL);
  const first = fakeWorker(t);
  first.sim.run = first.sim.hang;
  const { id } = await enqueue(1);
  first.worker.start();
  await until(() => first.sim.calls.length === 1);
  await first.worker.stop();
  const run = await onlyRun(1, id);
  assert.deepEqual([run.status, run.attempts, first.sim.aborted], ['pending', 0, 1]);
  const second = fakeWorker(t);
  second.worker.start();
  await untilStatus(1, id, 'completed');
  assert.equal((await onlyRun(1, id)).attempts, 1);
});

test('parar a mitad de una carga de velas, o con la base caída, no se alarga ni lanza', { skip }, async (t) => {
  await setup(t, DATABASE_URL);
  const { worker, sim } = fakeWorker(t, {
    timings: { stopTimeoutMs: 100 },
    repository: { ...repository, releaseRun: () => new Promise(() => {}) },
  });
  sim.load = () => new Promise(() => {});
  const { id } = await enqueue(1);
  worker.start();
  await until(() => sim.loads === 1);
  const started = Date.now();
  await worker.stop();
  assert.ok(Date.now() - started < 500);
  assert.equal((await onlyRun(1, id)).status, 'running', 'la recogerá otro al vencer la reserva');
});

test('si las renovaciones fallan más que la reserva, no se quita a sí mismo lo que está en marcha', { skip }, async (t) => {
  await setup(t, DATABASE_URL);
  let isDown = false;
  // Reserva de 1 s, no menos: al volver la base, entre renovar y recuperar pasa un
  // momento, y con la máquina cargada una reserva más corta vencía ahí y se la
  // quitaba a sí mismo por eso, no por los latidos fallidos.
  const { worker, sim } = fakeWorker(t, {
    config: { leaseMs: 1_000 },
    repository: {
      ...repository,
      renewLease: async (...args) => {
        if (isDown) throw new Error('sin base');
        return repository.renewLease(...args);
      },
    },
  });
  sim.run = sim.hang;
  const { id } = await enqueue(1);
  worker.start();
  await until(() => sim.calls.length === 1);
  isDown = true;
  await pause(1_500);
  isDown = false;
  await pause(200);
  assert.deepEqual([sim.calls.length, worker.status().running, sim.aborted], [1, 1, 0]);
  assert.equal((await onlyRun(1, id)).attempts, 1);
  worker.cancel(id);
  await until(() => worker.status().running === 0);
  assert.equal(sim.aborted, 1);
});

test('si vuelve a reclamar una prueba que perdió, el final del primer intento no borra el segundo', { skip }, async (t) => {
  await setup(t, DATABASE_URL);
  // Sin latido: solo el sondeo puede ver que la ha perdido.
  const { worker, sim } = fakeWorker(t, { timings: { heartbeatMaxMs: 60_000 } });
  let endFirst;
  sim.run = (input, call) => (call === 1 ? new Promise((resolve) => { endFirst = () => resolve(RESULT); }) : sim.hang(input));
  const { id } = await enqueue(1);
  worker.start();
  await until(() => endFirst);
  // Vencida y recuperada de una vez, como si el reloj hubiera pasado la reserva: con
  // un UPDATE antes, el sondeo podía renovarla en medio y no se perdía nunca. Y hasta
  // que la recupere: se salta las filas que el sondeo tiene bloqueadas en ese momento.
  const later = Date.now() + LAB.leaseMs + 60_000;
  await until(async () => (await repository.recoverExpiredRuns({ now: later })).length === 1);
  await until(() => sim.calls.length === 2);
  endFirst();
  await pause(100);
  assert.equal(worker.status().running, 1);
  await worker.stop();
  assert.equal(sim.aborted, 1);
  const run = await onlyRun(1, id);
  assert.deepEqual([run.status, run.attempts], ['pending', 1]);
});

// ── Fallos ───────────────────────────────────────────────────────────────────

test('un error del script acaba en failed, sin reintento y con su mensaje', { skip }, async (t) => {
  await setup(t, DATABASE_URL);
  const { worker, sim } = fakeWorker(t);
  sim.run = async () => { throw new ValidationError('period no está definido'); };
  const { id } = await enqueue(1);
  worker.start();
  await untilStatus(1, id, 'failed');
  const run = await onlyRun(1, id);
  assert.deepEqual([run.error, run.attempts, sim.calls.length], [{ code: 'VALIDATION_ERROR', message: 'period no está definido' }, 1, 1]);
  await until(() => sim.events.length === 2);
  assert.equal(sim.events[1].run.errorCode, 'VALIDATION_ERROR');
  assert.doesNotMatch(JSON.stringify(sim.events), /period/, 'el mensaje puede citar el código: no va en el aviso');
});

test('lo que no depende de la prueba la devuelve a la cola sin gastar intento, con pausas', { skip }, async (t) => {
  await setup(t, DATABASE_URL);
  const { worker, sim } = fakeWorker(t);
  const requeued = Object.assign(new Error('memoria'), { code: 'CODIGO_NUEVO', requeue: true });
  const errors = [new RunnerUnavailableError(), new BacktestBusyError(), requeued, new RunnerUnavailableError(), new RunnerUnavailableError()];
  const times = [];
  sim.run = async (_input, call) => {
    times.push(Date.now());
    if (errors[call - 1]) throw errors[call - 1];
    return RESULT;
  };
  const { id } = await enqueue(1);
  worker.start();
  await untilStatus(1, id, 'completed');
  assert.deepEqual([(await onlyRun(1, id)).attempts, sim.calls.length], [1, 6]);
  const gaps = times.slice(1).map((time, i) => time - times[i]);
  assert.ok(gaps[0] >= 25 && gaps.slice(1).every((gap) => gap >= 50), `pausas de ${gaps}`);
  const waiting = sim.events.filter(({ run }) => run.status === 'pending').map(({ run }) => run.waiting);
  assert.deepEqual(waiting.slice(0, 2), ['RUNNER_UNAVAILABLE', 'BACKTEST_BUSY']);
});

test('un alta no salta la pausa de un corte', { skip }, async (t) => {
  await setup(t, DATABASE_URL);
  const { worker, sim } = fakeWorker(t, { timings: { pauseMinMs: 60_000, pauseMaxMs: 60_000 } });
  sim.run = async () => { throw new RunnerUnavailableError(); };
  const { id } = await enqueue(1);
  worker.start();
  await until(() => worker.status().waiting && worker.status().running === 0);
  assert.equal(worker.status().waiting.code, 'RUNNER_UNAVAILABLE');
  for (let i = 0; i < 5; i += 1) worker.wake();
  await pause(100);
  assert.deepEqual([sim.calls.length, (await onlyRun(1, id)).status], [1, 'pending']);
});

test('si el corte llega mientras se reclama otra, esa vuelve a la cola sin ejecutarse', { skip }, async (t) => {
  await setup(t, DATABASE_URL);
  let fail;
  let claims = 0;
  let late;
  const { worker, sim } = fakeWorker(t, {
    timings: { pauseMinMs: 60_000, pauseMaxMs: 60_000 },
    repository: {
      ...repository,
      claimNextRun: async (options) => {
        claims += 1;
        if (claims === 2) { // en vuelo mientras la primera falla
          await until(() => fail);
          fail();
          await until(() => worker.status().waiting);
        }
        const run = await repository.claimNextRun(options);
        if (claims === 2) late = run;
        return run;
      },
    },
  });
  sim.run = () => new Promise((_resolve, reject) => { fail = () => reject(new RunnerUnavailableError()); });
  const ids = [(await enqueue(1, asset('A'))).id, (await enqueue(1, asset('B'))).id];
  worker.start();
  await until(() => late);
  await pause(200);
  assert.deepEqual([sim.calls.length, worker.status().running], [1, 0]);
  for (const id of ids) {
    const run = await onlyRun(1, id);
    assert.deepEqual([run.status, run.attempts], ['pending', 0]);
  }
});

test('las muertes por memoria y los errores internos gastan intento y acaban en failed', { skip }, async (t) => {
  await setup(t, DATABASE_URL);
  const cases = [
    [new RunnerUnavailableError(undefined, null, 'killed'), { code: 'RUNNER_KILLED', message: /memoria/ }],
    [new TypeError('x.secreto is undefined'), { code: 'INTERNAL_ERROR', message: /error interno/ }],
  ];
  for (const [error, expected] of cases) {
    const { worker, sim } = fakeWorker(t);
    sim.run = async () => { throw error; };
    const { id } = await enqueue(1);
    worker.start();
    await untilStatus(1, id, 'failed');
    const run = await onlyRun(1, id);
    assert.equal(sim.calls.length, 3);
    assert.equal(run.error.code, expected.code);
    assert.match(run.error.message, new RegExp(expected.message.source ?? expected.message));
    assert.doesNotMatch(run.error.message, /secreto/);
    await worker.stop();
  }
});

const outdated = () => new AppError('desactualizado', { status: 503, code: 'RUNNER_OUTDATED' });

test('lo que solo afecta a una prueba no para a los demás', { skip }, async (t) => {
  for (const [error, attempts] of [
    [new ExternalServiceError('No se pudieron obtener las velas'), 0],
    [outdated(), 0],
    [new RunnerUnavailableError(undefined, null, 'killed'), 1],
    [new TypeError('roto'), 1],
  ]) {
    await t.test(error.code ?? error.name, async (st) => {
      await setup(st, DATABASE_URL);
      const { worker, sim } = fakeWorker(st, { config: { concurrency: 1 }, timings: { pauseMinMs: 60_000, pauseMaxMs: 60_000 } });
      sim.run = async ({ config: { asset: name } }) => { if (name === 'MALA') throw error; return RESULT; };
      const bad = await enqueue(1, asset('MALA'));
      const others = [[1, (await enqueue(1)).id], [2, (await enqueue(2)).id]];
      worker.start();
      for (const [userId, id] of others) await untilStatus(userId, id, 'completed');
      await pause(100);
      const run = await onlyRun(1, bad.id);
      assert.deepEqual([run.status, run.attempts, sim.calls.length, worker.status().waiting], ['pending', attempts, 3, null]);
    });
  }
});

test('un corte de Hyperliquid se reintenta esperando cada vez más, sin gastar intentos', { skip }, async (t) => {
  await setup(t, DATABASE_URL);
  const { worker, sim } = fakeWorker(t, { timings: { pollMaxMs: 10, pauseMaxMs: 10_000 } });
  const times = [];
  sim.load = async () => {
    times.push(Date.now());
    if (times.length <= 4) throw new ExternalServiceError('No se pudieron obtener las velas');
  };
  const { id } = await enqueue(1);
  worker.start();
  await untilStatus(1, id, 'completed');
  assert.equal((await onlyRun(1, id)).attempts, 1);
  const gaps = times.slice(1).map((time, i) => time - times[i]);
  for (const [i, gap] of gaps.entries()) assert.ok(gap >= (30 * (2 ** i)) - 5, `esperas de ${gaps}`);
});

test('los reintentos gratis tienen un máximo, que sobrevive a un reinicio, y después lo explica', { skip }, async (t) => {
  const busy = new RunnerRequeueError('La máquina está muy ocupada y el script no ha podido terminar. Vuelve a lanzarlo más tarde.');
  for (const error of [new RunnerUnavailableError(), new ExternalServiceError('Sin velas.'), new RunnerRequeueError(), busy]) {
    await t.test(`${error.code} ${error.message.slice(0, 20)}`, async (st) => {
      await setup(st, DATABASE_URL);
      let calls = 0;
      const start = () => {
        const { worker, sim } = fakeWorker(st, { timings: { maxFreeRetries: 4, pauseMaxMs: 40 } });
        sim.run = async () => { calls += 1; throw error; };
        worker.start();
        return worker;
      };
      const { id } = await enqueue(1);
      const first = start();
      await until(() => calls === 2);
      await first.stop();
      start();
      await untilStatus(1, id, 'failed');
      const run = await onlyRun(1, id);
      // Solo cuenta el último intento: las 4 vueltas a la cola no gastaron ninguno.
      assert.deepEqual([calls, run.error.code, run.attempts], [5, error.code, 1]);
      assert.match(run.error.message, /[^.]\. Se reintentó 4 veces\. /);
      // Sin recursos en la máquina: lo dice, y no culpa al script.
      if (error.code === 'RUNNER_REQUEUE') assert.match(run.error.message, /^La máquina|a la máquina le falta memoria/);
    });
  }
});

test('mientras el ejecutor no responde no se reclama nada: un corte largo no agota los reintentos', { skip }, async (t) => {
  const pool = await setup(t, DATABASE_URL);
  const { worker, sim } = fakeWorker(t, { timings: { maxFreeRetries: 1, pauseMinMs: 5, pauseMaxMs: 10 } });
  sim.isUp = false;
  sim.run = async () => { if (!sim.isUp) throw new RunnerUnavailableError(); return RESULT; };
  const ids = [[1, (await enqueue(1)).id], [2, (await enqueue(2)).id]];
  worker.start();
  await until(() => sim.probes >= 20);
  const { rows } = await pool.query('SELECT max(requeues) AS requeues, sum(requeues)::int AS total FROM experiment_runs');
  assert.ok(rows[0].requeues <= 1 && rows[0].total === sim.calls.length, JSON.stringify(rows));
  assert.ok(sim.calls.length <= 2, `${sim.calls.length} intentos durante el corte`);
  const { code } = await until(() => worker.status().waiting);
  assert.equal(code, 'RUNNER_UNAVAILABLE');
  sim.isUp = true;
  for (const [userId, id] of ids) await untilStatus(userId, id, 'completed');
});

test('si el ejecutor responde y solo falla una prueba, esa se agota y las demás acaban', { skip }, async (t) => {
  await setup(t, DATABASE_URL);
  const { worker, sim } = fakeWorker(t, { config: { concurrency: 1 }, timings: { maxFreeRetries: 3, pauseMinMs: 5, pauseMaxMs: 100_000 } });
  let failures = 0;
  sim.run = async ({ config: { asset: name } }) => {
    if (name !== 'MALA') return RESULT;
    failures += 1;
    throw new RunnerUnavailableError();
  };
  const bad = await enqueue(1, asset('MALA'));
  const others = [[1, (await enqueue(1)).id], [2, (await enqueue(2)).id]];
  worker.start();
  for (const [userId, id] of others) await untilStatus(userId, id, 'completed');
  await untilStatus(1, bad.id, 'failed');
  assert.equal(failures, 4);
  assert.equal((await onlyRun(1, bad.id)).error.code, 'RUNNER_UNAVAILABLE');
});

test('isRunnerUp distingue un ejecutor que atiende de uno caído', async () => {
  assert.equal(await strategyEngine.isRunnerUp(), true);
  const script = "require('./src/services/strategy-engine.service').isRunnerUp().then((up) => { console.log(`up=${up}`); process.exit(0); });";
  const { stdout } = await promisify(execFile)(process.execPath, ['-e', script], {
    cwd: path.join(__dirname, '..'), env: { ...process.env, STRATEGY_RUNNER_MODE: 'socket', STRATEGY_RUNNER_SOCKET: '/no-existe/runner.sock' },
  });
  assert.match(stdout, /up=false/);
});

test('isRunnerUp deja de esperar al abortar a un ejecutor que no contesta', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lab-mudo-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'token'), 'x');
  const script = `
    const { isRunnerUp } = require('./src/services/strategy-engine.service');
    const mute = require('node:net').createServer(() => setTimeout(() => {
      const started = Date.now();
      controller.abort();
      checking.then((up) => { console.log('up=' + up + ' ms=' + (Date.now() - started)); process.exit(0); });
    }, 50));
    const controller = new AbortController();
    let checking;
    mute.listen(process.env.STRATEGY_RUNNER_SOCKET, () => { checking = isRunnerUp({ signal: controller.signal }); });`;
  const { stdout } = await promisify(execFile)(process.execPath, ['-e', script], {
    cwd: path.join(__dirname, '..'), timeout: 10_000, env: { ...process.env, STRATEGY_RUNNER_MODE: 'socket', STRATEGY_RUNNER_SOCKET: path.join(dir, 'runner.sock') },
  });
  assert.ok(Number(stdout.match(/up=false ms=(\d+)/)?.[1]) < 1_000, stdout);
});

/** Un ejecutor que acepta la pregunta y no contesta: solo acaba al abortarla. */
function frozenRunner(t, timings) {
  const asked = [];
  const { worker, sim } = fakeWorker(t, {
    timings: { pauseMinMs: 5, pauseMaxMs: 5, ...timings },
    isRunnerUp: ({ signal }) => new Promise((resolve) => {
      asked.push(signal);
      signal.addEventListener('abort', () => resolve(false), { once: true });
    }),
  });
  sim.run = async () => { throw new RunnerUnavailableError(); };
  return { asked, worker };
}

test('si el ejecutor no contesta se le deja de esperar, y se le vuelve a preguntar', { skip }, async (t) => {
  await setup(t, DATABASE_URL);
  const { asked, worker } = frozenRunner(t, { runnerCheckMs: 30 });
  await enqueue(1);
  worker.start();
  await until(() => asked.length >= 3);
  assert.ok(asked.slice(0, 2).every(({ aborted }) => aborted));
  assert.equal(worker.status().waiting?.code ?? 'RUNNER_UNAVAILABLE', 'RUNNER_UNAVAILABLE');
});

test('parar no espera a un ejecutor que no contesta', { skip }, async (t) => {
  await setup(t, DATABASE_URL);
  const { asked, worker } = frozenRunner(t);
  await enqueue(1);
  worker.start();
  await until(() => asked.length);
  const started = Date.now();
  await worker.stop();
  assert.ok(Date.now() - started < 1_000, `tardó ${Date.now() - started} ms`);
  // Al arrancar de nuevo se le pregunta con una señal sin usar.
  worker.start();
  await until(() => asked.length === 2);
  assert.equal(asked[1].aborted, false);
});

test('un ejecutor desactualizado se reintenta pocas veces: también puede ser el script', { skip }, async (t) => {
  await setup(t, DATABASE_URL);
  const { worker, sim } = fakeWorker(t, { timings: { pauseMinMs: 1, pauseMaxMs: 1 } });
  sim.run = async () => { throw outdated(); };
  const { id } = await enqueue(1);
  worker.start();
  await untilStatus(1, id, 'failed');
  assert.deepEqual([sim.calls.length, (await onlyRun(1, id)).error.code], [6, 'RUNNER_OUTDATED']);
});

test('parar el servidor no cuenta como reintento ni hace esperar a la prueba', { skip }, async (t) => {
  const pool = await setup(t, DATABASE_URL);
  const { worker, sim } = fakeWorker(t);
  sim.run = sim.hang;
  await enqueue(1);
  worker.start();
  await until(() => sim.calls.length === 1);
  await worker.stop();
  const { rows } = await pool.query('SELECT requeues, retry_after::int FROM experiment_runs');
  assert.deepEqual(rows, [{ requeues: 0, retry_after: 0 }]);
});

test('un resultado que no cabe no se guarda: failed y lo explica', { skip }, async (t) => {
  await setup(t, DATABASE_URL);
  const { worker, sim } = fakeWorker(t);
  sim.run = async () => ({ ...RESULT, operations: [{ id: 'x'.repeat(17 * 1024 * 1024) }] });
  const { id } = await enqueue(1);
  worker.start();
  await untilStatus(1, id, 'failed');
  const run = await onlyRun(1, id);
  assert.deepEqual([run.operations, run.attempts], [null, 1]);
  assert.match(run.error.message, /18 MB y el máximo es 16/);
});

test('si la base falla un momento al guardar, insiste y no repite la simulación', { skip }, async (t) => {
  await setup(t, DATABASE_URL);
  let failures = 1;
  const { worker, sim } = fakeWorker(t, {
    repository: {
      ...repository,
      finishRun: async (...args) => {
        if (failures-- > 0) throw Object.assign(new Error('conexión cortada'), { code: 'ECONNRESET' });
        return repository.finishRun(...args);
      },
    },
  });
  const { id } = await enqueue(1);
  worker.start();
  await untilStatus(1, id, 'completed');
  assert.equal(sim.calls.length, 1);
});

test('con la base caída el trabajador no lanza y sigue cuando vuelve', { skip }, async (t) => {
  await setup(t, DATABASE_URL);
  let failures = 4;
  const { worker } = fakeWorker(t, {
    repository: {
      ...repository,
      hasExpiredRuns: async () => {
        if (failures-- > 0) throw new Error('sin base');
        return repository.hasExpiredRuns();
      },
    },
  });
  const { id } = await enqueue(1);
  worker.start();
  await untilStatus(1, id, 'completed');
});

// ── La máquina ocupada ───────────────────────────────────────────────────────

test('con el ejecutor en espera no reclama nada, y dice por qué en su estado', { skip }, async (t) => {
  await setup(t, DATABASE_URL);
  const { worker, sim } = fakeWorker(t);
  sim.runner = { mode: 'espera', reason: 'CPU ocupada: presión del 80 %', slots: 0, freeSlots: 0 };
  const { id } = await enqueue(1);
  worker.start();
  await until(() => sim.statusChecks >= 3);
  assert.deepEqual([sim.calls.length, (await onlyRun(1, id)).status], [0, 'pending']);
  assert.deepEqual(worker.status().waiting, { code: 'MACHINE_BUSY', reason: 'CPU ocupada: presión del 80 %', until: null });
  sim.runner = { mode: 'normal', reason: 'La máquina tiene margen', slots: 1, freeSlots: 1 };
  await untilStatus(1, id, 'completed');
  assert.equal(worker.status().waiting, null);
});

test('su propio trabajo en marcha no es «máquina ocupada»', { skip }, async (t) => {
  await setup(t, DATABASE_URL);
  const { worker, sim } = fakeWorker(t, { config: { concurrency: 2 } });
  sim.runner = { mode: 'normal', reason: 'La máquina tiene margen', slots: 1, freeSlots: 1 };
  sim.run = sim.hang;
  await enqueue(1, asset('A'));
  await enqueue(1, asset('B'));
  worker.start();
  await until(() => sim.calls.length === 1);
  sim.runner = { ...sim.runner, freeSlots: 0 }; // el hueco es el suyo
  const checks = sim.statusChecks;
  for (let i = 0; i < 3; i += 1) worker.wake();
  await until(() => sim.statusChecks > checks + 1);
  assert.deepEqual([sim.calls.length, worker.status().waiting], [1, null]);
});

test('si otros backtests llenan los huecos de la cola, lo dice sin culpar a la máquina', { skip }, async (t) => {
  await setup(t, DATABASE_URL);
  const { worker, sim } = fakeWorker(t);
  sim.runner = { mode: 'normal', reason: 'La máquina tiene margen', slots: 1, freeSlots: 0 };
  const { id } = await enqueue(1);
  worker.start();
  await until(() => sim.statusChecks >= 2);
  assert.deepEqual([sim.calls.length, worker.status().waiting], [0, { code: 'BACKTEST_BUSY', until: null }]);
  sim.runner = { ...sim.runner, freeSlots: 1 };
  await untilStatus(1, id, 'completed');
  assert.equal(worker.status().waiting, null);
});

test('mientras su propio trabajo está congelado dice por qué, y lo avisa', { skip }, async (t) => {
  await setup(t, DATABASE_URL);
  const { worker, sim } = fakeWorker(t);
  sim.runner = { mode: 'normal', reason: 'La máquina tiene margen', slots: 1, freeSlots: 1 };
  let go;
  sim.run = async ({ onState }) => {
    onState('started');
    sim.runner = { mode: 'espera', reason: 'CPU ocupada: presión del 80 %', slots: 0, freeSlots: 0 };
    onState('frozen');
    await new Promise((resolve) => { go = resolve; });
    sim.runner = { mode: 'normal', reason: 'La máquina tiene margen', slots: 1, freeSlots: 1 };
    onState('resumed');
    return RESULT;
  };
  const { id } = await enqueue(1);
  worker.start();
  const busy = { code: 'MACHINE_BUSY', reason: 'CPU ocupada: presión del 80 %', until: null };
  await until(() => go && JSON.stringify(worker.status().waiting) === JSON.stringify(busy));
  await until(() => sim.events.some(({ run }) => run?.waiting === 'MACHINE_BUSY' && run.reason === busy.reason && run.status === 'running'));
  go();
  await untilStatus(1, id, 'completed');
  // Deja de decirlo en cuanto vuelve a mirar al ejecutor, que ya tiene margen.
  await until(() => worker.status().waiting === null);
  const last = sim.events.filter(({ run }) => run?.status === 'running').at(-1);
  assert.deepEqual([last.run.waiting, last.run.reason ?? null], [undefined, null]);
});

test('no manda más trabajos que huecos libres tiene el ejecutor', { skip }, async (t) => {
  await setup(t, DATABASE_URL);
  const { worker, sim } = fakeWorker(t, { config: { concurrency: 2 } });
  sim.runner = { mode: 'ahorro', reason: 'Memoria justa: solo cabe un backtest', slots: 1, freeSlots: 1 };
  sim.run = sim.hang;
  for (const name of ['A', 'B', 'C']) await enqueue(1, { config: { ...CONFIG, asset: name } });
  worker.start();
  await until(() => sim.calls.length === 1);
  await pause(200);
  assert.deepEqual([sim.calls.length, worker.status().running], [1, 1]);
  // Ya en marcha la suya, el ejecutor dice 0 libres: sigue sin mandar otro.
  sim.runner = { ...sim.runner, freeSlots: 0 };
  await pause(200);
  assert.equal(sim.calls.length, 1);
});

test('si no se puede preguntar al ejecutor por su cola, sigue como antes', { skip }, async (t) => {
  await setup(t, DATABASE_URL);
  const { worker, sim } = fakeWorker(t);
  sim.runner = new RunnerUnavailableError();
  const { id } = await enqueue(1);
  worker.start();
  await untilStatus(1, id, 'completed');
});

// ── Reutilizar ───────────────────────────────────────────────────────────────

test('tras volver a la cola por la máquina, también reutiliza un resultado idéntico', { skip }, async (t) => {
  await setup(t, DATABASE_URL);
  const { worker, sim } = fakeWorker(t);
  worker.start();
  const first = await enqueue(1);
  await untilStatus(1, first.id, 'completed');
  const [{ id: firstRunId }] = await repository.listRuns(1, [first.id]);
  // La segunda vuelve a la cola antes de buscar resultados iguales: al cargar las velas.
  let returned = 0;
  sim.load = async () => { if (returned === 0) { returned += 1; throw new RunnerRequeueError(); } };
  const { id } = await enqueue(1);
  worker.wake();
  await untilStatus(1, id, 'completed');
  const run = await onlyRun(1, id);
  assert.deepEqual([returned, sim.calls.length, run.metrics.reusedFromRunId, run.attempts], [1, 1, firstRunId, 1]);
});

test('una prueba idéntica reutiliza el resultado y lo dice; con repeat se repite', { skip }, async (t) => {
  await setup(t, DATABASE_URL);
  const { worker, sim } = fakeWorker(t);
  const run = async (userId, overrides) => {
    const { id } = await enqueue(userId, overrides);
    worker.wake();
    await untilStatus(userId, id, 'completed');
    return onlyRun(userId, id);
  };
  worker.start();
  const first = await run(1);
  const second = await run(1);
  assert.equal(sim.calls.length, 1);
  assert.deepEqual([second.metrics.reusedFromRunId, second.metrics.netPnl, second.operations, second.equitySeries], [first.id, 5, first.operations, first.equitySeries]);
  assert.equal((await run(1)).metrics.reusedFromRunId, first.id, 'apunta siempre a la original');

  const repeated = await run(1, { config: { ...CONFIG, repeat: true } });
  assert.deepEqual([sim.calls.length, repeated.metrics.reusedFromRunId], [2, undefined]);

  const different = [
    [1, { config: { ...CONFIG, feeBps: 1 } }],
    [1, { runs: [{ params: { period: 3 }, from: CONFIG.from, to: CONFIG.to }] }],
    [1, { config: { ...CONFIG, to: at(1_150) } }],
    [2, {}],
  ];
  for (const [i, [userId, overrides]] of different.entries()) {
    const result = await run(userId, overrides);
    assert.deepEqual([sim.calls.length, result.metrics.reusedFromRunId], [3 + i, undefined]);
  }
});

test('una legacy sin comprobar la ventana en vivo no se reutiliza; comprobada, sí', { skip }, async (t) => {
  await setup(t, DATABASE_URL);
  const { worker, sim } = fakeWorker(t);
  sim.needsWindowCheck = true;
  const run = async () => {
    const { id } = await enqueue(1);
    worker.wake();
    await untilStatus(1, id, 'completed');
    return onlyRun(1, id);
  };
  worker.start();
  const old = await run(); // de antes de la marca
  assert.equal((await run()).metrics.reusedFromRunId, undefined);
  assert.equal(sim.calls.length, 2);
  // La cola pide siempre la comprobación.
  assert.ok(sim.calls.every(({ liveWindowCheck }) => liveWindowCheck === true));
  sim.run = async () => ({ ...RESULT, liveWindowChecked: true });
  const checked = await run();
  assert.equal(checked.metrics.liveWindowChecked, true);
  const reused = await run();
  assert.deepEqual([sim.calls.length, reused.metrics.reusedFromRunId], [3, checked.id]);
  assert.notEqual(reused.metrics.reusedFromRunId, old.id);
  // Una v2 no la necesita: vale la última, con marca o sin ella.
  sim.needsWindowCheck = false;
  assert.equal((await run()).metrics.reusedFromRunId, checked.id);
});

test('solo reutiliza lo hecho con el motor que tiene ahora el ejecutor', { skip }, async (t) => {
  await setup(t, DATABASE_URL);
  const { worker, sim } = fakeWorker(t);
  sim.run = async () => ({ ...RESULT, engineVersion: sim.engineVersion ?? 'legacy-1' });
  worker.start();
  // Se actualiza el ejecutor y no el servidor; después, uno que no dice su versión.
  for (const [engineVersion, calls] of [['legacy-1', 1], ['legacy-1', 1], ['legacy-2', 2], ['legacy-2', 2], [null, 3]]) {
    sim.engineVersion = engineVersion;
    const { id } = await enqueue(1);
    worker.wake();
    await untilStatus(1, id, 'completed');
    assert.deepEqual([sim.calls.length, (await onlyRun(1, id)).engineVersion], [calls, engineVersion ?? 'legacy-1']);
  }
});

test('no reutiliza si han cambiado el funding u otras series, y una serie a medias deja la prueba como parcial', { skip }, async (t) => {
  await setup(t, DATABASE_URL);
  const { worker, sim } = fakeWorker(t);
  worker.start();
  const extra = (partial) => [{ asset: 'ETH', timeframe: '1h', candleSetId: 1, partial }];
  for (const [fingerprint, partial, calls] of [['a', false, 1], ['a', false, 1], ['b', true, 2], ['b', true, 2]]) {
    sim.inputs = fingerprint;
    sim.run = async () => ({ ...RESULT, funding: { total: -1, complete: false }, inputs: { fingerprint, extra: extra(partial) }, plots: [{ name: 'x', points: [] }] });
    const { id } = await enqueue(1);
    worker.wake();
    await untilStatus(1, id, 'completed');
    const run = await onlyRun(1, id);
    assert.deepEqual([sim.calls.length, run.partial, run.metrics.inputs.fingerprint, run.metrics.funding], [calls, partial, fingerprint, { total: -1, complete: false }]);
    assert.equal('plots' in run.metrics, false);
  }
});

test('reutilizar copia el detalle dentro de Postgres, sin traerlo al servidor', { skip }, async (t) => {
  await setup(t, DATABASE_URL);
  const { worker, sim } = fakeWorker(t);
  sim.run = async () => ({ ...RESULT, operations: [{ id: 'MARCA' }] });
  worker.start();
  const first = await enqueue(1);
  await untilStatus(1, first.id, 'completed');
  const seen = [];
  const { query } = db;
  t.mock.method(db, 'query', async (...args) => { const result = await query(...args); seen.push(result.rows); return result; });
  const { id } = await enqueue(1);
  worker.wake();
  await untilStatus(1, id, 'completed');
  assert.doesNotMatch(JSON.stringify(seen), /MARCA/);
  assert.deepEqual((await onlyRun(1, id)).operations, [{ id: 'MARCA' }]);
});

test('las velas que faltan van en las métricas, también al reutilizar', { skip }, async (t) => {
  await setup(t, DATABASE_URL);
  const { worker, sim } = fakeWorker(t);
  const possibleClosures = { count: 1, candles: 2, weekdays: 1, longest: { from: 1, to: 2 } };
  sim.extra = { missingCandles: 3, possibleClosures };
  worker.start();
  for (const reused of [false, true]) {
    const { id } = await enqueue(1);
    worker.wake();
    await untilStatus(1, id, 'completed');
    const { metrics } = await onlyRun(1, id);
    assert.deepEqual([metrics.coverage, 'reusedFromRunId' in metrics], [{ warmupBars: 300, missingCandles: 3, possibleClosures }, reused]);
  }
});

test('no reutiliza un resultado podado ni con comparativas a medias', { skip }, async (t) => {
  const pool = await setup(t, DATABASE_URL);
  const { worker, sim } = fakeWorker(t);
  sim.run = async (_input, call) => (call === 1 ? { ...RESULT, benchmarks: { error: { code: 'RUNNER_UNAVAILABLE', message: 'm' } } } : RESULT);
  const run = async () => {
    const { id } = await enqueue(1);
    worker.wake();
    await untilStatus(1, id, 'completed');
  };
  worker.start();
  await run();
  await run();
  assert.equal(sim.calls.length, 2);
  await pool.query('UPDATE experiment_runs SET operations_json = NULL');
  await run();
  assert.equal(sim.calls.length, 3);
});

// ── De verdad ────────────────────────────────────────────────────────────────

const price = (bar) => 100 + (10 * Math.sin(bar / 17)) + (4 * Math.sin(bar / 5));

/** Hyperliquid de mentira: velas de 1 h desde la barra 0, funding y decimales. */
function stubExchange(t) {
  hlWeightBudget.events.length = 0;
  t.mock.method(httpClient, 'post', async (_url, { type, req, startTime, endTime }) => {
    const data = [];
    if (type === 'meta') return { data: { universe: [{ name: 'BTC', szDecimals: 5 }] } };
    if (type === 'fundingHistory') {
      for (let time = Math.ceil(startTime / HOUR) * HOUR; time <= endTime; time += HOUR) data.push({ time, fundingRate: '0.0001' });
      return { data };
    }
    assert.equal(type, 'candleSnapshot');
    for (let time = Math.max(at(0), Math.ceil(req.startTime / HOUR) * HOUR); time <= Math.min(req.endTime, at(5_000)); time += HOUR) {
      const bar = (time - at(0)) / HOUR;
      data.push({ t: time, T: time + HOUR - 1, o: `${price(bar - 1)}`, h: `${price(bar) + 2}`, l: `${price(bar) - 2}`, c: `${price(bar)}`, v: '5', n: 3 });
    }
    return { data };
  });
  t.mock.method(marketData, 'getCandles', async () => Array.from({ length: 50 }, (_, i) => (
    { time: at(i), closeTime: at(i + 1) - 1, open: 1, high: 1, low: 1, close: 1, volume: 1, trades: 1 }
  )));
}

function realWorker() {
  const worker = singleton.createExperimentWorker({ config: LAB, timings: FAST, events: { publish() {} }, logger: { info() {}, warn() {}, error() {} } });
  workers.add(worker);
  return worker;
}

test('de punta a punta con el ejecutor real: del borrador al resultado guardado, y se puede repetir', { skip }, async (t) => {
  const pool = await setup(t, DATABASE_URL);
  stubExchange(t);
  const source = `module.exports.evaluate = async (ctx) => {
    const closes = ctx.market.candles().map((c) => c.close);
    const now = closes[closes.length - 1];
    const before = closes[closes.length - 1 - ctx.params.lookback];
    return now > before ? signal.long() : signal.short();
  };`;
  await pool.query('UPDATE strategies SET script_source = $1, default_params_json = $2 WHERE id = 1', [source, { lookback: 12 }]);
  const worker = realWorker();
  worker.start();
  const { id, versionId, config: runConfig } = await service.createExperiment(1, { strategyId: 1, hypothesis: 'tendencia', config: { ...CONFIG, feeBps: 4 } });
  await until(async () => ['completed', 'failed'].includes((await service.getExperiment(1, id)).status), 'no acabó', 60_000);
  const run = await service.getRun(1, (await service.getExperiment(1, id)).runs[0].id);
  assert.equal(run.error, null);
  assert.ok(run.operations.length > 5);
  assert.equal(run.equitySeries.length, 200);
  assert.equal(run.metrics.benchmarks.buyHold.metrics.trades, 1);
  assert.equal(run.metrics.benchmarks.noCosts.metrics.feePaid, 0);
  assert.equal(run.metrics.funding.complete, true);
  assert.notEqual(run.metrics.funding.total, 0);

  const again = await simulate({
    version: await versions.getVersion(1, versionId), config: runConfig, candleSet: await getCandleSet(run.candleSetId), lane: 'batch', withBenchmarks: false,
  });
  assert.deepEqual(JSON.parse(JSON.stringify(again.operations)), run.operations);

  // Y un script que falla de verdad.
  const broken = await service.createExperiment(1, { strategyId: 1, config: CONFIG, params: { lookback: { valor: 1 } } });
  const original = strategyEngine.simulateBacktest;
  t.mock.method(strategyEngine, 'simulateBacktest', (input) => original({ ...input, source: "module.exports.evaluate = async () => { throw new Error('mi error'); };" }));
  await untilStatus(1, broken.id, 'failed');
  assert.match((await onlyRun(1, broken.id)).error.message, /mi error/);
});

test('cancelar de verdad: el proceso del script desaparece y el hueco queda libre', { skip }, async (t) => {
  const pool = await setup(t, DATABASE_URL);
  stubExchange(t);
  const worker = realWorker();
  t.mock.method(singleton, 'cancel', worker.cancel);
  await pool.query(`INSERT INTO strategy_versions(id,strategy_id,number,script_source,content_hash,created_by_user_id,created_at)
    VALUES (1003,1,2,'module.exports.evaluate = async () => { for (;;) {} };','h2',1,1)`);
  const { id } = await enqueue(1, { versionId: 1003 });
  worker.start();
  const children = () => jobProcesses(process.pid);
  await until(() => children().length === 2, 'no arrancaron los dos procesos');
  await pause(200);
  await service.cancelExperiment(1, id);
  await until(() => children().length === 0, 'siguen vivos', 2_000);
  const next = await enqueue(1);
  worker.wake();
  await untilStatus(1, next.id, 'completed');
  assert.equal((await onlyRun(1, id)).status, 'cancelled');
});

// ── Configuración ────────────────────────────────────────────────────────────

test('la configuración por defecto es la acordada', () => {
  // Un backtest de la cola a la vez: dos no están probados en el servidor.
  assert.deepEqual(config.lab, { ...LAB, concurrency: 1 });
});

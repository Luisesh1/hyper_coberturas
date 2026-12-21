/**
 * Barridos y walk-forward. Las funciones puras, siempre; el alta, la cola y la
 * cancelación, contra Postgres real (TEST_DATABASE_URL, desechable) con el
 * ejecutor y las velas de mentira (helpers/experiments-lab.js).
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const db = require('../src/db');
const repository = require('../src/repositories/experiments.repository');
const service = require('../src/services/lab/experiments.service');
const versions = require('../src/services/lab/strategy-versions.service');
const { ValidationError } = require('../src/errors/app-error');
const simulation = require('../src/services/lab/simulation.service');
const { MAX_WARMUP } = require('../src/strategy-runner/contract/params');
const worker = require('../src/services/lab/experiment-worker.service');
const {
  expandSweep, reservePeriod, sweepSchema,
} = require('../src/services/lab/sweeps');
const {
  buildWindows, pickWinner, plannedTests, summarize,
} = require('../src/services/lab/walk-forward');
const {
  CONFIG, HOUR, RESULT, at, fakeWorker, setup, until, untilStatus, versionOf,
} = require('./helpers/experiments-lab');

const DATABASE_URL = process.env.TEST_DATABASE_URL;
const skip = !DATABASE_URL && 'TEST_DATABASE_URL no definido';

// Un 30 % de 200 velas: las 60 últimas quedan reservadas.
const CUT = at(1_140);

const SCHEMA = {
  period: {
    type: 'integer', default: 14, min: 2, max: 400, step: 1,
  },
  mult: { type: 'number', default: 1.5, min: 0.5 },
  fast: { type: 'boolean', default: false },
  mode: { type: 'choice', default: 'a', options: ['a', 'b'] },
};

// ── Combinaciones ────────────────────────────────────────────────────────────

test('expandSweep: producto en orden, con rangos y listas, solo con los parámetros que cambian', () => {
  const combinations = expandSweep(SCHEMA, { period: { from: 10, to: 12, step: 1 }, mode: { values: ['a', 'b'] } });
  assert.deepEqual(combinations, [
    { period: 10, mode: 'a' }, { period: 10, mode: 'b' },
    { period: 11, mode: 'a' }, { period: 11, mode: 'b' },
    { period: 12, mode: 'a' }, { period: 12, mode: 'b' },
  ]);
  // Sin errores de coma flotante: 0.1 + 0.2 no da 0.30000000000000004.
  assert.deepEqual(expandSweep(SCHEMA, { mult: { from: 0.5, to: 0.8, step: 0.1 } }).map(({ mult }) => mult), [0.5, 0.6, 0.7, 0.8]);
});

test('expandSweep: 200 combinaciones valen; 201 dan 400 sin crear ninguna', () => {
  assert.equal(expandSweep(SCHEMA, { period: { from: 2, to: 201, step: 1 } }).length, 200);
  assert.equal(expandSweep(SCHEMA, { period: { from: 2, to: 101, step: 1 }, fast: { values: [true, false] } }).length, 200);
  for (const ranges of [
    { period: { from: 2, to: 202, step: 1 } },
    { period: { from: 2, to: 68, step: 1 }, mode: { values: ['a', 'b'] }, fast: { values: [true, false] } },
  ]) {
    assert.throws(() => expandSweep(SCHEMA, ranges), (error) => {
      assert.equal(error.status, 400);
      assert.match(error.message, /200 combinaciones como máximo/);
      return true;
    });
  }
  // Un paso diminuto se rechaza por la cuenta, sin crear millones de valores.
  assert.throws(() => expandSweep(SCHEMA, { mult: { from: 0.5, to: 1e9, step: 1e-9 } }), { status: 400 });
});

test('expandSweep: lo que no vale se rechaza al crear, no a mitad del barrido', () => {
  const cases = [
    [{ period: { from: 1, to: 5, step: 1 } }, /period: el valor 1 debe ser 2 como mínimo/],
    [{ period: { from: 390, to: 410, step: 10 } }, /el valor 410 debe ser 400 como máximo/],
    [{ period: { from: 10, to: 11, step: 0.5 } }, /10.5 debe ser un número entero/],
    [{ mode: { values: ['a', 'c'] } }, /debe ser una de: a, b/],
    [{ fast: { values: [true, 'si'] } }, /debe ser true o false/],
    [{ nope: { values: [1] } }, /no tiene el parámetro nope/],
    [{ period: { values: [] } }, /alguna valor|algún valor/],
    [{ period: { values: [3, 3] } }, /repite/],
    [{ period: { from: 5, to: 4, step: 1 } }, /from ≤ to/],
    [{ period: { from: 5, to: 9, step: 0 } }, /step mayor que 0/],
    [{ period: { from: 5, to: 9, step: 1, extra: 1 } }, /from ≤ to/],
    [{}, /al menos un parámetro/],
  ];
  for (const [ranges, message] of cases) {
    assert.throws(() => expandSweep(SCHEMA, ranges), (error) => {
      assert.equal(error.status, 400, JSON.stringify(ranges));
      assert.match(error.message, message);
      return true;
    });
  }
});

test('sweepSchema: los de una v2 tal cual; en legacy, sus números y booleanos', () => {
  assert.deepEqual(sweepSchema({ contract: 'v2', params: SCHEMA }, {}), SCHEMA);
  assert.deepEqual(sweepSchema({ contract: 'legacy' }, { params: { period: 14, on: true, name: 'x' } }), {
    period: { type: 'number', default: 14 }, on: { type: 'boolean', default: true },
  });
});

// ── Periodos ─────────────────────────────────────────────────────────────────

test('reservePeriod: el último 30 %, en velas enteras', () => {
  assert.deepEqual(reservePeriod({ from: CONFIG.from, to: CONFIG.to, interval: HOUR }), {
    usable: { from: CONFIG.from, to: CUT }, reserved: { from: CUT, to: CONFIG.to },
  });
  // 7 velas: 4 útiles (4,9 redondeado hacia abajo) y 3 reservadas.
  assert.deepEqual(reservePeriod({ from: 0, to: 7 * HOUR, interval: HOUR }).usable, { from: 0, to: 4 * HOUR });
  assert.throws(() => reservePeriod({ from: 0, to: HOUR, interval: HOUR }), { status: 400 });
});

test('buildWindows: ventanas seguidas; las de prueba no se solapan y van tras su entrenamiento', () => {
  const windows = buildWindows({
    from: 0, to: 140 * HOUR, trainPct: 70, windows: 4, interval: HOUR,
  });
  assert.deepEqual(windows[0], { train: { from: 0, to: 24 * HOUR }, test: { from: 24 * HOUR, to: 35 * HOUR } });
  assert.equal(windows.length, 4);
  for (const [index, { train, test: check }] of windows.entries()) {
    assert.equal(train.to, check.from);
    assert.ok(train.from < train.to && check.from < check.to);
    if (index) assert.equal(train.from, windows[index - 1].test.to, 'empieza donde acaba la anterior');
  }
  assert.ok(windows.at(-1).test.to <= 140 * HOUR);
  // Propiedad: con cualquier número de ventanas y reparto, las pruebas no se tocan.
  for (let count = 1; count <= 12; count += 1) {
    for (const trainPct of [50, 63, 70, 90]) {
      const built = buildWindows({
        from: 1_000 * HOUR, to: 1_337 * HOUR, trainPct, windows: count, interval: HOUR,
      });
      const tests = built.map(({ test: period }) => period).sort((a, b) => a.from - b.from);
      for (let i = 1; i < tests.length; i += 1) assert.ok(tests[i - 1].to <= tests[i].from, `${count} ventanas, ${trainPct} %`);
      for (const { train, test: period } of built) {
        assert.equal((period.from - train.from) % HOUR, 0);
        assert.ok(period.to <= 1_337 * HOUR);
      }
    }
  }
});

test('buildWindows: rechaza lo que no se puede partir', () => {
  for (const options of [
    { windows: 0 }, { windows: 13 }, { windows: 2.5 }, { trainPct: 40 }, { trainPct: 95 }, { to: 3 * HOUR },
  ]) {
    assert.throws(() => buildWindows({
      from: 0, to: 100 * HOUR, trainPct: 70, windows: 4, interval: HOUR, ...options,
    }), { status: 400 }, JSON.stringify(options));
  }
});

test('walk-forward: elige por beneficio neto en entrenamiento y solo informa de la prueba', () => {
  const windows = buildWindows({
    from: 0, to: 20 * HOUR, trainPct: 70, windows: 2, interval: HOUR,
  });
  const train = (ordinal, index, params, netPnl, status = 'completed') => ({
    id: ordinal + 1, ordinal, params, status, metrics: status === 'completed' ? { netPnl } : null, ...windows[index].train,
  });
  const runs = [
    train(0, 0, { p: 1 }, 5), train(1, 0, { p: 2 }, 9), train(2, 0, { p: 3 }, 9),
    train(3, 1, { p: 1 }, 50), train(4, 1, { p: 2 }, 1, 'running'),
  ];
  assert.equal(pickWinner(runs.slice(0, 3)).params.p, 2, 'a igualdad, la primera');
  assert.equal(pickWinner([train(0, 0, { p: 1 }, 1, 'failed')]), null);
  // La segunda ventana aún entrena: solo la primera tiene prueba.
  assert.deepEqual(plannedTests(windows, runs), [{ params: { p: 2 }, ...windows[0].test }]);
  const withTest = [...runs, {
    id: 9, ordinal: 5, params: { p: 2 }, status: 'completed', metrics: { netPnl: -3 }, ...windows[0].test,
  }];
  assert.deepEqual(plannedTests(windows, withTest), [], 'no se repite');
  const [first, second] = summarize(windows, withTest);
  assert.deepEqual(first.params, { p: 2 });
  assert.deepEqual(first.run.metrics, { netPnl: -3 }, 'la prueba, no el entrenamiento (9)');
  assert.equal(second.run, null);
  assert.doesNotMatch(JSON.stringify(summarize(windows, withTest)), /"netPnl":9|"netPnl":50/);
});

// ── Alta, cola y cancelación ─────────────────────────────────────────────────

const SWEEP = { versionId: 1001, kind: 'sweep', config: { asset: 'BTC', timeframe: '1h', from: CONFIG.from, to: CONFIG.to } };

test('un barrido de 201 combinaciones da 400 y no pone nada en la cola; uno de 200, 200 pruebas', { skip }, async (t) => {
  await setup(t, DATABASE_URL);
  t.mock.method(worker, 'wake', () => {});
  await assert.rejects(service.createExperiment(1, { ...SWEEP, ranges: { period: { from: 2, to: 202, step: 1 } } }), { status: 400 });
  await assert.rejects(service.createExperiment(1, { ...SWEEP, ranges: { nope: { values: [1] } } }), { status: 400 });
  await assert.rejects(service.createExperiment(1, { ...SWEEP, params: { period: 3 }, ranges: { period: { values: [5] } } }), /a la vez/);
  await assert.rejects(service.createExperiment(1, { ...SWEEP, kind: 'single', ranges: { period: { values: [5] } } }), { status: 400 });
  const { rows: [{ count }] } = await db.query('SELECT count(*)::int AS count FROM experiments');
  assert.equal(count, 0);

  const experiment = await service.createExperiment(1, { ...SWEEP, ranges: { period: { from: 2, to: 201, step: 1 } } });
  const { runs } = await service.getExperiment(1, experiment.id);
  assert.equal(runs.length, 200);
  assert.deepEqual(runs.slice(0, 2).map(({ params }) => params), [{ period: 2 }, { period: 3 }]);
  assert.deepEqual(experiment.config.reserved, { from: CUT, to: CONFIG.to });
  assert.ok(runs.every(({ from, to }) => from === CONFIG.from && to === CUT));
  // Cuenta como un experimento en el cupo de pendientes.
  assert.deepEqual(await repository.countActive(1), { pending: 1, running: 0 });
});

test('ninguna vela del tramo reservado llega al ejecutor, ni en un barrido ni en un walk-forward', { skip }, async (t) => {
  await setup(t, DATABASE_URL);
  const { worker: running, sim } = fakeWorker(t);
  const loads = [];
  sim.load = async () => {};
  const original = running;
  sim.run = async (input) => {
    loads.push([input.candleSet.actualFrom, input.candleSet.actualTo]);
    return { ...RESULT, metrics: { netPnl: input.version.params.period, trades: 1 } };
  };
  const sweep = await service.createExperiment(1, { ...SWEEP, ranges: { period: { values: [5, 9, 7] } } });
  const forward = await service.createExperiment(1, {
    ...SWEEP, kind: 'walk_forward', ranges: { period: { values: [5, 9, 7] } }, windows: 2,
  });
  original.start();
  await untilStatus(1, sweep.id, 'completed');
  // El trabajador pone cada prueba al acabar el entrenamiento de su ventana.
  await until(async () => {
    const { status, runs } = await service.getExperiment(1, forward.id);
    return status === 'completed' && runs.length === 8;
  }, 'el walk-forward no llegó a sus pruebas');
  assert.deepEqual(await service.advanceWalkForward(forward.id), [], 'repetirlo no añade nada');

  assert.equal(loads.length, 3 + 6 + 2);
  for (const [, actualTo] of loads) assert.ok(actualTo < CUT, `${actualTo} es del tramo reservado`);
  const { walkForward, runs } = await service.getExperiment(1, forward.id);
  assert.equal(runs.length, 8);
  assert.deepEqual(walkForward.map(({ params }) => params), [{ period: 9 }, { period: 9 }]);
  assert.ok(walkForward.every(({ run }) => run.status === 'completed' && run.metrics.netPnl === 9));
  assert.ok(walkForward[0].test.to <= walkForward[1].test.from, 'pruebas sin solaparse');
  assert.ok(walkForward[1].test.to <= CUT);
});

test('cancelar un barrido conserva lo terminado y cancela el resto', { skip }, async (t) => {
  await setup(t, DATABASE_URL);
  const { worker: running, sim } = fakeWorker(t, { config: { concurrency: 1 } });
  sim.run = async (input, call) => (call <= 2 ? { ...RESULT, metrics: { netPnl: call, trades: 1 } } : sim.hang(input));
  const experiment = await service.createExperiment(1, { ...SWEEP, ranges: { period: { values: [3, 4, 5, 6, 7] } } });
  running.start();
  await until(() => sim.calls.length === 3);
  const cancelled = await service.cancelExperiment(1, experiment.id);
  assert.equal(cancelled.status, 'cancelled');
  await until(() => sim.aborted === 1);
  const { runs } = await service.getExperiment(1, experiment.id);
  assert.deepEqual(runs.map(({ status }) => status), ['completed', 'completed', 'cancelled', 'cancelled', 'cancelled']);
  assert.deepEqual(runs.slice(0, 2).map(({ metrics }) => metrics.netPnl), [1, 2]);
  // Un walk-forward cancelado no recibe pruebas nuevas.
  assert.deepEqual(await service.advanceWalkForward(experiment.id), []);
});

test('«Crear versión» congela la combinación elegida, y solo una terminada de un barrido', { skip }, async (t) => {
  await setup(t, DATABASE_URL);
  const { worker: running } = fakeWorker(t);
  const derive = t.mock.method(versions, 'deriveVersion', async (userId, versionId, params) => ({ id: 77, userId, versionId, params }));
  const experiment = await service.createExperiment(1, { ...SWEEP, ranges: { period: { values: [5, 6] } } });
  const [first] = (await service.getExperiment(1, experiment.id)).runs;
  await assert.rejects(service.createVersionFromRun(1, first.id), /aún no tiene resultado/);
  running.start();
  await untilStatus(1, experiment.id, 'completed');
  assert.deepEqual(await service.createVersionFromRun(1, first.id), {
    id: 77, userId: 1, versionId: versionOf(1), params: { period: 5 },
  });
  await assert.rejects(service.createVersionFromRun(2, first.id), { status: 404 });
  const single = await service.createExperiment(1, { versionId: 1001, config: SWEEP.config });
  await untilStatus(1, single.id, 'completed');
  const [own] = (await service.getExperiment(1, single.id)).runs;
  await assert.rejects(service.createVersionFromRun(1, own.id), { status: 400 });
  assert.equal(derive.mock.callCount(), 1);
});

test('walk-forward: «Crear versión» solo con lo que eligió el entrenamiento de la última ventana', { skip }, async (t) => {
  await setup(t, DATABASE_URL);
  const { worker: running, sim } = fakeWorker(t);
  const derive = t.mock.method(versions, 'deriveVersion', async (userId, versionId, params) => ({ id: 78, versionId, params }));
  const forward = await service.createExperiment(1, {
    ...SWEEP, kind: 'walk_forward', ranges: { period: { values: [5, 9] } }, windows: 2,
  });
  const [, second] = forward.config.windows;
  // La primera ventana elige 9 en entrenamiento; la segunda, 5.
  sim.run = async (input) => {
    const { period } = input.version.params;
    const net = input.candleSet.actualFrom >= second.train.from ? -period : period;
    return { ...RESULT, metrics: { netPnl: net, trades: 1 } };
  };
  running.start();
  await until(async () => {
    const { status, runs } = await service.getExperiment(1, forward.id);
    return status === 'completed' && runs.length === 6;
  });
  const { runs, walkForward } = await service.getExperiment(1, forward.id);
  assert.deepEqual(walkForward.map(({ params }) => params), [{ period: 9 }, { period: 5 }]);
  const training = runs.find((run) => run.from === second.train.from);
  await assert.rejects(service.createVersionFromRun(1, training.id), { status: 400 });
  await assert.rejects(service.createVersionFromRun(1, walkForward[0].run.id), /última ventana/);
  assert.deepEqual(await service.createVersionFromRun(1, walkForward[1].run.id), { id: 78, versionId: versionOf(1), params: { period: 5 } });
  assert.equal(derive.mock.callCount(), 1);
});

test('walk-forward: si la prueba de la última ventana falla, el error dice que se repita el experimento', { skip }, async (t) => {
  await setup(t, DATABASE_URL);
  const { worker: running, sim } = fakeWorker(t);
  const forward = await service.createExperiment(1, {
    ...SWEEP, kind: 'walk_forward', ranges: { period: { values: [5, 9] } }, windows: 2,
  });
  const [, second] = forward.config.windows;
  sim.run = async (input) => {
    if (input.candleSet.actualFrom >= second.test.from) throw new ValidationError('el script falló');
    return { ...RESULT, metrics: { netPnl: input.version.params.period, trades: 1 } };
  };
  running.start();
  await until(async () => {
    const { status, runs } = await service.getExperiment(1, forward.id);
    return ['completed', 'failed'].includes(status) && runs.length === 6;
  });
  const { walkForward } = await service.getExperiment(1, forward.id);
  assert.equal(walkForward[1].run.status, 'failed');
  await assert.rejects(service.createVersionFromRun(1, walkForward[1].run.id), /repite el experimento/);
  await assert.rejects(service.createVersionFromRun(1, walkForward[0].run.id), /repite el experimento/);
});

test('qué parámetros se pueden barrer: los de la versión, con sus límites si es v2', { skip }, async (t) => {
  await setup(t, DATABASE_URL);
  assert.deepEqual(await service.getSweepParams(1, 1001), {
    contract: 'legacy', params: { period: { type: 'number', default: 14 } }, maxCombinations: 200, reservedPct: 30,
  });
  await assert.rejects(service.getSweepParams(2, 1001), { status: 404 });
});

test('un barrido nunca ocupa más de un hueco del ejecutor, aunque la cola tenga más', { skip }, async (t) => {
  await setup(t, DATABASE_URL);
  const { worker: running, sim } = fakeWorker(t, { config: { concurrency: 3 } });
  sim.run = async () => {
    await new Promise((resolve) => { setTimeout(resolve, 30); });
    return RESULT;
  };
  const sweep = await service.createExperiment(1, { ...SWEEP, ranges: { period: { values: [3, 4, 5, 6, 7, 8] } } });
  const forward = await service.createExperiment(1, {
    ...SWEEP, kind: 'walk_forward', ranges: { period: { values: [5, 9, 7] } }, windows: 2,
  });
  // De otro usuario, a la vez: los huecos libres sí se usan.
  await db.query(`INSERT INTO strategy_versions(id,strategy_id,number,script_source,params_json,content_hash,created_by_user_id,created_at)
    SELECT 1003, 2, 2, script_source, '{"period":14}', 'h2', 2, 1 FROM strategy_versions WHERE id = 1002`);
  const other = await service.createExperiment(2, { ...SWEEP, versionId: 1003, ranges: { period: { values: [1, 2, 3] } } });
  running.start();
  await untilStatus(1, sweep.id, 'completed');
  await untilStatus(2, other.id, 'completed');
  await until(async () => (await service.getExperiment(1, forward.id)).runs.length === 8 && (await service.getExperiment(1, forward.id)).status === 'completed');
  // Cada barrido, de uno en uno, según la base.
  const { rows } = await db.query('SELECT experiment_id, started_at, finished_at FROM experiment_runs ORDER BY experiment_id, started_at');
  const spans = (id) => rows.filter((row) => row.experiment_id === id).map((row) => [Number(row.started_at), Number(row.finished_at)]);
  for (const id of [sweep.id, forward.id, other.id]) {
    const own = spans(id);
    for (let i = 1; i < own.length; i += 1) assert.ok(own[i][0] >= own[i - 1][1], `experimento ${id}: dos pruebas a la vez`);
  }
  const overlaps = (a, b) => a.some(([from, to]) => b.some(([otherFrom, otherTo]) => from < otherTo && otherFrom < to));
  const together = overlaps(spans(sweep.id), spans(other.id)) || overlaps(spans(sweep.id), spans(forward.id));
  assert.ok(together, 'otros experimentos sí corren a la vez');
});

test('las velas de un barrido se cargan una vez, no una por combinación', { skip }, async (t) => {
  await setup(t, DATABASE_URL);
  const { worker: running, sim } = fakeWorker(t);
  const sweep = await service.createExperiment(1, { ...SWEEP, ranges: { period: { values: [3, 4, 5, 6, 7] } } });
  running.start();
  await untilStatus(1, sweep.id, 'completed');
  assert.equal(sim.calls.length, 5);
  assert.equal(sim.loads, 1);
  // Walk-forward: una carga por tramo (dos de entrenamiento y dos de prueba).
  const forward = await service.createExperiment(1, {
    ...SWEEP, kind: 'walk_forward', ranges: { period: { values: [5, 9, 7] } }, windows: 2,
  });
  await until(async () => {
    const { status, runs } = await service.getExperiment(1, forward.id);
    return status === 'completed' && runs.length === 8;
  });
  assert.equal(sim.loads, 1 + 4);
});

// Un v2 que declara su calentamiento; `warmup` puede pasarse del tope solo si se escribe
// directamente en la base (guardarlo ya lo rechaza).
const warmupSource = (warmup) => `module.exports.data = { warmup: ${warmup} };
module.exports.params = { period: { type: 'integer', default: 14, min: 2, max: 400, step: 1 } };
module.exports.onBar = () => ({ intents: [] });`;

test('un barrido y un walk-forward respetan el tope de calentamiento en cada combinación', { skip }, async (t) => {
  await setup(t, DATABASE_URL);
  await db.query(`INSERT INTO strategy_versions(id,strategy_id,number,script_source,params_json,contract,content_hash,created_by_user_id,created_at)
    VALUES (1010,1,2,$1,'{}','v2','w1',1,1),(1011,1,3,$2,'{}','v2','w2',1,1)`, [warmupSource(MAX_WARMUP), warmupSource(MAX_WARMUP + 1)]);
  t.mock.method(worker, 'wake', () => {});

  // Por encima del tope no se puede ni preguntar qué barrer ni lanzar nada.
  await assert.rejects(service.getSweepParams(1, 1011), (error) => error.status === 400 && /data\.warmup/.test(error.message));
  await assert.rejects(service.createExperiment(1, { ...SWEEP, versionId: 1011, ranges: { period: { values: [5, 6] } } }), { status: 400 });

  // En el tope, todas las cargas piden exactamente ese calentamiento.
  const { worker: running, sim } = fakeWorker(t);
  sim.getWarmupBars = simulation.getWarmupBars;
  const sweep = await service.createExperiment(1, { ...SWEEP, versionId: 1010, ranges: { period: { values: [5, 6, 7] } } });
  const forward = await service.createExperiment(1, {
    ...SWEEP, versionId: 1010, kind: 'walk_forward', ranges: { period: { values: [5, 9] } }, windows: 2,
  });
  running.start();
  await untilStatus(1, sweep.id, 'completed');
  await until(async () => {
    const { status, runs } = await service.getExperiment(1, forward.id);
    return status === 'completed' && runs.length === 6;
  });
  assert.ok(sim.warmups.length >= 5, `${sim.warmups.length} cargas`);
  assert.ok(sim.warmups.every((bars) => bars === MAX_WARMUP), JSON.stringify(sim.warmups));
});

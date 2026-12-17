/**
 * Servicio de experimentos contra Postgres real (TEST_DATABASE_URL, desechable).
 * El trabajador está parado: aquí nada sale de la cola.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const db = require('../src/db');
const repository = require('../src/repositories/experiments.repository');
const strategiesService = require('../src/services/strategies.service');
const versions = require('../src/services/lab/strategy-versions.service');
const strategyEngine = require('../src/services/strategy-engine.service');
const worker = require('../src/services/lab/experiment-worker.service');
const labEvents = require('../src/services/lab/lab-events');
const service = require('../src/services/lab/experiments.service');
const { toCleanJson } = require('../src/utils/pg-text');
const { CONFIG, HOLD, RESULT, at, enqueue, onlyRun, setup, versionOf } = require('./helpers/experiments-lab');

const DATABASE_URL = process.env.TEST_DATABASE_URL;
const skip = !DATABASE_URL && 'TEST_DATABASE_URL no definido';
const { from, to } = CONFIG;
const BASE = { asset: 'BTC', timeframe: '1h', from, to };
const create = (userId, overrides = {}) => service.createExperiment(userId, { versionId: versionOf(userId), config: BASE, ...overrides });

function recordEvents(t) {
  const events = [];
  t.after(labEvents.subscribe((userId, payload) => events.push({ userId, payload })));
  return events;
}

test('crear guarda la configuración resuelta, avisa y despierta al trabajador', { skip }, async (t) => {
  await setup(t, DATABASE_URL);
  const events = recordEvents(t);
  const wake = t.mock.method(worker, 'wake', () => {});
  const experiment = await create(1, { hypothesis: '  sube  ', params: { period: 20 }, config: { ...BASE, feeBps: 4, stopLossPct: null } });
  assert.deepEqual([experiment.status, experiment.kind, experiment.hypothesis, experiment.versionId], ['pending', 'single', 'sube', 1001]);
  assert.deepEqual(experiment.config, {
    ...CONFIG, sizingMode: 'usd', sizeUsd: 100, pctEquity: 10, leverage: 10, marginMode: 'cross', stopLossPct: null, takeProfitPct: null, feeBps: 4, slippageBps: 0,
  });
  assert.deepEqual((await onlyRun(1, experiment.id)).params, { period: 20 });
  assert.equal(wake.mock.callCount(), 1);
  assert.deepEqual(events.map(({ userId, payload }) => [userId, payload.type, payload.event, payload.experiment.id]), [[1, 'lab_event', 'created', experiment.id]]);
  assert.doesNotMatch(JSON.stringify(events), /sube|period|evaluate/, 'ni hipótesis, ni parámetros, ni código');
});

test('el experimento 21 da 429, también con altas simultáneas; los de otro usuario no cuentan', { skip }, async (t) => {
  await setup(t, DATABASE_URL);
  for (let i = 0; i < 18; i += 1) await enqueue(1);
  const results = await Promise.allSettled(Array.from({ length: 6 }, () => create(1)));
  assert.equal(results.filter(({ status }) => status === 'fulfilled').length, 2);
  for (const { reason } of results.filter(({ status }) => status === 'rejected')) {
    assert.deepEqual([reason.status, reason.code], [429, 'EXPERIMENT_LIMIT']);
  }
  await create(2);
  const [first] = (await service.listExperiments(1)).items;
  await service.cancelExperiment(1, first.id);
  await create(1);
});

test('con la cola llena no se llega a analizar ni a guardar el borrador', { skip }, async (t) => {
  await setup(t, DATABASE_URL);
  for (let i = 0; i < 20; i += 1) await enqueue(1);
  const save = t.mock.method(versions, 'saveVersion', async () => assert.fail('no debía guardar'));
  await assert.rejects(create(1, { versionId: undefined, strategyId: 1 }), { status: 429 });
  assert.equal(save.mock.callCount(), 0);
});

test('desde el borrador se fija a una versión nueva, y el mismo borrador la reutiliza', { skip }, async (t) => {
  await setup(t, DATABASE_URL);
  let inTransaction = 0;
  const transaction = db.transaction;
  t.mock.method(db, 'transaction', async (fn) => {
    inTransaction += 1;
    try { return await transaction(fn); } finally { inTransaction -= 1; }
  });
  const during = [];
  t.mock.method(strategyEngine, 'analyzeIndicatorUsage', async () => { during.push(inTransaction); return []; });
  t.mock.method(strategyEngine, 'validateStrategy', async () => { during.push(inTransaction); return { signal: { type: 'hold' } }; });
  t.mock.method(strategiesService, 'buildValidationContext', async () => ({ context: {} }));
  const first = await create(1, { versionId: undefined, strategyId: 1 });
  const second = await create(1, { versionId: undefined, strategyId: '1' });
  assert.notEqual(first.versionId, 1001);
  assert.equal(second.versionId, first.versionId);
  assert.equal((await versions.getVersion(1, first.versionId)).scriptSource, HOLD);
  assert.ok(during.length >= 2);
  assert.deepEqual(new Set(during), new Set([0]), 'analizar y validar, siempre fuera de una transacción');
});

test('una estrategia archivada no admite pruebas nuevas, pero conserva las suyas', { skip }, async (t) => {
  const pool = await setup(t, DATABASE_URL);
  const old = await create(1);
  await pool.query('UPDATE strategies SET archived_at = 5 WHERE id = 1');
  await assert.rejects(create(1), { status: 400, message: /archivada/ });
  await assert.rejects(create(1, { versionId: undefined, strategyId: 1 }), { status: 404 });
  assert.equal((await service.getExperiment(1, old.id)).id, old.id);
});

test('rechaza lo que no se puede probar, sin crear nada', { skip }, async (t) => {
  await setup(t, DATABASE_URL);
  const bad = (config) => ({ config: { ...BASE, ...config } });
  const cases = {
    'binance': bad({ datasource: 'binance' }),
    'sin activo': bad({ asset: undefined }),
    'activo raro': bad({ asset: 'BTC\0' }),
    'temporalidad': bad({ timeframe: '3m' }),
    'campo desconocido': bad({ sizeUSD: 5 }),
    'al revés': bad({ from: to, to: from }),
    'futuro': bad({ from: Date.now() + 1e6, to: Date.now() + 1e9 }),
    'fecha en texto': bad({ from: 'ayer' }),
    'apalancamiento 0': bad({ leverage: 0 }),
    'tamaño negativo': bad({ sizeUsd: -5 }),
    'comisión NaN': bad({ feeBps: NaN }),
    '20.001 velas': bad({ from: at(0) - (15_000 * 3_600_000), to: at(5_001) }),
    'sin config': { config: undefined },
    'barrido': { kind: 'sweep' },
    'versión y estrategia': { strategyId: 1 },
    'ninguna de las dos': { versionId: undefined },
    'params lista': { params: [1] },
    'params con NUL': { params: { a: '\0' } },
    'hipótesis larga': { hypothesis: 'x'.repeat(2_001) },
    'repeat texto': { repeat: 'sí' },
  };
  for (const [name, input] of Object.entries(cases)) await assert.rejects(create(1, input), { status: 400 }, name);
  assert.deepEqual((await service.listExperiments(1)).items, []);
});

test('lo ajeno responde igual que lo que no existe', { skip }, async (t) => {
  await setup(t, DATABASE_URL);
  const foreign = await create(2);
  const foreignRun = await onlyRun(2, foreign.id);
  const own = await onlyRun(1, (await create(1)).id);
  const calls = (experimentId, runId, versionId, strategyId) => [
    () => service.getExperiment(1, experimentId),
    () => service.cancelExperiment(1, experimentId),
    () => service.getRun(1, runId),
    () => service.compareRuns(1, [own.id, runId]),
    () => create(1, { versionId }),
    () => create(1, { versionId: undefined, strategyId }),
  ];
  const errors = async (list) => Promise.all(list.map((call) => call().then(() => assert.fail('debía fallar'), ({ status, code, message }) => ({ status, code, message }))));
  const foreignErrors = await errors(calls(foreign.id, foreignRun.id, 1002, 2));
  assert.ok(foreignErrors.every(({ status }) => status === 404));
  assert.deepEqual(foreignErrors, await errors(calls(999_999, 999_999, 999_999, 999_999)));
  assert.deepEqual(await errors(calls('x', -1, 1.5, {})), foreignErrors);
  assert.equal((await service.getExperiment(2, foreign.id)).status, 'pending');
  assert.ok((await service.listExperiments(1)).items.every(({ userId }) => userId === 1));
  assert.deepEqual((await service.listExperiments(1, { strategyId: 2 })).items, []);
});

test('listar pagina y filtra, con el resumen de cada prueba y sin curvas', { skip }, async (t) => {
  await setup(t, DATABASE_URL);
  const a = await create(1);
  const run = await repository.claimNextRun();
  const benchmarks = { buyHold: { metrics: { netPnl: 1 }, equitySeries: [{ time: 1, value: 2 }] }, error: { code: 'X', message: 'm' } };
  await repository.finishRun(run.id, run.leaseToken, { ...RESULT, status: 'completed', metrics: { netPnl: 5, benchmarks } });
  const b = await create(1);
  const { items } = await service.listExperiments(1);
  assert.deepEqual(items.map(({ id }) => id), [b.id, a.id]);
  assert.deepEqual(items[1].runs[0].metrics, { netPnl: 5, benchmarks: { buyHold: { metrics: { netPnl: 1 } }, error: { code: 'X', message: 'm' } } });
  assert.equal('operations' in items[1].runs[0], false);
  assert.deepEqual((await service.getRun(1, run.id)).metrics.benchmarks, benchmarks);
  assert.deepEqual((await service.listExperiments(1, { status: 'completed' })).items.map(({ id }) => id), [a.id]);
  assert.deepEqual((await service.listExperiments(1, { cursor: String(b.id) })).items.map(({ id }) => id), [a.id]);
  await assert.rejects(service.listExperiments(1, { status: 'raro' }), { status: 400 });
  await assert.rejects(service.listExperiments(1, { cursor: '1;' }), { status: 400 });
});

test('cancelar uno pendiente lo cierra; uno terminado no cambia ni avisa', { skip }, async (t) => {
  await setup(t, DATABASE_URL);
  const a = await create(1);
  const events = recordEvents(t);
  assert.equal((await service.cancelExperiment(1, a.id)).status, 'cancelled');
  assert.equal(events.at(-1).payload.experiment.status, 'cancelled');
  await create(1);
  const run = await repository.claimNextRun();
  await repository.finishRun(run.id, run.leaseToken, { ...RESULT, status: 'completed' });
  const count = events.length;
  assert.equal((await service.cancelExperiment(1, run.experimentId)).status, 'completed');
  assert.equal(events.length, count);
});

test('comparar dice si periodo, datos, parámetros o configuración difieren', { skip }, async (t) => {
  await setup(t, DATABASE_URL);
  const ids = [];
  for (const overrides of [{}, {}, { params: { period: 9 }, config: { ...BASE, feeBps: 3, to: at(1_100) } }]) {
    await create(1, overrides);
    const run = await repository.claimNextRun();
    await repository.finishRun(run.id, run.leaseToken, { ...RESULT, status: 'completed', actualFrom: run.from, actualTo: run.to });
    ids.push(run.id);
  }
  const same = await service.compareRuns(1, [ids[1], ids[0]]);
  assert.deepEqual(same.runs.map(({ id }) => id), [ids[1], ids[0]]);
  assert.equal('operations' in same.runs[0], false);
  assert.deepEqual(same.differences, { version: false, params: false, period: false, data: false, engine: false, config: [] });
  const { differences } = await service.compareRuns(1, [ids[0], ids[2]]);
  assert.deepEqual(differences, { version: false, params: true, period: true, data: false, engine: false, config: ['feeBps'] });
  for (const list of [[], [ids[0]], [ids[0], ids[0]], [1, 2, 3, 4, 5, 6], 'x']) await assert.rejects(service.compareRuns(1, list), { status: 400 });
});

test('toCleanJson da lo mismo por el camino rápido que limpiando', () => {
  for (const value of [{ a: 'ñ😀', b: [1, null, undefined] }, 'barra \\u0000 escrita', undefined, null]) {
    assert.equal(toCleanJson(value), JSON.stringify(value));
  }
  assert.equal(toCleanJson({ 'a\0': 'b\0\ud800' }), JSON.stringify({ a: 'b�' }));
});

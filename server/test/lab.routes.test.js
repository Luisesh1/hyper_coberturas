/**
 * API del laboratorio contra Postgres real (TEST_DATABASE_URL, desechable), con las
 * velas y el ejecutor de mentira salvo que el caso pida el de verdad. Que nadie
 * llegue a lo ajeno se prueba ruta a ruta en lab-ownership.test.js.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');

const authService = require('../src/services/auth.service');
const { errorHandler } = require('../src/middleware/errorHandler');
const { AuthError, BacktestBusyError, JobAbortedError, ValidationError } = require('../src/errors/app-error');
const repository = require('../src/repositories/experiments.repository');
const candleSets = require('../src/services/lab/candle-sets.service');
const simulation = require('../src/services/lab/simulation.service');
const decisionsService = require('../src/services/lab/decisions.service');
const experimentsService = require('../src/services/lab/experiments.service');
const marketData = require('../src/services/market-data.service');
const labRoutes = require('../src/routes/lab.routes');
const { CONFIG, HOUR, RESULT, at, enqueue, fakeWorker, setup, until, untilStatus } = require('./helpers/experiments-lab');

const DATABASE_URL = process.env.TEST_DATABASE_URL;
const skip = !DATABASE_URL && 'TEST_DATABASE_URL no definido';
const BASE = { asset: 'BTC', timeframe: '1h', from: CONFIG.from, to: CONFIG.to };
const EXPERIMENT = { versionId: 1001, config: BASE };
const HUGE_ID = '99999999999999999999999';

/** Las rutas reales sin el límite de peticiones. El token es el id del usuario. */
async function serve(t) {
  for (const userId of [1, 2]) labRoutes._createLimiter.resetKey(`lab:${userId}`);
  t.mock.method(authService, 'validateSessionToken', async (token) => {
    if (!/^\d$/.test(token)) throw new AuthError('Sesión inválida');
    return { userId: Number(token), username: `u${token}`, role: 'user', active: true };
  });
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use('/api/lab', labRoutes);
  app.use(errorHandler);
  const server = http.createServer(app);
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  return async (userId, method, path, body, options = {}) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/lab${path}`, {
      method,
      headers: { ...(userId && { authorization: `Bearer ${userId}` }), 'content-type': 'application/json' },
      ...(body !== undefined && { body: typeof body === 'string' ? body : JSON.stringify(body) }),
      ...options,
    });
    const payload = await response.json();
    return { status: response.status, data: payload.data, code: payload.code, message: payload.error, details: payload.details };
  };
}

async function start(t) {
  const pool = await setup(t, DATABASE_URL);
  return { pool, api: await serve(t) };
}

/** Termina en la cola lo último creado, con ese resultado. */
async function finishNext(result = {}) {
  const run = await repository.claimNextRun();
  const { rows: [{ id: candleSetId }] } = await require('../src/db').query(
    `INSERT INTO candle_sets(fingerprint,asset,timeframe,datasource,from_ms,to_ms,candle_count,created_at,last_used_at)
     VALUES ($1,'BTC','1h','hyperliquid',1,2,1,1,1) RETURNING id`, [`huella-${run.id}`]);
  await repository.finishRun(run.id, run.leaseToken, {
    ...RESULT, status: 'completed', candleSetId, actualFrom: run.from, actualTo: run.to, partial: false, ...result,
  });
  return run;
}

/** Cuántas filas hay en cada tabla del laboratorio. */
async function countRows(pool) {
  const tables = ['strategies', 'strategy_versions', 'experiments', 'experiment_runs', 'experiment_queue_turns', 'candle_sets', 'strategy_decisions'];
  const counts = await Promise.all(tables.map(async (table) => [table, (await pool.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n]));
  return Object.fromEntries(counts);
}

// ── Experimentos ─────────────────────────────────────────────────────────────

test('sin sesión, 401 en todas las rutas', { skip }, async (t) => {
  const { api } = await start(t);
  for (const [method, path] of [['GET', '/experiments'], ['POST', '/experiments'], ['GET', '/runs/1'], ['POST', '/simulate'], ['GET', '/strategies/1/decisions']]) {
    const { status, code } = await api(null, method, path);
    assert.deepEqual([status, code], [401, 'AUTH_ERROR'], path);
  }
});

test('crear, seguir en la cola y abrir el resultado', { skip }, async (t) => {
  const { api } = await start(t);
  const { worker } = fakeWorker(t);
  const created = await api(1, 'POST', '/experiments', { ...EXPERIMENT, hypothesis: ' sube ', params: { period: 20 } });
  assert.equal(created.status, 201);
  assert.deepEqual(
    [created.data.status, created.data.versionId, created.data.strategyId, created.data.hypothesis, created.data.config.feeBps],
    ['pending', 1001, 1, 'sube', 0],
  );
  worker.start();
  await untilStatus(1, created.data.id, 'completed');

  const { status, data } = await api(1, 'GET', `/experiments/${created.data.id}`);
  assert.equal(status, 200);
  assert.deepEqual([data.status, data.runs.length, data.runs[0].params], ['completed', 1, { period: 20 }]);
  const [summary] = data.runs;
  const run = await api(1, 'GET', `/runs/${summary.id}`);
  assert.deepEqual([run.status, run.data.operations, run.data.equitySeries], [200, RESULT.operations, RESULT.equitySeries]);
  assert.deepEqual([run.data.strategyId, run.data.versionId, run.data.config.asset], [1, 1001, 'BTC']);
});

const CURVE = Array.from({ length: 1_000 }, (_, i) => ({ time: i + 1, value: i }));

test('una ejecución dice su periodo real, lo que falta, por qué no hay métrica y si se reutilizó', { skip }, async (t) => {
  const { api } = await start(t);
  await api(1, 'POST', '/experiments', EXPERIMENT);
  const { id } = await finishNext({
    partial: true,
    actualFrom: at(1_050),
    equitySeries: CURVE,
    metrics: {
      netPnl: 5, profitFactor: null, undefinedMetrics: { profitFactor: 'no_losses' },
      coverage: { warmupBars: 300, missingCandles: 50 },
      reusedFromRunId: 77,
      benchmarks: { buyHold: { metrics: { netPnl: 1 }, equitySeries: CURVE }, error: { code: 'BACKTEST_BUSY', message: 'm' } },
    },
  });
  const { data: run } = await api(1, 'GET', `/runs/${id}`);
  assert.deepEqual(
    { from: run.from, to: run.to, actualFrom: run.actualFrom, actualTo: run.actualTo, partial: run.partial, coverage: run.coverage },
    { from: BASE.from, to: BASE.to, actualFrom: at(1_050), actualTo: BASE.to, partial: true, coverage: { warmupBars: 300, missingCandles: 50 } },
  );
  assert.deepEqual(run.metrics, { netPnl: 5, profitFactor: null, undefinedMetrics: { profitFactor: 'no_losses' } });
  assert.equal(run.reusedFromRunId, 77);
  assert.equal(run.benchmarks.buyHold.equitySeries.length, 1_000);
  assert.equal(run.benchmarks.error.code, 'BACKTEST_BUSY');

  // En la lista, lo mismo sin lo que pesa y sin identificadores internos.
  const { data: list } = await api(1, 'GET', '/experiments');
  const [summary] = list.items[0].runs;
  const { operations: _operations, equitySeries: _equity, strategyId: _s, versionId: _v, kind: _k, config: _c, ...light } = run;
  assert.deepEqual(summary, { ...light, benchmarks: { buyHold: { metrics: { netPnl: 1 } }, error: run.benchmarks.error } });
  const text = JSON.stringify([list, run]);
  assert.doesNotMatch(text, /evaluate|scriptSource|userId|candleSetId|leaseToken/);
  assert.doesNotMatch(JSON.stringify(list), /operations|equitySeries/);
});

test('la que aún no ha corrido lo dice con null, y la podada conserva sus métricas', { skip }, async (t) => {
  const { api, pool } = await start(t);
  const { data: { id } } = await api(1, 'POST', '/experiments', EXPERIMENT);
  const { data: pending } = await api(1, 'GET', `/experiments/${id}`);
  const [run] = pending.runs;
  assert.deepEqual(
    [run.status, run.partial, run.actualFrom, run.metrics, run.coverage, run.benchmarks, run.reusedFromRunId, run.error],
    ['pending', null, null, null, null, null, null, null],
  );
  await finishNext();
  await pool.query('UPDATE experiment_runs SET operations_json = NULL, equity_json = NULL');
  const { data: pruned } = await api(1, 'GET', `/runs/${run.id}`);
  assert.deepEqual([pruned.status, pruned.operations, pruned.equitySeries, pruned.metrics.netPnl], ['completed', null, null, 5]);
});

test('la lista pagina por cursor, filtra y dice por qué espera la cola', { skip }, async (t) => {
  const { api } = await start(t);
  for (let i = 0; i < 23; i += 1) await enqueue(1);
  const first = await api(1, 'GET', '/experiments');
  assert.deepEqual([first.status, first.data.items.length, first.data.queue], [200, 20, { waiting: null }]);
  const second = await api(1, 'GET', `/experiments?cursor=${first.data.nextCursor}`);
  assert.deepEqual([second.data.items.length, second.data.nextCursor], [3, null]);
  assert.equal(new Set([...first.data.items, ...second.data.items].map(({ id }) => id)).size, 23);
  assert.equal((await api(1, 'GET', '/experiments?strategyId=1&status=completed')).data.items.length, 0);

  const worker = require('../src/services/lab/experiment-worker.service');
  for (const [code, shown] of [['RUNNER_UNAVAILABLE', 'RUNNER_UNAVAILABLE'], ['RUNNER_REQUEUE', 'RUNNER_REQUEUE'], ['57P01', 'INTERNAL_ERROR']]) {
    const mock = t.mock.method(worker, 'status', () => ({ running: 2, waiting: { code, until: 9 } }));
    assert.deepEqual((await api(1, 'GET', '/experiments?status=pending')).data.queue, { waiting: { code: shown, until: 9 } });
    mock.mock.restore();
  }
  // La máquina ocupada: con su motivo, en español.
  const reason = 'CPU ocupada: presión del 80 %';
  const mock = t.mock.method(worker, 'status', () => ({ running: 0, waiting: { code: 'MACHINE_BUSY', reason, until: null } }));
  assert.deepEqual((await api(1, 'GET', '/experiments')).data.queue, { waiting: { code: 'MACHINE_BUSY', reason, until: null } });
  mock.mock.restore();
});

test('cancelar, también dos veces; y la cola llena da EXPERIMENT_LIMIT', { skip }, async (t) => {
  const { api } = await start(t);
  for (let i = 0; i < 20; i += 1) await enqueue(1);
  const full = await api(1, 'POST', '/experiments', EXPERIMENT);
  assert.deepEqual([full.status, full.code], [429, 'EXPERIMENT_LIMIT']);
  const { data: { items: [{ id }] } } = await api(1, 'GET', '/experiments');
  for (let i = 0; i < 2; i += 1) {
    const { status, data } = await api(1, 'POST', `/experiments/${id}/cancel`);
    assert.deepEqual([status, data.id, data.status], [200, id, 'cancelled']);
  }
  assert.equal((await api(1, 'POST', '/experiments', EXPERIMENT)).status, 201);
});

test('muchas altas a la vez: pasan de una en una, y a partir de 10 por minuto, 429', { skip }, async (t) => {
  const { api } = await start(t);
  const { lockUserQueue } = repository;
  let running = 0;
  let most = 0;
  // Cada alta espera aquí el candado de la persona con una conexión ocupada.
  t.mock.method(repository, 'lockUserQueue', async (...args) => {
    running += 1;
    most = Math.max(most, running);
    try { return await lockUserQueue(...args); } finally { running -= 1; }
  });
  // Una petición mal escrita no gasta el cupo.
  for (let i = 0; i < 12; i += 1) assert.equal((await api(1, 'POST', '/experiments', {})).status, 400);
  const results = await Promise.all(Array.from({ length: 15 }, () => api(1, 'POST', '/experiments', EXPERIMENT)));
  assert.equal(results.filter(({ status }) => status === 201).length, 10);
  const rejected = results.filter(({ status }) => status !== 201);
  assert.ok(rejected.every(({ status, code }) => status === 429 && code === 'RATE_LIMITED'));
  assert.equal(most, 1, 'cada alta ocupa conexiones que comparten las coberturas');
  assert.equal((await api(2, 'POST', '/experiments', { ...EXPERIMENT, versionId: 1002 })).status, 201);
  assert.equal((await api(1, 'GET', '/experiments')).status, 200);
});

test('comparar dice qué difiere y lleva una curva corta, sin operaciones', { skip }, async (t) => {
  const { api } = await start(t);
  await api(1, 'POST', '/experiments', EXPERIMENT);
  const a = await finishNext({ equitySeries: CURVE, metrics: { netPnl: 5, benchmarks: { buyHold: { metrics: {}, equitySeries: CURVE } } } });
  await api(1, 'POST', '/experiments', { ...EXPERIMENT, config: { ...BASE, to: at(1_100) } });
  const b = await finishNext({ equitySeries: null });
  const { status, data } = await api(1, 'POST', '/runs/compare', { runIds: [b.id, a.id] });
  assert.equal(status, 200);
  assert.deepEqual(data.runs.map(({ id }) => id), [b.id, a.id]);
  assert.deepEqual([data.differences.period, data.differences.data, data.differences.version, data.differences.config], [true, true, false, []]);
  assert.equal(data.runs[0].equityPreview, null);
  const preview = data.runs[1].equityPreview;
  assert.ok(preview.length <= 200, String(preview.length));
  assert.deepEqual([preview[0], preview.at(-1)], [CURVE[0], CURVE.at(-1)]);
  assert.doesNotMatch(JSON.stringify(data), /operations|equitySeries|userId|candleSetId/);
});

test('abrir y comparar esperan su turno sin tocar la base, y un fallo o irse lo dejan libre', { skip }, async (t) => {
  const { api } = await start(t);
  const ids = [];
  for (let i = 0; i < 2; i += 1) {
    await api(1, 'POST', '/experiments', EXPERIMENT);
    ids.push((await finishNext()).id);
  }
  let open;
  const gate = new Promise((resolve) => { open = resolve; });
  t.after(open);
  let reading = 0;
  for (const name of ['getRun', 'compareRuns']) {
    const original = experimentsService[name];
    t.mock.method(experimentsService, name, async (...args) => { reading += 1; await gate; return original(...args); });
  }
  const controller = new AbortController();
  const left = api(1, 'GET', `/runs/${ids[0]}`, undefined, { signal: controller.signal });
  await until(() => reading === 1);
  const missing = api(1, 'GET', '/runs/999999');
  const compared = api(1, 'POST', '/runs/compare', { runIds: ids });
  const foreign = api(2, 'GET', `/runs/${ids[0]}`);
  await until(() => reading >= 2);
  controller.abort();
  await assert.rejects(left, { name: 'AbortError' });
  await new Promise((resolve) => { setTimeout(resolve, 50); });
  assert.equal(reading, 2, 'la abandonada sigue leyendo: su sitio aún no está libre');
  open();
  assert.deepEqual((await Promise.all([missing, compared, foreign])).map(({ status }) => status), [404, 200, 404]);
  assert.equal((await api(1, 'GET', `/runs/${ids[1]}`)).status, 200);
});

// ── Entrada ──────────────────────────────────────────────────────────────────

const SIMULATION = { versionId: 1001, config: { ...BASE, datasource: 'binance' } };
const DECISION = { versionId: 1001, decision: 'continuar', reason: 'aguanta la caída' };
const deep = () => JSON.parse(`${'{"a":'.repeat(200)}1${'}'.repeat(200)}`);

/** [ruta, cuerpo, campo que debe señalar] */
const INVALID = {
  'experimento sin cuerpo': ['/experiments', undefined, 'config'],
  'experimento lista': ['/experiments', [], ''],
  'campo desconocido': ['/experiments', { ...EXPERIMENT, versionID: 3 }, ''],
  'sin config': ['/experiments', { versionId: 1001 }, 'config'],
  'campo de config desconocido': ['/experiments', { ...EXPERIMENT, config: { ...BASE, sizeUSD: 5 } }, 'config'],
  'experimento con una fuente inventada': ['/experiments', { ...EXPERIMENT, config: { ...BASE, datasource: 'kraken' } }, 'config.datasource'],
  'activo larguísimo': ['/experiments', { ...EXPERIMENT, config: { ...BASE, asset: 'A'.repeat(41) } }, 'config.asset'],
  'temporalidad': ['/experiments', { ...EXPERIMENT, config: { ...BASE, timeframe: '3m' } }, 'config.timeframe'],
  'fecha en texto': ['/experiments', { ...EXPERIMENT, config: { ...BASE, from: 'ayer' } }, 'config.from'],
  'fecha con decimales': ['/experiments', { ...EXPERIMENT, config: { ...BASE, from: 1.5 } }, 'config.from'],
  'infinito': ['/experiments', `{"versionId":1001,"config":{"asset":"BTC","timeframe":"1h","from":1,"to":2,"sizeUsd":1e999}}`, 'config.sizeUsd'],
  'hipótesis larga': ['/experiments', { ...EXPERIMENT, hypothesis: 'x'.repeat(2_001) }, 'hypothesis'],
  'hipótesis con NUL': ['/experiments', { ...EXPERIMENT, hypothesis: 'a\0b' }, 'hypothesis'],
  'id de texto': ['/experiments', { ...EXPERIMENT, versionId: 'abc' }, 'versionId'],
  'id fuera de bigint': ['/experiments', { ...EXPERIMENT, versionId: HUGE_ID }, 'versionId'],
  'id negativo': ['/experiments', { ...EXPERIMENT, versionId: -1 }, 'versionId'],
  'barrido sin rangos': ['/experiments', { ...EXPERIMENT, kind: 'sweep' }, 'ranges'],
  'walk-forward sin ventanas': ['/experiments', { ...EXPERIMENT, kind: 'walk_forward', ranges: { period: { values: [1, 2] } } }, 'windows'],
  'tipo desconocido': ['/experiments', { ...EXPERIMENT, kind: 'otro' }, 'kind'],
  'params lista': ['/experiments', { ...EXPERIMENT, params: [1] }, 'params'],
  'nombre con control': ['/experiments', { ...EXPERIMENT, params: { 'a\nb': 1 } }, 'params'],
  'nombre interior con control': ['/experiments', { ...EXPERIMENT, params: { a: [{ 'b\u0007': 1 }] } }, 'params'],
  'nombre largo': ['/experiments', { ...EXPERIMENT, params: { ['p'.repeat(101)]: 1 } }, 'params'],
  'muchos params': ['/experiments', { ...EXPERIMENT, params: Object.fromEntries(Array.from({ length: 201 }, (_, i) => [`p${i}`, i])) }, 'params'],
  'params pesados': ['/experiments', { ...EXPERIMENT, params: { a: 'x'.repeat(70_000) } }, 'params'],
  'params hondos': ['/experiments', { ...EXPERIMENT, params: deep() }, 'params'],
  'param infinito': ['/experiments', `{"versionId":1001,"params":{"a":1e999},"config":${JSON.stringify(BASE)}}`, 'params'],
  'comparar una': ['/runs/compare', { runIds: [1] }, 'runIds'],
  'comparar seis': ['/runs/compare', { runIds: [1, 2, 3, 4, 5, 6] }, 'runIds'],
  'comparar texto': ['/runs/compare', { runIds: 'x' }, 'runIds'],
  'comparar id raro': ['/runs/compare', { runIds: [1, {}] }, 'runIds.1'],
  'decisión de otra fase': ['/strategies/1/decisions', { ...DECISION, decision: 'real' }, 'decision'],
  'motivo corto': ['/strategies/1/decisions', { ...DECISION, reason: '  ab  ' }, 'reason'],
  'motivo largo': ['/strategies/1/decisions', { ...DECISION, reason: 'x'.repeat(2_001) }, 'reason'],
  'motivo de controles': ['/strategies/1/decisions', { ...DECISION, reason: '\0\0\0\0' }, 'reason'],
  'sin versión': ['/strategies/1/decisions', { ...DECISION, versionId: undefined }, 'versionId'],
  'muchos experimentos': ['/strategies/1/decisions', { ...DECISION, experimentIds: Array.from({ length: 51 }, (_, i) => i + 1) }, 'experimentIds'],
  'campo de decisión desconocido': ['/strategies/1/decisions', { ...DECISION, createdAt: 1 }, ''],
  'simular el borrador': ['/simulate', { strategyId: 1, config: BASE }, ''],
  'simular sin versión': ['/simulate', { config: BASE }, 'versionId'],
  'fuente inventada': ['/simulate', { ...SIMULATION, config: { ...BASE, datasource: 'kraken' } }, 'config.datasource'],
  'activo raro': ['/simulate', { ...SIMULATION, config: { ...BASE, asset: 'BTC?x=1' } }, 'config.asset'],
  'muchas líneas': ['/simulate', { ...SIMULATION, overlays: Array.from({ length: 11 }, (_, i) => ({ id: `l${i}`, kind: 'builtin', slug: 'ema' })) }, 'overlays'],
  'línea sin slug': ['/simulate', { ...SIMULATION, overlays: [{ id: 'a', kind: 'builtin' }] }, 'overlays.0.slug'],
  'línea con param de control': ['/simulate', { ...SIMULATION, overlays: [{ id: 'a', kind: 'builtin', slug: 'ema', params: { '\0': 1 } }] }, 'overlays.0.params'],
};

test('lo que no es válido da 400, en español y señalando el campo, sin guardar nada', { skip }, async (t) => {
  const { api, pool } = await start(t);
  t.mock.method(candleSets, 'loadCandleSet', async () => assert.fail('no debía pedir velas'));
  const before = await countRows(pool);
  for (const [name, [path, body, field]] of Object.entries(INVALID)) {
    const { status, code, message, details } = await api(1, 'POST', path, body);
    assert.deepEqual([status, code], [400, 'VALIDATION_ERROR'], `${name}: ${message}`);
    assert.doesNotMatch(message, /expected|received|invalid |Too |Unrecognized|must|undefined|NaN/, name);
    assert.ok(message.length <= 1_000, name);
    assert.ok(details?.fields?.some((item) => item.field === field), `${name}: ${message} ${JSON.stringify(details)}`);
  }
  for (const query of ['status=raro', 'cursor=1;', 'cursor=0', `cursor=${HUGE_ID}`, 'strategyId=x', 'limit=5000', 'status=failed&status=pending', 'cursor[a]=1']) {
    const { status, code } = await api(1, 'GET', `/experiments?${query}`);
    assert.deepEqual([status, code], [400, 'VALIDATION_ERROR'], query);
  }
  assert.equal((await api(1, 'GET', '/strategies/1/decisions?cursor=x')).status, 400);
  assert.deepEqual(await countRows(pool), before);
});

test('un tamaño o un coste que no vale en los parámetros es 400 en los dos sitios, también el de la propia versión', { skip }, async (t) => {
  const { api, pool } = await start(t);
  t.mock.method(candleSets, 'loadCandleSet', async () => assert.fail('no debía pedir velas'));
  await pool.query(`INSERT INTO strategy_versions(id,strategy_id,number,script_source,params_json,content_hash,created_by_user_id,created_at)
    VALUES (1008,1,8,'x','{"feeBps":-5}','m',1,1)`);
  for (const [path, body] of [['/experiments', EXPERIMENT], ['/simulate', SIMULATION]]) {
    for (const [extra, field] of [[{ params: { sizeUsd: 'abc' } }, 'params.sizeUsd'], [{ params: { slippageBps: 1e6 } }, 'params.slippageBps'], [{ versionId: 1008 }, 'params.feeBps']]) {
      const { status, code, details } = await api(1, 'POST', path, { ...body, ...extra });
      assert.deepEqual([status, code, details?.fields.map((item) => item.field)], [400, 'VALIDATION_ERROR', [field]], `${path} ${field}`);
    }
  }
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM experiments')).rows[0].n, 0);
});

test('lo que depende de varios campos no gasta el cupo de altas', { skip }, async (t) => {
  const { api } = await start(t);
  for (let i = 0; i < 12; i += 1) {
    assert.equal((await api(1, 'POST', '/experiments', { ...EXPERIMENT, strategyId: 1 })).status, 400);
  }
  assert.equal((await api(1, 'POST', '/experiments', EXPERIMENT)).status, 201);
});

test('un id que no existe, de cualquier tamaño o forma en la ruta, es 404', { skip }, async (t) => {
  const { api } = await start(t);
  for (const id of ['999999', '2147483648', '9223372036854775807', HUGE_ID, 'abc', '-1', '1.5', '%00']) {
    for (const [method, path, body] of [
      ['GET', `/experiments/${id}`], ['POST', `/experiments/${id}/cancel`], ['GET', `/runs/${id}`],
      ['GET', `/strategies/${id}/decisions`], ['POST', `/strategies/${id}/decisions`, DECISION],
    ]) {
      const { status, code } = await api(1, method, path, body);
      assert.deepEqual([status, code], [404, 'NOT_FOUND'], `${method} ${path}`);
    }
  }
  const big = '9223372036854775807';
  for (const [path, body] of [
    ['/experiments', { ...EXPERIMENT, versionId: big }], ['/runs/compare', { runIds: [big, 1] }], ['/simulate', { ...SIMULATION, versionId: big }],
    ['/strategies/1/decisions', { ...DECISION, experimentIds: [big] }],
  ]) assert.equal((await api(1, 'POST', path, body)).status, 404, path);
});

// ── Decisiones ───────────────────────────────────────────────────────────────

test('las decisiones se añaden con sus pruebas y se leen por páginas', { skip }, async (t) => {
  const { api } = await start(t);
  const experiment = await enqueue(1);
  const { status, data } = await api(1, 'POST', '/strategies/1/decisions', {
    ...DECISION, reason: '  aguanta\nla caída 😀 ', experimentIds: [experiment.id, String(experiment.id)],
  });
  assert.equal(status, 201);
  assert.deepEqual(data, {
    id: data.id, strategyId: 1, versionId: 1001, decision: 'continuar', reason: 'aguanta\nla caída 😀',
    experimentIds: [experiment.id], createdAt: data.createdAt, createdBy: 1, createdByApp: null,
  });
  for (const reason of ['abc', 'x'.repeat(2_000)]) {
    assert.equal((await api(1, 'POST', '/strategies/1/decisions', { ...DECISION, decision: 'descartar', reason })).status, 201);
  }
  for (let i = 0; i < 20; i += 1) await decisionsService.recordDecision(1, { ...DECISION, reason: `motivo ${i}` });
  const first = await api(1, 'GET', '/strategies/1/decisions');
  const second = await api(1, 'GET', `/strategies/1/decisions?cursor=${first.data.nextCursor}`);
  assert.deepEqual([first.data.items.length, first.data.items[0].reason, second.data.items.length, second.data.nextCursor], [20, 'motivo 19', 3, null]);
  assert.deepEqual(second.data.items.at(-1), data);
});

test('solo se decide sobre una versión de esa estrategia y con sus propias pruebas', { skip }, async (t) => {
  const { api, pool } = await start(t);
  await pool.query("INSERT INTO strategies(id,user_id,name,script_source,created_at,updated_at) VALUES (3,1,'C','x',1,1)");
  await pool.query(`INSERT INTO strategy_versions(id,strategy_id,number,script_source,params_json,content_hash,created_by_user_id,created_at)
    VALUES (1003,3,1,'x','{}','h',1,1)`);
  const foreign = await enqueue(2);
  const other = await enqueue(1, { versionId: 1003 });
  const reject = async (path, overrides) => {
    const { status, code, message } = await api(1, 'POST', path, { ...DECISION, ...overrides });
    assert.deepEqual([status, code], [404, 'NOT_FOUND'], JSON.stringify(overrides));
    return message;
  };
  const missing = await reject('/strategies/1/decisions', { experimentIds: [999_999] });
  assert.equal(await reject('/strategies/1/decisions', { experimentIds: [foreign.id] }), missing);
  assert.equal(await reject('/strategies/1/decisions', { experimentIds: [other.id] }), missing);
  await reject('/strategies/1/decisions', { versionId: 1002 });
  await reject('/strategies/1/decisions', { versionId: 1003 });
  await reject('/strategies/2/decisions', {});
  assert.equal((await countRows(pool)).strategy_decisions, 0);
});

test('una estrategia archivada conserva sus decisiones y admite explicar por qué se dejó', { skip }, async (t) => {
  const { api, pool } = await start(t);
  await api(1, 'POST', '/strategies/1/decisions', DECISION);
  await pool.query('UPDATE strategies SET archived_at = 5 WHERE id = 1');
  assert.equal((await api(1, 'POST', '/strategies/1/decisions', { ...DECISION, decision: 'descartar' })).status, 201);
  assert.equal((await api(1, 'GET', '/strategies/1/decisions')).data.items.length, 2);
  assert.equal((await api(1, 'POST', '/experiments', EXPERIMENT)).status, 400, 'pero no pruebas nuevas');
});

// ── Simulación en la gráfica ─────────────────────────────────────────────────

const SET = { id: null, fingerprint: 'f', candles: [], warmupBars: 300, missingCandles: 4, actualFrom: at(1_010), actualTo: at(1_190), partial: true };
const SIMULATED = { metrics: { netPnl: 3, undefinedMetrics: {} }, operations: [{ id: 'o' }], equitySeries: [{ time: 1, value: 2 }], overlays: [], engineVersion: 'e-1', actualFrom: 1, actualTo: 2 };

/** Velas y ejecutor de mentira. `sim.run` decide cada simulación. */
function fakeSimulation(t) {
  const sim = { loads: [], calls: [], aborted: 0, load: async () => SET, run: async () => SIMULATED };
  sim.hang = ({ signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => { sim.aborted += 1; reject(new JobAbortedError()); });
  });
  t.mock.method(candleSets, 'loadCandleSet', (request) => { sim.loads.push(request); return sim.load(request); });
  t.mock.method(simulation, 'simulate', (request) => { sim.calls.push(request); return sim.run(request); });
  return sim;
}

test('simular usa el carril de pantalla con cualquier fuente y no guarda nada', { skip }, async (t) => {
  const { api, pool } = await start(t);
  const sim = fakeSimulation(t);
  const before = await countRows(pool);
  const overlays = [{ id: 'rapida', kind: 'builtin', slug: 'ema', params: { period: 9 }, pane: 'price' }];
  for (const [datasource, asset] of [['hyperliquid', 'xyz:TSLA'], ['binance', 'BTCUSDT'], ['yahoo', '^GSPC'], ['yahoo', 'EURUSD=X']]) {
    const { status, data } = await api(1, 'POST', '/simulate', { ...SIMULATION, config: { ...BASE, asset, datasource, stopLossPct: 2 }, params: { fast: 3 }, overlays });
    assert.equal(status, 200, asset);
    assert.deepEqual(data, {
      strategyId: 1, versionId: 1001, params: { fast: 3 },
      config: {
        asset, timeframe: '1h', datasource, from: BASE.from, to: BASE.to,
        sizingMode: 'usd', sizeUsd: 100, pctEquity: 10, leverage: 10, marginMode: 'cross', stopLossPct: 2, takeProfitPct: null, feeBps: 0, slippageBps: 0,
      },
      from: BASE.from, to: BASE.to, actualFrom: SET.actualFrom, actualTo: SET.actualTo, partial: true,
      coverage: { warmupBars: 300, missingCandles: 4 }, fingerprint: 'f', engineVersion: 'e-1',
      metrics: SIMULATED.metrics, operations: SIMULATED.operations, equitySeries: SIMULATED.equitySeries, overlays: [],
    });
    assert.deepEqual(sim.loads.at(-1), { asset, timeframe: '1h', datasource, from: BASE.from, to: BASE.to, lane: 'interactive', userId: 1, save: false, warmupBars: 300 });
  }
  const [{ lane, withBenchmarks, overlayRequests, version }] = sim.calls;
  assert.deepEqual([lane, withBenchmarks, overlayRequests, version.params], ['interactive', false, overlays, { period: 14, fast: 3 }]);
  assert.deepEqual(await countRows(pool), before);
});

test('la memoria de la simulación sigue reservada hasta que el resultado se ha enviado', { skip }, async (t) => {
  const { api } = await start(t);
  const sim = fakeSimulation(t);
  const released = [];
  let sizeWhenSent = 0;
  const lease = {
    resize(bytes) { sizeWhenSent = bytes; assert.equal(released.length, 0); },
    forbidDiscard() {}, allowDiscard() {}, release() { released.push(true); },
  };
  sim.run = async ({ onLease }) => { onLease(lease); return SIMULATED; };
  assert.equal((await api(1, 'POST', '/simulate', SIMULATION)).status, 200);
  assert.ok(sizeWhenSent > 100);
  await until(() => released.length === 1);
});

test('una a la vez por usuario: la segunda da 409, y la de otro usuario entra', { skip }, async (t) => {
  const { api } = await start(t);
  const sim = fakeSimulation(t);
  let finish;
  sim.run = () => new Promise((resolve) => { finish = () => resolve(SIMULATED); });
  const first = api(1, 'POST', '/simulate', SIMULATION);
  await until(() => finish);
  const second = await api(1, 'POST', '/simulate', SIMULATION);
  assert.deepEqual([second.status, second.code], [409, 'SIMULATION_RUNNING']);
  sim.run = async () => SIMULATED;
  assert.equal((await api(2, 'POST', '/simulate', { ...SIMULATION, versionId: 1002 })).status, 200);
  finish();
  assert.equal((await first).status, 200);
  assert.equal((await api(1, 'POST', '/simulate', SIMULATION)).status, 200);
});

test('un fallo, en las velas o en la estrategia, llega con su código y deja libre el hueco', { skip }, async (t) => {
  const { api } = await start(t);
  const sim = fakeSimulation(t);
  sim.load = async () => { throw new BacktestBusyError(); };
  assert.equal((await api(1, 'POST', '/simulate', SIMULATION)).code, 'BACKTEST_BUSY');
  sim.load = async () => SET;
  sim.run = async () => { throw new ValidationError('x no está definido'); };
  const failed = await api(1, 'POST', '/simulate', SIMULATION);
  assert.deepEqual([failed.status, failed.code, failed.message], [400, 'VALIDATION_ERROR', 'x no está definido']);
  assert.equal((await api(1, 'POST', '/simulate', { ...SIMULATION, versionId: 1002 })).status, 404);
  sim.run = async () => SIMULATED;
  assert.equal((await api(1, 'POST', '/simulate', SIMULATION)).status, 200);
});

test('si el cliente se va, se para el trabajo y queda libre el hueco', { skip }, async (t) => {
  const { api } = await start(t);
  const sim = fakeSimulation(t);
  sim.run = sim.hang;
  const controller = new AbortController();
  const request = api(1, 'POST', '/simulate', SIMULATION, { signal: controller.signal });
  await until(() => sim.calls.length === 1);
  controller.abort();
  await assert.rejects(request, { name: 'AbortError' });
  await until(() => sim.aborted === 1, 'no se abortó');
  sim.run = async () => SIMULATED;
  assert.equal((await api(1, 'POST', '/simulate', SIMULATION)).status, 200);
});

test('si se va mientras llegan las velas, no se simula, y el hueco sigue ocupado hasta que acaban', { skip }, async (t) => {
  const { api } = await start(t);
  const sim = fakeSimulation(t);
  let loaded;
  sim.load = () => new Promise((resolve) => { loaded = () => resolve(SET); });
  const controller = new AbortController();
  const request = api(1, 'POST', '/simulate', SIMULATION, { signal: controller.signal });
  await until(() => loaded);
  controller.abort();
  await assert.rejects(request, { name: 'AbortError' });
  assert.equal((await api(1, 'POST', '/simulate', SIMULATION)).code, 'SIMULATION_RUNNING', 'la carga sigue gastando el cupo de la API');
  loaded();
  sim.load = async () => SET;
  await until(async () => (await api(1, 'POST', '/simulate', SIMULATION)).status === 200);
  assert.equal(sim.calls.length, 1, 'la abandonada no llegó al ejecutor');
});

test('una versión de una estrategia archivada se puede simular: se lee, no se guarda', { skip }, async (t) => {
  const { api, pool } = await start(t);
  fakeSimulation(t);
  await pool.query('UPDATE strategies SET archived_at = 5 WHERE id = 1');
  assert.equal((await api(1, 'POST', '/simulate', SIMULATION)).status, 200);
});

const bars = ({ startTime, endTime }) => {
  const rows = [];
  for (let time = Math.ceil(startTime / HOUR) * HOUR; time <= endTime; time += HOUR) {
    const price = 100 + (10 * Math.sin(time / HOUR / 5));
    rows.push({ time, closeTime: time + HOUR - 1, open: price, high: price + 1, low: price - 1, close: price, volume: 1, trades: 1 });
  }
  return rows;
};
const TRADES = `module.exports.evaluate = async (ctx) => {
  const i = ctx.market.candles().length;
  return i % 20 === 0 ? signal.long({}) : i % 20 === 10 ? signal.close({}) : signal.hold();
};`;

/** Con el ejecutor y la carga de velas de verdad; solo la fuente es de mentira. */
async function realSimulation(t, source) {
  const { api, pool } = await start(t);
  t.mock.method(marketData.PROVIDERS.binance, 'fetchCandleHistory', async (request) => bars(request));
  await pool.query(`INSERT INTO strategy_versions(id,strategy_id,number,script_source,params_json,content_hash,created_by_user_id,created_at)
    VALUES (1009,1,9,$1,'{}','r',1,1)`, [source]);
  return { api, pool, body: { ...SIMULATION, versionId: 1009 } };
}

test('con el ejecutor de verdad devuelve operaciones dentro del periodo', { skip }, async (t) => {
  const { api, body } = await realSimulation(t, TRADES);
  const { status, data, message } = await api(1, 'POST', '/simulate', {
    ...body, overlays: [{ id: 'media', kind: 'builtin', slug: 'ema', params: { period: 9 } }],
  });
  assert.equal(status, 200, message);
  assert.ok(data.operations.length > 3);
  assert.ok(data.operations.every(({ entry }) => entry.time >= data.actualFrom && entry.time <= data.actualTo));
  assert.deepEqual([data.partial, data.actualFrom, data.overlays[0].id], [false, BASE.from, 'media']);
  assert.ok(data.overlays[0].series[0].points.length > 0);
});

test('con el ejecutor de verdad, irse libera el hueco antes de que venza el plazo', { skip }, async (t) => {
  const { api, pool, body } = await realSimulation(t, 'module.exports.evaluate = async () => { for (;;) {} };');
  const simulate = simulation.simulate;
  let running = false;
  t.mock.method(simulation, 'simulate', (request) => { running = true; return simulate(request); });
  const controller = new AbortController();
  const request = api(1, 'POST', '/simulate', body, { signal: controller.signal });
  await until(() => running);
  await new Promise((resolve) => { setTimeout(resolve, 500); });
  controller.abort();
  await assert.rejects(request, { name: 'AbortError' });
  const left = Date.now();
  await pool.query("INSERT INTO strategy_versions(id,strategy_id,number,script_source,params_json,content_hash,created_by_user_id,created_at) VALUES (1010,1,10,$1,'{}','r2',1,1)", [TRADES]);
  await until(async () => (await api(1, 'POST', '/simulate', { ...body, versionId: 1010 })).status === 200);
  assert.ok(Date.now() - left < 7_000, `tardó ${Date.now() - left} ms`);
});

test('con la carga de velas de verdad tampoco se guarda ninguna', { skip }, async (t) => {
  const { api, pool, body } = await realSimulation(t, TRADES);
  const before = await countRows(pool);
  assert.equal((await api(1, 'POST', '/simulate', body)).status, 200);
  assert.deepEqual(await countRows(pool), before);
});

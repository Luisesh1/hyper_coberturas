/**
 * Lo que protege a las coberturas, que corren en este proceso, de la API del
 * laboratorio: cuánto se lee a la vez, cuánto pesa una petición y qué valores
 * llegan al motor. Lo que usa Postgres, contra TEST_DATABASE_URL (desechable).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const path = require('node:path');
const http = require('node:http');

const { createResultReads } = require('../src/services/lab/result-reads');
const { resolveRunConfig } = require('../src/services/lab/run-config');
const { CANDLE_LIMITS } = require('../src/services/lab/candle-sets.service');
const { createExperimentSchema, decisionSchema, listExperimentsSchema, pageSchema, parse, simulateSchema } = require('../src/schemas/lab.schema');

const DATABASE_URL = process.env.TEST_DATABASE_URL;
const skip = !DATABASE_URL && 'TEST_DATABASE_URL no definido';
const CONFIG = { asset: 'BTC', timeframe: '1h', datasource: 'hyperliquid', from: Date.UTC(2025, 0, 1), to: Date.UTC(2025, 0, 5) };
const tick = () => new Promise((resolve) => { setImmediate(resolve); });

/** Una lectura que no acaba hasta que se le dice. */
function pending() {
  const state = { started: false };
  state.done = new Promise((resolve) => { state.finish = resolve; });
  state.task = async (process) => {
    await process(async () => { state.started = true; await state.done; });
    return 'ok';
  };
  return state;
}

test('lecturas: una por usuario y dos en total; las demás esperan su turno', async () => {
  const reads = createResultReads();
  const jobs = [1, 1, 2, 3].map((userId) => { const job = pending(); job.result = reads.run({ userId }, job.task); return job; });
  await tick();
  assert.deepEqual(jobs.map(({ started }) => started), [true, false, true, false]);
  jobs[0].finish();
  assert.equal(await jobs[0].result, 'ok');
  await tick();
  assert.equal(jobs.filter(({ started }) => started).length, 3, 'al acabar una entra otra, no dos');
  for (const job of jobs) job.finish();
  await Promise.all(jobs.map(({ result }) => result));
});

test('lecturas: con la cola llena, 429; un fallo deja libre el sitio', async () => {
  const reads = createResultReads({ maxWaitingPerUser: 2, maxWaiting: 3 });
  const first = pending();
  const jobs = [reads.run({ userId: 1 }, first.task)];
  for (let i = 0; i < 2; i += 1) jobs.push(reads.run({ userId: 1 }, async () => { throw new Error('falla'); }).catch(({ message }) => message));
  await assert.rejects(reads.run({ userId: 1 }, first.task), { status: 429, code: 'BACKTEST_BUSY' });
  const other = pending();
  jobs.push(reads.run({ userId: 2 }, other.task));
  await tick();
  assert.equal(other.started, true, 'la cola de uno no estorba a otro');
  jobs.push(reads.run({ userId: 3 }, async () => 'ok'));
  await assert.rejects(reads.run({ userId: 4 }, async () => 'ok'), { status: 429 });
  first.finish();
  other.finish();
  assert.deepEqual(await Promise.all(jobs), ['ok', 'falla', 'falla', 'ok', 'ok']);
  assert.equal(await reads.run({ userId: 1 }, async () => 'ok'), 'ok');
});

test('lecturas: quien se va mientras espera deja su sitio al momento, y no se lee nada', async () => {
  const reads = createResultReads({ maxWaitingPerUser: 1 });
  const first = pending();
  const running = reads.run({ userId: 1 }, first.task);
  const controller = new AbortController();
  let reached = false;
  const left = reads.run({ userId: 1, signal: controller.signal }, async () => { reached = true; });
  await assert.rejects(reads.run({ userId: 1 }, first.task), { status: 429 });
  controller.abort();
  await assert.rejects(left, { code: 'JOB_ABORTED' });
  const next = reads.run({ userId: 1 }, async () => 'ok');
  first.finish();
  await running;
  assert.equal(await next, 'ok');
  assert.equal(reached, false);
});

// ── Validación ───────────────────────────────────────────────────────────────

const fieldsOf = (fn) => {
  try { fn(); } catch (error) {
    assert.equal(error.code, 'VALIDATION_ERROR', error.stack);
    return error.details.fields.map(({ field }) => field);
  }
  return assert.fail('debía fallar');
};

/** Cuántos objetos y listas de dentro se leen. Contar es lo mismo en una máquina cargada; medir ms, no. */
function countReads(items) {
  const state = { reads: 0 };
  state.list = new Proxy(items, {
    get(target, key, receiver) {
      if (typeof key === 'string' && /^\d+$/.test(key)) state.reads += 1;
      return Reflect.get(target, key, receiver);
    },
    getOwnPropertyDescriptor(target, key) {
      if (/^\d+$/.test(String(key))) state.reads += 1;
      return Reflect.getOwnPropertyDescriptor(target, key);
    },
  });
  return state;
}

test('un cuerpo hinchado se rechaza sin recorrerlo entero', () => {
  const COUNT = 60_000; // lo que cabe en los 256 KB que admite la API
  const cases = [
    [createExperimentSchema, (list) => ({ versionId: 1, config: CONFIG, params: { a: list } }), 'params', () => 1],
    [createExperimentSchema, (list) => ({ versionId: 1, config: CONFIG, params: { a: list } }), 'params', () => []],
    [simulateSchema, (list) => ({ versionId: 1, config: CONFIG, overlays: [{ id: 'l', kind: 'builtin', slug: 'ema', params: { a: list } }] }), 'overlays.0.params', () => 1],
    [simulateSchema, (list) => ({ versionId: 1, config: CONFIG, overlays: list }), 'overlays', () => 1],
    [decisionSchema, (list) => ({ versionId: 1, decision: 'continuar', reason: 'porque sí', experimentIds: list }), 'experimentIds', () => 1],
  ];
  // Un objeto con tantas claves ocupa más: 20.000 rondan los 200 KB.
  const object = countReads(Object.fromEntries(Array.from({ length: 20_000 }, (_, i) => [i, 1])));
  assert.deepEqual(fieldsOf(() => parse(createExperimentSchema, { versionId: 1, config: CONFIG, params: { a: object.list } })), ['params']);
  assert.equal(object.reads, 20_000, 'solo se cuentan sus claves, una vez');
  for (const [schema, build, field, item] of cases) {
    const watched = countReads(Array.from({ length: COUNT }, item));
    assert.ok(fieldsOf(() => parse(schema, build(watched.list))).includes(field), field);
    assert.equal(watched.reads, 0, `${field}: se leyeron ${watched.reads} de ${COUNT}`);
  }
});

test('lo que depende de dos campos se comprueba antes de contar, señalando uno', () => {
  const now = Date.now();
  const cases = [
    [createExperimentSchema, { config: CONFIG }, 'versionId'],
    [createExperimentSchema, { versionId: 1, strategyId: 1, config: CONFIG }, 'versionId'],
    [createExperimentSchema, { versionId: 1, config: { ...CONFIG, to: CONFIG.from } }, 'config.to'],
    [createExperimentSchema, { versionId: 1, config: { ...CONFIG, from: now + 1e6, to: now + 1e9 } }, 'config.from'],
    [createExperimentSchema, { versionId: 1, config: { ...CONFIG, timeframe: '1m', from: CONFIG.from, to: CONFIG.from + (20_001 * 60_000) } }, 'config.from'],
    [simulateSchema, { versionId: 1, config: { ...CONFIG, to: CONFIG.from - 1 } }, 'config.to'],
    [simulateSchema, { versionId: 1, config: { ...CONFIG, timeframe: '1m', to: CONFIG.from + (4_001 * 60_000) } }, 'config.from'],
  ];
  for (const [schema, body, field] of cases) assert.deepEqual(fieldsOf(() => parse(schema, body)), [field]);
  parse(createExperimentSchema, { versionId: 1, config: { ...CONFIG, timeframe: '1m', to: CONFIG.from + (20_000 * 60_000) } });
});

test('en pantalla el máximo es el de la carga de velas, y sugiere lanzar un experimento', () => {
  const ask = (candles) => parse(simulateSchema, { versionId: 1, config: { ...CONFIG, timeframe: '1m', to: CONFIG.from + (candles * 60_000) } });
  ask(CANDLE_LIMITS.interactive);
  assert.throws(() => ask(CANDLE_LIMITS.interactive + 1), /4000 velas como máximo.*4001\. Acorta el periodo o ejecútalo como experimento/);
});

test('un motivo necesita 3 caracteres que se vean', () => {
  const decide = (reason) => parse(decisionSchema, { versionId: 1, decision: 'descartar', reason });
  for (const reason of ['​​​', 'ㅤㅤㅤ', '⠀⠀⠀', 'a b', '. ​.', '­­­']) {
    assert.deepEqual(fieldsOf(() => decide(reason)), ['reason'], JSON.stringify(reason));
  }
  for (const reason of ['no.', '虧錢了', '👎👎👎']) assert.equal(decide(reason).reason, reason);
});

test('activos: sin rutas, y Binance siempre en mayúsculas', () => {
  const simulate = (asset, datasource) => parse(simulateSchema, { versionId: 1, config: { ...CONFIG, asset, datasource } }).config.asset;
  for (const asset of ['../..', 'A..B', '/etc', 'BTC/', './x']) {
    assert.deepEqual(fieldsOf(() => simulate(asset, 'yahoo')), ['config.asset'], asset);
    assert.deepEqual(fieldsOf(() => parse(createExperimentSchema, { versionId: 1, config: { ...CONFIG, asset } })), ['config.asset'], asset);
  }
  assert.equal(simulate('btcusdt', 'binance'), 'BTCUSDT');
  for (const asset of ['kPEPE', 'PURR/USDC', '@107', 'xyz:TSLA']) assert.equal(simulate(asset, 'hyperliquid'), asset);
  for (const asset of ['^GSPC', 'EURUSD=X', 'BRK-B', 'QNC.V']) assert.equal(simulate(asset, 'yahoo'), asset);
});

test('un id o un cursor mayor que cualquiera que exista vale, aunque no encuentre nada', () => {
  assert.deepEqual(parse(listExperimentsSchema, { strategyId: '3000000000', cursor: '9223372036854775807' }), { strategyId: 2_147_483_647, cursor: 2_147_483_647 });
  assert.deepEqual(parse(pageSchema, { cursor: '7' }), { cursor: 7 });
});

test('los parámetros que dicen tamaño o costes pasan los mismos límites que la configuración', () => {
  const bad = (config, versionParams, ownParams) => fieldsOf(() => resolveRunConfig({ ...CONFIG, ...config }, { params: versionParams }, ownParams));
  assert.deepEqual(bad({}, {}, { sizeUsd: 'abc' }), ['params.sizeUsd']);
  assert.deepEqual(bad({}, {}, { sizeUsd: 1e300 }), ['params.sizeUsd']);
  assert.deepEqual(bad({}, {}, { sizeUsd: -5 }), ['params.sizeUsd']);
  assert.deepEqual(bad({}, {}, { sizeUsd: [5] }), ['params.sizeUsd']);
  assert.deepEqual(bad({}, {}, { size: {} }), ['params.size']);
  assert.deepEqual(bad({}, {}, { feeBps: 1e9, slippageBps: 'x' }), ['params.feeBps', 'params.slippageBps']);
  assert.deepEqual(bad({ sizeUsd: 5 }, { useFullEquity: true, sizeUsd: 'abc' }, {}), ['params.sizeUsd'], 'con todo el capital manda el parámetro');
  assert.deepEqual(bad({}, { feeBps: -1 }, {}), ['params.feeBps'], 'también los de la propia versión');
  assert.throws(() => resolveRunConfig(CONFIG, { params: { feeBps: -1 } }), /params\.feeBps: debe ser un número entre 0 y 1000\. Es el valor que trae la versión/);

  const good = resolveRunConfig({ ...CONFIG, feeBps: 2, sizeUsd: 50 }, { params: { feeBps: 'sin uso', sizeUsd: 'sin uso', slippageBps: '3' } });
  assert.deepEqual([good.feeBps, good.sizeUsd, good.slippageBps, good.stopLossPct], [2, 50, 3, null]);
  assert.equal(resolveRunConfig(CONFIG, { params: { sizeUsd: 0, size: null } }).sizeUsd, 100, 'vacío es sin definir');
  const v2 = resolveRunConfig(CONFIG, { contract: 'v2', params: { sizeUsd: 'x', feeBps: 9, useFullEquity: true } });
  assert.deepEqual([v2.sizeUsd, v2.feeBps, v2.sizingMode], [100, 0, 'usd'], 'en v2 un parámetro no es ni tamaño ni coste');
  assert.equal(resolveRunConfig(CONFIG, { params: { useFullEquity: true } }).sizingMode, 'pct_equity');
});

// ── Errores de la propia petición, con la app entera ─────────────────────────

async function withApp(run) {
  const server = http.createServer(require('../src/app'));
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const send = async (url, options) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${url}`, { method: 'POST', headers: { 'content-type': 'application/json' }, ...options });
    const { code, error, errorInfo, data } = await response.json();
    return { status: response.status, code, error, errorInfo, data };
  };
  try { return await run(send); } finally { server.closeAllConnections(); await new Promise((resolve) => { server.close(resolve); }); }
}

test('JSON mal escrito, cuerpo grande y URL mal escrita: código estable y en español, en toda la API', async (t) => {
  t.mock.method(require('../src/services/auth.service'), 'validateSessionToken', async () => ({ userId: 1, role: 'user', active: true }));
  const session = { headers: { 'content-type': 'application/json', authorization: 'Bearer 1' } };
  await withApp(async (send) => {
    const big = JSON.stringify({ a: 'x'.repeat(300 * 1024) });
    const huge = JSON.stringify({ a: 'x'.repeat(1_100 * 1024) });
    const chunked = { body: new Blob([big]).stream(), duplex: 'half' };
    for (const [url, options, status, code] of [
      ['/api/lab/simulate', { body: '{"a":' }, 400, 'INVALID_JSON'],
      ['/api/strategies', { body: '{"a":' }, 400, 'INVALID_JSON'],
      ['/api/lab/simulate', { body: big }, 413, 'PAYLOAD_TOO_LARGE'],
      ['/api/lab/simulate', chunked, 413, 'PAYLOAD_TOO_LARGE'],
      ['/api/strategies', { body: huge }, 413, 'PAYLOAD_TOO_LARGE'],
      ['/api/lab/experiments/%ZZ/cancel', session, 400, 'INVALID_URL'],
    ]) {
      const response = await send(url, options);
      assert.deepEqual([response.status, response.code, response.errorInfo.code], [status, code, code], url);
      assert.doesNotMatch(response.error, /Unexpected|entity|Failed|JSON at/, url);
    }
    // El límite corto es solo del laboratorio: fuera, 300 KB siguen llegando a la autenticación.
    assert.equal((await send('/api/strategies', { body: big })).status, 401);
  });
});

// ── Ráfaga ───────────────────────────────────────────────────────────────────

test('una ráfaga de lecturas de 14 MB no agota la memoria ni para el proceso', { skip, timeout: 180_000 }, async () => {
  // Aparte, con 384 MB: sin límite de lecturas muere por memoria.
  const { error, stdout, stderr } = await new Promise((resolve) => {
    execFile(process.execPath, ['--max-old-space-size=384', path.join(__dirname, 'helpers/lab-burst.js'), 'run'], { maxBuffer: 64 * 1024 * 1024 },
      (failure, out, err) => resolve({ error: failure, stdout: out, stderr: err }));
  });
  assert.equal(error, null, stderr.slice(-1_500));
  const result = JSON.parse(stdout.trim().split('\n').at(-1));
  console.log(`ráfaga: ${JSON.stringify(result)}`); // eslint-disable-line no-console
  assert.deepEqual(Object.keys(result.statuses).sort(), ['200', '429']);
  assert.ok(result.mostReads <= 2, `${result.mostReads} lecturas a la vez`);
  assert.equal(result.statuses[200] + result.statuses[429], result.requests);
  assert.ok(result.peakMb < 600, `${result.peakMb} MB`);
  // En CPU del hilo, no en reloj: esperar turno en una máquina cargada no es bloquear.
  assert.ok(result.stallMs < 1_000, `${result.stallMs} ms sin atender nada más (${result.measuredBy})`);
});

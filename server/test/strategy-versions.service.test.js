const test = require('node:test');
const assert = require('node:assert/strict');
const { monitorEventLoopDelay, performance } = require('node:perf_hooks');
const http = require('http');
const jwt = require('jsonwebtoken');

const db = require('../src/db');
const config = require('../src/config');
const authService = require('../src/services/auth.service');
const marketDataService = require('../src/services/market-data.service');
const balanceCacheService = require('../src/services/balance-cache.service');
const strategyEngine = require('../src/services/strategy-engine.service');
const strategiesService = require('../src/services/strategies.service');
const botsService = require('../src/services/bots.service');
const botsRepository = require('../src/repositories/bots.repository');
const { RunnerUnavailableError } = require('../src/errors/app-error');
const { encryptJson } = require('../src/services/settings.crypto');
const { createSchema } = require('./helpers/pg-schema');
const strategiesRepository = require('../src/repositories/strategies.repository');
const versions = require('../src/services/lab/strategy-versions.service');

const { collectIndicators, hashContent } = versions;
const evaluate = (body) => `module.exports.evaluate = async function evaluate(ctx) { ${body} };`;
const CANDLES = Array.from({ length: 5 }, (_, i) => ({
  time: i, closeTime: i + 1, open: 1, high: 1, low: 1, close: 1, volume: 1, trades: 1,
}));

// ── Puro ─────────────────────────────────────────────────────────────────────

const LIBRARY = [{ slug: 'zeta', scriptSource: 'z' }, { slug: 'alfa', scriptSource: 'a' }, { slug: 'b_1', scriptSource: 'b' }];
const slugsOf = async (source) => (await collectIndicators(source, LIBRARY)).map((i) => i.slug);
const ALL = ['alfa', 'b_1', 'zeta'];

test('collectIndicators fija solo los slugs literales, en orden estable', async () => {
  const cases = [
    ["return ctx.indicators.ema([], {});", []],
    ["ctx.indicators.custom('zeta', []);", ['zeta']],
    ['ctx.indicators.custom("zeta", []); ctx.indicators.custom(`alfa`);', ['alfa', 'zeta']],
    ["ctx . indicators\n .custom /* x */ (\n  'b_1' , [])", ['b_1']],
    ["ctx?.indicators?.custom?.('zeta')", ['zeta']],
    ["const ind = ctx.indicators; ind.custom('zeta');", ['zeta']],
    ["const { indicators } = ctx; indicators.custom('zeta');", ['zeta']],
    ["const { indicators: i, market } = ctx; i.custom('zeta');", ['zeta']],
    ["const { ema, last } = ctx.indicators; last(ema([]));", []],
    ["const c = ctx; c.indicators.custom('alfa');", ['alfa']],
    ["const f = (c) => c.indicators.custom('alfa'); f(ctx);", ['alfa']],
    ["// ctx.indicators.custom('zeta') y custom\n const s = \"usa .custom('b_1')\";", []],
    ["const closes = [1]; return closes[0] + closes[closes.length - 1];", []],
    ["ctx.indicators.custom('no-existe')", []],
  ];
  for (const [body, expected] of cases) assert.deepEqual(await slugsOf(evaluate(body)), expected, body);
  assert.deepEqual(await slugsOf("module.exports = { async evaluate({ indicators }) { indicators.custom('zeta'); } };"), ['zeta']);
  assert.deepEqual(await slugsOf("const evaluate = async (x) => x.indicators.custom('zeta'); module.exports = { evaluate };"), ['zeta']);
  assert.deepEqual(await collectIndicators(evaluate("ctx.indicators.custom('zeta')"), LIBRARY), [{ slug: 'zeta', scriptSource: 'z' }]);
});

test('collectIndicators fija todos si no puede asegurar cuáles se usan', async () => {
  const bodies = [
    'const s = ctx.params.slug; ctx.indicators.custom(s, []);',
    "ctx.indicators.custom('ze' + 'ta');",
    'ctx.indicators.custom(`z${1}`);',
    "ctx.indicators.custom(...['zeta']);",
    'ctx.indicators.custom();',
    "const run = ctx.indicators.custom; run('zeta');",
    "const { custom } = ctx.indicators; custom('zeta');",
    "const { custom: run } = ctx.indicators; run('zeta');",
    "const { indicators: { custom } } = ctx; custom('zeta');",
    "const { ema, ...rest } = ctx.indicators; rest.x;",
    "const { market, ...rest } = ctx; rest.x;",
    "ctx.indicators.custom.call(null, 'zeta');",
    "ctx.indicators['custom']('zeta');",
    "ctx['indicators'].custom('zeta'); ctx[ctx.params.k];",
    "ctx.indicators[ctx.params.kind]([]);",
    "const ind = ctx.indicators; ind[ctx.params.kind]([]);",
    "Object.values(ctx.indicators).pop()('zeta');",
    "Object.values(ctx)[0];",
    "const all = { ...ctx };",
    "let c; c = ctx; c[ctx.params.k];",
    "const f = (c) => c[ctx.params.k]; f(ctx);",
    "const g = (f, c) => f(c); g((c) => c[ctx.params.k], ctx);",
    "const k = 'custom'; return k;",
    "ctx.indicators.\\u0063ustom(ctx.params.k);",
    "arguments[0].x;",
  ];
  for (const body of bodies) assert.deepEqual(await slugsOf(evaluate(body)), ALL, body);
  assert.deepEqual(await slugsOf('esto no es javascript ((('), ALL, 'sin poder analizarla');
  assert.deepEqual(await slugsOf('module.exports.evaluate = make();'), ALL, 'evaluate calculado');
});

test('collectIndicators fija todos si el evaluate exportado no está a la vista', async () => {
  const decoy = "const helper = { evaluate(ctx) { return ctx.market.lastPrice(); } };";
  const sources = [
    `${decoy} class S { evaluate(ctx) { const g = 'indic' + 'ators'; return ctx[g]['cus' + 'tom']('zeta'); } } module.exports = new S();`,
    `${decoy} class S { run(ctx) { return ctx[ctx.params.g][ctx.params.f]('zeta'); } } const s = new S(); module.exports['evaluate'] = (ctx) => s.run(ctx);`,
    `${decoy} module.exports = { 'evaluate': (ctx) => ctx[ctx.params.g][ctx.params.f]('zeta') };`,
    `${decoy} Object.assign(module.exports, make());`,
    `${decoy} module.exports = make();`,
    `${decoy} module.exports = { ...make() };`,
    `${decoy} const m = module; m.exports = make();`,
    `${decoy} module['exports'] = make();`,
    `${decoy} const e = exports; e[k] = make();`,
    `${decoy} class S { evaluate = (ctx) => ctx[k]; } module.exports = new S();`,
  ];
  for (const source of sources) assert.deepEqual(await slugsOf(source), ALL, source);
  const clear = "{ async evaluate(ctx) { ctx.indicators.custom('zeta'); } }";
  for (const source of [`module.exports = ${clear};`, `exports = module.exports = ${clear};`, `${decoy} module.exports = ${clear};`,
    "exports.evaluate = (ctx) => ctx.indicators.custom('zeta');"]) {
    assert.deepEqual(await slugsOf(source), ['zeta'], source);
  }
});

/** El mayor rato que `run` tiene ocupado el hilo principal, en ms. */
async function blockedBy(run) {
  const delay = monitorEventLoopDelay({ resolution: 10 });
  delay.enable();
  try {
    await new Promise((resolve) => setTimeout(resolve, 30));
    const result = await run();
    await new Promise((resolve) => setTimeout(resolve, 30));
    return { result, ms: delay.max / 1e6 };
  } finally {
    delay.disable();
  }
}

const HOLD = evaluate('return signal.hold();');
const declarations = (length) => {
  const names = [];
  for (let size = 0; size < length; size += names.at(-1).length + 1) names.push(`v_${names.length.toString(36)}`);
  return names.join(',');
};
// Del tamaño máximo. acorn es cuadrático en las declaraciones: según la máquina,
// analizarlas cuesta de 0,5 s a varios, así que pueden caber en el plazo real.
const SLOW = {
  'lista let': `${HOLD}\nlet ${declarations(149_000)};`,
  'bloques anidados': `${HOLD}\n${'{'.repeat(1_000)}var ${declarations(145_000)};${'}'.repeat(1_000)}`,
};

const tooHard = (error) => error.status === 400 && /No se pudo analizar el código.*simplifícalo/.test(error.message);
/** Cortado por el plazo, no por quedarse sin pila o sin memoria. */
const pastDeadline = (error) => tooHard(error) && /excedió el timeout/.test(error.details.cause);

const REAL_DEADLINE_MS = 1_500;
/** Analiza cada código con el plazo que dé `deadlineFor`, o con el real si no da ninguno. */
function setDeadline(t, deadlineFor) {
  const original = strategyEngine.analyzeIndicatorUsage;
  strategyEngine.analyzeIndicatorUsage = (source) => original(source, { timeoutMs: deadlineFor(source) });
  t.after(() => { strategyEngine.analyzeIndicatorUsage = original; });
}
// Muy por debajo de lo que cuestan en cualquier máquina.
const shortIfSlow = (source) => (Object.values(SLOW).includes(source) ? 50 : undefined);

test('el análisis pide siempre el plazo de una validación', async (t) => {
  const client = require('../src/strategy-runner/client');
  const path = require.resolve('../src/services/strategy-engine.service');
  const cached = require.cache[path];
  const { runJob } = client;
  t.after(() => { client.runJob = runJob; require.cache[path] = cached; });
  const jobs = [];
  client.runJob = async (job) => { jobs.push(job); return { slugs: [] }; };
  delete require.cache[path];
  await require(path).analyzeIndicatorUsage(HOLD);
  assert.deepEqual(jobs, [{ type: 'analyze', lane: 'interactive', timeoutMs: REAL_DEADLINE_MS, payload: { source: HOLD } }]);
});

test('analizar un código hecho para atascar no detiene el hilo principal y no da ningún resultado', async (t) => {
  setDeadline(t, shortIfSlow);
  const hostile = { ...SLOW, 'pila agotada': `${HOLD}\nx = ${'['.repeat(140_000)}` };
  for (const [name, source] of Object.entries(hostile)) {
    const { ms } = await blockedBy(() => assert.rejects(slugsOf(source), name in SLOW ? pastDeadline : tooHard, name));
    assert.ok(ms < 400, `${name}: ${ms} ms`);
  }
  // Dudosos por su propio texto: siempre se fijan todos.
  for (const source of [
    evaluate(`f(${'ctx,'.repeat(35_000)}ctx); function f() {}`),
    evaluate('x;'.repeat(1_000_000)), // por encima del tamaño analizable
  ]) {
    const { result, ms } = await blockedBy(() => slugsOf(source));
    assert.deepEqual(result, ALL, source.slice(0, 80));
    assert.ok(ms < 400, `${source.slice(0, 80)}: ${ms} ms`);
  }
});

test('un código normal del tamaño máximo se analiza dentro del plazo', async (t) => {
  const { readUsedSlugs } = require('../src/services/lab/indicator-usage');
  const line = "  if (ctx.params.a > 1) { const b = Math.max(1, Number(ctx.params.a || 2)); ctx.market.candles({ limit: b }); }\n";
  const source = evaluate(`${line.repeat(Math.floor(148_000 / line.length))} ctx.indicators.custom('zeta');`);

  // El mismo análisis, hecho aquí, da la medida: lo que cuesta y lo que se notaría
  // si no estuviera aislado. El mejor de varios intentos, para no medir la carga de
  // la máquina; por eso el aislado no lleva aquí el plazo real.
  setDeadline(t, () => 60_000);
  let inline = Infinity;
  let blocked = Infinity;
  for (let i = 0; i < 10 && !(blocked < inline / 2 && inline < REAL_DEADLINE_MS / 3); i += 1) {
    const start = performance.now();
    assert.deepEqual(readUsedSlugs(source), ['zeta']);
    inline = Math.min(inline, performance.now() - start);
    const { result, ms } = await blockedBy(() => slugsOf(source));
    assert.deepEqual(result, ['zeta']);
    blocked = Math.min(blocked, ms);
  }
  assert.ok(inline < REAL_DEADLINE_MS / 3, `cuesta ${inline} ms: no cabe con holgura en el plazo`);
  assert.ok(blocked < inline / 2, `detuvo el hilo principal ${blocked} ms; analizarlo en él cuesta ${inline} ms`);
});

test('el análisis nunca crea un RegExp con texto del código', () => {
  const { readUsedSlugs } = require('../src/services/lab/indicator-usage');
  const literals = ['/MARCA/', '/[/MARCA]\\//gi', '/MARCA(?<n>a)\\k<n>/v', '/MARCA\\/]/', '/MARCA(/', '/MARCA/zz', '/[\\]/MARCA]/'];
  const source = evaluate(`${literals.map((literal) => `x(${literal}); 4 / 2 / 1;`).join('\n')} ctx.indicators.custom('zeta');`);
  const Original = globalThis.RegExp;
  const built = [];
  globalThis.RegExp = new Proxy(Original, {
    construct: (target, args) => { built.push(String(args[0])); return new target(...args); },
    apply: (target, _self, args) => { built.push(String(args[0])); return target(...args); },
  });
  try {
    assert.deepEqual(readUsedSlugs(source), ['zeta']);
    for (const broken of ['/MARCA', '/MARCA\\\n/', '/MARCA[/']) assert.equal(readUsedSlugs(evaluate(`x(${broken}`)), null, broken);
  } finally {
    globalThis.RegExp = Original;
  }
  assert.deepEqual(built.filter((pattern) => pattern.includes('MARCA')), []);
});

test('comparar dos versiones enormes no detiene el hilo principal', () => {
  const { createDiffBudget, diffLines } = require('../src/services/lab/version-diff');
  const text = (seed, lines, width = 1) => Array.from({ length: lines }, (_, i) => `${'x'.repeat(width)}${(i * seed) % 997}`).join('\n');
  const rebuild = (parts, skip) => parts.filter((p) => p.type !== skip).map((p) => p.line).join('\n');
  const cases = {
    '100 indicadores de 1.000 líneas': Array.from({ length: 100 }, () => [text(3, 1_000), text(7, 1_000)]),
    'líneas largas': [[text(3, 1_000, 900), text(7, 1_000, 900)]],
    'un millón de líneas': [['\n'.repeat(1_000_000), `x${'\n'.repeat(999_999)}`]],
  };
  // La medida: rellenar una tabla de un millón de celdas, el presupuesto entero.
  const fillTable = () => {
    const size = 1_000;
    const width = size + 1;
    const left = Uint32Array.from({ length: size }, (_, i) => (i * 3) % 997);
    const right = Uint32Array.from({ length: size }, (_, i) => (i * 7) % 997);
    const table = new Uint32Array(width * width);
    for (let r = size - 1; r >= 0; r -= 1) {
      for (let c = size - 1; c >= 0; c -= 1) {
        table[(r * width) + c] = left[r] === right[c]
          ? table[((r + 1) * width) + c + 1] + 1
          : Math.max(table[((r + 1) * width) + c], table[(r * width) + c + 1]);
      }
    }
    return table[0];
  };
  const timed = (run) => {
    const start = performance.now();
    const result = run();
    return { result, ms: performance.now() - start };
  };
  for (const [name, pairs] of Object.entries(cases)) {
    let best = Infinity;
    let unit = Infinity;
    let diffs;
    // El mejor de cinco, alternados: mide el trabajo, no la carga de la máquina.
    for (let i = 0; i < 5; i += 1) {
      unit = Math.min(unit, timed(fillTable).ms);
      const budget = createDiffBudget?.();
      const run = timed(() => pairs.map(([a, b]) => diffLines(a, b, budget)));
      best = Math.min(best, run.ms);
      diffs = run.result;
    }
    // Ronda 2 veces la medida; sin repartir el presupuesto pasa de 12, y sin él, de 100.
    assert.ok(best < unit * 8, `${name}: ${best} ms, ${best / unit} veces la medida`);
    diffs.forEach((diff, i) => {
      assert.equal(rebuild(diff, 'added'), pairs[i][0], `${name}: se recupera el texto anterior`);
      assert.equal(rebuild(diff, 'removed'), pairs[i][1], `${name}: y el nuevo`);
    });
  }
});

test('un indicador no puede usar otro: el motor no le da acceso a custom', async () => {
  const custom = (scriptSource) => [
    { slug: 'uno', scriptSource }, { slug: 'dos', scriptSource: 'module.exports.compute = () => [1];' },
  ];
  const run = (scriptSource) => strategyEngine.validateStrategy({
    source: evaluate("return signal.hold({ out: ctx.indicators.custom('uno', [], { indicators: ctx.indicators }) });"),
    context: { market: { candles: CANDLES }, account: { position: null }, params: {} },
    customIndicators: custom(scriptSource),
  });
  const { signal } = await run('module.exports.compute = (i, p) => [typeof custom, typeof ctx, typeof p.indicators.custom];');
  assert.deepEqual(signal.out, ['undefined', 'undefined', 'undefined']);
});

test('hashContent no depende del orden de las claves ni de los indicadores, sí del de las listas', () => {
  const base = {
    scriptSource: 's', contract: 'legacy',
    params: { a: 1, b: { x: [1, { m: 1, n: 2 }], y: 2 }, indicators: ['p', 'q'] },
    indicators: [{ slug: 'a', scriptSource: '1' }, { slug: 'b', scriptSource: '2' }],
  };
  const shuffled = {
    indicators: [{ scriptSource: '2', slug: 'b' }, { scriptSource: '1', slug: 'a' }],
    params: { indicators: ['p', 'q'], b: { y: 2, x: [1, { n: 2, m: 1 }] }, a: 1 },
    contract: 'legacy', scriptSource: 's',
  };
  assert.match(hashContent(base), /^[0-9a-f]{64}$/);
  assert.equal(hashContent(base), hashContent(shuffled));
  const changed = [
    { ...base, scriptSource: 't' },
    { ...base, contract: 'v2' },
    { ...base, params: { ...base.params, a: '1' } },
    { ...base, params: { ...base.params, indicators: ['q', 'p'] } },
    { ...base, params: JSON.parse('{"a":1,"b":{"x":[1,{"m":1,"n":2}],"y":2},"indicators":["p","q"],"__proto__":{"z":1}}') },
    { ...base, indicators: [base.indicators[0]] },
  ];
  assert.equal(new Set([base, ...changed].map(hashContent)).size, changed.length + 1);
});

// ── Rutas ────────────────────────────────────────────────────────────────────

async function withApi(t, userId = 1) {
  const original = authService.validateSessionToken;
  authService.validateSessionToken = async () => ({ id: userId, userId, username: 'x', role: 'user', active: true });
  const server = http.createServer(require('../src/app'));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { authService.validateSessionToken = original; server.close(); });
  const token = jwt.sign({ userId, username: 'x', role: 'user' }, config.jwt.secret);
  return async (method, url, body) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api${url}`, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, ...(await res.json()) };
  };
}

test('un id no numérico o fuera de rango da 400 o 404 sin llegar a la base', async (t) => {
  const originalQuery = db.query;
  db.query = async () => { throw new Error('no debía consultar'); };
  t.after(() => { db.query = originalQuery; });
  const api = await withApi(t);
  for (const id of ['abc', '0', '-1', '1.5', '1e3', '99999999999']) {
    for (const [method, url] of [
      ['GET', `/strategies/versions/${id}`], ['GET', `/strategies/versions/${id}/diff/1`],
      ['GET', `/strategies/versions/1/diff/${id}`], ['GET', `/strategies/${id}/versions`],
      ['POST', `/strategies/${id}/versions`],
    ]) {
      const res = await api(method, url, method === 'POST' ? {} : undefined);
      assert.ok([400, 404].includes(res.status), `${method} ${url} → ${res.status}`);
    }
  }
  assert.equal((await api('GET', '/strategies/versions')).status, 404);
  assert.equal((await api('DELETE', '/strategies/abc')).status, 404);
});

// ── Postgres real ────────────────────────────────────────────────────────────

const DATABASE_URL = process.env.TEST_DATABASE_URL;
const skip = !DATABASE_URL && 'TEST_DATABASE_URL no definido';
const WALLET = `0x${'1'.repeat(40)}`;
const SOURCE = evaluate("ctx.indicators.custom('usado', ctx.market.candles()); return signal.hold();");
const COMPUTE = 'module.exports.compute = (input) => input.map(() => 1);';

/** Esquema temporal con todas las migraciones; el módulo db apunta a él. */
async function setup(t) {
  const pool = await createSchema(t, DATABASE_URL);
  const original = { candles: marketDataService.getCandles, snapshot: balanceCacheService.getSnapshot };
  marketDataService.getCandles = async () => CANDLES;
  balanceCacheService.getSnapshot = async () => ({ positions: [] });
  t.after(() => {
    marketDataService.getCandles = original.candles;
    balanceCacheService.getSnapshot = original.snapshot;
  });
  await pool.query(`
    INSERT INTO users(id,username,password_hash,name,created_at,updated_at) VALUES (1,'u1','x','U1',1,1),(2,'u2','x','U2',1,1);
    INSERT INTO hyperliquid_accounts(id,user_id,alias,address,private_key_encrypted,created_at,updated_at)
      VALUES (1,1,'Cuenta Alfa','${WALLET}','-',1,1);
    INSERT INTO wallet_purposes VALUES ('${WALLET}','bots',1);`);
  await pool.query('UPDATE hyperliquid_accounts SET private_key_encrypted = $1', [encryptJson({ privateKey: 'clave-de-prueba' })]);
  const insert = `INSERT INTO strategies(id,user_id,name,script_source,default_params_json,created_at,updated_at)
                  VALUES ($1,$2,$3,$4,$5,1,1)`;
  await pool.query(insert, [1, 1, 'Principal', SOURCE, '{"period":14,"nested":{"b":1,"a":2}}']);
  await pool.query(insert, [2, 1, 'Otra', evaluate('return signal.hold();'), '{}']);
  await pool.query(insert, [3, 2, 'Ajena', evaluate('return signal.hold();'), '{}']);
  await pool.query("SELECT setval('strategies_id_seq', 100)");
  await pool.query(`INSERT INTO strategy_indicators(user_id,name,slug,script_source,created_at,updated_at)
                    VALUES (1,'U','usado',$1,1,1),(1,'N','no-usado',$1,1,1),(2,'U','usado','ajeno',1,1)`, [COMPUTE]);
  return pool;
}

const addBot = async (pool, { strategyId = 1, status = 'stopped', asset = 'BTC' } = {}) => (await pool.query(
  `INSERT INTO bot_instances(user_id,strategy_id,hyperliquid_account_id,asset,status,created_at,updated_at)
   VALUES (1,$1,1,$2,$3,1,1) RETURNING id`, [strategyId, asset, status])).rows[0].id;
/** Un bot que se puede activar: con una versión de su estrategia. */
const addPinnedBot = async (pool, options) => {
  const { id: versionId } = await versions.saveVersion(1, 1);
  const id = await addBot(pool, options);
  await pool.query('UPDATE bot_instances SET strategy_version_id = $2 WHERE id = $1', [id, versionId]);
  return id;
};
const countVersions = async (pool) => (await pool.query('SELECT count(*)::int AS n FROM strategy_versions')).rows[0].n;
const rejects = (promise, status, pattern, label) => assert.rejects(promise, (err) => {
  assert.equal(err.status, status, `${label || ''} ${err.stack}`);
  if (pattern) assert.match(err.message, pattern, label);
  return true;
});

test('guardar el borrador es idempotente y solo cambia con lo que se ejecuta', { skip }, async (t) => {
  const pool = await setup(t);
  const v1 = await versions.saveVersion(1, 1, { changeNote: ' primera ' });
  assert.deepEqual({ ...v1, id: 0, createdAt: 0, contentHash: '' }, {
    id: 0, createdAt: 0, contentHash: '', strategyId: 1, number: 1, parentVersionId: null, changeNote: 'primera', createdBy: 1, createdByApp: null,
    scriptSource: SOURCE, params: { period: 14, nested: { a: 2, b: 1 } },
    indicators: [{ slug: 'usado', scriptSource: COMPUTE }], contract: 'legacy',
  });
  assert.equal((await versions.saveVersion(1, 1)).id, v1.id);

  await pool.query("UPDATE strategy_indicators SET script_source = script_source || ' ' WHERE slug = 'no-usado'");
  await pool.query("UPDATE strategies SET default_params_json = '{\"nested\":{\"a\":2,\"b\":1},\"period\":14}' WHERE id = 1");
  assert.equal((await versions.saveVersion(1, 1)).id, v1.id, 'ni un indicador no usado ni el orden de las claves');

  const v2 = await versions.saveVersion(1, 1, { paramOverrides: { period: 21 }, parentVersionId: v1.id });
  assert.deepEqual([v2.number, v2.parentVersionId, v2.params.period, v2.params.nested.a], [2, v1.id, 21, 2]);
  await pool.query("UPDATE strategy_indicators SET script_source = script_source || ' // v2' WHERE slug = 'usado' AND user_id = 1");
  const v3 = await versions.saveVersion(1, 1);
  assert.equal(v3.number, 3);
  assert.deepEqual((await versions.listVersions(1, 1)).map((v) => v.id), [v3.id, v2.id, v1.id]);
  assert.deepEqual(await versions.getVersion(1, v1.id), v1, 'la primera no ha cambiado');

  // Volver a guardar el contenido de v1 da v1, aunque no sea la última.
  const { scriptSource, params, indicators, contract } = v1;
  assert.equal((await versions.saveVersion(1, 1, { content: { contract, indicators, params, scriptSource } })).id, v1.id);
  assert.equal(await countVersions(pool), 3);
});

test('dos guardados idénticos a la vez dan la misma versión; distintos, números seguidos', { skip }, async (t) => {
  const pool = await setup(t);
  const same = await Promise.all(Array.from({ length: 4 }, () => versions.saveVersion(1, 1)));
  assert.equal(new Set(same.map((v) => v.id)).size, 1);
  const different = await Promise.all([1, 2, 3].map((period) => versions.saveVersion(1, 1, { paramOverrides: { period } })));
  assert.deepEqual(different.map((v) => v.number).sort(), [2, 3, 4]);
  assert.equal(await countVersions(pool), 4);
});

test('guardar valida con el ejecutor aislado justo lo que fija, y no repite si ya existe', { skip }, async (t) => {
  const pool = await setup(t);
  const original = strategyEngine.validateStrategy;
  const calls = [];
  strategyEngine.validateStrategy = (args) => { calls.push(args); return original(args); };
  t.after(() => { strategyEngine.validateStrategy = original; });

  const saved = await versions.saveVersion(1, 1, { paramOverrides: { period: 3 } });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].customIndicators, saved.indicators);
  assert.equal(calls[0].source, saved.scriptSource);
  assert.deepEqual(calls[0].context.params, { period: 3, nested: { b: 1, a: 2 } });
  await versions.saveVersion(1, 1, { paramOverrides: { period: 3 } });
  assert.equal(calls.length, 1, 'un contenido ya guardado no se revalida');

  await rejects(versions.saveVersion(1, 1, { content: { scriptSource: evaluate("throw new Error('roto');") } }), 400, /roto/);
  await rejects(versions.saveVersion(1, 1, { content: { scriptSource: 'module.exports = {};' } }), 400, /evaluate/);
  assert.equal(await countVersions(pool), 1);
});

test('un indicador literal que no existe se avisa al guardar', { skip }, async (t) => {
  const pool = await setup(t);
  const source = evaluate("if (ctx.params.x) ctx.indicators.custom('fantasma'); return signal.hold();");
  await pool.query('UPDATE strategies SET script_source = $1 WHERE id = 2', [source]);
  await rejects(versions.saveVersion(1, 2), 400, /fantasma/);
  await rejects(versions.saveVersion(1, 2, { content: { scriptSource: SOURCE, indicators: [] } }), 400, /usado/);
  assert.equal((await versions.saveVersion(1, 2, { content: { scriptSource: SOURCE } })).indicators.length, 1, 'sin lista, se copian los del usuario');
});

test('guardar un código hostil no afecta al servidor, deja libre el ejecutor y no guarda nada', { skip }, async (t) => {
  const pool = await setup(t);
  setDeadline(t, shortIfSlow);
  const regex = (length) => `/${'\\p{RGI_Emoji}'.repeat(Math.floor(length / 13))}/v`;
  const sources = { ...SLOW };
  for (const length of [20_000, 80_000, 149_000]) {
    sources[`regex de ${length}`] = evaluate(`const r = ${regex(length)}; return signal.hold();`);
    sources[`regex sin usar de ${length}`] = `${HOLD}\nfunction z() { return ${regex(length)}; }`;
  }
  // Al validar, el propio V8 gasta GB en esas regex: solo con la memoria limitada
  // del contenedor (STRATEGY_RUNNER_MODE=socket). Aquí basta con analizarlas.
  const isolated = config.strategyRunner.mode === 'socket';
  const before = process.memoryUsage().rss;
  for (const [name, scriptSource] of Object.entries(sources)) {
    const { ms } = await blockedBy(async () => {
      if (isolated || name in SLOW) {
        const saving = versions.saveVersion(1, 2, { content: { scriptSource } });
        const next = versions.saveVersion(1, 1);
        await assert.rejects(saving, (error) => (name in SLOW
          ? pastDeadline(error)
          : tooHard(error) || error.reason === 'killed' || /timeout|memoria/.test(error.message)), name);
        assert.equal((await next).number, 1, `${name}: el trabajo siguiente termina`);
      } else {
        assert.deepEqual(await slugsOf(scriptSource), [], name);
      }
    });
    assert.ok(ms < 400, `${name}: ${ms} ms`);
  }
  assert.ok(process.memoryUsage().rss - before < 150e6, 'el servidor no carga con la memoria');
  assert.equal(await countVersions(pool), 1, 'solo la del trabajo siguiente');
});

test('si el ejecutor no puede analizar, no se guarda nada: 503 si es pasajero, 400 si fue ese código', { skip }, async (t) => {
  const pool = await setup(t);
  const original = strategyEngine.analyzeIndicatorUsage;
  t.after(() => { strategyEngine.analyzeIndicatorUsage = original; });
  const content = { scriptSource: SOURCE, indicators: [{ slug: 'usado', scriptSource: COMPUTE }] };
  for (const options of [undefined, { content: { scriptSource: SOURCE } }, { content }]) {
    strategyEngine.analyzeIndicatorUsage = async () => { throw new RunnerUnavailableError(); };
    await rejects(versions.saveVersion(1, 1, options), 503);
  }
  assert.equal(await countVersions(pool), 0);
  strategyEngine.analyzeIndicatorUsage = original;
  const saved = await versions.saveVersion(1, 1);
  assert.deepEqual(saved.indicators.map((i) => i.slug), ['usado'], 'al reintentar, los indicadores de siempre');
});

test('con una lista propia y un uso dudoso, han de estar todos los indicadores', { skip }, async (t) => {
  const pool = await setup(t);
  const scriptSource = evaluate("if (ctx.params.k) ctx.indicators[ctx.params.k]('usado'); return signal.hold();");
  const save = (slugs) => versions.saveVersion(1, 2, {
    content: { scriptSource, indicators: slugs.map((slug) => ({ slug, scriptSource: COMPUTE })) },
  });
  await rejects(save([]), 400, /Faltan: .*usado/);
  await rejects(save(['usado']), 400, /Faltan: no-usado$/);
  const saved = await save(['usado', 'extra', 'no-usado']);
  assert.equal(saved.indicators.length, 3);
  // Lo ya guardado se sigue pudiendo recuperar aunque después haya otro indicador.
  await pool.query(`INSERT INTO strategy_indicators(user_id,name,slug,script_source,created_at,updated_at) VALUES (1,'X','nuevo','x',1,1)`);
  assert.equal((await save(['usado', 'extra', 'no-usado'])).id, saved.id);
});

test('el contrato de la versión es el de su código, y entra en su huella', { skip }, async (t) => {
  await setup(t);
  const scriptSource = 'module.exports.onBar = () => [];';
  const v2 = await versions.saveVersion(1, 1, { content: { scriptSource } });
  assert.equal(v2.contract, 'v2');
  assert.equal((await versions.saveVersion(1, 1, { content: { scriptSource, contract: 'v2' } })).id, v2.id);
  await assert.rejects(versions.saveVersion(1, 1, { content: { scriptSource, contract: 'legacy' } }), { status: 400, message: /contrato v2/ });
  // Compila, pero falla con los parámetros dados.
  await assert.rejects(versions.saveVersion(1, 1, { content: { scriptSource, params: { x: 1 } } }), { status: 400, message: /no tiene el parámetro x/ });
});

test('contenido y opciones ajenos a lo esperado dan 400', { skip }, async (t) => {
  const pool = await setup(t);
  const ok = { scriptSource: evaluate('return signal.hold();') };
  const deep = JSON.parse(`${'{"a":'.repeat(5000)}1${'}'.repeat(5000)}`);
  const ind = (o) => ({ ...ok, indicators: [{ slug: 'x', scriptSource: COMPUTE, ...o }] });
  const bad = [
    { content: 'x' }, { content: [] }, { content: {} }, { content: { scriptSource: 5 } }, { content: { scriptSource: '  ' } },
    { content: { ...ok, contract: 'v2' } }, { content: { ...ok, otro: 1 } }, { content: { ...ok, params: [] } },
    { content: { ...ok, params: { a: 'x\0' } } }, { content: { ...ok, params: { 'k\ud83d': 1 } } },
    { content: { ...ok, params: deep } }, { content: { ...ok, scriptSource: `${ok.scriptSource}\0` } },
    { content: { ...ok, params: { a: 'x'.repeat(1_100_000) } } },
    { content: { ...ok, indicators: {} } }, { content: ind({ slug: 'A B' }) }, { content: ind({ scriptSource: null }) },
    { content: ind({ extra: 1 }) }, { content: { ...ok, indicators: [...ind().indicators, ...ind().indicators] } },
    { content: { ...ok, indicators: [null] } },
    { content: { ...ok, indicators: Array.from({ length: 101 }, (_, i) => ({ slug: `s${i}`, scriptSource: COMPUTE })) } },
    { paramOverrides: [] }, { paramOverrides: 'x' }, { paramOverrides: { a: '\0' } }, { paramOverrides: deep },
    { changeNote: 5 }, { changeNote: 'x'.repeat(501) }, { changeNote: 'x\0' },
    { parentVersionId: 'abc' }, { parentVersionId: 999 }, { parentVersionId: 1.5 },
  ];
  for (const [i, options] of bad.entries()) await rejects(versions.saveVersion(1, 2, options), 400, null, `caso ${i}`);
  assert.equal(await countVersions(pool), 0);

  // El padre ha de ser de la misma estrategia, y uno ajeno se trata como inexistente.
  const other = await versions.saveVersion(1, 1);
  const foreign = await versions.saveVersion(2, 3);
  for (const parentVersionId of [other.id, foreign.id]) {
    await rejects(versions.saveVersion(1, 2, { parentVersionId }), 400, /parentVersionId/);
  }
});

test('otro usuario recibe 404 en todo', { skip }, async (t) => {
  const pool = await setup(t);
  const own = await versions.saveVersion(1, 1);
  const foreign = await versions.saveVersion(2, 3);
  const api = await withApi(t, 2);
  for (const [method, url] of [
    ['GET', '/strategies/1/versions'], ['POST', '/strategies/1/versions'], ['GET', `/strategies/versions/${own.id}`],
    ['GET', `/strategies/versions/${own.id}/diff/${foreign.id}`], ['GET', `/strategies/versions/${foreign.id}/diff/${own.id}`],
    ['DELETE', '/strategies/1'], ['GET', '/strategies/999/versions'],
  ]) {
    assert.equal((await api(method, url, method === 'POST' ? {} : undefined)).status, 404, `${method} ${url}`);
  }
  assert.equal(await countVersions(pool), 2);
});

test('las rutas guardan, listan, leen y comparan', { skip }, async (t) => {
  await setup(t);
  const api = await withApi(t);
  const a = await api('POST', '/strategies/1/versions', { changeNote: 'a' });
  assert.equal(a.status, 201, JSON.stringify(a));
  const b = await api('POST', '/strategies/1/versions', {
    parentVersionId: a.data.id,
    content: {
      scriptSource: `// nuevo\n${SOURCE}`, params: { period: 20, extra: null },
      indicators: [{ slug: 'usado', scriptSource: `${COMPUTE}\n// fin` }, { slug: 'mas', scriptSource: COMPUTE }],
    },
  });
  assert.equal(b.status, 201, JSON.stringify(b));
  assert.deepEqual((await api('GET', '/strategies/1/versions')).data.map((v) => v.number), [2, 1]);
  assert.equal((await api('GET', `/strategies/versions/${a.data.id}`)).data.changeNote, 'a');

  const { data } = await api('GET', `/strategies/versions/${a.data.id}/diff/${b.data.id}`);
  assert.deepEqual(data.source, [
    { type: 'added', line: '// nuevo', aLine: null, bLine: 1 },
    { type: 'same', line: SOURCE, aLine: 1, bLine: 2 },
  ]);
  assert.deepEqual(data.params, [
    { key: 'extra', type: 'added', before: null, after: null },
    { key: 'nested', type: 'removed', before: { a: 2, b: 1 }, after: null },
    { key: 'period', type: 'changed', before: 14, after: 20 },
  ]);
  assert.deepEqual(data.indicators.map((i) => [i.slug, i.type, i.source.length]), [['mas', 'added', 1], ['usado', 'changed', 2]]);
  assert.deepEqual((await api('GET', `/strategies/versions/${a.data.id}/diff/${a.data.id}`)).data, { source: [], params: [], indicators: [] });
});

test('archivar: 400 con bots activos y sus nombres; después sale de todo salvo sus versiones', { skip }, async (t) => {
  const pool = await setup(t);
  const api = await withApi(t);
  const version = await versions.saveVersion(1, 1);
  const bot = await addBot(pool, { status: 'active' });
  const idle = await addBot(pool, { status: 'paused', asset: 'ETH' });
  const refused = await api('DELETE', '/strategies/1');
  assert.equal(refused.status, 400);
  assert.match(refused.error, new RegExp(`BTC · Cuenta Alfa \\(#${bot}\\)`));
  assert.doesNotMatch(refused.error, /ETH/);

  await pool.query("UPDATE bot_instances SET status = 'error' WHERE id = $1", [bot]);
  assert.equal((await api('DELETE', '/strategies/1')).status, 200);
  assert.equal((await pool.query('SELECT archived_at FROM strategies WHERE id = 1')).rows[0].archived_at > 0, true);
  assert.deepEqual((await api('GET', '/strategies')).data.map((s) => s.id), [2]);
  assert.equal((await api('DELETE', '/strategies/1')).status, 404);

  const draftStrategy = { name: 'x', scriptSource: evaluate('return signal.hold();') };
  for (const [method, url, body] of [
    ['GET', '/strategies/1'], ['PUT', '/strategies/1', { name: 'otro' }], ['POST', '/strategies/1/validate', {}],
    ['POST', '/strategies/1/backtest', {}], ['POST', '/strategies/1/backtest', { draftStrategy }],
    ['POST', '/strategies/validate-draft', { strategyId: 1, draftStrategy }], ['POST', '/backtesting/simulate', { strategyId: 1 }],
    ['POST', '/strategies/1/versions', {}], ['POST', '/strategies/1/versions', { paramOverrides: { period: 2 } }],
  ]) {
    const res = await api(method, url, body);
    assert.equal(res.status, 404, `${method} ${url} ${JSON.stringify(res)}`);
    assert.match(res.error, /archivada/);
  }
  assert.equal(await strategiesRepository.update(1, 1, { name: 'x', assetUniverseJson: '[]', timeframe: '1h', scriptSource: 'x', defaultParamsJson: '{}', isActiveDraft: true, now: 5 }), null);

  const input = { strategyId: 1, accountId: 1, asset: 'SOL', sizeUsd: 10, leverage: 1 };
  await rejects(botsService.createBot(1, input), 400, /archivada/);
  await rejects(botsService.duplicateBot(1, idle), 400, /archivada/);
  const otherBot = await addBot(pool, { strategyId: 2, asset: 'SOL' });
  await rejects(botsService.updateBot(1, otherBot, { ...input }), 400, /archivada/);
  assert.equal((await botsService.updateBot(1, idle, { ...input, strategyId: 2 })).strategyId, 2, 'un bot parado puede pasar a otra');
  assert.equal((await botsService.getBot(1, bot)).strategyName, 'Principal', 'su bot se sigue viendo');

  assert.equal((await api('GET', `/strategies/versions/${version.id}`)).data.id, version.id);
  assert.deepEqual((await api('GET', '/strategies/1/versions')).data.map((v) => v.id), [version.id]);

  // No hay restricción de nombre único: se puede reutilizar.
  assert.equal((await api('POST', '/strategies', { name: 'Principal', scriptSource: evaluate('return signal.hold();') })).status, 201);
});

test('archivar y activar a la vez nunca dejan un bot activo con la estrategia archivada', { skip }, async (t) => {
  const pool = await setup(t);
  const { BotRuntime } = require('../src/services/bot.service');
  const runtimeFor = async (id) => new BotRuntime(1, await botsRepository.getById(1, id), { tg: null });
  let archivedWins = 0;
  for (let i = 0; i < 20; i += 1) {
    await pool.query('UPDATE strategies SET archived_at = NULL WHERE id = 1');
    await pool.query('DELETE FROM bot_instances');
    const runtime = await runtimeFor(await addPinnedBot(pool));
    const [activated, archived] = await Promise.allSettled([runtime.activate(), strategiesService.deleteStrategy(1, 1)]);
    runtime.destroy();
    assert.equal(Number(activated.status === 'fulfilled') + Number(archived.status === 'fulfilled'), 1,
      `${activated.reason} / ${archived.reason}`);
    const loser = activated.reason || archived.reason;
    assert.equal(loser.status, 400, loser.stack);
    if (archived.status === 'fulfilled') archivedWins += 1;
  }
  t.diagnostic(`archivar ganó ${archivedWins} de 20`);

  // Las dos órdenes, forzadas con un candado a medias.
  for (const first of ['archivar', 'activar']) {
    await pool.query('UPDATE strategies SET archived_at = NULL WHERE id = 1');
    await pool.query('DELETE FROM bot_instances');
    const id = await addPinnedBot(pool);
    const runtime = await runtimeFor(id);
    const client = await pool.connect();
    let second;
    try {
      await client.query('BEGIN');
      if (first === 'archivar') {
        await client.query('UPDATE strategies SET archived_at = 5 WHERE id = 1');
        second = runtime.activate();
      } else {
        await client.query('SELECT 1 FROM strategies WHERE id = 1 FOR SHARE');
        await client.query("UPDATE bot_instances SET status = 'active' WHERE id = $1", [id]);
        second = strategiesService.deleteStrategy(1, 1);
      }
      second.catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 100));
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    await rejects(second, 400, first === 'archivar' ? /archivada/ : /BTC/);
    assert.equal(runtime.timer ?? null, null, 'no queda el bucle en marcha');
  }
});

test('un bot no puede quedar con una estrategia que se archiva mientras se crea o se edita', { skip }, async (t) => {
  const pool = await setup(t);
  const payload = {
    strategyId: 1, accountId: 1, asset: 'SOL', timeframe: '15m', paramsJson: '{}', leverage: 1, marginMode: 'cross',
    size: 1, stopLossPct: null, takeProfitPct: null, status: 'draft', now: 1,
  };
  const other = await addBot(pool, { strategyId: 2 });
  const client = await pool.connect();
  let writes;
  try {
    await client.query('BEGIN');
    await client.query('UPDATE strategies SET archived_at = 5 WHERE id = 1');
    // La comprobación previa del servicio ya habría pasado: solo queda la del repositorio.
    writes = [botsRepository.create(1, payload), botsRepository.update(1, other, payload), versions.saveVersion(1, 1)];
    writes.forEach((write) => write.catch(() => {}));
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    await client.query('COMMIT');
  } finally {
    client.release();
  }
  for (const write of writes) await rejects(write, 400, /archivada/);
  assert.equal(await countVersions(pool), 0);
  assert.deepEqual((await pool.query('SELECT strategy_id FROM bot_instances')).rows, [{ strategy_id: 2 }]);
});

/** Espera a que otra conexión esté parada en un candado de `client`. */
async function waitUntilBlockedBy(pool, client) {
  const deadline = Date.now() + 10_000;
  while (!(await pool.query('SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))', [client.processID])).rows.length) {
    assert.ok(Date.now() < deadline, 'nadie llegó a esperar el candado');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

for (const action of ['pause', 'stop']) {
  test(`${action}() con una activación retenida por un candado termina pronto y queda la última`, { skip }, async (t) => {
    const pool = await setup(t);
    const { BotRuntime } = require('../src/services/bot.service');
    const wanted = { pause: 'paused', stop: 'stopped' }[action];
    // Con el límite normal, la activación agota antes su plazo en la base. Con uno
    // corto, la parada la adelanta y la base deshace la activación tardía.
    for (const [turnLimitMs, expected] of [[undefined, 409], [100, undefined]]) {
      await pool.query('DELETE FROM bot_instances');
      const id = await addPinnedBot(pool, { status: 'active' });
      const runtime = new BotRuntime(1, await botsRepository.getById(1, id), { tg: null, turnLimitMs });
      const client = await pool.connect();
      let activating;
      try {
        await client.query('BEGIN');
        await client.query('SELECT 1 FROM strategies WHERE id = 1 FOR UPDATE');
        activating = runtime.activate();
        activating.catch(() => {});
        await waitUntilBlockedBy(pool, client);
        const startedAt = Date.now();
        const stopping = runtime[action]().catch((error) => error);
        if (!expected) {
          // La activación tiene la fila del bot: se le deja seguir cuando la parada ya espera por ella.
          await new Promise((resolve) => setTimeout(resolve, 150));
          await client.query('COMMIT');
        }
        await stopping;
        assert.ok(Date.now() - startedAt < 4_000, `${Date.now() - startedAt} ms`);
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
      if (expected) await rejects(activating, expected, /activar el bot a tiempo/);
      else await activating;
      await new Promise((resolve) => setTimeout(resolve, 100));
      const { rows } = await pool.query('SELECT status, last_recovery_action FROM bot_instances');
      assert.deepEqual(rows, [{ status: wanted, last_recovery_action: `manual_${action}` }]);
      assert.equal(runtime.bot.status, wanted);
      assert.equal(runtime.timer, null);
      await runtime.activate();
      assert.notEqual(runtime.timer, null, 'se puede volver a activar');
      runtime.destroy();
    }
  });
}

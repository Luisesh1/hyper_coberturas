/**
 * Prueba cruzada de dos personas sobre TODAS las herramientas del MCP, sacadas del
 * registro: una herramienta nueva sin su caso aquí hace fallar la prueba.
 *
 * Ana tiene de todo (estrategia, versiones, pruebas, decisión, indicador propio y bot), marcado con
 * ANA-PRIVADO. Beto, superuser y con su propia aplicación conectada, lo intenta con
 * cada herramienta: recibe lo mismo que si no existiera, no ve nada de Ana y no
 * cambia nada suyo. Sus cupos y su turno de velas son suyos. Con solo lectura, nada
 * escribe. Postgres real (TEST_DATABASE_URL, desechable).
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { CATALOG } = require('../src/mcp/tools');
const { agentGuide } = require('../src/mcp/guide');
const experiments = require('../src/repositories/experiments.repository');
const marketData = require('../src/services/market-data.service');
const { DATABASE_URL, LONG, PERIOD, finish, start, toolCall } = require('./helpers/mcp-harness');

const skip = !DATABASE_URL && 'TEST_DATABASE_URL no definido';
const SECRET = 'ANA-PRIVADO';
const MISSING = 99_999;
const SWEEP = { period: { values: [10, 20] } };
const SHADOW = { config: { asset: 'BTC', timeframe: '1h', sizeUsd: 100 }, equityUsd: 1_000 };

/** Todo lo de Ana, en un texto: si cambia una fila suya, cambia. */
async function snapshotOf(pool, userId) {
  const tables = {
    strategies: 'user_id = $1',
    strategy_versions: 'strategy_id IN (SELECT id FROM strategies WHERE user_id = $1)',
    experiments: 'user_id = $1',
    experiment_runs: 'user_id = $1',
    strategy_decisions: 'strategy_id IN (SELECT id FROM strategies WHERE user_id = $1)',
    bot_instances: 'user_id = $1',
    live_requests: 'user_id = $1',
    strategy_indicators: 'user_id = $1',
    agent_grants: 'user_id = $1',
  };
  // De una concesión cuenta qué permite y si sigue viva; su último uso cambia al usarla.
  const row = { agent_grants: '(t.id, t.scopes, t.revoked_at, t.revoked_reason)::text' };
  const parts = [];
  for (const [table, where] of Object.entries(tables)) {
    const { rows } = await pool.query(`SELECT coalesce(string_agg(${row[table] || 't::text'}, '|' ORDER BY t.id), '') AS s FROM ${table} t WHERE ${where}`, [userId]);
    parts.push(`${table}:${rows[0].s}`);
  }
  return parts.join('\n');
}

/** Un indicador propio que se puede usar con `ctx.indicators.custom(slug, …)`. */
async function indicatorOf(pool, userId, slug, mark) {
  await pool.query(`INSERT INTO strategy_indicators(user_id,name,slug,script_source,created_at,updated_at) VALUES ($1,$2,$3,$4,1,1)`,
    [userId, `${mark} indicador`, slug, `// ${mark} indicador\nmodule.exports.compute = (input) => input.map((candle) => candle.close);`]);
}

/** Código que usa el indicador propio `slug`. */
const usesIndicator = (slug) => `module.exports.evaluate = async function evaluate(ctx) {
  const values = ctx.indicators.custom('${slug}', ctx.market.candles({ limit: 20 }), {});
  return Array.isArray(values) ? signal.hold() : signal.long();
};`;

/** Ana con estrategia, dos versiones, una prueba terminada, otra en cola, una decisión, un indicador, un bot, una sombra y su solicitud. */
async function anaWithEverything({ pool, ana, connect }) {
  await indicatorOf(pool, ana, 'ana-ind', SECRET);
  await pool.query('UPDATE strategies SET name = $2, description = $3, script_source = $4 WHERE user_id = $1',
    [ana, `${SECRET} estrategia`, `${SECRET} descripción`, `// ${SECRET} código\nmodule.exports.evaluate = async () => signal.hold();`]);
  const owner = await connect(ana, ['read', 'research', 'propose']);
  const second = await owner.ok('save_version', { strategyId: 1, code: `// ${SECRET} v2\n${usesIndicator('ana-ind')}`, changeNote: `${SECRET} v2`, parentVersionId: 1001 });
  const done = await owner.ok('run_experiment', { versionId: 1001, idempotencyKey: 'hecha', hypothesis: `${SECRET} hipótesis`, config: PERIOD });
  const runId = await finish(done.experimentId);
  const pending = await owner.ok('run_experiment', { versionId: second.versionId, idempotencyKey: 'en-cola', hypothesis: `${SECRET} en cola`, config: PERIOD });
  const decision = await owner.ok('record_decision', { versionId: 1001, decision: 'continuar', reason: `${SECRET} motivo`, experimentIds: [done.experimentId] });
  await pool.query(`INSERT INTO hyperliquid_accounts(id,user_id,alias,address,private_key_encrypted,created_at,updated_at)
    VALUES (1,$1,$2,'0x${'1'.repeat(40)}','x',1,1)`, [ana, `${SECRET} cuenta`]);
  await pool.query(`INSERT INTO bot_instances(id,user_id,strategy_id,strategy_version_id,hyperliquid_account_id,asset,timeframe,leverage,size,status,last_error,created_at,updated_at)
    VALUES (1,$1,1,1001,1,'BTC','1h',3,123.45,'paused',$2,1,1)`, [ana, `${SECRET} error`]);
  await pool.query("SELECT setval('bot_instances_id_seq', 100)");
  const shadow = await owner.ok('start_shadow', { versionId: 1001, idempotencyKey: 'sombra', ...SHADOW });
  const request = await owner.ok('propose_live', { shadowId: shadow.shadowId, note: `${SECRET} nota` });
  return {
    owner, v2: second.versionId, done: done.experimentId, runId, pending: pending.experimentId, decision: decision.decisionId,
    shadow: shadow.shadowId, request: request.requestId,
  };
}

test('cada herramienta del registro, con lo de otra persona: como si no existiera, sin filtrar ni escribir nada', { skip }, async (t) => {
  const ctx = await start(t);
  const { pool, ana, beto, connect } = ctx;
  const a = await anaWithEverything(ctx);
  const stranger = await connect(beto, ['read', 'research', 'propose']);
  // Otra conexión de Beto para las sombras y el paso a real: con una sola se pasaría de las 60 por minuto.
  const second = await connect(beto, ['read', 'research', 'propose']);
  const LATER = ['start_shadow', 'stop_shadow', 'propose_live', 'get_shadows'];
  const run = await stranger.ok('run_experiment', { versionId: 1002, idempotencyKey: 'de-beto', config: PERIOD });
  const betoRun = await finish(run.experimentId);

  // [argumentos con lo de Ana, los mismos con lo que no existe]. Las herramientas sin
  // identificadores se comprueban aparte, en `own`.
  const foreign = {
    get_strategy: ['code', 'versions', 'experiments', 'decisions', 'indicators', undefined].map((section) => [{ strategyId: 1, section }, { strategyId: MISSING, section }]),
    get_version: [
      ...['overview', 'code', 'params'].map((section) => [{ versionId: 1001, section }, { versionId: MISSING, section }]),
      [{ versionId: a.v2, section: 'indicator', indicator: 'ana-ind' }, { versionId: MISSING, section: 'indicator', indicator: 'ana-ind' }],
    ],
    diff_versions: [
      [{ fromVersionId: 1001, toVersionId: a.v2 }, { fromVersionId: MISSING, toVersionId: MISSING - 1 }],
      [{ fromVersionId: 1002, toVersionId: 1001 }, { fromVersionId: 1002, toVersionId: MISSING }],
    ],
    get_experiment: [[{ experimentId: a.done }, { experimentId: MISSING }], [{ experimentId: a.pending }, { experimentId: MISSING }]],
    compare_runs: [[{ runIds: [a.runId, betoRun] }, { runIds: [MISSING, betoRun] }]],
    get_bot_status: [[{ botId: 1 }, { botId: MISSING }]],
    save_version: [
      [{ strategyId: 1, code: LONG }, { strategyId: MISSING, code: LONG }],
      [{ strategyId: 2, code: LONG, parentVersionId: 1001 }, { strategyId: 2, code: LONG, parentVersionId: MISSING }],
    ],
    validate_strategy: [[{ strategyId: 1 }, { strategyId: MISSING }]],
    run_experiment: [[{ versionId: 1001, idempotencyKey: 'hecha', config: PERIOD }, { versionId: MISSING, idempotencyKey: 'hecha', config: PERIOD }]],
    // Una llamada de más agotaría las 60 por minuto de la conexión: un caso de cada.
    get_sweep_params: [[{ versionId: a.v2 }, { versionId: MISSING }]],
    run_sweep: [[{ versionId: 1001, idempotencyKey: 'wf', kind: 'walk_forward', ranges: SWEEP, windows: 2, config: PERIOD }, { versionId: MISSING, idempotencyKey: 'wf', kind: 'walk_forward', ranges: SWEEP, windows: 2, config: PERIOD }]],
    cancel_experiment: [[{ experimentId: a.pending }, { experimentId: MISSING }]],
    // Una versión, una sombra o un bot real de Ana: igual que lo que no existe.
    start_shadow: [[{ versionId: 1001, idempotencyKey: 'sombra', ...SHADOW }, { versionId: MISSING, idempotencyKey: 'sombra', ...SHADOW }]],
    stop_shadow: [[{ shadowId: a.shadow }, { shadowId: MISSING }], [{ shadowId: 1 }, { shadowId: MISSING }]],
    get_shadows: [[{ shadowId: a.shadow }, { shadowId: MISSING }], [{ shadowId: 1 }, { shadowId: MISSING }]],
    propose_live: [[{ shadowId: a.shadow }, { shadowId: MISSING }], [{ shadowId: 1 }, { shadowId: MISSING }]],
    record_decision: [
      [{ versionId: 1001, decision: 'descartar', reason: 'porque sí' }, { versionId: MISSING, decision: 'descartar', reason: 'porque sí' }],
      [{ versionId: 1002, decision: 'descartar', reason: 'porque sí', experimentIds: [a.done] }, { versionId: 1002, decision: 'descartar', reason: 'porque sí', experimentIds: [MISSING] }],
    ],
  };
  const own = {
    get_strategy_guide: async () => {
      // La misma guía para todos: la del contrato, sin nada de nadie.
      const result = await stranger.call('get_strategy_guide');
      assert.deepEqual(result.data, agentGuide());
      return result;
    },
    list_strategies: async () => {
      const result = await stranger.call('list_strategies');
      assert.deepEqual(result.data.items.map(({ id }) => id), [2]);
      return result;
    },
    get_strategy: async () => {
      const result = await stranger.call('get_strategy', { strategyId: 2, section: 'indicators' });
      assert.deepEqual(result.data.items, [], 'Beto no tiene indicadores: los de Ana no aparecen');
      return result;
    },
    get_bot_status: async () => {
      const result = await stranger.call('get_bot_status');
      assert.deepEqual(result.data.items, []);
      return result;
    },
    get_shadows: async () => {
      const result = await second.call('get_shadows');
      assert.deepEqual(result.data.items, [], 'las sombras de Ana no aparecen');
      return result;
    },
    create_strategy: async () => {
      const result = await stranger.call('create_strategy', { name: 'De Beto', code: LONG });
      const { rows } = await pool.query('SELECT user_id FROM strategies WHERE id = $1', [result.data.strategyId]);
      assert.deepEqual(rows, [{ user_id: beto }], 'se crea en la cuenta de quien llama');
      return result;
    },
  };
  const names = CATALOG.map(({ name }) => name).sort();
  const covered = [...new Set([...Object.keys(foreign), ...Object.keys(own)])].sort();
  assert.deepEqual(covered, names, 'cada herramienta del registro necesita su caso aquí, y solo las que existen');

  const before = await snapshotOf(pool, ana);
  const answers = [];
  for (const [name, pairs] of Object.entries(foreign)) {
    const who = LATER.includes(name) ? second : stranger;
    for (const [theirs, missing] of pairs) {
      const got = await who.call(name, theirs);
      assert.equal(got.isError, true, `${name} ${JSON.stringify(theirs)}: ${JSON.stringify(got.data)}`);
      assert.equal(got.data.error.code, 'NOT_FOUND', name);
      assert.deepEqual(got.data, (await who.call(name, missing)).data, `${name}: igual que lo que no existe`);
      answers.push(got);
    }
  }
  for (const check of Object.values(own)) answers.push(await check());

  const leaked = answers.filter(({ data, meta }) => JSON.stringify({ data, meta }).includes(SECRET));
  assert.deepEqual(leaked, [], 'nada de Ana en ninguna respuesta');
  assert.equal(await snapshotOf(pool, ana), before, 'nada de Ana ha cambiado');
  assert.equal((await experiments.getExperiment(ana, a.pending)).status, 'pending');
  const { rows: audit } = await pool.query('SELECT DISTINCT user_id FROM mcp_audit_log WHERE grant_id = ANY($1)', [[stranger.grantId, second.grantId]]);
  assert.deepEqual(audit, [{ user_id: beto }], 'el registro de Beto es suyo');
});

test('los cupos y el turno de velas son de cada persona: agotar los suyos no toca los de otra', { skip }, async (t) => {
  const ctx = await start(t);
  const { ana, beto, connect } = ctx;
  const owner = await connect(ana, ['read', 'research']);
  const stranger = await connect(beto, ['read', 'research']);

  let code;
  for (let i = 0; i < 12 && !code; i += 1) {
    const result = await stranger.call('run_experiment', { versionId: 1002, idempotencyKey: `b-${i}`, config: PERIOD });
    if (result.isError) ({ code } = result.data.error);
  }
  assert.ok(['RATE_LIMITED', 'EXPERIMENT_LIMIT'].includes(code), `Beto llega a su límite (${code})`);
  const launched = await owner.ok('run_experiment', { versionId: 1001, idempotencyKey: 'a-1', config: PERIOD });
  assert.equal(launched.status, 'pending', 'Ana sigue pudiendo');

  marketData.getCandles.mock.resetCalls();
  await stranger.ok('validate_strategy', { strategyId: 2, asset: 'BTC', timeframe: '1h' });
  await owner.ok('validate_strategy', { strategyId: 1, asset: 'BTC', timeframe: '1h' });
  const turns = marketData.getCandles.mock.calls.map(({ arguments: [, , options] }) => options?.turn);
  assert.deepEqual(turns.map((turn) => [turn?.lane, turn?.userId]), [['batch', beto], ['batch', ana]], 'cada carga, en el turno de quien la pide');
});

test('con solo lectura, ninguna herramienta de escritura del registro hace nada', { skip }, async (t) => {
  const ctx = await start(t);
  const { pool, ana, grant, raw } = ctx;
  const a = await anaWithEverything(ctx);
  const writes = CATALOG.filter((tool) => tool._meta.securitySchemes[0].scopes[0] !== 'read');
  const scopeOf = (tool) => tool._meta.securitySchemes[0].scopes[0];
  assert.deepEqual([...new Set(writes.map(scopeOf))].sort(), ['propose', 'research']);
  const args = {
    create_strategy: { name: 'x', code: LONG },
    save_version: { strategyId: 1, code: LONG },
    validate_strategy: { strategyId: 1 },
    run_experiment: { versionId: 1001, idempotencyKey: 'solo-lectura', config: PERIOD },
    run_sweep: { versionId: 1001, idempotencyKey: 'solo-lectura', kind: 'sweep', ranges: SWEEP, config: PERIOD },
    cancel_experiment: { experimentId: a.pending },
    record_decision: { versionId: 1001, decision: 'descartar', reason: 'porque sí' },
    start_shadow: { versionId: 1001, idempotencyKey: 'solo-lectura', ...SHADOW },
    stop_shadow: { shadowId: a.shadow },
    propose_live: { shadowId: a.shadow },
  };
  assert.deepEqual(writes.map(({ name }) => name).sort(), Object.keys(args).sort(), 'cada herramienta que escribe necesita su caso aquí');

  const { token } = await grant(ana, ['read']);
  const before = await snapshotOf(pool, ana);
  for (const [name, input] of Object.entries(args)) {
    const response = await raw(toolCall(name, input), { token });
    assert.equal(response.status, 403, name);
    const challenge = response.headers.get('www-authenticate');
    assert.match(challenge, /error="insufficient_scope"/, name);
    assert.match(challenge, new RegExp(scopeOf(writes.find((tool) => tool.name === name))), name);
    const { result } = await response.json();
    assert.equal(JSON.parse(result.content[0].text).error.code, 'INSUFFICIENT_SCOPE', name);
  }
  assert.equal(await snapshotOf(pool, ana), before, 'nada ha cambiado');
  assert.equal((await experiments.getExperiment(ana, a.pending)).status, 'pending');
});

test('los indicadores propios son de cada persona: no se listan, no se copian ni se ejecutan en otra cuenta', { skip }, async (t) => {
  const ctx = await start(t, { realEngine: true });
  const { pool, ana, beto, connect } = ctx;
  await indicatorOf(pool, ana, 'ana-ind', SECRET);
  await indicatorOf(pool, beto, 'beto-ind', 'De Beto');
  const stranger = await connect(beto, ['read', 'research']);
  const before = await snapshotOf(pool, ana);

  const listed = await stranger.ok('get_strategy', { strategyId: 2, section: 'indicators' });
  assert.deepEqual(listed.items.map(({ slug }) => slug), ['beto-ind']);

  // Con el suyo funciona: así, si falla con el de Ana, es por ser de Ana.
  await stranger.ok('validate_strategy', { strategyId: 2, code: usesIndicator('beto-ind'), asset: 'BTC', timeframe: '1h' });
  const own = await stranger.ok('save_version', { strategyId: 2, code: usesIndicator('beto-ind') });

  const answers = [listed];
  const validation = await stranger.call('validate_strategy', { strategyId: 2, code: usesIndicator('ana-ind'), asset: 'BTC', timeframe: '1h' });
  assert.equal(validation.isError, true, JSON.stringify(validation.data));
  assert.match(validation.data.error.message, /ana-ind/);
  const saved = await stranger.call('save_version', { strategyId: 2, code: usesIndicator('ana-ind'), parentVersionId: own.versionId });
  assert.equal(saved.isError, true, JSON.stringify(saved.data));
  assert.match(saved.data.error.message, /no existen: ana-ind/);
  answers.push(validation, saved);

  const leaked = answers.filter(({ data, meta }) => JSON.stringify({ data, meta }).includes(SECRET));
  assert.deepEqual(leaked, [], 'nada de Ana en ninguna respuesta');
  const { rows } = await pool.query(`SELECT id FROM strategy_versions
    WHERE strategy_id IN (SELECT id FROM strategies WHERE user_id = $1) AND (indicators_json::text || script_source) LIKE '%' || $2 || '%'`, [beto, SECRET]);
  assert.deepEqual(rows, [], 'ninguna versión de Beto lleva el código de Ana');
  assert.equal(await snapshotOf(pool, ana), before, 'nada de Ana ha cambiado');
});

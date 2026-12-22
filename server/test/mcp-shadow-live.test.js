/**
 * Sombras y paso a real desde una aplicación (MCP, fase 5 tarea 7): start_shadow y
 * stop_shadow (research) y propose_live (propose). Ninguna crea ni activa un bot real:
 * propose_live solo deja una solicitud que la persona aprueba en la web. Con todos los
 * permisos, un token de aplicación no llega a un bot real por ninguna herramienta ni
 * por ninguna ruta. Postgres real (TEST_DATABASE_URL, desechable).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const http = require('node:http');

const { CATALOG } = require('../src/mcp/tools');
const { DATABASE_URL, LONG, PERIOD, start, toolCall } = require('./helpers/mcp-harness');

const skip = !DATABASE_URL && 'TEST_DATABASE_URL no definido';
const ALL = ['read', 'research', 'propose'];
const SHADOW = { config: { asset: 'BTC', timeframe: '1h', sizeUsd: 100, feeBps: 4 }, equityUsd: 1_000 };

/** Ana con una cuenta y un bot real en pausa (id 1). Los ids nuevos, después. */
async function withLiveBot(pool, ana) {
  await pool.query(`INSERT INTO hyperliquid_accounts(id,user_id,alias,address,private_key_encrypted,created_at,updated_at)
    VALUES (1,$1,'Cuenta de Ana','0x${'1'.repeat(40)}','x',1,1)`, [ana]);
  await pool.query(`INSERT INTO bot_instances(id,user_id,strategy_id,strategy_version_id,hyperliquid_account_id,asset,timeframe,leverage,size,status,created_at,updated_at)
    VALUES (1,$1,1,1001,1,'BTC','1h',3,123.45,'paused',1,1)`, [ana]);
  await pool.query("SELECT setval('bot_instances_id_seq', 100)");
}

/** Todo lo que toca dinero real: bots reales, solicitudes decididas y decisiones de paso a real. */
async function liveState(pool) {
  const { rows: [row] } = await pool.query(`SELECT
    (SELECT coalesce(string_agg(b::text, '|' ORDER BY b.id), '') FROM bot_instances b WHERE b.mode <> 'shadow') AS live_bots,
    (SELECT count(*)::int FROM live_requests WHERE status <> 'pending' OR bot_id IS NOT NULL OR decision_id IS NOT NULL) AS decided,
    (SELECT count(*)::int FROM strategy_decisions WHERE decision IN ('real', 'excepcion')) AS live_decisions,
    (SELECT count(*)::int FROM bot_gate_exemptions) AS exemptions`);
  return row;
}

test('start_shadow, propose_live y stop_shadow: dinero simulado y una solicitud que solo decide la persona', { skip }, async (t) => {
  const { pool, ana, connect } = await start(t);
  await withLiveBot(pool, ana);
  const before = await liveState(pool);
  const { ok, fails, grantId } = await connect(ana, ALL);

  const shadow = await ok('start_shadow', { versionId: 1001, idempotencyKey: 'sombra-1', ...SHADOW });
  assert.equal(shadow.status, 'active');
  assert.equal(shadow.versionId, 1001);
  assert.equal(shadow.hasPosition, false);
  assert.match(shadow.labUrl, /\/laboratorio\/1\/despliegue\?version=1001&activo=BTC$/);
  const { rows: [row] } = await pool.query('SELECT mode, hyperliquid_account_id, created_by_grant_id FROM bot_instances WHERE id = $1', [shadow.shadowId]);
  assert.deepEqual(row, { mode: 'shadow', hyperliquid_account_id: null, created_by_grant_id: grantId });

  // La misma petición con la misma clave es la misma sombra; con otra petición, 409.
  assert.equal((await ok('start_shadow', { versionId: 1001, idempotencyKey: 'sombra-1', ...SHADOW })).shadowId, shadow.shadowId);
  assert.equal((await fails('start_shadow', { versionId: 1001, idempotencyKey: 'sombra-1', ...SHADOW, equityUsd: 5 })).code, 'IDEMPOTENCY_CONFLICT');
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM bot_instances WHERE mode = 'shadow'")).rows[0].n, 1);

  const proposed = await ok('propose_live', { shadowId: shadow.shadowId, sizeUsd: 50, leverage: 2, note: 'Lleva días sin huecos' });
  assert.deepEqual([proposed.status, proposed.existing, proposed.createdByThisApp], ['pending', false, true]);
  assert.deepEqual(proposed.proposed, { sizeUsd: 50, leverage: 2 });
  assert.equal(proposed.ready, false, 'una sombra recién iniciada no cumple');
  assert.deepEqual(proposed.gates.map(({ id }) => id), ['backtest', 'shadow', 'account']);
  assert.equal('detail' in proposed.gates.find(({ id }) => id === 'account'), false, 'nada de la cuenta de la persona');
  assert.doesNotMatch(JSON.stringify(proposed), /Cuenta de Ana|0x1|accountId/);
  const again = await ok('propose_live', { shadowId: shadow.shadowId });
  assert.deepEqual([again.requestId, again.existing], [proposed.requestId, true]);
  const { rows: [request] } = await pool.query('SELECT status, bot_id, decision_id, created_by_grant_id FROM live_requests WHERE id = $1', [proposed.requestId]);
  assert.deepEqual(request, { status: 'pending', bot_id: null, decision_id: null, created_by_grant_id: grantId });

  // get_shadows: la lista de la persona y una sola, con estado, huecos y evidencia.
  const listed = await ok('get_shadows');
  assert.deepEqual(listed.items.map(({ shadowId, status }) => [shadowId, status]), [[shadow.shadowId, 'active']]);
  const one = (await ok('get_shadows', { shadowId: shadow.shadowId })).items[0];
  assert.deepEqual(one.gaps, { count: 0, hours: 0, reasons: [] });
  assert.deepEqual(Object.keys(one.evidence).sort(), ['activeDays', 'closedOperations', 'fundingComplete', 'gapHours']);
  assert.equal(one.stoppedByApp, false);
  const gap = (from, hours, reason) => ({ from, to: from + (hours * 3_600_000), missingCandles: hours, reason, detectedAt: from });
  await pool.query(`UPDATE bot_instances SET shadow_state_json = jsonb_set(shadow_state_json, '{gaps}', $2::jsonb) WHERE id = $1`,
    [shadow.shadowId, JSON.stringify([gap(1_000, 2, 'market_silent'), gap(90_000_000, 1, 'source_missing'), gap(99_000_000, 1, 'market_silent')])]);
  assert.deepEqual((await ok('get_shadows', { shadowId: shadow.shadowId })).items[0].gaps, { count: 3, hours: 4, reasons: ['market_silent', 'source_missing'] });
  assert.doesNotMatch(JSON.stringify(listed), /Cuenta de Ana|0x1|accountId/);
  assert.equal((await fails('get_shadows', { shadowId: 1 })).code, 'NOT_FOUND', 'un bot real no es una sombra');

  const stopped = await ok('stop_shadow', { shadowId: shadow.shadowId });
  assert.equal(stopped.status, 'stopped');
  assert.equal(stopped.stoppedByApp, true);
  assert.equal((await ok('stop_shadow', { shadowId: shadow.shadowId })).status, 'stopped', 'repetirla no cambia nada');
  const { rows: [byApp] } = await pool.query(
    `SELECT b.shadow_state_json->'stoppedBy' AS by, g.client_name FROM bot_instances b JOIN agent_grants g ON g.id = $2 WHERE b.id = $1`,
    [shadow.shadowId, grantId]);
  assert.deepEqual(byApp.by, { grantId, app: byApp.client_name }, 'queda qué aplicación la detuvo');

  // Ni la sombra ni la propuesta tocan un bot real: el suyo, tampoco por su id.
  assert.equal((await fails('stop_shadow', { shadowId: 1 })).code, 'NOT_FOUND');
  assert.equal((await fails('propose_live', { shadowId: 1 })).code, 'NOT_FOUND');
  assert.deepEqual(await liveState(pool), before);

  const { rows: audit } = await pool.query('SELECT tool, ok, details_json FROM mcp_audit_log WHERE grant_id = $1 ORDER BY id', [grantId]);
  assert.deepEqual(audit.map(({ tool, ok: done }) => [tool, done]), [
    ['start_shadow', true], ['start_shadow', true], ['start_shadow', false], ['propose_live', true], ['propose_live', true],
    ['stop_shadow', true], ['stop_shadow', true], ['stop_shadow', false], ['propose_live', false],
  ]);
  assert.deepEqual(audit[3].details_json, { shadowId: shadow.shadowId, requestId: proposed.requestId, strategyId: 1, versionId: 1001 });
});

test('stop_shadow espera a una revocación en curso y, revocada la aplicación, no detiene nada', { skip }, async (t) => {
  const { pool, ana, connect } = await start(t);
  const shadowRuntime = require('../src/services/lab/shadow-runtime');
  const { ok, grantId } = await connect(ana, ALL);
  const first = await ok('start_shadow', { versionId: 1001, idempotencyKey: 'r-1', ...SHADOW });
  const own = await shadowRuntime.startShadow(ana, { versionId: 1001, ...SHADOW });

  // La persona la revoca mientras la aplicación la detiene: la detención espera y falla.
  const revoking = await pool.connect();
  try {
    await revoking.query('BEGIN');
    await revoking.query("UPDATE agent_grants SET revoked_at = $2, revoked_reason = 'user' WHERE id = $1", [grantId, Date.now()]);
    const stopping = shadowRuntime.stopShadow(ana, first.shadowId, { agent: { grantId } });
    await new Promise((resolve) => setTimeout(resolve, 150));
    await revoking.query('COMMIT');
    await assert.rejects(stopping, /ya no está conectada/);
  } finally {
    revoking.release();
  }
  const status = async (id) => (await pool.query('SELECT status, shadow_state_json->\'stoppedBy\' AS by FROM bot_instances WHERE id = $1', [id])).rows[0];
  assert.deepEqual(await status(first.shadowId), { status: 'active', by: null });

  // La persona sí puede: sin aplicación, no queda ninguna.
  await shadowRuntime.stopShadow(ana, own.id);
  assert.deepEqual(await status(own.id), { status: 'stopped', by: null });
});

test('stop_shadow solo detiene las sombras que inició esa aplicación: las de la persona y las de otra, no', { skip }, async (t) => {
  const { pool, ana, connect } = await start(t);
  const shadowRuntime = require('../src/services/lab/shadow-runtime');
  const app = await connect(ana, ALL);
  const other = await connect(ana, ALL);
  const mine = await app.ok('start_shadow', { versionId: 1001, idempotencyKey: 'propia', ...SHADOW });
  const theirs = await other.ok('start_shadow', { versionId: 1001, idempotencyKey: 'ajena', ...SHADOW });
  const own = await shadowRuntime.startShadow(ana, { versionId: 1001, ...SHADOW });
  const status = async (id) => (await pool.query('SELECT status FROM bot_instances WHERE id = $1', [id])).rows[0].status;

  for (const id of [own.id, theirs.shadowId]) {
    const error = await app.fails('stop_shadow', { shadowId: id });
    assert.equal(error.code, 'SHADOW_NOT_STARTED_BY_APP');
    assert.match(error.message, /no la inició esta aplicación/);
    assert.equal(await status(id), 'active');
  }
  // Ya detenida por la persona, tampoco: no es suya.
  await shadowRuntime.stopShadow(ana, own.id);
  assert.equal((await app.fails('stop_shadow', { shadowId: own.id })).code, 'SHADOW_NOT_STARTED_BY_APP');
  assert.equal((await app.ok('stop_shadow', { shadowId: mine.shadowId })).status, 'stopped');
  assert.equal(await status(theirs.shadowId), 'active');
});

test('propose_live justo después de un rechazo devuelve el motivo: 24 h sin volver a pedirlo desde la aplicación', { skip }, async (t) => {
  const { ana, connect } = await start(t);
  const liveRequests = require('../src/services/lab/live-requests.service');
  const { ok, fails, grantId } = await connect(ana, ALL);
  const shadow = await ok('start_shadow', { versionId: 1001, idempotencyKey: 'rechazo', ...SHADOW });
  const proposed = await ok('propose_live', { shadowId: shadow.shadowId });
  const reason = 'Todavía pierde en las semanas de poco volumen';
  await liveRequests.rejectLive(ana, proposed.requestId, reason);

  const refused = await fails('propose_live', { shadowId: shadow.shadowId });
  assert.equal(refused.code, 'LIVE_REQUEST_RECENTLY_REJECTED');
  assert.match(refused.message, new RegExp(`«${reason}»`));
  assert.match(refused.message, new RegExp(`solicitud #${proposed.requestId}`));
  // Otra sombra de la misma versión, activo y temporalidad: tampoco.
  const other = await ok('start_shadow', { versionId: 1001, idempotencyKey: 'rechazo-2', ...SHADOW });
  assert.equal((await fails('propose_live', { shadowId: other.shadowId })).code, 'LIVE_REQUEST_RECENTLY_REJECTED');

  // Pasadas 24 h, sí; y la persona, desde la web, en cualquier momento.
  const later = await liveRequests.proposeLive(ana, { shadowId: shadow.shadowId }, { agent: { grantId }, now: Date.now() + 86_400_000 + 1_000 });
  assert.equal(later.existing, false);
  const byPerson = await liveRequests.proposeLive(ana, { shadowId: other.shadowId });
  assert.equal(byPerson.request.status, 'pending');
});

test('el tope de 5 sombras activas es el de la persona: cuentan las suyas y las de sus aplicaciones', { skip }, async (t) => {
  const { ana, beto, connect } = await start(t);
  const shadowRuntime = require('../src/services/lab/shadow-runtime');
  for (let i = 0; i < 3; i += 1) await shadowRuntime.startShadow(ana, { versionId: 1001, ...SHADOW });
  const { ok, fails } = await connect(ana, ALL);
  await ok('start_shadow', { versionId: 1001, idempotencyKey: 'a', ...SHADOW });
  await ok('start_shadow', { versionId: 1001, idempotencyKey: 'b', ...SHADOW });
  const full = await fails('start_shadow', { versionId: 1001, idempotencyKey: 'c', ...SHADOW });
  assert.equal(full.code, 'VALIDATION_ERROR');
  assert.match(full.message, /5 sombras activas/);
  await assert.rejects(shadowRuntime.startShadow(ana, { versionId: 1001, ...SHADOW }), /5 sombras activas/);
  // Repetir una que ya creó no cuenta otra vez; la de otra persona, tampoco.
  await ok('start_shadow', { versionId: 1001, idempotencyKey: 'a', ...SHADOW });
  const stranger = await connect(beto, ALL);
  await stranger.ok('start_shadow', { versionId: 1002, idempotencyKey: 'a', ...SHADOW });
});

/** Todas las rutas de `app`, con :parámetros. Express 4: las de un router montado salen de su regexp. */
function listRoutes(app) {
  const segments = (layer) => {
    if (layer.route) return [];
    if (layer.regexp.fast_slash) return [];
    const match = layer.regexp.source.match(/^\^((?:\\\/[\w-]+)+)\\\/\?\(\?=\\\/\|\$\)$/);
    assert.ok(match, `montaje que no se sabe leer: ${layer.regexp}`);
    return match[1].split('\\/').filter(Boolean);
  };
  const routes = [];
  const walk = (prefix, stack) => {
    for (const layer of stack) {
      if (layer.route) {
        for (const method of Object.keys(layer.route.methods)) routes.push({ method: method.toUpperCase(), path: `/${[...prefix, ...layer.route.path.split('/').filter(Boolean)].join('/')}` });
      } else if (layer.name === 'router' && layer.handle.stack) {
        walk([...prefix, ...segments(layer)], layer.handle.stack);
      }
    }
  };
  walk([], app._router.stack);
  return routes;
}

test('con todos los permisos, un token de aplicación no llega a un bot real por ninguna herramienta ni ruta', { skip }, async (t) => {
  const { pool, ana, connect, raw } = await start(t);
  await withLiveBot(pool, ana);
  const { call, ok, token } = await connect(ana, ALL);
  const shadow = await ok('start_shadow', { versionId: 1001, idempotencyKey: 'sombra', ...SHADOW });
  const { requestId } = await ok('propose_live', { shadowId: shadow.shadowId });
  const before = await liveState(pool);
  const botBefore = (await pool.query('SELECT b::text AS row FROM bot_instances b WHERE id = 1')).rows[0].row;

  // Herramientas: cada una del registro, con lo que más se acerca a un bot real.
  const args = {
    get_strategy_guide: {}, list_strategies: {}, get_strategy: { strategyId: 1 }, get_version: { versionId: 1001 },
    diff_versions: { fromVersionId: 1001, toVersionId: 1001 }, get_experiment: { experimentId: 1 }, compare_runs: { runIds: [1, 2] },
    get_bot_status: { botId: 1 }, create_strategy: { name: 'x', code: LONG }, save_version: { strategyId: 1, code: LONG },
    validate_strategy: { strategyId: 1 }, get_sweep_params: { versionId: 1001 },
    run_experiment: { versionId: 1001, idempotencyKey: 'e', config: PERIOD },
    run_sweep: { versionId: 1001, idempotencyKey: 's', kind: 'sweep', ranges: { period: { values: [10, 20] } }, config: PERIOD },
    cancel_experiment: { experimentId: 1 }, record_decision: { versionId: 1001, decision: 'continuar', reason: 'sigue' },
    start_shadow: { versionId: 1001, idempotencyKey: 'otra', ...SHADOW },
    stop_shadow: { shadowId: 1 }, propose_live: { shadowId: 1 }, get_shadows: { shadowId: 1 },
  };
  assert.deepEqual(Object.keys(args).sort(), CATALOG.map(({ name }) => name).sort(), 'cada herramienta del registro necesita su caso aquí');
  for (const [name, input] of Object.entries(args)) await call(name, input);
  // Ni con argumentos de otra herramienta, ni con una que no existe.
  for (const name of ['approve_live', 'activate_bot', 'create_bot', 'update_bot']) {
    const response = await raw(toolCall(name, { requestId, botId: 1, accountId: 1, confirm: true }), { token });
    assert.notEqual(JSON.stringify(await response.json()).includes('"isError":false'), true, name);
  }
  assert.equal((await call('propose_live', { shadowId: shadow.shadowId, accountId: 1, confirm: true })).data.error.code, 'VALIDATION_ERROR');

  // Rutas: todas las de /api con el token de la aplicación (en una copia sin el límite
  // global, que cortaría antes). Solo se libran las públicas, que no tocan bots.
  const routes = require('../src/routes');
  const { errorHandler } = require('../src/middleware/errorHandler');
  const api = express();
  api.use(express.json());
  api.use('/api', routes);
  api.use(errorHandler);
  const listed = listRoutes(api);
  assert.ok(listed.length > 150, `rutas: ${listed.length}`);
  for (const path of ['/api/lab/live-requests/:id/approve', '/api/bots/:id/activate', '/api/bots']) {
    assert.ok(listed.some((route) => route.path === path), path);
  }
  // Públicas: entrar, el estado del servidor y los precios; /api/dev, solo en desarrollo (en
  // producción no se monta). No se llaman: alguna pide datos fuera. Ninguna es de bots ni del Laboratorio.
  const PUBLIC = /^\/api\/(health|market|dev)(\/|$)|^\/api\/auth\/login$/;
  const server = http.createServer(api);
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => server.close());
  const hit = async (method, path, bearer) => {
    const url = path.replace(/:(\w+)/g, (_, name) => (name === 'id' ? String(requestId) : '1'));
    const response = await fetch(`http://127.0.0.1:${server.address().port}${url}`, {
      method, headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
      ...(method !== 'GET' && { body: JSON.stringify({ accountId: 1, sizeUsd: 10, leverage: 1, maxDailyLossUsd: 5, marginMode: 'cross', stopLossPct: 5, takeProfitPct: null, confirm: true, waiverReason: 'x'.repeat(30) }) }),
    });
    return response.status;
  };
  const reached = [];
  const authService = require('../src/services/auth.service');
  const passwordChecks = t.mock.method(authService, 'confirmPassword', async () => true);
  for (const { method, path } of listed) {
    if (PUBLIC.test(path)) continue;
    const status = await hit(method, path, token);
    if (status !== 401) reached.push(`${method} ${path} → ${status}`);
  }
  assert.deepEqual(reached, [], 'el token de una aplicación no es una sesión en ninguna ruta');
  assert.equal(passwordChecks.mock.callCount(), 0, 'el token de una aplicación no llega a comprobar la contraseña');
  passwordChecks.mock.restore();

  // Control: con las mismas URL y cuerpos, una sesión web de verdad sí llega a los
  // manejadores (no es 401), así que el recorrido de arriba prueba algo. Solo lecturas y
  // un rechazo, que no tocan el bot real. Una basura con forma de token, 401 como el de la app.
  const { issueSession } = authService;
  const session = await issueSession(ana);
  const SAMPLE = [['GET', '/api/bots'], ['GET', '/api/bots/:id'], ['GET', '/api/lab/shadows'], ['GET', '/api/lab/live-requests'],
    ['GET', '/api/lab/live-requests/:id'], ['GET', '/api/strategies']];
  for (const [method, path] of SAMPLE) {
    assert.ok(listed.some((route) => route.method === method && route.path === path), path);
    assert.notEqual(await hit(method, path, session), 401, `con sesión web: ${method} ${path}`);
    assert.equal(await hit(method, path, 'hca_xyz'), 401, `con un token basura: ${method} ${path}`);
  }
  assert.ok(listed.filter(({ path }) => PUBLIC.test(path)).every(({ path }) => !/bots|lab|live|shadow/.test(path)));

  assert.deepEqual(await liveState(pool), before, 'ningún bot real nuevo ni cambiado, ninguna solicitud decidida');
  assert.equal((await pool.query('SELECT b::text AS row FROM bot_instances b WHERE id = 1')).rows[0].row, botBefore);
  assert.equal((await pool.query('SELECT status FROM live_requests WHERE id = $1', [requestId])).rows[0].status, 'pending');
});

test('075: la aplicación que crea una sombra o pide el paso a real es de la misma persona', { skip }, async (t) => {
  const { pool, ana, beto, connect, grant } = await start(t);
  const { ok, grantId } = await connect(ana, ALL);
  const shadow = await ok('start_shadow', { versionId: 1001, idempotencyKey: 'sombra', ...SHADOW });
  const { requestId } = await ok('propose_live', { shadowId: shadow.shadowId });
  const { grantId: betos } = await grant(beto, ALL);
  for (const [table, id] of [['bot_instances', shadow.shadowId], ['live_requests', requestId]]) {
    for (const other of [betos, 99_999]) {
      await assert.rejects(pool.query(`UPDATE ${table} SET created_by_grant_id = $1 WHERE id = $2`, [other, id]), { code: '23503' }, `${table} ${other}`);
    }
  }
  await assert.rejects(pool.query('UPDATE agent_shadows SET grant_id = $1 WHERE bot_id = $2', [betos, shadow.shadowId]), { code: '23503' });
  // Una concesión con algo creado no se borra (se revoca).
  await assert.rejects(pool.query('DELETE FROM agent_grants WHERE id = $1', [grantId]), { code: '23503' });
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM bot_instances WHERE created_by_grant_id = $1', [grantId])).rows[0].n, 1);
});

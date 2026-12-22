/**
 * OAuth de los agentes contra Postgres real (TEST_DATABASE_URL, desechable) y la
 * aplicación entera. `/mcp` es aquí una ruta mínima: la de verdad, en mcp.test.js.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const express = require('express');
const jwt = require('jsonwebtoken');
const { auth, extractWWWAuthenticateParams } = require('@modelcontextprotocol/sdk/client/auth.js');

const app = require('../src/app');
const config = require('../src/config');
const { resolveAgentOauth } = require('../src/config/agent-oauth');
const authService = require('../src/services/auth.service');
const service = require('../src/services/agent-oauth.service');
const repository = require('../src/repositories/agent-oauth.repository');
const { errorHandler } = require('../src/middleware/errorHandler');
const { requireAgent } = require('../src/middleware/mcp-auth.middleware');
const { createSchema } = require('./helpers/pg-schema');

const DATABASE_URL = process.env.TEST_DATABASE_URL;
const skip = !DATABASE_URL && 'TEST_DATABASE_URL no definido';
const REDIRECT = 'http://localhost:43117/callback';
const CHATGPT = 'https://chatgpt.com/connector_platform_oauth_redirect';
const DAY = 24 * 3_600_000;

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');
const pkce = () => {
  const verifier = crypto.randomBytes(32).toString('base64url');
  return { verifier, challenge: crypto.createHash('sha256').update(verifier).digest('base64url') };
};
const sessionOf = (userId) => jwt.sign({ userId, username: `u${userId}`, role: 'user' }, config.jwt.secret, { expiresIn: '5m' });

/** La aplicación en un puerto libre, que es también su dirección pública, y dos usuarios. */
async function start(t) {
  const pool = await createSchema(t, DATABASE_URL);
  await pool.query(`INSERT INTO users(id,username,password_hash,name,role,active,created_at,updated_at)
    VALUES (1,'ana','x','Ana','user',true,1,1),(2,'beto','x','Beto','superuser',true,1,1)`);

  const root = express();
  root.post('/mcp', requireAgent(), (req, res) => res.json(req.agent));
  root.use(app);
  root.use(errorHandler);
  // Como en producción, la IP llega de Nginx: cada petición usa una, para no gastar el cupo.
  app.set('trust proxy', 1);
  const server = http.createServer(root);
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const origin = `http://localhost:${server.address().port}`;
  const original = { ...config.agentOauth };
  Object.assign(config.agentOauth, resolveAgentOauth({ MCP_PUBLIC_URL: origin }, false));
  t.after(async () => {
    Object.assign(config.agentOauth, original);
    await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
  });

  const call = async (url, { method = 'GET', json, form, token, ip = crypto.randomBytes(4).join('.') } = {}) => {
    const response = await fetch(new URL(url, origin), {
      method,
      redirect: 'manual',
      headers: {
        'x-forwarded-for': ip,
        ...(token && { authorization: `Bearer ${token}` }),
        ...(json && { 'content-type': 'application/json' }),
        ...(form && { 'content-type': 'application/x-www-form-urlencoded' }),
      },
      ...(json && { body: JSON.stringify(json) }),
      ...(form && { body: new URLSearchParams(form) }),
    });
    const text = await response.text();
    let body = text;
    try { body = JSON.parse(text); } catch { /* HTML */ }
    return { status: response.status, headers: response.headers, location: response.headers.get('location'), body };
  };
  const register = async (extra = {}, ip = undefined) => (await call('/oauth/register', {
    method: 'POST', ip, json: { client_name: 'Agente', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none', ...extra },
  }));
  const ctx = { pool, origin, resource: `${origin}/mcp`, call, register };

  /** Parámetros de una petición de autorización válida. `undefined` quita uno. */
  ctx.request = (clientId, challenge, extra = {}) => JSON.parse(JSON.stringify({
    response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, state: 'st-1', scope: 'read research',
    code_challenge: challenge, code_challenge_method: 'S256', resource: ctx.resource, ...extra,
  }));
  ctx.authorize = (params) => call(`/oauth/authorize?${new URLSearchParams(params)}`);
  /** Lo que recibe la pantalla de consentimiento. */
  ctx.consentRequest = (location) => {
    const url = new URL(location);
    assert.equal(`${url.origin}${url.pathname}${url.hash}`, `${origin}/autorizar-agente`);
    return Object.fromEntries(url.searchParams);
  };
  /** Sesión como la de un inicio de sesión ahora: con la versión vigente, que sube al cambiar la contraseña. */
  ctx.session = async (userId) => {
    const { rows: [{ tv }] } = await pool.query('SELECT token_version AS tv FROM users WHERE id = $1', [userId]);
    return jwt.sign({ userId, username: `u${userId}`, role: 'user', tv }, config.jwt.secret, { expiresIn: '5m' });
  };
  ctx.preview = async (request, userId = 1) => call('/api/agent-access/consent', { method: 'POST', json: { request }, token: await ctx.session(userId) });
  ctx.decide = async (request, ticket, decision = 'approve', userId = 1) => call('/api/agent-access/consent/decision', {
    method: 'POST', json: { request, ticket, decision }, token: await ctx.session(userId),
  });
  /** Código recién aprobado por `userId`, con lo necesario para canjearlo. */
  ctx.approved = async ({ userId = 1, scope = 'read research', clientName } = {}) => {
    const { body: client } = await register(clientName ? { client_name: clientName } : {});
    const { verifier, challenge } = pkce();
    const { location } = await ctx.authorize(ctx.request(client.client_id, challenge, { scope }));
    const request = ctx.consentRequest(location);
    const { body: { data } } = await ctx.preview(request, userId);
    const { body: decided } = await ctx.decide(request, data.ticket, 'approve', userId);
    const back = new URL(decided.data.redirectTo);
    return {
      clientId: client.client_id,
      back,
      form: {
        grant_type: 'authorization_code', client_id: client.client_id, code: back.searchParams.get('code'),
        redirect_uri: REDIRECT, code_verifier: verifier, resource: ctx.resource,
      },
    };
  };
  ctx.token = (form) => call('/oauth/token', { method: 'POST', form });
  ctx.refresh = (clientId, refreshToken, extra = {}) => ctx.token({
    grant_type: 'refresh_token', client_id: clientId, refresh_token: refreshToken, resource: ctx.resource, ...extra,
  });
  ctx.connect = async (options) => {
    const { clientId, form } = await ctx.approved(options);
    const { status, body } = await ctx.token(form);
    assert.equal(status, 200);
    return { clientId, form, ...body };
  };
  ctx.mcp = (token) => call('/mcp', { method: 'POST', json: {}, token });
  return ctx;
}

/**
 * Lanza `count` peticiones que coinciden de verdad en la misma fila: se bloquea antes
 * y no se suelta hasta que todas esperan. Sin esto llegan de una en una.
 */
async function collide(pool, table, count, send) {
  const blocker = await pool.connect();
  try {
    await blocker.query('BEGIN');
    await blocker.query(`SELECT 1 FROM ${table} FOR UPDATE`);
    const sent = Array.from({ length: count }, send);
    for (let waiting = 0, tries = 0; waiting < count; tries += 1) {
      assert.ok(tries < 200, 'las peticiones no llegaron a coincidir');
      await new Promise((resolve) => { setTimeout(resolve, 25); });
      // Por otra conexión: dentro de la transacción, esta vista no se actualiza.
      const { rows } = await pool.query(
        "SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE $1", [`%${table}%`]);
      waiting = rows[0].n;
    }
    await blocker.query('COMMIT');
    return await Promise.all(sent);
  } finally {
    blocker.release();
  }
}

// ── Descubrimiento ──────────────────────────────────────────────────────────

test('metadatos: dónde está todo, sin anunciar lo que no se ofrece', { skip }, async (t) => {
  const { call, origin, resource } = await start(t);
  for (const url of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) {
    const { status, body } = await call(url);
    assert.equal(status, 200);
    assert.deepEqual([body.resource, body.authorization_servers, body.scopes_supported, body.bearer_methods_supported],
      [resource, [origin], ['read', 'research', 'propose'], ['header']]);
  }
  const { status, body } = await call('/.well-known/oauth-authorization-server');
  assert.equal(status, 200);
  assert.deepEqual(body, {
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/oauth/token`,
    registration_endpoint: `${origin}/oauth/register`,
    revocation_endpoint: `${origin}/oauth/revoke`,
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: ['none'],
    revocation_endpoint_auth_methods_supported: ['none'],
    code_challenge_methods_supported: ['S256'],
    // offline_access: ChatGPT y Claude solo renuevan sin volver a pedir permiso si se anuncia.
    scopes_supported: ['read', 'research', 'propose', 'offline_access'],
    authorization_response_iss_parameter_supported: true,
  });
});

test('la dirección pública sale de la configuración, no de las cabeceras', { skip }, async (t) => {
  const { origin } = await start(t);
  const { port } = new URL(origin);
  const body = await new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: '/.well-known/oauth-authorization-server', headers: { host: 'malo.test', 'x-forwarded-host': 'malo.test', 'x-forwarded-proto': 'https' } }, (res) => {
      let text = '';
      res.on('data', (chunk) => { text += chunk; }).on('end', () => resolve(text));
    }).on('error', reject);
  });
  assert.equal(JSON.parse(body).issuer, origin);
  assert.doesNotMatch(body, /malo/);
});

// ── Flujo completo con el cliente del SDK ────────────────────────────────────

test('flujo completo con el cliente OAuth del SDK, con renovación', { skip }, async (t) => {
  const ctx = await start(t);
  const saved = {};
  const provider = {
    redirectUrl: REDIRECT,
    clientMetadata: { client_name: 'Claude Code', redirect_uris: [REDIRECT], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' },
    state: () => 'estado-sdk',
    clientInformation: () => saved.client,
    saveClientInformation: (value) => { saved.client = value; },
    tokens: () => saved.tokens,
    saveTokens: (value) => { saved.tokens = value; },
    redirectToAuthorization: (url) => { saved.url = url; },
    saveCodeVerifier: (value) => { saved.verifier = value; },
    codeVerifier: () => saved.verifier,
  };
  const denied = await fetch(ctx.resource, { method: 'POST' });
  assert.equal(denied.status, 401);
  const { resourceMetadataUrl, scope } = extractWWWAuthenticateParams(denied);
  assert.equal(scope, 'read');
  const options = { serverUrl: ctx.resource, resourceMetadataUrl, scope: 'read research' };
  assert.equal(await auth(provider, options), 'REDIRECT');

  const { status, location } = await ctx.call(saved.url);
  assert.equal(status, 302);
  const request = ctx.consentRequest(location);
  assert.equal(request.state, 'estado-sdk');
  const { body: { data: shown } } = await ctx.preview(request);
  assert.deepEqual(shown.client, { name: 'Claude Code' });
  assert.deepEqual(shown.redirect, { uri: REDIRECT, host: 'localhost:43117', isLocal: true });
  assert.deepEqual([shown.scopes, shown.user], [['read', 'research'], { name: 'Ana', username: 'ana' }]);

  const { body: { data: { redirectTo } } } = await ctx.decide(request, shown.ticket);
  const back = new URL(redirectTo);
  assert.equal(`${back.origin}${back.pathname}`, REDIRECT);
  assert.deepEqual([back.searchParams.get('iss'), back.searchParams.get('state')], [ctx.origin, 'estado-sdk']);

  assert.equal(await auth(provider, { ...options, authorizationCode: back.searchParams.get('code') }), 'AUTHORIZED');
  assert.deepEqual([saved.tokens.token_type, saved.tokens.expires_in, saved.tokens.scope], ['Bearer', 3600, 'read research']);
  const first = await ctx.mcp(saved.tokens.access_token);
  assert.deepEqual([first.status, first.body], [200, { userId: 1, grantId: first.body.grantId, clientName: 'Claude Code', redirectHost: 'localhost:43117', scopes: ['read', 'research'] }]);

  const before = saved.tokens;
  assert.equal(await auth(provider, options), 'AUTHORIZED');
  assert.notEqual(saved.tokens.refresh_token, before.refresh_token);
  const second = await ctx.mcp(saved.tokens.access_token);
  assert.deepEqual([second.status, second.body.grantId], [200, first.body.grantId]);
});

test('en la base solo hay huellas, con sus caducidades', { skip }, async (t) => {
  const { pool, connect } = await start(t);
  const now = Date.now();
  const { access_token: access, refresh_token: refresh, form } = await connect();
  const { rows } = await pool.query('SELECT * FROM agent_tokens ORDER BY kind');
  assert.deepEqual(rows.map((row) => [row.kind, row.token_hash]), [['access', sha256(access)], ['refresh', sha256(refresh)]]);
  const lifetimes = rows.map((row) => Number(row.expires_at) - Number(row.created_at));
  assert.deepEqual(lifetimes, [3_600_000, 30 * DAY]);
  assert.ok(Number(rows[0].created_at) >= now);
  const { rows: codes } = await pool.query('SELECT * FROM oauth_codes');
  assert.deepEqual([codes[0].code_hash, Number(codes[0].expires_at) - Number(codes[0].created_at)], [sha256(form.code), 60_000]);
  const dump = JSON.stringify([rows, codes, (await pool.query('SELECT * FROM agent_grants')).rows]);
  for (const secret of [access, refresh, form.code]) assert.ok(!dump.includes(secret));
});

// ── Registro ────────────────────────────────────────────────────────────────

test('registro: solo redirecciones de la lista y siempre sin secreto', { skip }, async (t) => {
  const { register, call } = await start(t);
  const ok = await register({ redirect_uris: [CHATGPT, 'https://chatgpt.com/connector/oauth/AbC_12-x', 'https://claude.ai/api/mcp/auth_callback', 'http://127.0.0.1:9/cb', 'http://localhost/callback'], token_endpoint_auth_method: 'client_secret_basic' });
  assert.equal(ok.status, 201);
  assert.deepEqual([ok.body.token_endpoint_auth_method, ok.body.client_secret, ok.body.redirect_uris.length], ['none', undefined, 5]);
  assert.match(ok.headers.get('cache-control'), /no-store/);
  for (const uri of [
    'https://malo.test/cb', `${CHATGPT}/`, `${CHATGPT}?x=1`, 'https://chatgpt.com/connector/oauth/', 'https://chatgpt.com/connector/oauth/a/b',
    'https://chatgpt.com/connector/oauth/../x', 'https://chatgpt.com.malo.test/connector_platform_oauth_redirect', 'http://chatgpt.com/connector_platform_oauth_redirect',
    'http://localhost:80@malo.test/', 'http://localhost.malo.test/', 'http://127.0.0.1:99999/cb', 'http://localhost:1/cb#x', 'http://localhost:1/cb\n', 'https://localhost:1/cb',
    'http://localhost:1\\@malo.test/', 'javascript:alert(1)', '', 5, null,
  ]) {
    const { status, body } = await register({ redirect_uris: [REDIRECT, uri] });
    assert.deepEqual([status, body.error], [400, 'invalid_redirect_uri'], String(uri));
  }
  for (const json of [{}, { redirect_uris: [] }, { redirect_uris: 'x' }, { redirect_uris: Array(11).fill(REDIRECT) }]) {
    assert.equal((await call('/oauth/register', { method: 'POST', json })).body.error, 'invalid_redirect_uri');
  }
});

test('registro: el nombre se limpia y se recorta', { skip }, async (t) => {
  const { register } = await start(t);
  const names = [['  Chat‮GPT\u0000\n  oficial ', 'ChatGPT oficial'], ['x'.repeat(500), 'x'.repeat(80)], ['​', 'Aplicación sin nombre'], [undefined, 'Aplicación sin nombre'], [{ a: 1 }, 'Aplicación sin nombre']];
  names.push(
    ['\u3164', 'Aplicación sin nombre'], ['\u2800\u115F\uFE0F\u034F', 'Aplicación sin nombre'], ['« »', 'Aplicación sin nombre'], ['́́', 'Aplicación sin nombre'],
    ['Chat \u3164 GPT', 'Chat GPT'], [`A${'\u0301'.repeat(79)}B`, 'A\u0301\u0301B'], ['Cañón 2 日本', 'Cañón 2 日本'],
  );
  for (const [given, expected] of names) assert.equal((await register({ client_name: given })).body.client_name, expected, JSON.stringify(given));
});

test('registro: hay un máximo de aplicaciones sin usar y de longitud de las direcciones', { skip }, async (t) => {
  const { pool, register, connect, authorize, request, consentRequest, preview } = await start(t);
  const { clientId } = await connect();
  const long = (length) => REDIRECT.padEnd(length, 'a');
  assert.equal((await register({ redirect_uris: [long(512)] })).status, 201);
  assert.equal((await register({ redirect_uris: [long(513)] })).body.error, 'invalid_redirect_uri');

  const fill = (createdAt) => pool.query(`INSERT INTO oauth_clients SELECT 'lleno-' || i, 'x', '{http://localhost/cb}', $1 FROM generate_series(1, 1000) i`, [createdAt]);
  await fill(Date.now());
  const full = await register();
  assert.deepEqual([full.status, full.body.error], [429, 'temporarily_unavailable']);
  // Las de hace más de una hora ceden el sitio: llenarlo no deja fuera a nadie mucho tiempo.
  await pool.query("UPDATE oauth_clients SET created_at = $1 WHERE id LIKE 'lleno-%' OR id = $2", [Date.now() - (61 * 60_000), clientId]);
  // Una que se registró hace rato y cuya persona está ahora decidiendo no se borra.
  await pool.query("UPDATE oauth_clients SET created_at = $1 WHERE id = 'lleno-7'", [Date.now() - (61 * 60_000)]);
  await pool.query("UPDATE oauth_clients SET redirect_uris = $1 WHERE id IN ('lleno-7', 'lleno-8')", [[REDIRECT]]);
  const { location } = await authorize(request('lleno-7', pkce().challenge));
  assert.equal((await preview(consentRequest(location))).status, 200);
  // Pedir la autorización sin sesión no basta: la pantalla no la ha visto nadie.
  assert.equal((await authorize(request('lleno-8', pkce().challenge))).status, 302);
  assert.equal((await register()).status, 201);
  const { rows } = await pool.query("SELECT count(*) FILTER (WHERE id LIKE 'lleno-%')::int AS old, count(*) FILTER (WHERE id = $1)::int AS used FROM oauth_clients", [clientId]);
  assert.deepEqual(rows, [{ old: 1, used: 1 }]);
});

test('pedir autorizaciones sin sesión no mantiene vivas las aplicaciones sin usar', { skip }, async (t) => {
  const { pool, register, authorize, request } = await start(t);
  await pool.query(`INSERT INTO oauth_clients SELECT 'basura-' || i, 'x', $1, $2 FROM generate_series(1, 1000) i`, [[REDIRECT], Date.now() - 8 * DAY]);
  for (const id of ['basura-1', 'basura-500', 'basura-1000']) assert.equal((await authorize(request(id, pkce().challenge))).status, 302);
  const { rows: [{ touched }] } = await pool.query('SELECT count(last_authorize_at)::int AS touched FROM oauth_clients');
  assert.equal(touched, 0, 'sin sesión no se marca');
  await service.purgeExpired();
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM oauth_clients WHERE id LIKE 'basura-%'")).rows[0].n, 0);
  assert.equal((await register()).status, 201, 'se puede volver a registrar');
});

test('el registro de lo que hacen los agentes se guarda 90 días', { skip }, async (t) => {
  const ctx = await start(t);
  await ctx.connect();
  const { rows: [{ id: grantId }] } = await ctx.pool.query('SELECT id FROM agent_grants');
  const now = Date.now();
  const ages = { viejo: 91 * DAY, justo: 89 * DAY, hoy: 0 };
  for (const [tool, age] of Object.entries(ages)) {
    await ctx.pool.query('INSERT INTO mcp_audit_log (user_id, grant_id, tool, ok, created_at) VALUES (1, $1, $2, true, $3)', [grantId, tool, now - age]);
  }
  await service.purgeExpired(now);
  const { rows } = await ctx.pool.query('SELECT tool FROM mcp_audit_log ORDER BY id');
  assert.deepEqual(rows.map(({ tool }) => tool), ['justo', 'hoy']);
});

test('registro: cupo por IP, y las aplicaciones sin usar caducan', { skip }, async (t) => {
  const { pool, register, connect } = await start(t);
  const { clientId } = await connect();
  const { body: { client_id: unused } } = await register();
  await pool.query('UPDATE oauth_clients SET created_at = $1', [Date.now() - 8 * DAY]);
  const { body: { client_id: fresh } } = await register();
  await service.purgeExpired();
  const { rows } = await pool.query('SELECT id FROM oauth_clients');
  assert.deepEqual(rows.map((row) => row.id).sort(), [clientId, fresh].sort());
  assert.ok(unused);

  const statuses = [];
  for (let i = 0; i < 21; i += 1) statuses.push((await register({}, '198.51.100.7')).status);
  assert.deepEqual([new Set(statuses.slice(0, 20)), statuses[20]], [new Set([201]), 429]);
  assert.equal((await register({}, '198.51.100.8')).status, 201);
  // En IPv6, una sola conexión suele tener un /48 entero: el cupo es de todo el /48.
  for (let i = 0; i < 20; i += 1) assert.equal((await register({}, `2001:db8:1:${(i * 256).toString(16)}::1`)).status, 201);
  assert.equal((await register({}, '2001:db8:1:ff00::9')).status, 429);
  assert.equal((await register({}, '2001:db8:2::1')).status, 201);
});

// ── Autorización ────────────────────────────────────────────────────────────

test('sin aplicación o dirección de vuelta fiables, nunca se redirige', { skip }, async (t) => {
  const ctx = await start(t);
  const { body: { client_id: id } } = await ctx.register();
  const { challenge } = pkce();
  const cases = [
    { client_id: 'otra' }, { client_id: undefined }, { redirect_uri: undefined }, { redirect_uri: 'https://malo.test/cb' },
    { redirect_uri: CHATGPT }, // de la lista, pero no es la que registró
    { redirect_uri: 'http://localhost:43117/otra' }, { redirect_uri: 'http://127.0.0.1:43117/callback' },
  ];
  for (const extra of cases) {
    const { status, location, headers, body } = await ctx.authorize(ctx.request(id, challenge, extra));
    assert.deepEqual([status, location], [400, null], JSON.stringify(extra));
    assert.match(headers.get('content-security-policy'), /frame-ancestors 'none'/);
    assert.equal(headers.get('x-frame-options'), 'DENY');
    assert.doesNotMatch(body, /malo|otra/);
  }
  const twice = await ctx.call(`/oauth/authorize?${new URLSearchParams(ctx.request(id, challenge))}&redirect_uri=${encodeURIComponent('https://malo.test')}`);
  assert.deepEqual([twice.status, twice.location], [400, null]);
  // RFC 8252: en el propio equipo, el puerto cambia en cada conexión.
  const { location } = await ctx.authorize(ctx.request(id, challenge, { redirect_uri: 'http://localhost:50001/callback' }));
  assert.equal(ctx.consentRequest(location).redirect_uri, 'http://localhost:50001/callback');
});

test('los demás fallos vuelven a la aplicación con su error, state e iss exactos', { skip }, async (t) => {
  const ctx = await start(t);
  const { body: { client_id: id } } = await ctx.register();
  const { challenge } = pkce();
  const cases = [
    [{ code_challenge: undefined }, 'invalid_request'], [{ code_challenge_method: 'plain' }, 'invalid_request'], [{ code_challenge_method: undefined }, 'invalid_request'],
    [{ code_challenge: 'corto' }, 'invalid_request'], [{ response_type: 'token' }, 'unsupported_response_type'], [{ response_type: undefined }, 'invalid_request'],
    [{ resource: undefined }, 'invalid_target'], [{ resource: `${ctx.origin}/otro` }, 'invalid_target'], [{ resource: `${ctx.resource}#x` }, 'invalid_target'],
    [{ scope: 'read approve' }, 'invalid_scope'], [{ scope: 'admin' }, 'invalid_scope'],
  ];
  for (const [extra, error] of cases) {
    const { status, location } = await ctx.authorize(ctx.request(id, challenge, extra));
    const url = new URL(location);
    assert.deepEqual([status, `${url.origin}${url.pathname}`, url.searchParams.get('error'), url.searchParams.get('state'), url.searchParams.get('iss'), url.searchParams.get('code')],
      [302, REDIRECT, error, 'st-1', ctx.origin, null], JSON.stringify(extra));
  }
  const repeated = await ctx.call(`/oauth/authorize?${new URLSearchParams(ctx.request(id, challenge))}&resource=${encodeURIComponent(ctx.resource)}`);
  assert.equal(new URL(repeated.location).searchParams.get('error'), 'invalid_request');
});

test('permisos: sin pedir ninguno se ofrece leer; investigar y proponer incluyen leer', { skip }, async (t) => {
  const ctx = await start(t);
  const { body: { client_id: id } } = await ctx.register();
  const { challenge } = pkce();
  for (const [scope, expected] of [[undefined, 'read'], ['', 'read'], ['research', 'read research'], ['research read read', 'read research'],
    ['offline_access', 'read'], ['research offline_access', 'read research'],
    // Proponer pasar a real no exige investigar: puede proponer una sombra de la persona.
    ['propose', 'read propose'], ['propose research', 'read research propose']]) {
    const { location } = await ctx.authorize(ctx.request(id, challenge, { scope }));
    assert.equal(ctx.consentRequest(location).scope, expected);
  }
});

// ── Consentimiento ──────────────────────────────────────────────────────────

test('consentir exige sesión web, también frente a un token de agente', { skip }, async (t) => {
  const ctx = await start(t);
  const { access_token: token } = await ctx.connect();
  for (const url of ['/api/agent-access/consent', '/api/agent-access/consent/decision']) {
    assert.equal((await ctx.call(url, { method: 'POST', json: {} })).status, 401);
    assert.equal((await ctx.call(url, { method: 'POST', json: {}, token })).status, 401);
  }
});

test('una petición incompleta o alterada se explica en español', { skip }, async (t) => {
  const ctx = await start(t);
  const { body: { client_id: id } } = await ctx.register();
  for (const request of [{}, ctx.request('otra', pkce().challenge), ctx.request(id, 'corto'), ctx.request(id, pkce().challenge, { scope: 'live' })]) {
    const { status, body } = await ctx.preview(request);
    assert.deepEqual([status, body.error], [400, 'La petición de acceso no es válida. Vuelve a la aplicación y conéctala otra vez.']);
  }
});

test('rechazar vuelve con access_denied, state e iss, y no deja nada', { skip }, async (t) => {
  const ctx = await start(t);
  const { body: { client_id: id } } = await ctx.register();
  const request = ctx.consentRequest((await ctx.authorize(ctx.request(id, pkce().challenge))).location);
  const { body: { data } } = await ctx.preview(request);
  const { body } = await ctx.decide(request, data.ticket, 'deny');
  const back = new URL(body.data.redirectTo);
  assert.deepEqual([back.searchParams.get('error'), back.searchParams.get('state'), back.searchParams.get('iss')], ['access_denied', 'st-1', ctx.origin]);
  assert.equal((await ctx.pool.query('SELECT 1 FROM oauth_codes')).rowCount, 0);
});

test('solo se aprueba lo que se enseñó, quien lo vio, a tiempo y una vez', { skip }, async (t) => {
  const ctx = await start(t);
  const { body: { client_id: id } } = await ctx.register();
  const read = ctx.request(id, pkce().challenge, { scope: 'read' });
  const { body: { data: { ticket } } } = await ctx.preview(read);
  const attempts = {
    'sin justificante': [read, undefined], 'inventado': [read, 'a.b.c'], 'más permisos': [{ ...read, scope: 'read research' }, ticket],
    'otro puerto': [{ ...read, redirect_uri: 'http://localhost:1/callback' }, ticket], 'otro state': [{ ...read, state: 'x' }, ticket],
    'otro reto': [{ ...read, code_challenge: pkce().challenge }, ticket],
  };
  for (const [name, [request, given]] of Object.entries(attempts)) assert.equal((await ctx.decide(request, given)).status, 400, name);
  assert.equal((await ctx.decide(read, ticket, 'approve', 2)).status, 400, 'otra persona');
  assert.equal((await ctx.decide(read, ticket, 'quizá')).status, 400);

  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 11 * 60_000 });
  assert.equal((await ctx.decide(read, ticket)).body.code, 'CONSENT_EXPIRED');
  t.mock.timers.reset();
  assert.equal((await ctx.pool.query('SELECT 1 FROM oauth_codes')).rowCount, 0);

  const results = await Promise.all([ctx.decide(read, ticket), ctx.decide(read, ticket)]);
  assert.deepEqual(results.map(({ status }) => status).sort(), [200, 409]);
  assert.equal((await ctx.pool.query('SELECT 1 FROM oauth_codes')).rowCount, 1);
});

// ── Canje ───────────────────────────────────────────────────────────────────

test('el canje comprueba aplicación, redirección, PKCE, recurso y caducidad', { skip }, async (t) => {
  const ctx = await start(t);
  const { form } = await ctx.approved();
  const { body: { client_id: other } } = await ctx.register();
  const cases = [
    [{ client_id: undefined }, 400, 'invalid_request'], [{ client_id: 'otra' }, 401, 'invalid_client'], [{ client_id: other }, 400, 'invalid_grant'],
    [{ redirect_uri: 'http://localhost:1/callback' }, 400, 'invalid_grant'], [{ redirect_uri: undefined }, 400, 'invalid_request'],
    [{ code_verifier: pkce().verifier }, 400, 'invalid_grant'], [{ code_verifier: undefined }, 400, 'invalid_request'],
    [{ resource: undefined }, 400, 'invalid_target'], [{ resource: `${ctx.origin}/otro` }, 400, 'invalid_target'],
    [{ code: 'x' }, 400, 'invalid_grant'], [{ grant_type: 'password' }, 400, 'unsupported_grant_type'], [{ grant_type: 'constructor' }, 400, 'unsupported_grant_type'], [{ grant_type: undefined }, 400, 'invalid_request'],
  ];
  for (const [extra, status, error] of cases) {
    const result = await ctx.token(JSON.parse(JSON.stringify({ ...form, ...extra })));
    assert.deepEqual([result.status, result.body.error], [status, error], JSON.stringify(extra));
    assert.match(result.headers.get('cache-control'), /no-store/);
  }
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 61_000 });
  assert.equal((await ctx.token(form)).body.error, 'invalid_grant');
  t.mock.timers.reset();
  assert.equal((await ctx.token(form)).status, 200);
});

test('un código usado dos veces revoca lo emitido', { skip }, async (t) => {
  const ctx = await start(t);
  const { form, clientId, access_token: access, refresh_token: refresh } = await ctx.connect();
  assert.equal((await ctx.mcp(access)).status, 200);
  assert.equal((await ctx.token(form)).body.error, 'invalid_grant');
  assert.equal((await ctx.mcp(access)).status, 401);
  assert.equal((await ctx.refresh(clientId, refresh)).body.error, 'invalid_grant');
});

test('el mismo código a la vez: uno como mucho lo canjea, y queda revocado', { skip }, async (t) => {
  const ctx = await start(t);
  const { form } = await ctx.approved();
  const results = await collide(ctx.pool, 'oauth_codes', 4, () => ctx.token(form));
  const winners = results.filter(({ status }) => status === 200);
  assert.equal(winners.length, 1);
  assert.ok(results.filter((result) => result !== winners[0]).every(({ body }) => body.error === 'invalid_grant'));
  assert.equal((await ctx.mcp(winners[0].body.access_token)).status, 401);
  const { rows } = await ctx.pool.query('SELECT revoked_reason FROM agent_grants');
  assert.deepEqual(rows, [{ revoked_reason: 'code_reused' }]);
});

// ── Renovación ──────────────────────────────────────────────────────────────

test('renovar rota el token; repetir el viejo revoca la concesión', { skip }, async (t) => {
  const ctx = await start(t);
  const { clientId, refresh_token: old } = await ctx.connect();
  const { status, body: fresh } = await ctx.refresh(clientId, old);
  assert.equal(status, 200);
  assert.equal((await ctx.mcp(fresh.access_token)).status, 200);
  assert.equal((await ctx.refresh(clientId, old)).body.error, 'invalid_grant');
  assert.equal((await ctx.mcp(fresh.access_token)).status, 401);
  assert.equal((await ctx.refresh(clientId, fresh.refresh_token)).body.error, 'invalid_grant');
});

test('la misma renovación a la vez: una como mucho, y queda revocada', { skip }, async (t) => {
  const ctx = await start(t);
  const { clientId, refresh_token: old } = await ctx.connect();
  const results = await collide(ctx.pool, 'agent_tokens', 4, () => ctx.refresh(clientId, old));
  const winners = results.filter(({ status }) => status === 200);
  assert.equal(winners.length, 1);
  assert.equal((await ctx.mcp(winners[0].body.access_token)).status, 401);
  const { rows } = await ctx.pool.query('SELECT revoked_reason FROM agent_grants');
  assert.deepEqual(rows, [{ revoked_reason: 'refresh_reused' }]);
  assert.equal((await ctx.refresh(clientId, winners[0].body.refresh_token)).body.error, 'invalid_grant');
});

test('renovar: ni con otra aplicación, ni para otro recurso, ni con más permisos, ni caducada', { skip }, async (t) => {
  const ctx = await start(t);
  const { clientId, access_token: access, refresh_token: refresh } = await ctx.connect({ scope: 'read research' });
  const { body: { client_id: other } } = await ctx.register();
  assert.equal((await ctx.refresh(other, refresh)).body.error, 'invalid_grant');
  assert.equal((await ctx.refresh(clientId, access)).body.error, 'invalid_grant');
  assert.equal((await ctx.refresh(clientId, refresh, { resource: 'https://otro.test/mcp' })).body.error, 'invalid_target');
  assert.equal((await ctx.refresh(clientId, refresh, { scope: 'read propose' })).body.error, 'invalid_scope');
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 30 * DAY + 1_000 });
  assert.equal((await ctx.refresh(clientId, refresh)).body.error, 'invalid_grant');
  t.mock.timers.reset();
  // Con menos permisos, el token de acceso sale con esos; la concesión los conserva.
  const { body } = await ctx.refresh(clientId, refresh, { scope: 'read offline_access' });
  assert.equal(body.scope, 'read');
  assert.deepEqual((await ctx.mcp(body.access_token)).body.scopes, ['read']);
  assert.equal((await ctx.refresh(clientId, body.refresh_token)).body.scope, 'read research');
});

// ── Uso del token ───────────────────────────────────────────────────────────

test('401 en /mcp sin token, con uno malo o con una sesión web', { skip }, async (t) => {
  const ctx = await start(t);
  const { refresh_token: refresh, access_token: access } = await ctx.connect();
  const base = `Bearer resource_metadata="${ctx.origin}/.well-known/oauth-protected-resource/mcp", scope="read"`;
  const none = await ctx.mcp();
  assert.deepEqual([none.status, none.headers.get('www-authenticate')], [401, base]);
  for (const bad of [sessionOf(1), 'x', refresh, `${access}x`]) {
    const { status, headers } = await ctx.mcp(bad);
    assert.equal(status, 401);
    assert.ok(headers.get('www-authenticate').startsWith(`${base}, error="invalid_token"`));
  }
  assert.equal((await ctx.call(`/mcp?access_token=${access}`, { method: 'POST', json: {} })).status, 401);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 3_601_000 });
  assert.equal((await ctx.mcp(access)).status, 401);
});

test('un token de agente no abre nada en /api', { skip }, async (t) => {
  const ctx = await start(t);
  const { access_token: access, refresh_token: refresh } = await ctx.connect({ userId: 2 });
  for (const token of [access, refresh]) {
    for (const url of ['/api/auth/me', '/api/lab/experiments', '/api/users', '/api/settings/wallet', '/api/agent-access/grants']) {
      assert.equal((await ctx.call(url, { token })).status, 401, url);
    }
    await assert.rejects(authService.validateSessionToken(token), { status: 401 }); // la misma puerta usa el WebSocket
  }
});

test('un usuario desactivado pierde el acceso al momento', { skip }, async (t) => {
  const ctx = await start(t);
  const { clientId, access_token: access, refresh_token: refresh } = await ctx.connect();
  const pending = await ctx.approved();
  await authService.setActive(1, false);
  assert.equal((await ctx.mcp(access)).status, 401);
  assert.equal(await service.verifyAccessToken(access), null);
  assert.equal((await ctx.refresh(clientId, refresh)).body.error, 'invalid_grant');
  assert.equal((await ctx.token(pending.form)).body.error, 'invalid_grant');
});

test('cambiar la contraseña o desactivar a la persona desconecta sus agentes; otros cambios no', { skip }, async (t) => {
  const ctx = await start(t);
  const other = await ctx.connect({ userId: 2 });
  const reasons = async () => (await ctx.pool.query('SELECT revoked_reason AS r FROM agent_grants WHERE user_id = 1 ORDER BY id')).rows.map(({ r }) => r);

  const first = await ctx.connect();
  const pending = await ctx.approved();
  await authService.updateUser(1, { name: 'Ana María' });
  assert.equal((await ctx.mcp(first.access_token)).status, 200);
  await authService.updateUser(1, { password: 'otra-clave' });
  assert.equal((await ctx.mcp(first.access_token)).status, 401);
  assert.equal((await ctx.refresh(first.clientId, first.refresh_token)).body.error, 'invalid_grant');
  assert.equal((await ctx.token(pending.form)).body.error, 'invalid_grant', 'un código aprobado antes tampoco vale');

  const second = await ctx.connect();
  await authService.setActive(1, false);
  await authService.setActive(1, true);
  assert.equal((await ctx.mcp(second.access_token)).status, 401, 'reactivar no las devuelve');
  assert.deepEqual(await reasons(), ['password_changed', 'user_deactivated']);
  assert.equal((await ctx.mcp(other.access_token)).status, 200);
});

test('si la revocación falla, la contraseña no cambia', { skip }, async (t) => {
  const { pool } = await start(t);
  await pool.query('ALTER TABLE agent_grants RENAME TO otra');
  await assert.rejects(authService.updateUser(1, { password: 'otra-clave' }));
  assert.equal((await pool.query('SELECT password_hash AS h FROM users WHERE id = 1')).rows[0].h, 'x');
});

test('un canje que coincide con el cambio de contraseña no deja una conexión viva', { skip }, async (t) => {
  const ctx = await start(t);
  const { form } = await ctx.approved();
  const blocker = await ctx.pool.connect();
  let exchange;
  try {
    // El cambio de contraseña, a medias: la persona bloqueada y lo demás sin hacer.
    await blocker.query('BEGIN');
    await blocker.query("UPDATE users SET password_hash = 'nueva' WHERE id = 1");
    exchange = ctx.token(form);
    for (let waiting = 0, tries = 0; waiting < 1; tries += 1) {
      assert.ok(tries < 200, 'el canje no esperó');
      await new Promise((resolve) => { setTimeout(resolve, 25); });
      ({ rows: [{ waiting }] } = await ctx.pool.query("SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%users%'"));
    }
    await repository.revokeUserGrants(blocker, 1, 'password_changed', Date.now());
    await blocker.query('COMMIT');
  } finally {
    blocker.release();
  }
  assert.equal((await exchange).body.error, 'invalid_grant');
  assert.equal((await ctx.pool.query('SELECT count(*)::int AS n FROM agent_grants WHERE revoked_at IS NULL')).rows[0].n, 0);
});

test('emergencia: revocar todo deja sin valor cada token, renovación y código aprobado, también los que coinciden', { skip }, async (t) => {
  const ctx = await start(t);
  const connected = [await ctx.connect(), await ctx.connect({ userId: 2 })];
  const pending = [await ctx.approved(), await ctx.approved({ userId: 2 }), await ctx.approved()];
  assert.deepEqual(await repository.countLive(Date.now()), { grants: 2, codes: 3 });

  // Tres canjes a la vez que la revocación: ganen o pierdan, ninguno deja una conexión viva.
  const outcomes = await collide(ctx.pool, 'oauth_codes', 4, (_, i) => (i < 3 ? ctx.token(pending[i].form) : service.revokeAllGrants()));
  const exchanged = outcomes.slice(0, 3);
  for (const { status, body } of exchanged) assert.ok(status === 200 || body.error === 'invalid_grant', JSON.stringify(body));
  assert.equal(outcomes[3], 2 + exchanged.filter(({ status }) => status === 200).length);

  const issued = exchanged.filter(({ status }) => status === 200).map(({ body }) => ({ ...body, clientId: null }));
  for (const [i, tokens] of [...connected, ...issued].entries()) {
    assert.equal((await ctx.mcp(tokens.access_token)).status, 401, `acceso ${i}`);
    assert.equal(await service.verifyAccessToken(tokens.access_token), null);
  }
  for (const { clientId, refresh_token: refresh } of connected) assert.equal((await ctx.refresh(clientId, refresh)).body.error, 'invalid_grant');
  for (const [i, { status }] of exchanged.entries()) {
    if (status === 200) assert.equal((await ctx.refresh(pending[i].clientId, exchanged[i].body.refresh_token)).body.error, 'invalid_grant');
    else assert.equal((await ctx.token(pending[i].form)).body.error, 'invalid_grant');
  }
  assert.deepEqual(await repository.countLive(Date.now()), { grants: 0, codes: 0 });
  const { rows } = await ctx.pool.query('SELECT DISTINCT revoked_reason AS r FROM agent_grants');
  assert.deepEqual(rows, [{ r: 'emergency' }]);

  // No cierra la puerta: la persona puede volver a conectar.
  const again = await ctx.connect();
  assert.equal((await ctx.mcp(again.access_token)).status, 200);
});

test('volver a conectar la misma aplicación sustituye la conexión anterior', { skip }, async (t) => {
  const ctx = await start(t);
  const { body: { client_id: clientId } } = await ctx.register();
  /** Otra conexión de la misma aplicación, con el puerto que toque. */
  const connect = async (redirectUri, userId = 1) => {
    const { verifier, challenge } = pkce();
    const { location } = await ctx.authorize(ctx.request(clientId, challenge, { redirect_uri: redirectUri }));
    const request = ctx.consentRequest(location);
    const { body: { data } } = await ctx.preview(request, userId);
    const { body: decided } = await ctx.decide(request, data.ticket, 'approve', userId);
    return (await ctx.token({
      grant_type: 'authorization_code', client_id: clientId, code: new URL(decided.data.redirectTo).searchParams.get('code'),
      redirect_uri: redirectUri, code_verifier: verifier, resource: ctx.resource,
    })).body;
  };
  const first = await connect(REDIRECT);
  const theirs = await connect(REDIRECT, 2);
  const second = await connect('http://localhost:55555/callback');
  assert.equal((await ctx.mcp(first.access_token)).status, 401);
  assert.equal((await ctx.mcp(second.access_token)).status, 200);
  assert.equal((await ctx.mcp(theirs.access_token)).status, 200);
  assert.equal((await service.listGrants(1)).length, 1);
  const { rows } = await ctx.pool.query('SELECT revoked_reason AS r FROM agent_grants WHERE user_id = 1 ORDER BY id');
  assert.deepEqual(rows, [{ r: 'replaced' }, { r: null }]);
});

test('renovar: 30 por hora y conexión; pasarse no gasta el token ni vuelve a pedir permiso', { skip }, async (t) => {
  const ctx = await start(t);
  const { clientId, ...tokens } = await ctx.connect();
  let current = tokens.refresh_token;
  for (let i = 0; i < 30; i += 1) {
    const { status, body } = await ctx.refresh(clientId, current);
    assert.equal(status, 200, `renovación ${i + 1}`);
    current = body.refresh_token;
  }
  const limited = await ctx.refresh(clientId, current);
  assert.deepEqual([limited.status, limited.body.error], [429, 'temporarily_unavailable']);

  // El cliente oficial lo cuenta como un fallo pasajero, sin abrir el navegador.
  let redirected = false;
  const provider = {
    redirectUrl: REDIRECT, clientMetadata: { redirect_uris: [REDIRECT] }, clientInformation: () => ({ client_id: clientId }),
    tokens: () => ({ access_token: 'x', token_type: 'Bearer', refresh_token: current }),
    saveTokens() {}, saveCodeVerifier() {}, codeVerifier: () => 'x', redirectToAuthorization: () => { redirected = true; },
  };
  await assert.rejects(auth(provider, { serverUrl: ctx.resource }));
  assert.equal(redirected, false);

  await ctx.pool.query('UPDATE agent_tokens SET used_at = used_at - 3600001');
  assert.equal((await ctx.refresh(clientId, current)).status, 200, 'pasada la hora, el mismo token vale');
  assert.equal((await ctx.refresh(clientId, tokens.refresh_token)).body.error, 'invalid_grant');
  assert.equal((await ctx.pool.query('SELECT revoked_reason AS r FROM agent_grants')).rows[0].r, 'refresh_reused', 'la repetición se sigue notando');
});

test('límite propio de OAuth por IP, con su formato y aparte del general', { skip }, async (t) => {
  const { call } = await start(t);
  const ip = '203.0.113.77';
  for (let i = 0; i < 100; i += 1) await call('/', { ip });
  assert.equal((await call('/', { ip })).status, 429);
  const statuses = [];
  for (let i = 0; i < 121; i += 1) statuses.push((await call(i % 2 ? '/OAuth/token' : '/oauth/token', { ip, method: 'POST', form: {} })).status);
  assert.deepEqual([new Set(statuses.slice(0, 120)), statuses[120]], [new Set([400]), 429]);
  const limited = await call('/oauth/token', { ip, method: 'POST', form: {} });
  assert.equal(limited.body.error, 'temporarily_unavailable');
  assert.ok(Number(limited.headers.get('retry-after')) > 0);
});

test('un token para otra dirección pública deja de valer', { skip }, async (t) => {
  const ctx = await start(t);
  const { access_token: access, refresh_token: refresh, clientId } = await ctx.connect();
  await ctx.pool.query("UPDATE agent_grants SET resource = 'https://antes.test/mcp'");
  assert.equal((await ctx.mcp(access)).status, 401);
  assert.equal((await ctx.refresh(clientId, refresh)).body.error, 'invalid_grant');
});

test('un fallo de la base no se confunde con un token malo', { skip }, async (t) => {
  const ctx = await start(t);
  const { access_token: access } = await ctx.connect();
  t.mock.method(require('../src/db'), 'query', async () => { throw new Error('sin base'); });
  assert.equal((await ctx.mcp(access)).status, 500);
});

// ── Concesiones ─────────────────────────────────────────────────────────────

test('estado para Ajustes: la dirección del MCP, o que está apagado, sin el motivo', { skip }, async (t) => {
  const ctx = await start(t);
  const status = () => ctx.call('/api/agent-access/status', { token: sessionOf(1) });
  assert.equal((await ctx.call('/api/agent-access/status')).status, 401);
  assert.deepEqual((await status()).body, { success: true, data: { enabled: true, url: ctx.resource } });
  const before = { ...config.agentOauth };
  t.after(() => Object.assign(config.agentOauth, before));
  Object.assign(config.agentOauth, resolveAgentOauth({}, true));
  assert.deepEqual((await status()).body, { success: true, data: { enabled: false, url: null } });
});

test('ver y revocar las propias; las ajenas, como si no existieran', { skip }, async (t) => {
  const ctx = await start(t);
  const mine = await ctx.connect({ clientName: 'ChatGPT' });
  const theirs = await ctx.connect({ userId: 2, clientName: 'Claude' });
  await ctx.mcp(mine.access_token);
  const { body: { data } } = await ctx.call('/api/agent-access/grants', { token: sessionOf(1) });
  assert.equal(data.length, 1);
  const [grant] = data;
  assert.deepEqual([grant.clientName, grant.scopes, grant.redirectHost, typeof grant.createdAt, typeof grant.lastUsedAt], ['ChatGPT', ['read', 'research'], 'localhost:43117', 'number', 'number']);

  const [{ id: foreign }] = await service.listGrants(2);
  const remove = (id, userId) => ctx.call(`/api/agent-access/grants/${id}`, { method: 'DELETE', token: sessionOf(userId) });
  assert.equal((await remove(foreign, 1)).status, 404);
  assert.equal((await remove(grant.id, 2)).status, 404); // tampoco un superuser
  assert.equal((await remove(999_999, 1)).status, 404);
  assert.equal((await remove(99_999_999_999, 1)).status, 404);
  assert.equal((await remove('x', 1)).status, 400);
  assert.equal((await ctx.mcp(mine.access_token)).status, 200);

  assert.equal((await remove(grant.id, 1)).status, 200);
  assert.equal((await ctx.mcp(mine.access_token)).status, 401);
  assert.equal((await ctx.refresh(mine.clientId, mine.refresh_token)).body.error, 'invalid_grant');
  assert.deepEqual(await service.listGrants(1), []);
  assert.equal((await remove(grant.id, 1)).status, 404);
  assert.equal((await ctx.mcp(theirs.access_token)).status, 200);
});

test('una conexión que ya no puede renovarse no sale en la lista', { skip }, async (t) => {
  const ctx = await start(t);
  await ctx.connect();
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 31 * DAY });
  assert.deepEqual(await service.listGrants(1), []);
});

test('la aplicación se desconecta sola; otra no puede hacerlo por ella', { skip }, async (t) => {
  const ctx = await start(t);
  const { body: { client_id: other } } = await ctx.register();
  for (const kind of ['access_token', 'refresh_token']) {
    const tokens = await ctx.connect();
    const revoke = (clientId, token) => ctx.call('/oauth/revoke', { method: 'POST', form: { client_id: clientId, token } });
    assert.equal((await revoke(other, tokens[kind])).status, 200);
    assert.equal((await ctx.mcp(tokens.access_token)).status, 200);
    assert.equal((await revoke(tokens.clientId, 'inventado')).status, 200);
    assert.equal((await revoke(tokens.clientId, tokens[kind])).status, 200);
    assert.equal((await ctx.mcp(tokens.access_token)).status, 401);
  }
});

// ── Registros y cuerpos ─────────────────────────────────────────────────────

test('ningún secreto en los registros', { skip }, async (t) => {
  const lines = [];
  for (const method of ['log', 'warn', 'error']) t.mock.method(console, method, (...args) => lines.push(args.join(' ')));
  const ctx = await start(t);
  const { form, clientId, ...tokens } = await ctx.connect();
  await ctx.mcp(tokens.access_token);
  await ctx.call('/api/auth/me', { token: tokens.access_token });
  const { body: fresh } = await ctx.refresh(clientId, tokens.refresh_token);
  await ctx.refresh(clientId, tokens.refresh_token);
  await ctx.token(form);
  await ctx.call(`/oauth/nada?code=${form.code}`);
  await ctx.call(`/nada?token=${fresh.access_token}`);
  await ctx.call('/OAuth/authorize?state=st-1&code_challenge=x'); // Express no distingue mayúsculas
  t.mock.restoreAll();
  const text = lines.join('\n');
  assert.match(text, /\/oauth\/token/);
  assert.match(text, /\/oauth\/authorize/);
  for (const secret of [form.code, form.code_verifier, tokens.access_token, tokens.refresh_token, fresh.access_token, fresh.refresh_token, 'st-1', 'code_challenge']) {
    assert.ok(!text.includes(secret), secret);
  }
});

test('cuerpos mal escritos o enormes: error de OAuth, sin detalles', { skip }, async (t) => {
  const ctx = await start(t);
  const post = (url, type, body) => fetch(`${ctx.origin}${url}`, { method: 'POST', headers: { 'content-type': type }, body });
  const bad = await post('/oauth/register', 'application/json', '{');
  assert.deepEqual([bad.status, await bad.json()], [400, { error: 'invalid_request', error_description: 'The request body is not valid' }]);
  assert.equal((await post('/oauth/register', 'application/json', `"${'x'.repeat(40_000)}"`)).status, 413);
  const repeated = await post('/oauth/token', 'application/x-www-form-urlencoded', 'grant_type=refresh_token&client_id=a&client_id=b');
  assert.equal((await repeated.json()).error, 'invalid_request');
});

// ── Esquema ─────────────────────────────────────────────────────────────────

test('la migración se repite sin cambios y el autor ha de ser una concesión del dueño', { skip }, async (t) => {
  const ctx = await start(t);
  await ctx.connect({ userId: 2 });
  const sql = fs.readFileSync(path.join(__dirname, '../src/db/migrations/057_agent_oauth.sql'), 'utf8');
  for (let i = 0; i < 2; i += 1) await ctx.pool.query(`BEGIN; ${sql}; COMMIT;`);
  assert.equal((await ctx.pool.query('SELECT 1 FROM agent_tokens')).rowCount, 2);

  const [{ id: grantId }] = await service.listGrants(2);
  await ctx.pool.query("INSERT INTO strategies(id,user_id,name,script_source,created_at,updated_at) VALUES (1,1,'a','s',1,1),(2,2,'b','s',1,1)");
  const version = (strategyId, grant) => ctx.pool.query(
    `INSERT INTO strategy_versions(strategy_id,number,script_source,content_hash,created_by_user_id,created_at${grant ? ',created_by_grant_id' : ''})
     VALUES ($1,(SELECT count(*) + 1 FROM strategy_versions),'s','h',$1,1${grant ? `,${grant}` : ''}) RETURNING id`, [strategyId]);
  await version(1); // como la escribe la versión anterior del servidor
  await assert.rejects(version(1, grantId), { code: '23503' });
  const { rows: [{ id: versionId }] } = await version(2, grantId);
  const decision = (userId, grant) => ctx.pool.query(
    "INSERT INTO strategy_decisions(user_id,strategy_id,strategy_version_id,decision,reason,created_at,created_by_grant_id) VALUES ($1,2,$2,'continuar','r',1,$3)", [userId, versionId, grant]);
  await decision(2, grantId);
  await assert.rejects(decision(1, grantId), { code: '23503' });
});

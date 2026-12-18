const { execFileSync } = require('child_process');
const { test, expect: baseExpect } = require('@playwright/test');
const { expectFits, shot } = require('./helpers/lab-mock');

// Contra la pila de Docker (http://localhost:5174 o E2E_BASE_URL), de punta a punta: una
// aplicación se conecta por OAuth, guarda una versión, lanza una prueba y anota una decisión
// por MCP, y el Laboratorio dice qué hizo ella y que sus pruebas van detrás de las de la persona.
//
//   E2E_USER / E2E_PASSWORD: una persona de esa pila (npm run seed:dev la crea).
//   E2E_RUNNER_CONTAINER: el ejecutor de las pruebas de esa pila. Se para un momento para ver
//   la cola llena y se vuelve a arrancar. Solo un contenedor desechable: nunca el de otro.
const BASE = process.env.E2E_BASE_URL || 'http://localhost:5174';
const RUNNER = process.env.E2E_RUNNER_CONTAINER;
test.skip(!process.env.E2E_USER || !RUNNER, 'Necesita E2E_USER, E2E_PASSWORD y E2E_RUNNER_CONTAINER');
test.use({ baseURL: BASE });
// La pila de desarrollo compila al vuelo: la primera vista tarda más.
const expect = baseExpect.configure({ timeout: 20_000 });

const APP = 'Claude';
const CALLBACK = 'http://127.0.0.1:43117/callback';
const LONG = 'module.exports.evaluate = async () => signal.long();';
const SIZES = [
  { name: '1280', viewport: { width: 1280, height: 900 }, touch: false },
  { name: '390', viewport: { width: 390, height: 844 }, touch: true },
];
const DAY = 86_400_000;
// Hyperliquid solo da las últimas 5000 velas: días recientes y cerrados.
const TODAY = Math.floor(Date.now() / DAY) * DAY;
const [FROM, TO] = [TODAY - 8 * DAY, TODAY - DAY];
const PERIOD = { asset: 'BTC', timeframe: '1h', from: new Date(FROM).toISOString().slice(0, 10), to: new Date(TO).toISOString().slice(0, 10) };

async function json(response) {
  const text = await response.text();
  const type = response.headers.get('content-type') || '';
  // MCP puede responder como flujo de eventos: el JSON va en la línea `data:`.
  const body = type.includes('text/event-stream') ? text.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5)).join('') : text;
  try { return JSON.parse(body); } catch { throw new Error(`${response.status} ${text.slice(0, 300)}`); }
}

/** La API web, como la persona. */
const web = (token) => async (method, path, body) => {
  const response = await fetch(`${BASE}/api${path}`, {
    method, headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) }, ...(body && { body: JSON.stringify(body) }),
  });
  const payload = await json(response);
  if (!payload.success) throw new Error(`${method} ${path}: ${JSON.stringify(payload)}`);
  return payload.data;
};

/** Conecta una aplicación como lo haría Claude Code: registro, consentimiento y token. */
async function connectApp(api, name) {
  const crypto = require('crypto');
  const client = await json(await fetch(`${BASE}/oauth/register`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: name, redirect_uris: [CALLBACK], token_endpoint_auth_method: 'none' }),
  }));
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const authorize = await fetch(`${BASE}/oauth/authorize?${new URLSearchParams({
    response_type: 'code', client_id: client.client_id, redirect_uri: CALLBACK, state: 's', scope: 'read research',
    code_challenge: challenge, code_challenge_method: 'S256', resource: `${BASE}/mcp`,
  })}`, { redirect: 'manual' });
  const request = Object.fromEntries(new URL(authorize.headers.get('location')).searchParams);
  const { ticket } = await api('POST', '/agent-access/consent', { request });
  const { redirectTo } = await api('POST', '/agent-access/consent/decision', { request, ticket, decision: 'approve' });
  const tokens = await json(await fetch(`${BASE}/oauth/token`, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code', client_id: client.client_id, code: new URL(redirectTo).searchParams.get('code'),
      redirect_uri: CALLBACK, code_verifier: verifier, resource: `${BASE}/mcp`,
    }),
  }));
  let id = 0;
  return async (tool, args) => {
    id += 1;
    const answer = await json(await fetch(`${BASE}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${tokens.access_token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: tool, arguments: args } }),
    }));
    const result = answer.result;
    if (!result || result.isError) throw new Error(`${tool}: ${JSON.stringify(answer)}`);
    return result.structuredContent ?? JSON.parse(result.content[0].text);
  };
}

const docker = (...args) => execFileSync('docker', args, { stdio: 'pipe' });

test('lo que hace una aplicación se ve en el Laboratorio, y sus pruebas esperan a las tuyas', async ({ page }) => {
  test.setTimeout(240_000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const { token, user } = await web()('POST', '/auth/login', { username: process.env.E2E_USER, password: process.env.E2E_PASSWORD });
  const api = web(token);
  const agent = await connectApp(api, APP);

  // La persona crea la estrategia y su v1; la aplicación guarda la v2 a partir de ella.
  const strategy = await api('POST', '/strategies', { name: `Agente ${Date.now()}`, timeframe: '1h', assetUniverse: ['BTC'] });
  const v1 = await api('POST', `/strategies/${strategy.id}/versions`, { changeNote: 'La mía' });
  const v2 = await agent('save_version', { strategyId: strategy.id, code: LONG, parentVersionId: v1.id, changeNote: 'Siempre largo' });

  // Con el ejecutor parado, la cola se queda como está: la aplicación pide antes, la persona después.
  docker('stop', RUNNER);
  let mine;
  let theirs;
  try {
    theirs = await agent('run_experiment', { versionId: v2.versionId, idempotencyKey: `e2e-${Date.now()}`, hypothesis: 'Largo siempre gana', config: PERIOD });
    mine = await api('POST', '/lab/experiments', {
      versionId: v1.id, hypothesis: 'La mía primero',
      config: { asset: 'BTC', timeframe: '1h', from: FROM, to: TO },
    });

    await page.goto('/');
    await page.evaluate(([t, u]) => { localStorage.setItem('hl_token', t); localStorage.setItem('hl_user', JSON.stringify(u)); }, [token, user]);
    for (const size of SIZES) {
      await page.setViewportSize(size.viewport);
      await page.goto(`/laboratorio/${strategy.id}/experimentos?prueba=${theirs.experimentId}`);
      const detail = page.getByRole('region', { name: `Prueba ${theirs.experimentId}` });
      await expect(detail).toContainText(`Lanzada por la aplicación «${APP}»`);
      await expect(detail).toContainText('Si tienes pruebas tuyas esperando, van antes, durante 30 minutos como mucho.');
      await expectFits(page, size);
      await shot(page, `lab-agente-${size.name}-detalle-en-cola`);
      if (size.touch) await page.getByRole('button', { name: '‹ Todas las pruebas' }).click();
      const queue = page.getByRole('region', { name: 'Cola' });
      await expect(queue.getByRole('listitem').filter({ hasText: `Prueba ${theirs.experimentId}` })).toContainText(`Lanzada por la aplicación «${APP}». Si tienes pruebas tuyas esperando, van antes.`);
      await expect(queue.getByRole('listitem').filter({ hasText: `Prueba ${mine.id}` })).not.toContainText('aplicación');
      await expectFits(page, size);
      await shot(page, `lab-agente-${size.name}-cola`);
    }
  } finally {
    docker('start', RUNNER);
  }

  // Al volver el ejecutor, la de la persona empieza primero aunque se pidiera después.
  await expect.poll(async () => (await api('GET', `/lab/experiments/${theirs.experimentId}`)).status, { timeout: 150_000, intervals: [5_000] }).toBe('completed');
  const [first, second] = await Promise.all([mine.id, theirs.experimentId].map((id) => api('GET', `/lab/experiments/${id}`)));
  expect(first.status).toBe('completed');
  expect(first.startedAt).toBeLessThan(second.startedAt);

  await agent('record_decision', { versionId: v2.versionId, decision: 'continuar', reason: 'Gana en la onda', experimentIds: [theirs.experimentId] });
  for (const size of SIZES) {
    await page.setViewportSize(size.viewport);
    await page.goto(`/laboratorio/${strategy.id}/versiones?version=${v2.versionId}`);
    const tree = page.getByTestId('version-tree');
    await expect(tree.getByRole('button', { name: /^v2/ })).toContainText('Aplicación');
    await expect(tree.getByRole('button', { name: /^v1/ })).not.toContainText('Aplicación');
    const version = page.getByRole('region', { name: 'Versión 2' });
    await expect(version).toContainText(`Guardada por la aplicación «${APP}»`);
    await expectFits(page, size);
    await shot(page, `lab-agente-${size.name}-version`);
    await version.getByRole('button', { name: 'Decisiones' }).click();
    await expect(version.getByRole('article')).toContainText(`Anotada por la aplicación «${APP}»`);
    await expectFits(page, size);
    await shot(page, `lab-agente-${size.name}-decision`);

    // Por el enlace de la decisión, sin recargar: la API admite 100 peticiones por minuto.
    await version.getByRole('link', { name: `la prueba ${theirs.experimentId}` }).click();
    const detail = page.getByRole('region', { name: `Prueba ${theirs.experimentId}` });
    await expect(detail).toContainText(`Lanzada por la aplicación «${APP}»`);
    await expect(detail).not.toContainText('van antes');
    await expect(detail).toContainText(`(anotada por la aplicación «${APP}»)`);
    await expectFits(page, size);
    await shot(page, `lab-agente-${size.name}-resultado`);
  }
  expect(errors).toEqual([]);
});

/** Rutas de la guía y de lo que declara un código, con el ejecutor de verdad y sin base de datos. */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');

const authService = require('../src/services/auth.service');
const { errorHandler } = require('../src/middleware/errorHandler');
const { AuthError } = require('../src/errors/app-error');
const guideRoutes = require('../src/routes/strategy-guide.routes');
const { getStrategyGuide } = require('../src/strategy-runner/contract/guide');

async function serve(t) {
  guideRoutes._describeLimiter.resetKey('describe:1');
  t.mock.method(authService, 'validateSessionToken', async (token) => {
    if (!/^\d$/.test(token)) throw new AuthError('Sesión inválida');
    return { userId: Number(token), username: `u${token}`, role: 'user', active: true };
  });
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use('/api/strategy-guide', guideRoutes);
  app.use(errorHandler);
  const server = http.createServer(app);
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  return async (userId, method, path, body) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/strategy-guide${path}`, {
      method,
      headers: { ...(userId && { authorization: `Bearer ${userId}` }), 'content-type': 'application/json' },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    const payload = await response.json();
    return { status: response.status, data: payload.data, message: payload.error };
  };
}

test('sin sesión no se ve la guía ni se describe un código', async (t) => {
  const api = await serve(t);
  assert.equal((await api(null, 'GET', '/')).status, 401);
  assert.equal((await api(null, 'POST', '/describe', { scriptSource: 'x' })).status, 401);
});

test('la guía es la de guide.js', async (t) => {
  const api = await serve(t);
  const { status, data } = await api(1, 'GET', '/');
  assert.equal(status, 200);
  assert.deepEqual(data, getStrategyGuide());
});

test('describe: lo que declara una plantilla, legacy sin ejecutar nada, y un código que no carga', async (t) => {
  const api = await serve(t);
  const [template] = getStrategyGuide().templates;
  const described = await api(1, 'POST', '/describe', { scriptSource: template.scriptSource });
  assert.equal(described.status, 200);
  assert.equal(described.data.contract, 'v2');
  assert.deepEqual(described.data.params.mediaRapida, { type: 'integer', default: 9, min: 2, max: 100, step: 1 });
  assert.deepEqual(described.data.params.lados.options, ['ambos', 'solo largos', 'solo cortos']);

  const legacy = await api(1, 'POST', '/describe', { scriptSource: 'module.exports.evaluate = async () => signal.hold();' });
  assert.deepEqual(legacy.data, { contract: 'legacy', data: { extra: [], warmup: 300 }, params: {}, plots: {} });

  const broken = await api(1, 'POST', '/describe', { scriptSource: "module.exports.params = { n: { type: 'texto', default: 1 } }; module.exports.onBar = () => [];" });
  assert.equal(broken.status, 400);
  assert.match(broken.message, /params\.n\.type debe ser/);

  for (const scriptSource of [undefined, 3, '', 'x'.repeat(200_001)]) {
    const { status } = await api(1, 'POST', '/describe', { scriptSource });
    assert.equal(status, 400, String(scriptSource).slice(0, 10));
  }
});

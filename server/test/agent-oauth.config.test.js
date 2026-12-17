/** Sin dirección pública en producción, OAuth queda apagado. Sin base de datos. */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

process.env.NODE_ENV = 'production';
process.env.CLIENT_URL = 'https://hypercover.test';
process.env.JWT_SECRET = 'agent-oauth-test-secret-with-enough-entropy';
process.env.SETTINGS_ENCRYPTION_KEY = 'agent-oauth-test-encryption-key-32-bytes';
process.env.DATABASE_URL = 'postgresql://test:test@127.0.0.1:1/test';
process.env.PUBLIC_BASE_URL = 'https://hypercover.test';
process.env.MCP_PUBLIC_URL = '';

const { resolveAgentOauth } = require('../src/config/agent-oauth');
const app = require('../src/app');

test('sin MCP_PUBLIC_URL en producción no hay rutas OAuth', async (t) => {
  const server = http.createServer(app);
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  for (const [method, path] of [['GET', '/.well-known/oauth-authorization-server'], ['GET', '/.well-known/oauth-protected-resource/mcp'], ['GET', '/oauth/authorize'], ['POST', '/oauth/register'], ['POST', '/oauth/token'], ['POST', '/oauth/revoke']]) {
    assert.equal((await fetch(`${base}${path}`, { method })).status, 404, path);
  }
});

test('la dirección pública ha de ser un origen https', () => {
  const ok = resolveAgentOauth({ MCP_PUBLIC_URL: 'https://Bots.example.com/' }, true);
  assert.deepEqual([ok.enabled, ok.issuer, ok.resource], [true, 'https://bots.example.com', 'https://bots.example.com/mcp']);
  for (const value of ['', undefined, 'bots.example.com', 'http://bots.example.com', 'https://bots.example.com/app', 'https://bots.example.com/?a=1', 'https://u:p@bots.example.com', 'http://localhost:5174']) {
    const result = resolveAgentOauth({ MCP_PUBLIC_URL: value }, true);
    assert.equal(result.enabled, false, String(value));
    assert.ok(result.problem);
  }
  assert.equal(resolveAgentOauth({}, false).issuer, 'http://localhost:5174');
  assert.equal(resolveAgentOauth({ MCP_PUBLIC_URL: 'http://bots.example.com' }, false).enabled, false);
});

test('la lista de redirecciones se puede cambiar, sin abrir la puerta a http ajeno', () => {
  const { isAllowedRedirect } = require('../src/utils/oauth-redirects');
  const { redirectUris, ignoredRedirectUris } = resolveAgentOauth({ MCP_PUBLIC_URL: 'https://a.test', MCP_OAUTH_REDIRECT_URIS: 'https://otro.test/cb, http://malo.test/cb, https://x.test/{id}' }, true);
  assert.deepEqual(redirectUris, ['https://otro.test/cb', 'https://x.test/{id}']);
  assert.equal(ignoredRedirectUris, 1, 'para avisar de la que no vale');
  assert.equal(resolveAgentOauth({ MCP_PUBLIC_URL: 'https://a.test' }, true).ignoredRedirectUris, 0);
  assert.equal(isAllowedRedirect('https://otro.test/cb', redirectUris), true);
  assert.equal(isAllowedRedirect('https://otroxtest/cb', redirectUris), false);
  assert.equal(isAllowedRedirect('http://localhost:1/cb', redirectUris), false);
});

/**
 * Revision I-1: si la desactivacion queda pedida (una evaluacion en curso no
 * solto el candado a tiempo), la API lo dice: 202 y el aviso para la persona.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const jwt = require('jsonwebtoken');

const app = require('../src/app');
const config = require('../src/config');
const authService = require('../src/services/auth.service');
const uniswapProtectionService = require('../src/services/uniswap-protection.service');

test('POST deactivate devuelve 202 y el aviso cuando la desactivacion queda pedida', async (t) => {
  t.mock.method(authService, 'validateSessionToken', async () => ({
    id: 1, userId: 1, username: 'tester', name: 'Tester', role: 'user', active: true, createdAt: 1, updatedAt: 1,
  }));
  t.mock.method(uniswapProtectionService, 'deactivateProtectedPool', async () => ({
    id: 7, status: 'active', deactivation: { state: 'requested', message: 'Desactivación pedida' },
  }));
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { address, port } = server.address();
  const token = jwt.sign({ userId: 1, username: 'tester', role: 'user' }, config.jwt.secret);

  const res = await fetch(`http://${address}:${port}/api/uniswap/protected-pools/7/deactivate`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}` },
  });
  const json = await res.json();
  assert.equal(res.status, 202);
  assert.equal(json.data.deactivation.state, 'requested');
});

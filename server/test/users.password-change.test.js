/**
 * Cambiar la propia contraseña pide la actual (PUT /api/users/:id). Sin base de
 * datos: las filas viven en memoria y el hash es bcrypt de verdad.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { once } = require('node:events');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

const app = require('../src/app');
const config = require('../src/config');
const db = require('../src/db');
const agentOauthRepository = require('../src/repositories/agent-oauth.repository');
const { _forgetFailures } = require('../src/middleware/confirm-password');

async function setup(t) {
  _forgetFailures();
  const users = {
    1: { id: 1, username: 'ana', name: 'Ana', role: 'user', active: true, token_version: 0, password_hash: await bcrypt.hash('vieja-de-ana', 4), created_at: 1, updated_at: 1 },
    2: { id: 2, username: 'root', name: 'Root', role: 'superuser', active: true, token_version: 0, password_hash: await bcrypt.hash('vieja-de-root', 4), created_at: 1, updated_at: 1 },
  };
  const updates = [];
  const query = async (sql, values = []) => {
    if (/^SELECT \* FROM users WHERE id = \$1/.test(sql)) return { rows: users[values[0]] ? [{ ...users[values[0]] }] : [] };
    if (/^UPDATE users SET token_version = token_version \+ 1/.test(sql)) { users[values[0]].token_version += 1; return { rows: [] }; }
    const set = sql.match(/^UPDATE users SET (.*) WHERE id = \$(\d+) RETURNING \*$/);
    if (set) {
      const row = users[values[Number(set[2]) - 1]];
      for (const [, column, index] of set[1].matchAll(/(\w+) = \$(\d+)/g)) row[column] = values[Number(index) - 1];
      updates.push(set[1]);
      return { rows: [{ ...row }] };
    }
    throw new Error(`consulta inesperada: ${sql}`);
  };
  t.mock.method(db, 'query', query);
  t.mock.method(db, 'transaction', async (fn) => fn({ query }));
  t.mock.method(agentOauthRepository, 'revokeUserGrants', async () => {});
  const server = http.createServer(app);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const put = async (as, id, body) => {
    const token = jwt.sign({ userId: as, username: users[as].username, name: users[as].name, role: users[as].role, tv: users[as].token_version }, config.jwt.secret);
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/users/${id}`, {
      method: 'PUT', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() };
  };
  const passwordIs = (id, password) => bcrypt.compare(password, users[id].password_hash);
  return { put, updates, passwordIs };
}

test('sin la contraseña actual no se cambia la propia (400) y no se toca nada', async (t) => {
  const { put, updates, passwordIs } = await setup(t);
  for (const body of [{ password: 'nueva-1234' }, { password: 'nueva-1234', currentPassword: '' }]) {
    const res = await put(1, 1, body);
    assert.equal(res.status, 400, JSON.stringify(res.json));
    assert.equal(res.json.code ?? res.json.error?.code, 'PASSWORD_REQUIRED');
  }
  assert.deepEqual(updates, []);
  assert.equal(await passwordIs(1, 'vieja-de-ana'), true);
});

test('con la contraseña actual mal, 403 (no 401: no cierra la sesion) y no se cambia', async (t) => {
  const { put, updates, passwordIs } = await setup(t);
  const res = await put(1, 1, { password: 'nueva-1234', currentPassword: 'otra' });
  assert.equal(res.status, 403, JSON.stringify(res.json));
  assert.equal(res.json.code ?? res.json.error?.code, 'PASSWORD_WRONG');
  assert.deepEqual(updates, []);
  assert.equal(await passwordIs(1, 'vieja-de-ana'), true);
});

test('con la contraseña actual bien, se cambia y llega la sesion nueva', async (t) => {
  const { put, passwordIs } = await setup(t);
  const res = await put(1, 1, { password: 'nueva-1234', currentPassword: 'vieja-de-ana' });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.ok(res.json.data.sessionToken);
  assert.equal('currentPassword' in res.json.data, false);
  assert.equal(await passwordIs(1, 'nueva-1234'), true);
});

test('un superusuario tambien da la suya, pero no la de otra persona al restablecerla', async (t) => {
  const { put, passwordIs } = await setup(t);
  assert.equal((await put(2, 2, { password: 'nueva-root' })).status, 400);
  assert.equal(await passwordIs(2, 'vieja-de-root'), true);
  const reset = await put(2, 1, { password: 'restablecida' });
  assert.equal(reset.status, 200, JSON.stringify(reset.json));
  assert.equal(await passwordIs(1, 'restablecida'), true);
});

test('cambiar solo el nombre no pide la contraseña', async (t) => {
  const { put } = await setup(t);
  const res = await put(1, 1, { name: 'Ana María' });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.equal(res.json.data.name, 'Ana María');
});

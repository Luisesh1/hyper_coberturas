/**
 * Cambiar la contraseña, que un administrador la restablezca o desactivar a la persona
 * cierra sus sesiones web. Postgres real (TEST_DATABASE_URL, desechable).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

const app = require('../src/app');
const config = require('../src/config');
const authService = require('../src/services/auth.service');
const { createSchema } = require('./helpers/pg-schema');

const DATABASE_URL = process.env.TEST_DATABASE_URL;
const skip = !DATABASE_URL && 'TEST_DATABASE_URL no definido';

async function start(t) {
  const pool = await createSchema(t, DATABASE_URL);
  const hash = await bcrypt.hash('clave-vieja', 4);
  await pool.query(`INSERT INTO users(id,username,password_hash,name,role,active,created_at,updated_at)
    VALUES (1,'ana',$1,'Ana','user',true,1,1),(2,'jefa',$1,'Jefa','superuser',true,1,1)`, [hash]);
  const server = http.createServer(app);
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, token, { method = 'GET', json } = {}) => {
    const response = await fetch(`${origin}/api${path}`, {
      method,
      headers: { ...(token && { authorization: `Bearer ${token}` }), ...(json && { 'content-type': 'application/json' }) },
      ...(json && { body: JSON.stringify(json) }),
    });
    return { status: response.status, body: await response.json() };
  };
  const login = async (username) => (await authService.login(username, 'clave-vieja')).token;
  const works = async (token) => (await call('/auth/me', token)).status === 200;
  return { pool, call, login, works };
}

test('cambiar la contraseña cierra las sesiones de antes; quien la cambia sigue dentro con otra', { skip }, async (t) => {
  const { call, login, works } = await start(t);
  const [phone, laptop] = [await login('ana'), await login('ana')];
  // La propia contraseña se cambia dando la actual (users.routes.js).
  const { status, body } = await call('/users/1', laptop, { method: 'PUT', json: { password: 'clave-nueva-1', currentPassword: 'clave-vieja' } });
  assert.equal(status, 200, JSON.stringify(body));
  assert.equal(await works(phone), false, 'la otra sesión se cierra');
  assert.equal(await works(laptop), false, 'también el token con el que se cambió');
  assert.equal(await works(body.data.sessionToken), true, 'quien la cambia recibe otro');
  await assert.rejects(authService.validateSessionToken(phone), /Sesión/);
});

test('un administrador que la restablece cierra las sesiones de esa persona, y no recibe la suya', { skip }, async (t) => {
  const { call, login, works } = await start(t);
  const [ana, jefa] = [await login('ana'), await login('jefa')];
  const { status, body } = await call('/users/1', jefa, { method: 'PUT', json: { password: 'clave-nueva-1' } });
  assert.equal(status, 200);
  assert.equal(body.data.sessionToken, undefined);
  assert.equal(await works(ana), false);
  assert.equal(await works(jefa), true);
});

test('desactivar cierra las sesiones y reactivar no las devuelve; otros cambios no cierran nada', { skip }, async (t) => {
  const { login, works } = await start(t);
  const before = await login('ana');
  await authService.updateUser(1, { name: 'Ana María' });
  assert.equal(await works(before), true);
  await authService.setActive(1, false);
  await authService.setActive(1, true);
  assert.equal(await works(before), false);
  assert.equal(await works(await login('ana')), true);
});

test('las sesiones de antes de esta versión siguen valiendo hasta el primer cambio', { skip }, async (t) => {
  const { works } = await start(t);
  const legacy = jwt.sign({ userId: 1, username: 'ana', name: 'Ana', role: 'user' }, config.jwt.secret, { expiresIn: '5m' });
  assert.equal(await works(legacy), true);
  await authService.updateUser(1, { password: 'clave-nueva-1' });
  assert.equal(await works(legacy), false);
});

test('las conexiones en tiempo real de esa persona se cierran al cambiar la contraseña', { skip }, async (t) => {
  await start(t);
  const closed = [];
  const stop = authService.onSessionsRevoked((userId) => closed.push(userId));
  t.after(stop);
  await authService.updateUser(1, { password: 'clave-nueva-1' });
  await authService.updateUser(2, { name: 'Otra' });
  await authService.setActive(2, false);
  assert.deepEqual(closed, [1, 2]);
});

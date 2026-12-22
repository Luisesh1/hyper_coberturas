/**
 * Volver a pedir la contraseña antes de lo que compromete dinero real
 * (middleware/confirm-password.js y authService.confirmPassword). Sin base de datos.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');

const db = require('../src/db');
const authService = require('../src/services/auth.service');
const { mintWebPerson } = require('../src/services/session-actor');
const { MAX_FAILURES, WINDOW_MS, requirePassword, _forgetFailures } = require('../src/middleware/confirm-password');

const run = (middleware, req) => new Promise((resolve) => { middleware(req, {}, (err) => resolve(err ?? null)); });
const asPerson = (userId, body) => ({ user: { userId }, actor: mintWebPerson(userId), body });

test.beforeEach(() => _forgetFailures());

test('sin contraseña, 400; mal, 403 (no 401); bien, sigue sin la contraseña en el cuerpo', async (t) => {
  const check = t.mock.method(authService, 'confirmPassword', async (_userId, password) => password === 'buena');
  const middleware = requirePassword();
  const missing = await run(middleware, asPerson(1, { accountId: 1 }));
  assert.deepEqual([missing.status, missing.code], [400, 'PASSWORD_REQUIRED']);
  assert.deepEqual(missing.details.fields, [{ field: 'password', message: 'Escribe tu contraseña para confirmarlo' }]);
  assert.equal((await run(middleware, asPerson(1, { password: '' }))).code, 'PASSWORD_REQUIRED');
  assert.equal((await run(middleware, asPerson(1, { password: 7 }))).code, 'PASSWORD_REQUIRED');
  assert.equal(check.mock.callCount(), 0);
  const req = asPerson(1, { accountId: 1, password: 'mala' });
  const wrong = await run(middleware, req);
  assert.deepEqual([wrong.status, wrong.code, wrong.message], [403, 'PASSWORD_WRONG', 'La contraseña no es correcta']);
  assert.equal('password' in req.body, false);
  const good = asPerson(1, { accountId: 1, password: 'buena' });
  assert.equal(await run(middleware, good), null);
  assert.deepEqual(good.body, { accountId: 1 });
  assert.deepEqual(check.mock.calls.map(({ arguments: [userId] }) => userId), [1, 1]);
});

test('sin sesión web de esa persona no llega a comprobar nada', async (t) => {
  const check = t.mock.method(authService, 'confirmPassword', async () => true);
  const middleware = requirePassword();
  for (const req of [
    { user: { userId: 1 }, body: { password: 'buena' } },
    { user: { userId: 1 }, actor: { kind: 'person', via: 'web_session', userId: 1 }, body: { password: 'buena' } },
    { user: { userId: 2 }, actor: mintWebPerson(1), body: { password: 'buena' } },
  ]) {
    const err = await run(middleware, req);
    assert.equal(err.status, 401);
    assert.equal('password' in req.body, false);
  }
  assert.equal(check.mock.callCount(), 0);
});

test(`${MAX_FAILURES} fallos bloquean a esa persona hasta que pasa la ventana; acertar borra los fallos`, async (t) => {
  t.mock.method(authService, 'confirmPassword', async (_userId, password) => password === 'buena');
  let now = 1_000_000;
  const middleware = requirePassword({ now: () => now });
  for (let i = 0; i < MAX_FAILURES; i += 1) assert.equal((await run(middleware, asPerson(1, { password: 'mala' }))).code, 'PASSWORD_WRONG');
  const locked = await run(middleware, asPerson(1, { password: 'buena' }));
  assert.deepEqual([locked.status, locked.code, locked.details.retryAt], [429, 'PASSWORD_LOCKED', 1_000_000 + WINDOW_MS]);
  // Otra persona, no.
  assert.equal(await run(middleware, asPerson(2, { password: 'buena' })), null);
  now += WINDOW_MS;
  assert.equal(await run(middleware, asPerson(1, { password: 'buena' })), null);
  for (let i = 0; i < MAX_FAILURES - 1; i += 1) await run(middleware, asPerson(1, { password: 'mala' }));
  assert.equal(await run(middleware, asPerson(1, { password: 'buena' })), null);
  assert.equal((await run(middleware, asPerson(1, { password: 'mala' }))).code, 'PASSWORD_WRONG');
});

test('`when` falso: no la pide, pero la quita del cuerpo igual', async (t) => {
  const check = t.mock.method(authService, 'confirmPassword', async () => false);
  const req = asPerson(1, { name: 'x', password: 'lo que sea' });
  assert.equal(await run(requirePassword({ when: () => false }), req), null);
  assert.deepEqual(req.body, { name: 'x' });
  assert.equal(check.mock.callCount(), 0);
});

test('confirmPassword compara con el hash de la persona activa', async (t) => {
  const hash = await bcrypt.hash('secreta', 4);
  const users = { 1: { id: 1, active: true, password_hash: hash }, 2: { id: 2, active: false, password_hash: hash } };
  t.mock.method(db, 'query', async (_sql, [id]) => ({ rows: users[id] ? [users[id]] : [] }));
  assert.equal(await authService.confirmPassword(1, 'secreta'), true);
  assert.equal(await authService.confirmPassword(1, 'otra'), false);
  assert.equal(await authService.confirmPassword(2, 'secreta'), false);
  assert.equal(await authService.confirmPassword(3, 'secreta'), false);
  assert.equal(await authService.confirmPassword(1, ''), false);
  assert.equal(await authService.confirmPassword(1, null), false);
});

test('intentos mal a la vez cuentan todos: el siguiente, aunque sea bueno, da 429; bueno antes del límite borra la cuenta', async (t) => {
  // La comprobación tarda: todas las peticiones están dentro a la vez.
  t.mock.method(authService, 'confirmPassword', async (_userId, password) => {
    await new Promise((resolve) => { setTimeout(resolve, 20); });
    return password === 'buena';
  });
  const middleware = requirePassword();
  const results = await Promise.all(Array.from({ length: 20 }, () => run(middleware, asPerson(1, { password: 'mala' }))));
  const codes = results.map(({ code }) => code);
  assert.equal(codes.filter((code) => code === 'PASSWORD_WRONG').length, MAX_FAILURES);
  assert.equal(codes.filter((code) => code === 'PASSWORD_LOCKED').length, 20 - MAX_FAILURES);
  assert.equal((await run(middleware, asPerson(1, { password: 'buena' }))).code, 'PASSWORD_LOCKED');
  // Otra persona: por debajo del límite, la buena borra los fallos.
  await Promise.all(Array.from({ length: MAX_FAILURES - 1 }, () => run(middleware, asPerson(2, { password: 'mala' }))));
  assert.equal(await run(middleware, asPerson(2, { password: 'buena' })), null);
  for (let i = 0; i < MAX_FAILURES; i += 1) assert.equal((await run(middleware, asPerson(2, { password: 'mala' }))).code, 'PASSWORD_WRONG');
  assert.equal((await run(middleware, asPerson(2, { password: 'mala' }))).code, 'PASSWORD_LOCKED');
});

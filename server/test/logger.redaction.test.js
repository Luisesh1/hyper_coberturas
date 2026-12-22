/** Lo que sale por el logger no lleva claves, secretos, tokens ni contraseñas. */
const test = require('node:test');
const assert = require('node:assert/strict');

const logger = require('../src/services/logger.service');

const BARE_KEY = 'ab'.repeat(32); // clave privada sin 0x: normalizePrivateKey la acepta
const SECRET = 'S3cr3t-Value-Que-No-Debe-Salir';

function capture(t, fn) {
  const lines = [];
  for (const level of ['log', 'warn', 'error']) {
    t.mock.method(console, level, (line) => { lines.push(line); });
  }
  fn();
  // Solo las lineas del logger (cargar config la primera vez avisa por consola).
  return lines.filter((line) => String(line).startsWith('{"ts"')).map((line) => JSON.parse(line));
}

test('los campos sensibles se ocultan por nombre, en cualquier forma de escribirlo y anidados', (t) => {
  const meta = {
    apiKey: SECRET, apiSecret: SECRET, API_KEY: SECRET, 'x-mbx-apikey': SECRET, secretKey: SECRET, clientSecret: SECRET,
    privateKey: SECRET, privateKeyEncrypted: SECRET, PRIVATE_KEY: SECRET,
    password: SECRET, currentPassword: SECRET, PGPASSWORD: SECRET, Password: SECRET,
    token: SECRET, botToken: SECRET, sessionToken: SECRET, accessToken: SECRET, refresh_token: SECRET, dkey: SECRET,
    account: { credentials: { apiSecret: SECRET, nested: [{ ApiKey: SECRET }] } },
    accounts: [{ privateKey: SECRET }],
  };
  const [entry] = capture(t, () => logger.warn('creds', meta));
  assert.doesNotMatch(JSON.stringify(entry), new RegExp(SECRET));
  assert.equal(entry.apiKey, '[REDACTED]');
  assert.equal(entry.account.credentials.nested[0].ApiKey, '[REDACTED]');
  assert.equal(entry.accounts[0].privateKey, '[REDACTED]');
});

test('una clave privada sin 0x en un texto se oculta, en el mensaje y en el meta', (t) => {
  const [entry] = capture(t, () => logger.error(`fallo con ${BARE_KEY}`, { error: `clave ${BARE_KEY.toUpperCase()} invalida` }));
  assert.doesNotMatch(JSON.stringify(entry), /abababab/i);
  assert.match(entry.message, /fallo con \[REDACTED\]/);
});

test('los datos de diagnostico normales se quedan como estan', (t) => {
  const meta = {
    userId: 7, tokenId: 1234, tokenIn: 'USDC', tokenOut: 'WETH', tokenSymbol: 'ETH', fromToken: 'USDC', deliveryToken: 'USDC',
    hasPrivateKey: true, hasApiSecret: false, address: '0x1234567890abcdef1234567890abcdef12345678',
    keyCount: 3, error: 'nonce too low',
  };
  const [entry] = capture(t, () => logger.info('normal', meta));
  const { ts: _ts, level: _level, message, ...rest } = entry;
  assert.deepEqual(rest, meta);
  assert.equal(message, 'normal');
});

test('un secreto muy anidado no sale aunque pase del limite de profundidad', (t) => {
  let deep = { apiKey: SECRET };
  for (let i = 0; i < 8; i += 1) deep = { nivel: deep };
  const arrays = { x: [[[[[[[[{ apiSecret: SECRET }]]]]]]]] };
  const [a, b] = capture(t, () => { logger.warn('hondo', deep); logger.warn('listas', arrays); });
  assert.doesNotMatch(JSON.stringify(a), new RegExp(SECRET));
  assert.doesNotMatch(JSON.stringify(b), new RegExp(SECRET));
  assert.match(JSON.stringify(a), /\[Truncated\]/);
});

test('un meta circular (como un error de axios) ni lanza al que llama ni filtra secretos', (t) => {
  const request = { method: 'GET' };
  const err = { message: 'boom', config: { headers: { 'X-MBX-APIKEY': SECRET } }, request };
  request.owner = err;
  err.response = { status: 401, request };
  let entry;
  assert.doesNotThrow(() => { [entry] = capture(t, () => logger.error('binance', { err })); });
  assert.doesNotMatch(JSON.stringify(entry), new RegExp(SECRET));
  assert.equal(entry.err.config.headers['X-MBX-APIKEY'], '[REDACTED]');
  assert.equal(entry.err.request.owner, '[Circular]');
  assert.equal(entry.err.response.status, 401);
});

test('un Error con propiedades que llevan secretos se registra sin ellos', (t) => {
  const error = Object.assign(new Error(`fallo con ${BARE_KEY}`), { apiKey: SECRET, details: { password: SECRET } });
  const [entry] = capture(t, () => logger.error('fallo', { error }));
  assert.doesNotMatch(JSON.stringify(entry), new RegExp(SECRET));
  assert.doesNotMatch(JSON.stringify(entry), /abababab/i);
  assert.equal(entry.error.message, 'fallo con [REDACTED]');
  assert.equal(entry.error.details.password, '[REDACTED]');
});

test('si la redaccion falla, no sale el meta original sino un aviso', (t) => {
  const meta = { apiKey: SECRET };
  Object.defineProperty(meta, 'roto', { enumerable: true, get() { throw new Error('getter roto'); } });
  let entry;
  assert.doesNotThrow(() => { [entry] = capture(t, () => logger.warn('meta raro', meta)); });
  assert.doesNotMatch(JSON.stringify(entry), new RegExp(SECRET));
  assert.equal(entry.message, 'meta raro');
  assert.equal(entry.redactionFailed, true);
});

test('un BigInt (ethers v6) sale como texto y una fecha como ISO, sin perder la linea', (t) => {
  const at = new Date('2026-12-22T10:00:00.000Z');
  const [entry] = capture(t, () => logger.warn('gas', { gasLimit: 21000n, amount: { raw: 10n ** 20n }, at, network: 'base', apiKey: SECRET }));
  assert.equal(entry.redactionFailed, undefined);
  assert.equal(entry.gasLimit, '21000');
  assert.equal(entry.amount.raw, '100000000000000000000');
  assert.equal(entry.at, '2026-12-22T10:00:00.000Z');
  assert.equal(entry.network, 'base');
  assert.equal(entry.apiKey, '[REDACTED]');
});

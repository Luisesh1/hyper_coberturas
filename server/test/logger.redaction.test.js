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

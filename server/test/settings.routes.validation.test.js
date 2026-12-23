/**
 * Lo que aceptan y guardan los cuerpos de /api/settings, y lo que responden
 * a un cuerpo inválido. Los servicios están sustituidos: se mira qué recibe
 * cada uno y qué devuelve la ruta.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const jwt = require('jsonwebtoken');

const app = require('../src/app');
const config = require('../src/config');
const authService = require('../src/services/auth.service');
const settingsService = require('../src/services/settings.service');
const tgRegistry = require('../src/services/telegram.registry');
const telegramCommandService = require('../src/services/telegram-command.service');
const hlRegistry = require('../src/services/hyperliquid.registry');
const hedgeRegistry = require('../src/services/hedge.registry');
const balanceCacheService = require('../src/services/balance-cache.service');
const hyperliquidAccountsService = require('../src/services/hyperliquid-accounts.service');
const walletPurpose = require('../src/services/wallet-purpose/wallet-purpose.service');
const rpcRuntime = require('../src/services/rpc-runtime.service');
const optionsCredentials = require('../src/services/options/options-credentials.service');

const TG_TOKEN = '1234567890:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw';

async function withApp(t) {
  t.mock.method(authService, 'validateSessionToken', async () => ({
    id: 1, userId: 1, username: 'tester', role: 'user', active: true,
  }));
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { address, port } = server.address();
  const bearer = jwt.sign({ userId: 1, username: 'tester', role: 'user' }, config.jwt.secret);
  return async (method, path, body) => {
    const res = await fetch(`http://${address}:${port}/api/settings${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bearer}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() };
  };
}

const args = (mock) => mock.mock.calls.map((call) => call.arguments);

// ------------------------------------------------------------------ telegram

test('PUT /telegram guarda token y chatId recortados, también un chatId numérico', async (t) => {
  const call = await withApp(t);
  const set = t.mock.method(settingsService, 'setTelegram', async () => {});
  t.mock.method(tgRegistry, 'reload', async () => {});
  t.mock.method(telegramCommandService, 'refreshConfigs', async () => {});

  let res = await call('PUT', '/telegram', { token: `  ${TG_TOKEN} `, chatId: ' -1001234567 ' });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json.data, { enabled: true });
  res = await call('PUT', '/telegram', { token: TG_TOKEN, chatId: 999999, extra: 'x' });
  assert.equal(res.status, 200);
  assert.deepEqual(args(set), [
    [1, { token: TG_TOKEN, chatId: '-1001234567' }],
    [1, { token: TG_TOKEN, chatId: '999999' }],
  ]);
});

test('PUT /telegram rechaza con 400 lo que falta o no tiene formato, sin guardar', async (t) => {
  const call = await withApp(t);
  const set = t.mock.method(settingsService, 'setTelegram', async () => {});
  const cases = [
    [{}, /token y chatId son requeridos/],
    [{ token: TG_TOKEN }, /token y chatId son requeridos/],
    [{ token: 0, chatId: '999999' }, /token y chatId son requeridos/],
    [{ token: 'abc', chatId: '999999' }, /token de Telegram con formato inválido/],
    [{ token: { a: 1 }, chatId: '999999' }, /token de Telegram con formato inválido/],
    [{ token: TG_TOKEN, chatId: '12ab' }, /chatId de Telegram inválido/],
    [[], /token y chatId son requeridos/],
  ];
  for (const [body, message] of cases) {
    const res = await call('PUT', '/telegram', body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.match(res.json.error, message, JSON.stringify(body));
  }
  assert.equal(set.mock.callCount(), 0);
});

// ------------------------------------------------------------------ wallet

function stubWallet(t) {
  const set = t.mock.method(settingsService, 'setWallet', async (_userId, wallet) => ({ id: 9, ...wallet }));
  t.mock.method(hlRegistry, 'reload', async () => {});
  t.mock.method(hedgeRegistry, 'get', () => null);
  t.mock.method(balanceCacheService, 'invalidateAccount', () => {});
  return set;
}

test('PUT /wallet guarda los valores recortados y un alias vacío pasa a «Cuenta principal»', async (t) => {
  const call = await withApp(t);
  const set = stubWallet(t);
  let res = await call('PUT', '/wallet', { privateKey: ' 0xkey ', address: ' 0xaddr ', alias: '  Mía ' });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json.data, { id: 9, alias: 'Mía', address: '0xaddr' });
  for (const alias of [undefined, null, '', '   ']) {
    res = await call('PUT', '/wallet', { privateKey: 'k', address: 'a', alias });
    assert.equal(res.status, 200);
  }
  assert.deepEqual(args(set), [
    [1, { privateKey: '0xkey', address: '0xaddr', alias: 'Mía' }],
    ...Array.from({ length: 4 }, () => [1, { privateKey: 'k', address: 'a', alias: 'Cuenta principal' }]),
  ]);
});

test('PUT /wallet sin privateKey o address responde 400 sin guardar', async (t) => {
  const call = await withApp(t);
  const set = stubWallet(t);
  for (const body of [{}, { privateKey: 'k' }, { address: 'a' }, { privateKey: '', address: 'a' }, []]) {
    const res = await call('PUT', '/wallet', body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.match(res.json.error, /privateKey y address son requeridos/);
  }
  assert.equal(set.mock.callCount(), 0);
});

// Antes, 500 (TypeError en .trim()).
test('PUT /wallet con privateKey, address o alias que no son texto responde 400 sin guardar', async (t) => {
  const call = await withApp(t);
  const set = stubWallet(t);
  const cases = [
    { privateKey: 123, address: 'a' },
    { privateKey: 'k', address: true },
    { privateKey: 'k', address: 'a', alias: 5 },
    { privateKey: 'k', address: 'a', alias: false },
  ];
  for (const body of cases) {
    const res = await call('PUT', '/wallet', body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.match(res.json.error, /(privateKey|address|alias) debe ser texto/);
  }
  assert.equal(set.mock.callCount(), 0);
});

// ------------------------------------------------------------------ hyperliquid accounts

test('POST /hyperliquid-accounts pasa los campos tal cual y purpose ausente o null como null', async (t) => {
  const call = await withApp(t);
  const create = t.mock.method(hyperliquidAccountsService, 'createAccount', async () => ({ id: 4, alias: 'x' }));
  t.mock.method(balanceCacheService, 'invalidateUser', () => {});
  t.mock.method(hlRegistry, 'reload', async () => {});

  let res = await call('POST', '/hyperliquid-accounts', {
    alias: 5, address: ' 0xa ', privateKey: 'pk', isDefault: 'yes', purpose: 'hedge', other: 1,
  });
  assert.equal(res.status, 201);
  assert.deepEqual(res.json.data, { id: 4, alias: 'x' });
  res = await call('POST', '/hyperliquid-accounts', { alias: 'b', purpose: null });
  assert.equal(res.status, 201);
  res = await call('POST', '/hyperliquid-accounts', {});
  assert.equal(res.status, 201);
  res = await call('POST', '/hyperliquid-accounts', { purpose: 'bots' });
  assert.equal(res.status, 201);
  assert.deepEqual(args(create), [
    [1, { alias: 5, address: ' 0xa ', privateKey: 'pk', isDefault: 'yes', purpose: 'hedge' }],
    [1, { alias: 'b', address: undefined, privateKey: undefined, isDefault: undefined, purpose: null }],
    [1, { alias: undefined, address: undefined, privateKey: undefined, isDefault: undefined, purpose: null }],
    [1, { alias: undefined, address: undefined, privateKey: undefined, isDefault: undefined, purpose: 'bots' }],
  ]);
});

test('POST /hyperliquid-accounts con un purpose desconocido responde 400 sin crear', async (t) => {
  const call = await withApp(t);
  const create = t.mock.method(hyperliquidAccountsService, 'createAccount', async () => ({ id: 4 }));
  for (const purpose of ['lp', '', 0, false]) {
    const res = await call('POST', '/hyperliquid-accounts', { purpose });
    assert.equal(res.status, 400, JSON.stringify(purpose));
    assert.match(res.json.error, /purpose debe ser 'hedge', 'bots' o null/);
  }
  assert.equal(create.mock.callCount(), 0);
});

test('PUT /hyperliquid-accounts/:id/purpose guarda hedge, bots o null; sin purpose o con otro, 400', async (t) => {
  const call = await withApp(t);
  const set = t.mock.method(walletPurpose, 'setPurpose', async () => {});
  for (const purpose of ['hedge', 'bots', null]) {
    const res = await call('PUT', '/hyperliquid-accounts/7/purpose', { purpose });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json.data, { id: 7, purpose });
  }
  for (const body of [{}, { purpose: 'lp' }, { purpose: '' }, []]) {
    const res = await call('PUT', '/hyperliquid-accounts/7/purpose', body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.match(res.json.error, /purpose debe ser 'hedge', 'bots' o null/);
  }
  assert.deepEqual(args(set), [[1, 7, 'hedge'], [1, 7, 'bots'], [1, 7, null]]);
});

// ------------------------------------------------------------------ etherscan / alchemy

for (const [path, method] of [['/etherscan', 'setEtherscan'], ['/alchemy', 'setAlchemy']]) {
  test(`PUT ${path} guarda la apiKey como texto recortado; sin apiKey, 400`, async (t) => {
    const call = await withApp(t);
    const set = t.mock.method(settingsService, method, async () => {});
    for (const apiKey of ['  key-1  ', 12345, '   ']) {
      const res = await call('PUT', path, { apiKey });
      assert.equal(res.status, 200);
      assert.deepEqual(res.json.data, { hasApiKey: true });
    }
    for (const body of [{}, { apiKey: '' }, { apiKey: 0 }, { apiKey: null }, []]) {
      const res = await call('PUT', path, body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.match(res.json.error, /apiKey es requerida/);
    }
    // Una key de solo espacios hoy se guarda vacía (ver informe).
    assert.deepEqual(args(set), [[1, { apiKey: 'key-1' }], [1, { apiKey: '12345' }], [1, { apiKey: '' }]]);
  });
}

// ------------------------------------------------------------------ dRPC

test('PUT /drpc guarda y aplica la key recortada; vacía o con otro formato, 400', async (t) => {
  const call = await withApp(t);
  const set = t.mock.method(settingsService, 'setDrpc', async () => {});
  const apply = t.mock.method(rpcRuntime, 'applyDrpcApiKey', () => {});
  for (const apiKey of [' abcd_EF-12 ', 12345678]) {
    const res = await call('PUT', '/drpc', { apiKey });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json.data, { hasApiKey: true });
  }
  for (const body of [{}, { apiKey: '' }, { apiKey: '   ' }, { apiKey: 0 }, []]) {
    const res = await call('PUT', '/drpc', body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.match(res.json.error, /apiKey es requerida/);
  }
  for (const apiKey of ['short', 'has space inside', 'x'.repeat(201)]) {
    const res = await call('PUT', '/drpc', { apiKey });
    assert.equal(res.status, 400, apiKey);
    assert.match(res.json.error, /Formato de API key de dRPC inválido/);
  }
  assert.deepEqual(args(set), [[1, { apiKey: 'abcd_EF-12' }], [1, { apiKey: '12345678' }]]);
  assert.deepEqual(args(apply), [['abcd_EF-12'], ['12345678']]);
});

// ------------------------------------------------------------------ Binance opciones

test('PUT /binance-options pasa alias, apiKey y apiSecret; null o ausente como undefined', async (t) => {
  const call = await withApp(t);
  const set = t.mock.method(optionsCredentials, 'set', async () => ({ configured: true }));
  let res = await call('PUT', '/binance-options', { alias: ' a ', apiKey: 'k', apiSecret: 's', other: 1 });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json.data, { configured: true });
  res = await call('PUT', '/binance-options', { alias: null });
  assert.equal(res.status, 200);
  assert.deepEqual(args(set), [
    [1, { alias: ' a ', apiKey: 'k', apiSecret: 's' }],
    [1, { alias: undefined, apiKey: undefined, apiSecret: undefined }],
  ]);
});

test('PUT /binance-options con un campo que no es texto responde 400', async (t) => {
  const call = await withApp(t);
  const set = t.mock.method(optionsCredentials, 'set', async () => ({ configured: true }));
  for (const [body, message] of [
    [{ alias: 5 }, /alias debe ser texto/],
    [{ apiKey: 123 }, /apiKey debe ser texto/],
    [{ apiSecret: true }, /apiSecret debe ser texto/],
  ]) {
    const res = await call('PUT', '/binance-options', body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.match(res.json.error, message);
  }
  assert.equal(set.mock.callCount(), 0);
});

// HOY: un arreglo se lee como un cuerpo sin campos y se guarda.
test('PUT /binance-options con un arreglo llama al servicio sin campos', async (t) => {
  const call = await withApp(t);
  const set = t.mock.method(optionsCredentials, 'set', async () => ({ configured: true }));
  const res = await call('PUT', '/binance-options', []);
  assert.equal(res.status, 200);
  assert.deepEqual(args(set), [[1, { alias: undefined, apiKey: undefined, apiSecret: undefined }]]);
});

test('PUT /options-limits pasa el cuerpo entero al servicio; un arreglo responde 400', async (t) => {
  const call = await withApp(t);
  const set = t.mock.method(optionsCredentials, 'setLimits', async (_userId, patch) => ({ saved: patch }));
  let res = await call('PUT', '/options-limits', { maxMarginUsdt: '100', foo: { bar: 1 } });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json.data, { saved: { maxMarginUsdt: '100', foo: { bar: 1 } } });
  res = await call('PUT', '/options-limits', [1]);
  assert.equal(res.status, 400);
  assert.equal(res.json.error, 'Límites inválidos');
  assert.deepEqual(args(set), [[1, { maxMarginUsdt: '100', foo: { bar: 1 } }]]);
});

// ------------------------------------------------------------------ delta-neutral

const RISK = {
  riskPauseLiqDistancePct: '7',
  marginTopUpLiqDistancePct: 10.5,
  maxAutoTopUpsPer24h: ' 3 ',
  minAutoTopUpCapUsd: 50,
  autoTopUpCapPctOfInitial: 25,
  minAutoTopUpFloorUsd: 0,
};

test('PUT /delta-neutral-risk-controls guarda los seis valores como números', async (t) => {
  const call = await withApp(t);
  const set = t.mock.method(settingsService, 'setDeltaNeutralRiskControls', async (_userId, controls) => controls);
  let res = await call('PUT', '/delta-neutral-risk-controls', { ...RISK, other: 1 });
  assert.equal(res.status, 200);
  const stored = {
    riskPauseLiqDistancePct: 7,
    marginTopUpLiqDistancePct: 10.5,
    maxAutoTopUpsPer24h: 3,
    minAutoTopUpCapUsd: 50,
    autoTopUpCapPctOfInitial: 25,
    minAutoTopUpFloorUsd: 0,
  };
  assert.deepEqual(res.json.data, stored);
  // Number(): true vale 1 y [5] vale 5; hoy se aceptan así.
  res = await call('PUT', '/delta-neutral-risk-controls', { ...RISK, maxAutoTopUpsPer24h: true, minAutoTopUpCapUsd: [5] });
  assert.equal(res.status, 200);
  assert.deepEqual(args(set), [[1, stored], [1, { ...stored, maxAutoTopUpsPer24h: 1, minAutoTopUpCapUsd: 5 }]]);
});

test('PUT /delta-neutral-risk-controls rechaza con 400 números no válidos y umbrales cruzados', async (t) => {
  const call = await withApp(t);
  const set = t.mock.method(settingsService, 'setDeltaNeutralRiskControls', async () => ({}));
  const cases = [
    [{ ...RISK, riskPauseLiqDistancePct: undefined }, /riskPauseLiqDistancePct debe ser un numero positivo/],
    [{ ...RISK, riskPauseLiqDistancePct: 0 }, /riskPauseLiqDistancePct debe ser un numero positivo/],
    [{ ...RISK, marginTopUpLiqDistancePct: 'abc' }, /marginTopUpLiqDistancePct debe ser un numero positivo/],
    [{ ...RISK, maxAutoTopUpsPer24h: '' }, /maxAutoTopUpsPer24h debe ser un numero positivo/],
    [{ ...RISK, minAutoTopUpCapUsd: null }, /minAutoTopUpCapUsd debe ser un numero positivo/],
    [{ ...RISK, autoTopUpCapPctOfInitial: -1 }, /autoTopUpCapPctOfInitial debe ser un numero positivo/],
    [{ ...RISK, autoTopUpCapPctOfInitial: { a: 1 } }, /autoTopUpCapPctOfInitial debe ser un numero positivo/],
    [{ ...RISK, minAutoTopUpFloorUsd: -0.01 }, /minAutoTopUpFloorUsd debe ser un numero mayor o igual a cero/],
    [{ ...RISK, minAutoTopUpFloorUsd: undefined }, /minAutoTopUpFloorUsd debe ser un numero mayor o igual a cero/],
    [{ ...RISK, marginTopUpLiqDistancePct: 7 }, /marginTopUpLiqDistancePct debe ser mayor que riskPauseLiqDistancePct/],
    [{ ...RISK, marginTopUpLiqDistancePct: 5 }, /marginTopUpLiqDistancePct debe ser mayor que riskPauseLiqDistancePct/],
  ];
  for (const [body, message] of cases) {
    const res = await call('PUT', '/delta-neutral-risk-controls', body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.match(res.json.error, message, JSON.stringify(body));
  }
  assert.equal(set.mock.callCount(), 0);
});

// ------------------------------------------------------------------ chart

test('PUT /chart-indicators y /chart-alert-markers pasan el cuerpo entero; sin arreglo, 400', async (t) => {
  const call = await withApp(t);
  const setIndicators = t.mock.method(settingsService, 'setChartIndicators', async (_userId, body) => ({ saved: body }));
  const setMarkers = t.mock.method(settingsService, 'setChartAlertMarkers', async (_userId, body) => ({ saved: body }));

  let res = await call('PUT', '/chart-indicators', { indicators: [{ id: 'ema' }], layout: 'x' });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json.data, { saved: { indicators: [{ id: 'ema' }], layout: 'x' } });
  res = await call('PUT', '/chart-alert-markers', { items: [{ alertId: 1 }], extra: true });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json.data, { saved: { items: [{ alertId: 1 }], extra: true } });

  for (const body of [{}, { indicators: 'x' }, { indicators: { 0: 1 } }, []]) {
    res = await call('PUT', '/chart-indicators', body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.match(res.json.error, /indicators debe ser un arreglo/);
  }
  for (const body of [{}, { items: null }, []]) {
    res = await call('PUT', '/chart-alert-markers', body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.match(res.json.error, /items debe ser un arreglo/);
  }
  assert.equal(setIndicators.mock.callCount(), 1);
  assert.equal(setMarkers.mock.callCount(), 1);
});

test('PUT /chart-drawings/:symbol guarda los dibujos del símbolo; sin arreglo o sin símbolo, 400', async (t) => {
  const call = await withApp(t);
  const set = t.mock.method(settingsService, 'setChartDrawingsForSymbol', async (_userId, symbol, drawings) => {
    if (symbol === 'BAD') throw new Error('symbol con formato raro');
    return drawings.slice(0, 1);
  });
  let res = await call('PUT', '/chart-drawings/BTC', { drawings: [{ a: 1 }, { b: 2 }], other: 1 });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json.data, { symbol: 'BTC', drawings: [{ a: 1 }] });

  res = await call('PUT', '/chart-drawings/BAD', { drawings: [] });
  assert.equal(res.status, 400);
  assert.match(res.json.error, /symbol con formato raro/);

  for (const body of [{}, { drawings: 'x' }, []]) {
    res = await call('PUT', '/chart-drawings/BTC', body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.match(res.json.error, /drawings debe ser un arreglo/);
  }
  res = await call('PUT', '/chart-drawings/%20', { drawings: [] });
  assert.equal(res.status, 400);
  assert.match(res.json.error, /symbol requerido/);
  assert.deepEqual(args(set), [[1, 'BTC', [{ a: 1 }, { b: 2 }]], [1, 'BAD', []]]);
});

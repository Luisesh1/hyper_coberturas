const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const jwt = require('jsonwebtoken');

const app = require('../src/app');
const config = require('../src/config');
const authService = require('../src/services/auth.service');
const redeployService = require('../src/services/uniswap/redeploy.service');

// Rutas del redespliegue v3 en dos fases. El servicio está probado aparte
// (test/uniswap/redeploy.service.test.js); aquí se fija lo que entra y sale
// por HTTP: usuario autenticado, validación y forma de la respuesta.

const WALLET = '0x00000000000000000000000000000000000000AA';
const HASH = `0x${'a1'.repeat(32)}`;

async function call(method, path, body, stubs) {
  const originals = {};
  const calls = [];
  const originalAuth = authService.validateSessionToken;
  authService.validateSessionToken = async () => ({ id: 1, userId: 1, username: 't', name: 'T', role: 'user', active: true });
  for (const [name, impl] of Object.entries(stubs)) {
    originals[name] = redeployService[name];
    redeployService[name] = async (args) => { calls.push({ name, args }); return impl(args); };
  }
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { address, port } = server.address();
  try {
    const res = await fetch(`http://${address}:${port}/api/uniswap${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${jwt.sign({ userId: 1, username: 't', role: 'user' }, config.jwt.secret)}`,
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, json: await res.json(), calls };
  } finally {
    authService.validateSessionToken = originalAuth;
    Object.assign(redeployService, originals);
    server.close();
  }
}

const WITHDRAWN = {
  action: 'modify-range', network: 'arbitrum', version: 'v3', walletAddress: WALLET, positionIdentifier: '77',
  tickLower: -197500, tickUpper: -195000, slippageBps: 100, txHashes: [HASH],
};

test('POST /redeploys registra la fase 1 con el usuario autenticado', async () => {
  const { status, json, calls } = await call('POST', '/redeploys', WITHDRAWN, {
    recordWithdrawn: () => ({ id: 5, phase: 'redeploying' }),
  });
  assert.equal(status, 200);
  assert.equal(json.data.id, 5);
  assert.equal(calls[0].args.userId, 1);
  assert.equal(calls[0].args.tickLower, -197500);
  assert.deepEqual(calls[0].args.txHashes, [HASH]);
});

test('POST /redeploys rechaza v4, acciones sin redespliegue, ticks no enteros o slippage fuera de rango', async () => {
  for (const bad of [
    { version: 'v4' }, { action: 'decrease-liquidity' }, { tickLower: 1.5 }, { slippageBps: 0 }, { slippageBps: 5001 }, { txHashes: [] },
  ]) {
    const { status, calls } = await call('POST', '/redeploys', { ...WITHDRAWN, ...bad }, { recordWithdrawn: () => ({}) });
    assert.equal(status, 400, JSON.stringify(bad));
    assert.equal(calls.length, 0);
  }
});

test('GET /redeploys lista los vivos del usuario (opcionalmente de una wallet)', async () => {
  const { status, json, calls } = await call('GET', `/redeploys?walletAddress=${WALLET}`, null, {
    listLive: () => [{ id: 5 }],
  });
  assert.equal(status, 200);
  assert.deepEqual(json.data, [{ id: 5 }]);
  assert.deepEqual(calls[0].args, { userId: 1, walletAddress: WALLET });
});

test('POST /redeploys/:id/prepare-mint y /abandon pasan el id y el usuario', async () => {
  const mint = await call('POST', '/redeploys/5/prepare-mint', {}, { prepareMint: () => ({ txPlan: [] }) });
  assert.equal(mint.status, 200);
  assert.deepEqual(mint.calls[0].args, { userId: 1, id: 5 });
  const abandon = await call('POST', '/redeploys/5/abandon', {}, { abandon: () => ({ id: 5, phase: 'abandoned' }) });
  assert.equal(abandon.status, 200);
  assert.deepEqual(abandon.calls[0].args, { userId: 1, id: 5 });
  assert.equal(abandon.json.data.phase, 'abandoned');
});

test('POST /redeploys/:id/prepare-mint acepta un slippage nuevo y rechaza uno fuera de rango', async () => {
  const ok = await call('POST', '/redeploys/5/prepare-mint', { slippageBps: 300 }, { prepareMint: () => ({ txPlan: [] }) });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.calls[0].args, { userId: 1, id: 5, slippageBps: 300 });
  for (const slippageBps of [0, 5001, 'x']) {
    const bad = await call('POST', '/redeploys/5/prepare-mint', { slippageBps }, { prepareMint: () => ({}) });
    assert.equal(bad.status, 400, String(slippageBps));
    assert.equal(bad.calls.length, 0);
  }
});

test('POST /redeploys/:id/mint-sent guarda el hash del mint con el usuario autenticado', async () => {
  const MINT = `0x${'c3'.repeat(32)}`;
  const ok = await call('POST', '/redeploys/5/mint-sent', { txHash: MINT }, { markMintSent: () => ({ id: 5, mintTxHash: MINT }) });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.calls[0].args, { userId: 1, id: 5, txHash: MINT });
  const bad = await call('POST', '/redeploys/5/mint-sent', { txHash: '0x12' }, { markMintSent: () => ({}) });
  assert.equal(bad.status, 400);
  assert.equal(bad.calls.length, 0);
});

test('un mint en vuelo, una posición de otra cuenta o un redespliegue ya vivo llegan como 409/403 legibles', async () => {
  const { ConflictError, ForbiddenError } = require('../src/errors/app-error');
  const pending = await call('POST', '/redeploys/5/prepare-mint', {}, {
    prepareMint: () => { throw new ConflictError('El mint está enviado y todavía no se confirmó.', { code: 'REDEPLOY_MINT_PENDING' }); },
  });
  assert.equal(pending.status, 409);
  assert.match(JSON.stringify(pending.json), /todavía no se confirmó/);
  assert.match(JSON.stringify(pending.json), /REDEPLOY_MINT_PENDING/);
  const foreign = await call('POST', '/redeploys', WITHDRAWN, {
    recordWithdrawn: () => { throw new ForbiddenError('Esta posición la gestiona otra cuenta'); },
  });
  assert.equal(foreign.status, 403);
  assert.match(JSON.stringify(foreign.json), /otra cuenta/);
});

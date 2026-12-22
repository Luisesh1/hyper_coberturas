const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const jwt = require('jsonwebtoken');

const app = require('../src/app');
const config = require('../src/config');
const authService = require('../src/services/auth.service');
const lpOrchestratorService = require('../src/services/lp-orchestrator.service');

// «Cerrar LP» y «Cerrar LP y archivar» preparan el cierre en el server. Con los
// mínimos de la banda ±slippage, el cierre tiene que poder llevar el slippage
// que elija la persona, con los mismos límites que las demás acciones de LP.

async function postKillLp(body) {
  const originalValidateSessionToken = authService.validateSessionToken;
  const originalKillLp = lpOrchestratorService.killLp;
  const calls = [];
  authService.validateSessionToken = async () => ({
    id: 1, userId: 1, username: 'tester', name: 'Tester', role: 'user', active: true,
  });
  lpOrchestratorService.killLp = async (args) => {
    calls.push(args);
    return { action: 'close-keep-assets', prepareResult: { txPlan: [] } };
  };
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { address, port } = server.address();
  try {
    const res = await fetch(`http://${address}:${port}/api/lp-orchestrators/7/kill-lp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${jwt.sign({ userId: 1, username: 'tester', role: 'user' }, config.jwt.secret)}`,
      },
      body: JSON.stringify(body),
    });
    return { status: res.status, calls };
  } finally {
    authService.validateSessionToken = originalValidateSessionToken;
    lpOrchestratorService.killLp = originalKillLp;
    server.close();
  }
}

test('POST /kill-lp pasa el slippage elegido a killLp', async () => {
  const { status, calls } = await postKillLp({ mode: 'keep', archiveAfter: true, slippageBps: 300 });
  assert.equal(status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].mode, 'keep');
  assert.equal(calls[0].archiveAfter, true);
  assert.equal(calls[0].slippageBps, 300);
});

test('POST /kill-lp sin slippage deja que el builder use el de por defecto', async () => {
  const { status, calls } = await postKillLp({ mode: 'keep' });
  assert.equal(status, 200);
  assert.equal(calls[0].slippageBps, undefined);
});

test('POST /kill-lp rechaza un slippage fuera de [1, 5000] o no entero', async () => {
  for (const slippageBps of [0, -1, 5001, 1.5, '100']) {
    const { status, calls } = await postKillLp({ mode: 'keep', slippageBps });
    assert.equal(status, 400, `slippageBps ${JSON.stringify(slippageBps)} debe dar 400`);
    assert.equal(calls.length, 0);
  }
});

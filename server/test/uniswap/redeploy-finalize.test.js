const test = require('node:test');
const assert = require('node:assert/strict');
const { ethers } = require('ethers');

const uniswapService = require('../../src/services/uniswap.service');
const protectedPoolRepo = require('../../src/repositories/protected-uniswap-pool.repository');
const redeployService = require('../../src/services/uniswap/redeploy.service');
const { finalizePositionActionAfterReceipts } = require('../../src/services/uniswap/actions/finalize');

// El finalize de la fase 2 (el mint) cierra el redespliegue v3 como 'done' con
// la posición nueva. Así, aunque la persona cierre la pestaña justo después de
// minar el mint, el redespliegue no se queda colgado: el finalize lo procesa
// el servidor con reintentos.

const WALLET = ethers.getAddress('0x00000000000000000000000000000000a11ce000');
const NPM = ethers.getAddress('0xc36442b4a4522e871399cd717abdd847ab11fe88');
const nft = new ethers.Interface(['event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)']);
const mintReceipt = {
  hash: `0x${'c3'.repeat(32)}`, status: 1, blockNumber: 1, to: NPM,
  logs: [{ address: NPM, ...nft.encodeEventLog('Transfer', [ethers.ZeroAddress, WALLET, 999n]) }],
};

function stubs(t) {
  t.mock.method(uniswapService, 'scanPoolsCreatedByWallet', async () => ({ pools: [{ identifier: '999' }] }));
  t.mock.method(protectedPoolRepo, 'findByPositionIdentifier', async () => []);
  return t.mock.method(redeployService, 'markDoneFromFinalize', async () => null);
}

for (const [action, mark] of [['modify-range', '11'], ['rebalance', '22']]) {
  test(`finalize v3 ${action}: cierra el redespliegue con la posición nueva`, async (t) => {
    const markDone = stubs(t);
    markDone.mock.mockImplementation(async () => ({ id: 5, phase: 'done' }));
    // El finalize cachea por hashes: cada caso con los suyos.
    const PHASE1 = [`0x${mark.repeat(32)}`, `0x${'b2'.repeat(32)}`];
    const result = await finalizePositionActionAfterReceipts({
      userId: 1, action, network: 'arbitrum', version: 'v3', walletAddress: WALLET, positionIdentifier: '424242',
      txHashes: [...PHASE1, mintReceipt.hash], receipts: [mintReceipt],
    });
    assert.equal(result.positionChanges.newPositionIdentifier, '999');
    assert.equal(markDone.mock.callCount(), 1);
    assert.deepEqual(markDone.mock.calls[0].arguments[0], { userId: 1, txHashes: [...PHASE1, mintReceipt.hash], newPositionIdentifier: '999' });
    assert.deepEqual(result.redeploy, { closed: true });
  });
}

test('finalize de otras acciones, de v4 o sin mint no toca redespliegues', async (t) => {
  const markDone = stubs(t);
  const base = { userId: 1, network: 'arbitrum', walletAddress: WALLET, positionIdentifier: '424242' };
  await finalizePositionActionAfterReceipts({ ...base, action: 'increase-liquidity', version: 'v3', txHashes: [`0x${'d4'.repeat(32)}`], receipts: [mintReceipt] });
  await finalizePositionActionAfterReceipts({ ...base, action: 'modify-range', version: 'v3', txHashes: [`0x${'e5'.repeat(32)}`], receipts: [{ ...mintReceipt, logs: [] }] });
  assert.equal(markDone.mock.callCount(), 0);
});

test('un mint v3 que no es de un redespliegue no informa nada del redespliegue', async (t) => {
  stubs(t);
  const result = await finalizePositionActionAfterReceipts({
    userId: 1, action: 'modify-range', network: 'arbitrum', version: 'v3', walletAddress: WALLET, positionIdentifier: '424242',
    txHashes: [`0x${'b8'.repeat(32)}`], receipts: [mintReceipt],
  });
  assert.equal(result.redeploy, null);
});

test('si cerrar el redespliegue falla, se reintenta y el fallo se ve en el resultado (no se traga)', async (t) => {
  const markDone = stubs(t);
  markDone.mock.mockImplementation(async () => { throw new Error('db caída'); });
  const result = await finalizePositionActionAfterReceipts({
    userId: 1, action: 'modify-range', network: 'arbitrum', version: 'v3', walletAddress: WALLET, positionIdentifier: '424242',
    txHashes: [`0x${'f6'.repeat(32)}`], receipts: [mintReceipt],
  });
  // La migración de la protección sigue: la posición nueva existe.
  assert.equal(result.positionChanges.newPositionIdentifier, '999');
  assert.equal(markDone.mock.callCount(), 2, 'un reintento');
  assert.equal(result.redeploy.closed, false);
  assert.match(result.redeploy.error, /db caída/);
});

test('un fallo pasajero al cerrar el redespliegue se resuelve con el reintento', async (t) => {
  const markDone = stubs(t);
  let calls = 0;
  markDone.mock.mockImplementation(async () => { calls += 1; if (calls === 1) throw new Error('timeout'); return { id: 3 }; });
  const result = await finalizePositionActionAfterReceipts({
    userId: 1, action: 'rebalance', network: 'arbitrum', version: 'v3', walletAddress: WALLET, positionIdentifier: '424242',
    txHashes: [`0x${'a7'.repeat(32)}`], receipts: [mintReceipt],
  });
  assert.deepEqual(result.redeploy, { closed: true });
});

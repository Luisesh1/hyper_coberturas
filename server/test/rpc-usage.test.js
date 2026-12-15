const test = require('node:test');
const assert = require('node:assert/strict');

const rpcUsage = require('../src/utils/rpc-usage');

test('atribuye cada peticion a la ruta HTTP que la provoco', async () => {
  rpcUsage.flush();
  await rpcUsage.runWithOrigin('GET /api/wallet-metrics', async () => {
    await new Promise((r) => setTimeout(r, 1));
    rpcUsage.record({ endpoint: 'https://arb.example', chainId: 42161, payload: { method: 'eth_call' } });
  });
  rpcUsage.record({
    endpoint: 'https://arb.example',
    chainId: 42161,
    payload: [{ method: 'eth_call' }, { method: 'eth_blockNumber' }],
  });

  const summary = rpcUsage.flush();
  assert.equal(summary.total, 3);
  assert.deepEqual(summary.byOrigin, { background: 2, 'GET /api/wallet-metrics': 1 });
  const bg = summary.rows.find((r) => r.origin === 'background');
  assert.deepEqual(bg.methods, { eth_call: 1, eth_blockNumber: 1 });
  assert.equal(rpcUsage.snapshot().total, 0, 'flush reinicia la ventana');
});

test('normaliza ids y direcciones para agrupar rutas', () => {
  assert.equal(
    rpcUsage.normalizePath('/api/lp-orchestrators/82/segments?x=1'),
    '/api/lp-orchestrators/:id/segments',
  );
  assert.equal(
    rpcUsage.normalizePath('/api/uniswap/positions/0xB2bD0000000000000000000000000000000375A'),
    '/api/uniswap/positions/:addr',
  );
});

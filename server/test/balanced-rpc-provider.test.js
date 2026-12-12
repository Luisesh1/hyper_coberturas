'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { BalancedJsonRpcProvider } = require('../src/utils/balanced-rpc-provider');

const CHAIN_ID = 42161;
const CHAIN_HEX = '0xa4b1';

/** Simula endpoints: cada uno es una función (payload) => respuesta | throw. */
function makeProvider(handlers, endpoints, opts = {}) {
  const calls = [];
  let now = opts.startAt ?? 1_000_000;
  const provider = new BalancedJsonRpcProvider(endpoints, CHAIN_ID, {
    now: () => now,
    fetchImpl: async (url, payload) => {
      calls.push({ url, method: Array.isArray(payload) ? payload.map((p) => p.method) : payload.method });
      const handler = handlers[url];
      const items = Array.isArray(payload) ? payload : [payload];
      if (!Array.isArray(payload) && payload.method === 'eth_chainId' && !handler.custom) {
        return { jsonrpc: '2.0', id: payload.id, result: handler.chainHex || CHAIN_HEX };
      }
      return handler(items);
    },
    ...opts,
  });
  return { provider, calls, advance: (ms) => { now += ms; } };
}

const ok = (value) => (items) => items.map((p) => ({ jsonrpc: '2.0', id: p.id, result: value }));
const rateLimited = (items) => items.map((p) => ({
  jsonrpc: '2.0', id: p.id, error: { code: 429, message: 'Monthly capacity limit exceeded' },
}));

const blockCalls = (calls) => calls.filter((c) => c.method === 'eth_blockNumber' || (Array.isArray(c.method) && c.method.includes('eth_blockNumber')));

test('reparte las peticiones round-robin entre los RPC con key', async () => {
  const { provider, calls } = makeProvider(
    { a: ok('0x1'), b: ok('0x1'), pub: ok('0x1') },
    [{ url: 'a', tier: 1 }, { url: 'b', tier: 1 }, { url: 'pub', tier: 2 }],
  );
  for (let i = 0; i < 4; i += 1) await provider.send('eth_blockNumber', []);
  const used = blockCalls(calls).map((c) => c.url);
  assert.deepEqual(used.sort(), ['a', 'a', 'b', 'b']);
});

test('un 429 hace failover inmediato y deja el endpoint en cooldown', async () => {
  const { provider, calls, advance } = makeProvider(
    { a: rateLimited, b: ok('0x2'), pub: ok('0x2') },
    [{ url: 'a', tier: 1 }, { url: 'b', tier: 1 }, { url: 'pub', tier: 2 }],
  );
  for (let i = 0; i < 4; i += 1) {
    assert.equal(await provider.send('eth_blockNumber', []), '0x2');
  }
  // `a` solo recibe un intento: después queda en cooldown.
  assert.equal(blockCalls(calls).filter((c) => c.url === 'a').length, 1);
  assert.equal(blockCalls(calls).filter((c) => c.url === 'pub').length, 0, 'el público no se toca si hay otro con key');
  const status = provider.getEndpointStatus().find((e) => e.endpoint.includes('a') || e.tier === 1);
  assert.ok(status);
  advance(10 * 60_000);
  calls.length = 0;
  await provider.send('eth_blockNumber', []);
  await provider.send('eth_blockNumber', []);
  assert.ok(blockCalls(calls).some((c) => c.url === 'a'), 'tras el cooldown vuelve a probarse');
});

test('si fallan todos los RPC con key, responde el público', async () => {
  const down = () => { throw new Error('ECONNRESET'); };
  down.custom = false;
  const { provider } = makeProvider(
    { a: rateLimited, b: down, pub: ok('0x3') },
    [{ url: 'a', tier: 1 }, { url: 'b', tier: 1 }, { url: 'pub', tier: 2 }],
  );
  assert.equal(await provider.send('eth_blockNumber', []), '0x3');
});

test('excluye de la red al endpoint que responde otro chainId', async () => {
  const wrong = ok('0x9');
  wrong.chainHex = '0x1';
  const { provider, calls } = makeProvider(
    { a: ok('0x5'), wrong },
    [{ url: 'a', tier: 1 }, { url: 'wrong', tier: 1 }],
  );
  for (let i = 0; i < 4; i += 1) assert.equal(await provider.send('eth_blockNumber', []), '0x5');
  assert.equal(blockCalls(calls).filter((c) => c.url === 'wrong').length, 0);
  const st = provider.getEndpointStatus();
  assert.equal(st[0].supported, true);
  assert.equal(st[1].supported, false);
});

test('un método no soportado se redirige y se recuerda por endpoint', async () => {
  const alchemyFree = (items) => items.map((p) => (p.method === 'eth_getLogs'
    ? { jsonrpc: '2.0', id: p.id, error: { code: -32600, message: 'Under the Free tier plan, you can make eth_getLogs requests with up to a 10 block range' } }
    : { jsonrpc: '2.0', id: p.id, result: '0x1' }));
  const { provider, calls } = makeProvider(
    { alchemy: alchemyFree, drpc: ok([]) },
    [{ url: 'alchemy', tier: 1 }, { url: 'drpc', tier: 1 }],
  );
  for (let i = 0; i < 4; i += 1) {
    assert.deepEqual(await provider.send('eth_getLogs', [{}]), []);
  }
  const logsToAlchemy = calls.filter((c) => c.url === 'alchemy' && c.method === 'eth_getLogs');
  assert.ok(logsToAlchemy.length <= 1, 'tras el primer rechazo no vuelve a mandarle getLogs');
  // Los demás métodos siguen yendo a Alchemy.
  calls.length = 0;
  await provider.send('eth_blockNumber', []);
  await provider.send('eth_blockNumber', []);
  assert.ok(blockCalls(calls).some((c) => c.url === 'alchemy'));
  assert.deepEqual(provider.getEndpointStatus()[0].unsupportedMethods, ['eth_getLogs']);
});

test('un revert de contrato NO hace failover', async () => {
  const revert = (items) => items.map((p) => ({ jsonrpc: '2.0', id: p.id, error: { code: 3, message: 'execution reverted', data: '0x' } }));
  const { provider, calls } = makeProvider(
    { a: revert, b: revert },
    [{ url: 'a', tier: 1 }, { url: 'b', tier: 1 }],
  );
  await assert.rejects(provider.send('eth_call', [{ to: '0x0000000000000000000000000000000000000001', data: '0x' }, 'latest']));
  assert.equal(calls.filter((c) => c.method === 'eth_call').length, 1);
});

test('un 4xx con error JSON-RPC de plan gratuito marca el método y usa otro endpoint', async () => {
  const drpcFree = (items) => items.map((p) => (p.method === 'eth_getLogs'
    ? { jsonrpc: '2.0', id: p.id, error: { code: 35, message: 'ranges over 100 blocks are not supported on free plan' } }
    : { jsonrpc: '2.0', id: p.id, result: '0x1' }));
  const { provider, calls } = makeProvider(
    { drpc: drpcFree, pub: ok([]) },
    [{ url: 'drpc', tier: 1 }, { url: 'pub', tier: 2 }],
  );
  for (let i = 0; i < 3; i += 1) assert.deepEqual(await provider.send('eth_getLogs', [{}]), []);
  assert.equal(calls.filter((c) => c.url === 'drpc' && c.method === 'eth_getLogs').length, 1);
  assert.deepEqual(provider.getEndpointStatus()[0].unsupportedMethods, ['eth_getLogs']);
  assert.equal(provider.getEndpointStatus()[0].consecutiveFailures, 0, 'no se trata como caída del endpoint');
});

const CALL = [{ to: '0x0000000000000000000000000000000000000001', data: '0x' }, 'latest'];

test('un límite de batch trocea en el mismo endpoint y no veta eth_call', async () => {
  const sizes = [];
  const drpcFree = (items) => {
    sizes.push(items.length);
    return items.length > 3
      ? items.map((p) => ({ jsonrpc: '2.0', id: p.id, error: { code: 31, message: 'Batch of more than 3 requests are not allowed on free plan, to use this feature register paid account at drpc.org' } }))
      : items.map((p) => ({ jsonrpc: '2.0', id: p.id, result: `0x0${p.id % 10}` }));
  };
  // Escenario real: Alchemy sin cuota y los dos nodos restantes son dRPC free.
  const { provider } = makeProvider(
    { alchemy: rateLimited, drpc: drpcFree, pub: drpcFree },
    [{ url: 'alchemy', tier: 1 }, { url: 'drpc', tier: 1 }, { url: 'pub', tier: 2 }],
  );
  for (let round = 0; round < 2; round += 1) {
    const results = await Promise.all(Array.from({ length: 10 }, () => provider.send('eth_call', CALL)));
    assert.equal(results.length, 10);
    assert.equal(new Set(results).size, 10, 'cada llamada recibe su propia respuesta');
  }
  assert.equal(sizes.filter((n) => n > 3).length, 1, 'el límite se aprende una sola vez');
  for (const st of provider.getEndpointStatus()) assert.deepEqual(st.unsupportedMethods, []);
});

test('un error de batch como objeto único también trocea', async () => {
  const single = (items) => (items.length > 1
    ? { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'batch requests are not supported on free plan' } }
    : items.map((p) => ({ jsonrpc: '2.0', id: p.id, result: '0x1' })));
  const { provider } = makeProvider({ a: single }, [{ url: 'a', tier: 1 }]);
  const results = await Promise.all(Array.from({ length: 5 }, () => provider.send('eth_call', CALL)));
  assert.deepEqual(results, Array(5).fill('0x1'));
});

/**
 * Un LP de testnet (Base Sepolia) no puede mover una cobertura en la red
 * principal de Hyperliquid: se valoraria y dispararia con precios de mentira
 * sobre dinero real (auditoria cliente M3).
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { createProtectedPool } = require('../src/services/uniswap-protection.service');
const { freeWallets } = require('./helpers/free-wallets');

function testnetPool(overrides = {}) {
  const addr = (n) => `0x${String(n).padStart(40, '0')}`;
  return {
    mode: 'lp_position', version: 'v3', network: 'base-sepolia', identifier: '7',
    owner: addr(1), creator: addr(1), poolAddress: addr(2), token0Address: addr(3), token1Address: addr(4),
    token0: { symbol: 'WETH', decimals: 18 }, token1: { symbol: 'USDC', decimals: 6 },
    rangeLowerPrice: 2000, rangeUpperPrice: 3000, priceCurrent: 2500, currentValueUsd: 2500, inRange: true,
    liquidity: '2000000000000', tickLower: -200311, tickUpper: -196256,
    ...overrides,
  };
}

function deps(hyperliquidIsTestnet, calls) {
  const hedgeSvc = {
    validateCreateRequest: () => {},
    createHedge: async (payload) => { calls.push(['createHedge', payload.direction]); return { id: calls.length, status: 'entry_pending' }; },
  };
  return {
    hyperliquidIsTestnet,
    availableAssets: [{ name: 'ETH', maxLeverage: 25 }],
    mids: { ETH: '2500' },
    hyperliquidAccountsService: { resolveAccount: async () => ({ id: 9, alias: 'test', address: '0xabc' }) },
    protectedPoolRepository: {
      findReusableByIdentity: async () => null,
      listActiveByUser: async () => [],
      create: async () => { calls.push(['create']); return 77; },
      updateSnapshot: async () => 77,
      getById: async () => ({ id: 77, status: 'active' }),
    },
    hedgeRepository: { unlinkByProtectedPoolId: async () => {} },
    hedgeRegistry: { getOrCreate: async () => hedgeSvc },
    walletPurposeService: freeWallets,
    timeInRangeService: { computeRangeMetricsForPool: async () => null, applyRangeMetricsToSnapshot: (s) => s },
  };
}

for (const protectionMode of ['static', 'dynamic', 'delta_neutral']) {
  test(`M3 ${protectionMode}: un LP de testnet no crea cobertura con Hyperliquid en red principal`, async () => {
    const calls = [];
    await assert.rejects(
      createProtectedPool({
        userId: 1, pool: testnetPool(), accountId: 9, leverage: 5, configuredNotionalUsd: 2500, protectionMode,
      }, deps(false, calls)),
      (err) => err.name === 'ValidationError' && /testnet/i.test(err.message),
    );
    assert.deepEqual(calls, [], 'no se escribe ni se envia nada');
  });
}

test('M3: con Hyperliquid en testnet el LP de testnet sigue pudiendo protegerse', async () => {
  const calls = [];
  await createProtectedPool({
    userId: 1, pool: testnetPool(), accountId: 9, leverage: 5, configuredNotionalUsd: 2500, protectionMode: 'static',
  }, deps(true, calls));
  assert.deepEqual(calls, [['create'], ['createHedge', 'short'], ['createHedge', 'long']]);
});

const test = require('node:test');
const assert = require('node:assert/strict');
const { ethers } = require('ethers');

const { releasedFromWithdrawReceipts } = require('../../src/services/uniswap/redeploy-receipts');

// Fase 1 de un redespliegue v3: retiro (decrease+collect) y swap. Lo que la
// fase 2 puede mintear sale de estos receipts, no del saldo de la wallet: así
// un reintento nunca mete en el LP tokens que la persona ya tenía (el bug de
// «redespliega toda la wallet»).

const WALLET = ethers.getAddress('0x00000000000000000000000000000000000000aa');
const NPM = ethers.getAddress('0xc36442b4a4522e871399cd717abdd847ab11fe88');
const ROUTER = ethers.getAddress('0xe592427a0aece92de3edee1f18e0157c05861564');
const POOL = ethers.getAddress('0x00000000000000000000000000000000000000b0');
const WETH = ethers.getAddress('0x82af49447d8a07e3bd95bd0d56f35241523fbab1');
const USDC = ethers.getAddress('0xaf88d065e77c8cc2239327c5edb3a432268e5831');
const OTHER = ethers.getAddress('0x00000000000000000000000000000000000000cc');
const TOKEN_ID = 4242n;

const erc20 = new ethers.Interface(['event Transfer(address indexed from, address indexed to, uint256 value)']);
const npmIface = new ethers.Interface(['event Collect(uint256 indexed tokenId, address recipient, uint256 amount0, uint256 amount1)']);

function transfer(token, from, to, value) {
  const { topics, data } = erc20.encodeEventLog('Transfer', [from, to, value]);
  return { address: token, topics, data };
}

function collect(tokenId, recipient, amount0, amount1) {
  const { topics, data } = npmIface.encodeEventLog('Collect', [tokenId, recipient, amount0, amount1]);
  return { address: NPM, topics, data };
}

function receipt(to, logs, overrides = {}) {
  return { status: 1, from: WALLET, to, hash: `0x${'1'.repeat(64)}`, logs, ...overrides };
}

const BASE = {
  walletAddress: WALLET,
  positionManagerAddress: NPM,
  swapRouterAddress: ROUTER,
  tokenId: TOKEN_ID,
  token0: { address: WETH },
  token1: { address: USDC },
};

const WITHDRAW = receipt(NPM, [
  collect(TOKEN_ID, WALLET, 10n ** 18n, 3_000_000_000n),
  transfer(WETH, POOL, WALLET, 10n ** 18n),
  transfer(USDC, POOL, WALLET, 3_000_000_000n),
]);
const APPROVE = receipt(WETH, []);
// Vende 0.4 WETH por 1190 USDC.
const SWAP = receipt(ROUTER, [
  transfer(WETH, WALLET, POOL, 4n * 10n ** 17n),
  transfer(USDC, POOL, WALLET, 1_190_000_000n),
]);

test('lo liberado es lo que cobró el retiro más lo neto del swap', () => {
  const released = releasedFromWithdrawReceipts({ ...BASE, receipts: [WITHDRAW, APPROVE, SWAP] });
  assert.deepEqual(released, { amount0Raw: 6n * 10n ** 17n, amount1Raw: 4_190_000_000n });
});

test('sin swap (o si el swap no llegó a minarse), es lo que cobró el retiro', () => {
  const released = releasedFromWithdrawReceipts({ ...BASE, receipts: [WITHDRAW] });
  assert.deepEqual(released, { amount0Raw: 10n ** 18n, amount1Raw: 3_000_000_000n });
});

test('transferencias de otros tokens o de terceros no cuentan', () => {
  const noisy = receipt(ROUTER, [
    transfer(WETH, WALLET, POOL, 4n * 10n ** 17n),
    transfer(USDC, POOL, WALLET, 1_190_000_000n),
    transfer(OTHER, POOL, WALLET, 999n),
    transfer(USDC, POOL, OTHER, 5n),
  ]);
  const released = releasedFromWithdrawReceipts({ ...BASE, receipts: [WITHDRAW, noisy] });
  assert.deepEqual(released, { amount0Raw: 6n * 10n ** 17n, amount1Raw: 4_190_000_000n });
});

test('rechaza un primer tx que no retira de esa posición hacia esa wallet', () => {
  const otherPosition = receipt(NPM, [collect(TOKEN_ID + 1n, WALLET, 1n, 1n)]);
  const otherRecipient = receipt(NPM, [collect(TOKEN_ID, OTHER, 1n, 1n)]);
  for (const first of [otherPosition, otherRecipient, SWAP]) {
    assert.throws(() => releasedFromWithdrawReceipts({ ...BASE, receipts: [first] }), { name: 'ValidationError' });
  }
});

test('rechaza txs que no firmó la wallet, que revirtieron o que van a otro contrato', () => {
  for (const bad of [
    receipt(ROUTER, SWAP.logs, { from: OTHER }),
    receipt(ROUTER, SWAP.logs, { status: 0 }),
    receipt(OTHER, SWAP.logs),
  ]) {
    assert.throws(() => releasedFromWithdrawReceipts({ ...BASE, receipts: [WITHDRAW, bad] }), { name: 'ValidationError' });
  }
});

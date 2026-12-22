'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ethers } = require('ethers');
const { detectMint } = require('../../src/services/uniswap/redeploy-mint-detector');

const NPM = '0xC36442b4a4522E871399CD717aBDD847Ab11FE88';
const WALLET = '0x1111111111111111111111111111111111111111';
const MINT_HASH = `0x${'c3'.repeat(32)}`;
const WETH = '0x2222222222222222222222222222222222222222';
const USDC = '0x3333333333333333333333333333333333333333';

const ROW = {
  id: 7, network: 'arbitrum', walletAddress: WALLET, positionIdentifier: '100',
  tickLower: -600, tickUpper: 600, mintTxHash: null,
};

const pos = (over = {}) => ({ token0: WETH, token1: USDC, fee: 500n, tickLower: -600n, tickUpper: 600n, liquidity: 5n, ...over });

function chain({ receipts = {}, txs = {}, owned = [], positions = {} } = {}) {
  return {
    provider: {
      async getTransactionReceipt(hash) { return receipts[hash] || null; },
      async getTransaction(hash) { return txs[hash] || null; },
    },
    positionManager: {
      async balanceOf() { return BigInt(owned.length); },
      async tokenOfOwnerByIndex(_w, i) { return BigInt(owned[Number(i)]); },
      async positions(id) {
        const p = positions[String(id)];
        if (!p) throw new Error('Invalid token ID');
        return p;
      },
    },
    positionManagerAddress: NPM,
  };
}

const transferLog = (tokenId, to = WALLET) => ({
  address: NPM,
  topics: [
    ethers.id('Transfer(address,address,uint256)'),
    ethers.zeroPadValue('0x', 32),
    ethers.zeroPadValue(to.toLowerCase(), 32),
    ethers.toBeHex(tokenId, 32),
  ],
});

test('con el hash del mint minado, devuelve el NFT nuevo del receipt', async () => {
  const deps = chain({ receipts: { [MINT_HASH]: { status: 1, logs: [transferLog(555n)] } } });
  assert.deepEqual(await detectMint({ ...ROW, mintTxHash: MINT_HASH }, deps), { status: 'minted', tokenId: '555', txHash: MINT_HASH });
});

test('con el hash enviado y sin receipt, está pendiente', async () => {
  const deps = chain({ txs: { [MINT_HASH]: { hash: MINT_HASH } } });
  assert.deepEqual(await detectMint({ ...ROW, mintTxHash: MINT_HASH }, deps), { status: 'pending', txHash: MINT_HASH });
});

test('sin hash, encuentra el NFT nuevo del mismo pool y rango entre los últimos de la wallet', async () => {
  const deps = chain({
    owned: ['50', '100', '120', '130'],
    positions: {
      100: pos({ tickLower: -1200n, tickUpper: 1200n, liquidity: 0n }),
      120: pos(),
      130: pos({ token1: WETH, token0: USDC }), // otro pool con los mismos ticks
    },
  });
  assert.deepEqual(await detectMint(ROW, deps), { status: 'minted', tokenId: '120', txHash: null });
});

test('un mint revertido, otro rango, sin liquidez o más viejo que el retiro no cuentan', async () => {
  const deps = chain({
    receipts: { [MINT_HASH]: { status: 0, logs: [] } },
    owned: ['90', '100', '110', '111'],
    positions: {
      90: pos(),
      100: pos({ tickLower: -1200n, tickUpper: 1200n }),
      110: pos({ tickLower: -60n }),
      111: pos({ liquidity: 0n }),
    },
  });
  assert.deepEqual(await detectMint({ ...ROW, mintTxHash: MINT_HASH }, deps), { status: 'none' });
});

test('si la red falla, lanza (quien llama decide)', async () => {
  const deps = chain();
  deps.positionManager.balanceOf = async () => { throw new Error('rpc caído'); };
  await assert.rejects(detectMint(ROW, deps), /rpc caído/);
});

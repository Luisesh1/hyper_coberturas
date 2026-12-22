'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ethers } = require('ethers');
const { detectMint, tokenFloorOf } = require('../../src/services/uniswap/redeploy-mint-detector');

const NPM = '0xC36442b4a4522E871399CD717aBDD847Ab11FE88';
const WALLET = '0x1111111111111111111111111111111111111111';
const MINT_HASH = `0x${'c3'.repeat(32)}`;
const WETH = '0x2222222222222222222222222222222222222222';
const USDC = '0x3333333333333333333333333333333333333333';

// El retiro fue del #100; al registrarlo la wallet tenía hasta el #105.
const ROW = {
  id: 7, network: 'arbitrum', walletAddress: WALLET, positionIdentifier: '100',
  tickLower: -600, tickUpper: 600, mintTxHash: null, mintTokenFloor: '105',
};

const pos = (over = {}) => ({ token0: WETH, token1: USDC, fee: 500n, tickLower: -600n, tickUpper: 600n, liquidity: 5n, ...over });

function chain({ receipts = {}, txs = {}, owned = [], positions = {} } = {}) {
  return {
    provider: {
      async getTransactionReceipt(hash) { return receipts[hash] || null; },
      async getTransaction(hash) { return txs[hash] || null; },
    },
    positionManager: {
      async positions(id) {
        const p = positions[String(id)];
        if (!p) throw new Error('Invalid token ID');
        return p;
      },
    },
    listOwned: async () => owned.map(BigInt),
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

test('el piso es el mayor tokenId de la wallet, y nunca menos que el LP retirado', () => {
  assert.equal(tokenFloorOf([5n, 105n, 40n], '100'), '105');
  assert.equal(tokenFloorOf([], '100'), '100');
});

test('con el hash del mint minado, devuelve el NFT nuevo del receipt', async () => {
  const deps = chain({
    receipts: { [MINT_HASH]: { status: 1, logs: [transferLog(555n)] } },
    positions: { 100: pos(), 555: pos() },
  });
  assert.deepEqual(await detectMint({ ...ROW, mintTxHash: MINT_HASH }, deps), { status: 'minted', tokenId: '555', txHash: MINT_HASH });
});

test('un hash cuyo mint es de otro pool, otro rango o no supera el piso no cierra el redespliegue', async () => {
  for (const [tokenId, position] of [[555n, pos({ tickLower: -60n })], [556n, pos({ token1: WETH, token0: USDC })], [104n, pos()]]) {
    const deps = chain({
      receipts: { [MINT_HASH]: { status: 1, logs: [transferLog(tokenId)] } },
      positions: { 100: pos({ tickLower: -1200n, tickUpper: 1200n }), [String(tokenId)]: position },
    });
    assert.deepEqual(await detectMint({ ...ROW, mintTxHash: MINT_HASH }, deps), { status: 'none' }, String(tokenId));
  }
});

test('con el hash enviado y sin receipt, está pendiente', async () => {
  const deps = chain({ txs: { [MINT_HASH]: { hash: MINT_HASH } } });
  assert.deepEqual(await detectMint({ ...ROW, mintTxHash: MINT_HASH }, deps), { status: 'pending', txHash: MINT_HASH });
});

test('un LP que la wallet ya tenía (mismo pool y rango) no cuenta como el nuevo', async () => {
  // Revisión 2, N1: #105 es de antes del registro (rebalance mantiene el rango).
  const deps = chain({
    owned: ['50', '100', '105'],
    positions: { 100: pos({ liquidity: 0n }), 105: pos() },
  });
  assert.deepEqual(await detectMint(ROW, deps), { status: 'none' });
});

test('sin hash, encuentra el NFT de este pool y rango por encima del piso, en cualquier posición del índice', async () => {
  const deps = chain({
    // Tras quemar NFTs el índice no va en orden: el nuevo puede quedar primero.
    owned: ['120', ...Array.from({ length: 20 }, (_, i) => String(i + 1)), '100', '130'],
    positions: {
      100: pos({ tickLower: -1200n, tickUpper: 1200n, liquidity: 0n }),
      120: pos({ liquidity: 0n }), // vaciado después: el mint ocurrió igual
      130: pos({ token1: WETH, token0: USDC }), // otro pool con los mismos ticks
    },
  });
  assert.deepEqual(await detectMint(ROW, deps), { status: 'minted', tokenId: '120', txHash: null });
});

test('una fila sin piso solo se resuelve por el hash: sin él no se adivina', async () => {
  const deps = chain({ owned: ['100', '120'], positions: { 100: pos(), 120: pos() } });
  assert.deepEqual(await detectMint({ ...ROW, mintTokenFloor: null }, deps), { status: 'none' });
});

test('un mint revertido sin otro candidato no cuenta', async () => {
  const deps = chain({
    receipts: { [MINT_HASH]: { status: 0, logs: [] } },
    owned: ['90', '100', '110'],
    positions: { 90: pos(), 100: pos({ tickLower: -1200n, tickUpper: 1200n }), 110: pos({ tickLower: -60n }) },
  });
  assert.deepEqual(await detectMint({ ...ROW, mintTxHash: MINT_HASH }, deps), { status: 'none' });
});

test('si la red falla, lanza (quien llama decide)', async () => {
  const deps = chain();
  deps.listOwned = async () => { throw new Error('rpc caído'); };
  await assert.rejects(detectMint(ROW, deps), /rpc caído/);
});

// Revisión 3 (m-A): el mint de la fase 2 se minó, el finalize falló y la
// persona quemó el NFT nuevo fuera de la app. positions() revierte con
// "Invalid token ID" para ese id: antes el detector lanzaba en cada intento y
// el redespliegue quedaba atascado (409 siempre, sin vencimiento).
const poolMintLog = (tickLower, tickUpper, owner = NPM) => ({
  address: '0x4444444444444444444444444444444444444444',
  topics: [
    ethers.id('Mint(address,address,int24,int24,uint128,uint256,uint256)'),
    ethers.zeroPadValue(owner.toLowerCase(), 32),
    ethers.toBeHex(BigInt.asUintN(256, BigInt(tickLower)), 32),
    ethers.toBeHex(BigInt.asUintN(256, BigInt(tickUpper)), 32),
  ],
});
const invalidTokenId = () => Object.assign(new Error('execution reverted: "Invalid token ID"'), {
  code: 'CALL_EXCEPTION', reason: 'Invalid token ID',
});

test('un NFT del mint guardado que ya se quemó cuenta como minteado (y quemado), con el rango del receipt', async () => {
  const deps = chain({
    receipts: { [MINT_HASH]: { status: 1, logs: [poolMintLog(-600, 600), transferLog(555n)] } },
    positions: { 100: pos() },
  });
  const base = deps.positionManager.positions;
  deps.positionManager.positions = async (id) => {
    if (String(id) === '555') throw invalidTokenId();
    return base(id);
  };
  assert.deepEqual(
    await detectMint({ ...ROW, mintTxHash: MINT_HASH }, deps),
    { status: 'minted', tokenId: '555', txHash: MINT_HASH, burned: true }
  );
});

test('quemado pero de otro rango, o por debajo del piso, no cuenta', async () => {
  for (const [logs, tokenId] of [[[poolMintLog(-60, 600), transferLog(555n)], '555'], [[poolMintLog(-600, 600), transferLog(104n)], '104']]) {
    const deps = chain({ receipts: { [MINT_HASH]: { status: 1, logs } }, positions: { 100: pos() } });
    const base = deps.positionManager.positions;
    deps.positionManager.positions = async (id) => {
      if (String(id) === tokenId) throw invalidTokenId();
      return base(id);
    };
    assert.deepEqual(await detectMint({ ...ROW, mintTxHash: MINT_HASH }, deps), { status: 'none' }, tokenId);
  }
});

test('cualquier otro error al leer el NFT del mint sigue lanzando (no se da por quemado)', async () => {
  const deps = chain({
    receipts: { [MINT_HASH]: { status: 1, logs: [poolMintLog(-600, 600), transferLog(555n)] } },
    positions: { 100: pos() },
  });
  const base = deps.positionManager.positions;
  deps.positionManager.positions = async (id) => {
    if (String(id) === '555') throw Object.assign(new Error('timeout'), { code: 'TIMEOUT' });
    return base(id);
  };
  await assert.rejects(detectMint({ ...ROW, mintTxHash: MINT_HASH }, deps), /timeout/);
});

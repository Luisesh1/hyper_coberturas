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

// Revisión 3 (m-A) y 4 (m-C): el mint de la fase 2 se minó, el finalize falló
// y la persona quemó el NFT nuevo fuera de la app. "Invalid token ID" solo
// prueba la quema si viene de una lectura fijada en un bloque igual o
// posterior al del receipt: un nodo atrasado (RPC balanceado) también lo
// responde para un NFT que existe.
const POOL = '0x4444444444444444444444444444444444444444';
const poolMintLog = (tickLower, tickUpper, { owner = NPM, pool = POOL } = {}) => ({
  address: pool,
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
const RECEIPT_BLOCK = 1000;

// Cadena para el NFT 555 del receipt guardado. `atLatest` y `atBlock(tag)`
// deciden qué responde positions(555) sin bloque fijo y con blockTag.
function burnedChain({ logs = [poolMintLog(-600, 600), transferLog(555n)], latestBlock = RECEIPT_BLOCK + 3, atLatest, atBlock }) {
  const deps = chain({
    receipts: { [MINT_HASH]: { status: 1, blockNumber: RECEIPT_BLOCK, logs } },
    positions: { 100: pos() },
  });
  const base = deps.positionManager.positions;
  const calls = [];
  deps.provider.getBlockNumber = async () => latestBlock;
  deps.poolAddressOf = async () => POOL;
  deps.positionManager.positions = async (id, overrides) => {
    if (String(id) !== '555') return base(id);
    calls.push(overrides?.blockTag ?? 'latest');
    if (overrides?.blockTag === undefined) return atLatest();
    return atBlock(overrides.blockTag);
  };
  return { deps, calls };
}

test('un NFT del mint guardado que no existe en un bloque fijo posterior al receipt está quemado', async () => {
  const { deps, calls } = burnedChain({ atLatest: () => { throw invalidTokenId(); }, atBlock: () => { throw invalidTokenId(); } });
  assert.deepEqual(
    await detectMint({ ...ROW, mintTxHash: MINT_HASH }, deps),
    { status: 'minted', tokenId: '555', txHash: MINT_HASH, burned: true }
  );
  assert.deepEqual(calls, ['latest', RECEIPT_BLOCK + 3], 'la quema se confirma en un bloque fijo');
});

test('un nodo atrasado que no ve el NFT no lo da por quemado: en el bloque fijo existe y es el LP nuevo', async () => {
  const { deps } = burnedChain({ atLatest: () => { throw invalidTokenId(); }, atBlock: () => pos() });
  assert.deepEqual(await detectMint({ ...ROW, mintTxHash: MINT_HASH }, deps), { status: 'minted', tokenId: '555', txHash: MINT_HASH });
});

test('si el último bloque conocido es anterior al receipt, o el nodo no tiene ese bloque, no se puede comprobar', async () => {
  const behind = burnedChain({ latestBlock: RECEIPT_BLOCK - 1, atLatest: () => { throw invalidTokenId(); }, atBlock: () => { throw invalidTokenId(); } });
  await assert.rejects(detectMint({ ...ROW, mintTxHash: MINT_HASH }, behind.deps), /no se puede comprobar/i);
  const missing = burnedChain({
    atLatest: () => { throw invalidTokenId(); },
    atBlock: () => { throw Object.assign(new Error('header not found'), { code: 'UNKNOWN_ERROR' }); },
  });
  await assert.rejects(detectMint({ ...ROW, mintTxHash: MINT_HASH }, missing.deps), /header not found/);
});

test('quemado pero de otro rango, de otro pool o por debajo del piso, no cuenta', async () => {
  const gone = { atLatest: () => { throw invalidTokenId(); }, atBlock: () => { throw invalidTokenId(); } };
  for (const logs of [
    [poolMintLog(-60, 600), transferLog(555n)],
    [poolMintLog(-600, 600, { pool: '0x5555555555555555555555555555555555555555' }), transferLog(555n)],
  ]) {
    const { deps } = burnedChain({ logs, ...gone });
    assert.deepEqual(await detectMint({ ...ROW, mintTxHash: MINT_HASH }, deps), { status: 'none' });
  }
  const { deps } = burnedChain({ ...gone });
  assert.deepEqual(await detectMint({ ...ROW, mintTxHash: MINT_HASH, mintTokenFloor: '600' }, deps), { status: 'none' });
});

test('cualquier otro error al leer el NFT del mint sigue lanzando (no se da por quemado)', async () => {
  const { deps } = burnedChain({ atLatest: () => { throw Object.assign(new Error('timeout'), { code: 'TIMEOUT' }); }, atBlock: () => pos() });
  await assert.rejects(detectMint({ ...ROW, mintTxHash: MINT_HASH }, deps), /timeout/);
});

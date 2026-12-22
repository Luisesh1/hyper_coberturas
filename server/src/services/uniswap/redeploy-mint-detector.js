/**
 * ¿Ya existe en cadena el LP nuevo de un redespliegue?
 *
 * Lo usan prepareMint, abandon y abandonExpired antes de armar otro mint o de
 * cerrar la cobertura: si el mint de la fase 2 se minó pero el finalize falló
 * o nunca corrió, la fila sigue en 'redeploying' y sin esta comprobación se
 * mintearía dos veces o se cerraría la cobertura con el LP nuevo vivo.
 *
 * Devuelve { status: 'minted', tokenId, txHash } | { status: 'pending', txHash }
 * | { status: 'none' }. Si la red falla, lanza: quien llama decide (una acción
 * de la persona responde 409; el vencimiento lo deja para la próxima vuelta).
 *
 * El piso (mint_token_floor) es el mayor tokenId de la wallet al registrar la
 * fase 1. Los tokenId del PositionManager solo crecen y el mint de la fase 2
 * solo se prepara después del registro: queda por encima del piso, y un LP que
 * la wallet ya tenía (aunque sea del mismo pool y rango) por debajo.
 *
 * Primero el hash del mint, si el cliente lo registró al enviarlo; el NFT que
 * creó tiene que ser de este pool, con este rango y por encima del piso. Si no
 * hay hash (o la tx desapareció o revirtió), se miran todos los NFT de la
 * wallet por encima del piso. No se usa getLogs: los RPC limitan el rango.
 * Sin piso (filas de antes de que existiera) solo cuenta el hash.
 */
const { ethers } = require('ethers');
const { V3_POSITION_MANAGER_ABI, V3_FACTORY_ABI } = require('./abis');
const { getNetworkConfig, getProvider, normalizeAddress } = require('./actions/helpers');
const onChainManager = require('../onchain-manager.service');

const TRANSFER_TOPIC = ethers.id('Transfer(address,address,uint256)');
const ZERO_TOPIC = ethers.zeroPadValue('0x', 32);

function mintedTokenFromReceipt(receipt, positionManagerAddress, walletAddress) {
  const walletTopic = ethers.zeroPadValue(walletAddress.toLowerCase(), 32);
  for (const log of receipt.logs || []) {
    if (String(log.address).toLowerCase() !== positionManagerAddress.toLowerCase()) continue;
    const [topic0, from, to, id] = log.topics || [];
    if (topic0 === TRANSFER_TOPIC && from === ZERO_TOPIC && String(to).toLowerCase() === walletTopic && id) {
      return BigInt(id).toString();
    }
  }
  return null;
}

const POOL_MINT_TOPIC = ethers.id('Mint(address,address,int24,int24,uint128,uint256,uint256)');

// Rango del mint según el evento Mint del pool en el mismo receipt (owner = el
// PositionManager). Sirve cuando el NFT ya no existe y positions() revierte.
function mintedRangeFromReceipt(receipt, positionManagerAddress) {
  const npmTopic = ethers.zeroPadValue(positionManagerAddress.toLowerCase(), 32);
  for (const log of receipt.logs || []) {
    const [topic0, owner, lower, upper] = log.topics || [];
    if (topic0 === POOL_MINT_TOPIC && String(owner).toLowerCase() === npmTopic && lower && upper) {
      return {
        pool: String(log.address).toLowerCase(),
        tickLower: Number(BigInt.asIntN(256, BigInt(lower))),
        tickUpper: Number(BigInt.asIntN(256, BigInt(upper))),
      };
    }
  }
  return null;
}

// El PositionManager v3 revierte positions() con "Invalid token ID" para un id
// que no existe (o se quemó). Solo ese error: uno de red no prueba nada.
function isInvalidTokenIdError(err) {
  return err?.reason === 'Invalid token ID' || /Invalid token ID/.test(String(err?.shortMessage || err?.message || ''));
}

const samePool = (a, b) => String(a.token0).toLowerCase() === String(b.token0).toLowerCase()
  && String(a.token1).toLowerCase() === String(b.token1).toLowerCase()
  && Number(a.fee) === Number(b.fee);

/** Mayor tokenId de la wallet; nunca menos que el LP retirado. */
function tokenFloorOf(ownedIds, oldTokenId) {
  let floor = BigInt(oldTokenId);
  for (const id of ownedIds) if (BigInt(id) > floor) floor = BigInt(id);
  return floor.toString();
}

async function detectMint(row, { provider, positionManager, positionManagerAddress, listOwned, poolAddressOf }) {
  const wallet = row.walletAddress;
  const oldId = BigInt(row.positionIdentifier);
  const floor = row.mintTokenFloor != null ? BigInt(row.mintTokenFloor) : null;
  let old;
  const oldPosition = async () => {
    if (old === undefined) old = await positionManager.positions(oldId).catch(() => null);
    return old;
  };
  // Del mismo pool que el LP retirado y con el rango de la fila. La liquidez
  // no importa: un LP nuevo vaciado después igual se minteó.
  const matches = async (position) => {
    if (Number(position.tickLower) !== row.tickLower || Number(position.tickUpper) !== row.tickUpper) return false;
    const previous = await oldPosition();
    return !previous || samePool(previous, position);
  };
  const isRedeployMint = async (tokenId) => tokenId > (floor ?? oldId) && matches(await positionManager.positions(tokenId));

  if (row.mintTxHash) {
    const receipt = await provider.getTransactionReceipt(row.mintTxHash);
    const minted = receipt && Number(receipt.status) === 1
      ? mintedTokenFromReceipt(receipt, positionManagerAddress, wallet)
      : null;
    if (minted && BigInt(minted) > (floor ?? oldId)) {
      const tokenId = BigInt(minted);
      let position = null;
      let burned = false;
      try {
        position = await positionManager.positions(tokenId);
      } catch (err) {
        if (!isInvalidTokenIdError(err)) throw err;
        // ¿Quemado, o un nodo atrasado (RPC balanceado) que aún no ve el mint?
        // Solo una lectura fijada en un bloque igual o posterior al del receipt
        // lo distingue: un nodo sin ese bloque falla con otro error (no con
        // "Invalid token ID") y eso queda como "no se pudo comprobar".
        const latest = Number(await provider.getBlockNumber());
        const receiptBlock = Number(receipt.blockNumber);
        if (!Number.isFinite(receiptBlock) || !(latest >= receiptBlock)) {
          throw new Error('No se puede comprobar el NFT del mint: la red todavía no llega al bloque del receipt');
        }
        try {
          position = await positionManager.positions(tokenId, { blockTag: latest });
        } catch (pinnedErr) {
          if (!isInvalidTokenIdError(pinnedErr)) throw pinnedErr;
          burned = true;
        }
      }
      if (position && await matches(position)) return { status: 'minted', tokenId: minted, txHash: row.mintTxHash };
      if (burned) {
        // Minteado por este receipt y quemado después (la persona lo cerró
        // fuera de la app antes de que el finalize lo registrara). El rango y
        // el pool salen del evento Mint del pool en el mismo receipt.
        const range = mintedRangeFromReceipt(receipt, positionManagerAddress);
        const previous = await oldPosition();
        const pool = previous && poolAddressOf ? String(await poolAddressOf(previous)).toLowerCase() : null;
        if (range && range.tickLower === row.tickLower && range.tickUpper === row.tickUpper
          && (!pool || pool === range.pool)) {
          return { status: 'minted', tokenId: minted, txHash: row.mintTxHash, burned: true };
        }
      }
    }
    if (!receipt && await provider.getTransaction(row.mintTxHash)) {
      return { status: 'pending', txHash: row.mintTxHash };
    }
  }

  if (floor === null) return { status: 'none' };
  const candidates = (await listOwned(wallet))
    .map((id) => BigInt(id))
    .filter((id) => id > floor)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const tokenId of candidates) {
    if (await isRedeployMint(tokenId)) return { status: 'minted', tokenId: tokenId.toString(), txHash: null };
  }
  return { status: 'none' };
}

// Todos los tokenId de la wallet, en lotes de Multicall3: el orden del índice
// no sirve (al quemar o transferir un NFT, ERC721Enumerable lo reordena).
async function listOwnedTokenIds({ networkConfig, positionManager, positionManagerAddress, wallet }) {
  const balance = Number(await positionManager.balanceOf(wallet));
  const ids = [];
  for (let start = 0; start < balance; start += 100) {
    const calls = [];
    for (let index = start; index < Math.min(balance, start + 100); index += 1) {
      calls.push({ target: positionManagerAddress, abi: V3_POSITION_MANAGER_ABI, method: 'tokenOfOwnerByIndex', args: [wallet, index] });
    }
    const results = await onChainManager.aggregate({ networkConfig, calls, scope: 'uniswap-redeploy' });
    for (const result of results) {
      if (!result.success) throw new Error('No se pudo leer un NFT de la wallet');
      ids.push(BigInt(result.value));
    }
  }
  return ids;
}

function chainDeps(network) {
  const networkConfig = getNetworkConfig(network);
  const provider = getProvider(networkConfig);
  const positionManagerAddress = normalizeAddress(networkConfig.deployments.v3.positionManager, 'positionManager');
  const positionManager = onChainManager.getContract({
    runner: provider, address: positionManagerAddress, abi: V3_POSITION_MANAGER_ABI,
  });
  const factory = onChainManager.getContract({
    runner: provider,
    address: normalizeAddress(networkConfig.deployments.v3.eventSource, 'factory'),
    abi: V3_FACTORY_ABI,
  });
  return {
    provider,
    positionManager,
    positionManagerAddress,
    poolAddressOf: (position) => factory.getPool(position.token0, position.token1, position.fee),
    listOwned: (wallet) => listOwnedTokenIds({ networkConfig, positionManager, positionManagerAddress, wallet }),
  };
}

async function findRedeployMint(row) {
  return detectMint(row, chainDeps(row.network));
}

/** Piso del mint: el mayor tokenId de la wallet al registrar la fase 1. */
async function readMintTokenFloor({ network, walletAddress, positionIdentifier }) {
  const { listOwned } = chainDeps(network);
  return tokenFloorOf(await listOwned(walletAddress), positionIdentifier);
}

module.exports = { findRedeployMint, readMintTokenFloor, detectMint, tokenFloorOf, mintedTokenFromReceipt };

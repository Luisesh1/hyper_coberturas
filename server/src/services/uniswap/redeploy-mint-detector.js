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
 * Primero el hash del mint, si el cliente lo registró al enviarlo. Si no hay
 * hash (o la tx desapareció o revirtió), se miran las últimas posiciones de la
 * wallet: un NFT más nuevo que el viejo, del mismo pool, con los ticks de la
 * fila y liquidez. No se usa getLogs: los RPC limitan el rango de bloques.
 */
const { ethers } = require('ethers');
const { V3_POSITION_MANAGER_ABI } = require('./abis');
const { getNetworkConfig, getProvider, normalizeAddress } = require('./actions/helpers');
const onChainManager = require('../onchain-manager.service');

const TRANSFER_TOPIC = ethers.id('Transfer(address,address,uint256)');
const ZERO_TOPIC = ethers.zeroPadValue('0x', 32);
const MAX_SCAN = 10;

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

const samePool = (a, b) => String(a.token0).toLowerCase() === String(b.token0).toLowerCase()
  && String(a.token1).toLowerCase() === String(b.token1).toLowerCase()
  && Number(a.fee) === Number(b.fee);

async function detectMint(row, { provider, positionManager, positionManagerAddress, maxScan = MAX_SCAN }) {
  const wallet = row.walletAddress;
  if (row.mintTxHash) {
    const receipt = await provider.getTransactionReceipt(row.mintTxHash);
    if (receipt && Number(receipt.status) === 1) {
      const tokenId = mintedTokenFromReceipt(receipt, positionManagerAddress, wallet);
      if (tokenId) return { status: 'minted', tokenId, txHash: row.mintTxHash };
    }
    if (!receipt && await provider.getTransaction(row.mintTxHash)) {
      return { status: 'pending', txHash: row.mintTxHash };
    }
  }

  const oldId = BigInt(row.positionIdentifier);
  const old = await positionManager.positions(oldId).catch(() => null);
  const balance = BigInt(await positionManager.balanceOf(wallet));
  const lowest = balance > BigInt(maxScan) ? balance - BigInt(maxScan) : 0n;
  for (let index = balance - 1n; index >= lowest; index -= 1n) {
    const tokenId = BigInt(await positionManager.tokenOfOwnerByIndex(wallet, index));
    if (tokenId <= oldId) continue;
    const position = await positionManager.positions(tokenId);
    if (Number(position.tickLower) !== row.tickLower || Number(position.tickUpper) !== row.tickUpper) continue;
    if (BigInt(position.liquidity) === 0n) continue;
    if (old && !samePool(old, position)) continue;
    return { status: 'minted', tokenId: tokenId.toString(), txHash: null };
  }
  return { status: 'none' };
}

async function findRedeployMint(row) {
  const networkConfig = getNetworkConfig(row.network);
  const provider = getProvider(networkConfig);
  const positionManagerAddress = normalizeAddress(networkConfig.deployments.v3.positionManager, 'positionManager');
  const positionManager = onChainManager.getContract({
    runner: provider, address: positionManagerAddress, abi: V3_POSITION_MANAGER_ABI,
  });
  return detectMint(row, { provider, positionManager, positionManagerAddress });
}

module.exports = { findRedeployMint, detectMint, mintedTokenFromReceipt };

/**
 * Lo que liberó la fase 1 de un redespliegue v3 (retiro y swap), leído de los
 * receipts minados. La fase 2 mintea como mucho esto (y nunca más que el saldo
 * de la wallet): un reintento no puede meter en el LP tokens que la persona ya
 * tenía antes.
 *
 * Reglas:
 * - Todos los txs los firmó la wallet, se minaron bien y van al
 *   PositionManager, al SwapRouter o a uno de los dos tokens (aprobaciones).
 * - El primero retira de esa posición hacia esa wallet (evento Collect).
 * - Lo liberado de cada token es lo neto de sus Transfer hacia y desde la
 *   wallet en esos txs: el cobro del retiro entra, lo que el swap vende sale y
 *   lo que compra entra. Otros tokens o terceros no cuentan.
 */
const { ethers } = require('ethers');
const { ValidationError } = require('../../errors/app-error');

const TRANSFER_TOPIC = ethers.id('Transfer(address,address,uint256)');
const collectIface = new ethers.Interface([
  'event Collect(uint256 indexed tokenId, address recipient, uint256 amount0, uint256 amount1)',
]);
const COLLECT_TOPIC = collectIface.getEvent('Collect').topicHash;

const lower = (value) => String(value || '').toLowerCase();

function topicAddress(topic) {
  return lower(ethers.getAddress(ethers.dataSlice(topic, 12)));
}

function withdrewFromPosition(receipt, positionManager, tokenId, wallet) {
  return (receipt.logs || []).some((log) => {
    if (lower(log.address) !== positionManager || log.topics?.[0] !== COLLECT_TOPIC) return false;
    const parsed = collectIface.parseLog(log);
    return parsed.args.tokenId === BigInt(tokenId) && lower(parsed.args.recipient) === wallet;
  });
}

/** Neto por token de los Transfer hacia y desde la wallet. */
function netTokenTransfers(receipts, tokenAddresses, walletAddress) {
  const wallet = lower(walletAddress);
  const tokens = tokenAddresses.map(lower);
  const net = tokens.map(() => 0n);
  for (const receipt of receipts) {
    for (const log of receipt.logs || []) {
      const slot = tokens.indexOf(lower(log.address));
      if (slot === -1 || log.topics?.[0] !== TRANSFER_TOPIC || log.topics.length !== 3) continue;
      const value = BigInt(log.data);
      if (topicAddress(log.topics[2]) === wallet) net[slot] += value;
      if (topicAddress(log.topics[1]) === wallet) net[slot] -= value;
    }
  }
  return net;
}

function releasedFromWithdrawReceipts({
  receipts, walletAddress, positionManagerAddress, swapRouterAddress, tokenId, token0, token1,
}) {
  if (!Array.isArray(receipts) || receipts.length === 0) {
    throw new ValidationError('Faltan los receipts del retiro');
  }
  const wallet = lower(walletAddress);
  const positionManager = lower(positionManagerAddress);
  const tokens = [lower(token0.address), lower(token1.address)];
  const allowedTargets = new Set([positionManager, lower(swapRouterAddress), ...tokens]);

  receipts.forEach((receipt, index) => {
    if (Number(receipt?.status) !== 1) throw new ValidationError(`La transacción ${index + 1} del retiro no se minó bien`);
    if (lower(receipt.from) !== wallet) throw new ValidationError(`La transacción ${index + 1} del retiro no la firmó esta wallet`);
    if (!allowedTargets.has(lower(receipt.to))) throw new ValidationError(`La transacción ${index + 1} del retiro va a un contrato inesperado`);
  });
  if (!withdrewFromPosition(receipts[0], positionManager, tokenId, wallet)) {
    throw new ValidationError('La primera transacción no retira de esta posición hacia esta wallet');
  }

  const net = netTokenTransfers(receipts, tokens, wallet);
  return {
    amount0Raw: net[0] > 0n ? net[0] : 0n,
    amount1Raw: net[1] > 0n ? net[1] : 0n,
  };
}

module.exports = { netTokenTransfers, releasedFromWithdrawReceipts, withdrewFromPosition };

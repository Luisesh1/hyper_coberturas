/**
 * Redespliegues v3 en dos fases (tabla lp_redeploys, migración 079).
 * Una fila viva (phase 'redeploying') significa: el LP se retiró y sus fondos
 * están en la wallet esperando la fase 2 (el mint).
 */
const db = require('../db');
const { parseJson } = require('../utils/json');

function exec(executor) {
  return executor || db;
}

function mapRow(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    userId: Number(row.user_id),
    action: row.action,
    network: row.network,
    version: row.version,
    walletAddress: row.wallet_address,
    positionIdentifier: row.position_identifier,
    tickLower: Number(row.tick_lower),
    tickUpper: Number(row.tick_upper),
    slippageBps: Number(row.slippage_bps),
    withdrawTxHashes: parseJson(row.withdraw_tx_hashes_json, []),
    released: {
      amount0Raw: BigInt(row.released_amount0_raw),
      amount1Raw: BigInt(row.released_amount1_raw),
    },
    phase: row.phase,
    abandonReason: row.abandon_reason || null,
    newPositionIdentifier: row.new_position_identifier || null,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    finishedAt: row.finished_at != null ? Number(row.finished_at) : null,
  };
}

/**
 * Registra una fase 1 minada. Idempotente por el hash del retiro: repetir la
 * misma fase 1 devuelve la fila que ya existe.
 */
async function createRedeploying(record, executor) {
  const now = record.now ?? Date.now();
  const { rows } = await exec(executor).query(
    `INSERT INTO lp_redeploys (
       user_id, action, network, version, wallet_address, position_identifier,
       tick_lower, tick_upper, slippage_bps, withdraw_tx_hashes_json, withdraw_tx_hash,
       released_amount0_raw, released_amount1_raw, phase, created_at, updated_at
     )
     VALUES ($1, $2, $3, 'v3', $4, $5, $6, $7, $8, $9, $10, $11, $12, 'redeploying', $13, $13)
     ON CONFLICT (withdraw_tx_hash) DO NOTHING
     RETURNING *`,
    [
      record.userId, record.action, record.network, record.walletAddress, String(record.positionIdentifier),
      record.tickLower, record.tickUpper, record.slippageBps,
      JSON.stringify(record.withdrawTxHashes), String(record.withdrawTxHashes[0]).toLowerCase(),
      String(record.released.amount0Raw), String(record.released.amount1Raw), now,
    ]
  );
  if (rows[0]) return mapRow(rows[0]);
  return findByWithdrawTxHash(record.withdrawTxHashes[0], executor);
}

async function findByWithdrawTxHash(txHash, executor) {
  const { rows } = await exec(executor).query(
    'SELECT * FROM lp_redeploys WHERE withdraw_tx_hash = $1',
    [String(txHash).toLowerCase()]
  );
  return mapRow(rows[0]);
}

async function getForUser(userId, id, executor) {
  const { rows } = await exec(executor).query(
    'SELECT * FROM lp_redeploys WHERE id = $1 AND user_id = $2',
    [id, userId]
  );
  return mapRow(rows[0]);
}

async function listLiveForUser(userId, { walletAddress = null } = {}, executor) {
  const { rows } = await exec(executor).query(
    `SELECT * FROM lp_redeploys
      WHERE user_id = $1 AND phase = 'redeploying'
        AND ($2::text IS NULL OR lower(wallet_address) = lower($2))
      ORDER BY created_at DESC`,
    [userId, walletAddress]
  );
  return rows.map(mapRow);
}

async function findLiveForPosition({ network, walletAddress, positionIdentifier }, executor) {
  const { rows } = await exec(executor).query(
    `SELECT * FROM lp_redeploys
      WHERE network = $1 AND lower(wallet_address) = lower($2) AND position_identifier = $3
        AND phase = 'redeploying'`,
    [network, walletAddress, String(positionIdentifier)]
  );
  return mapRow(rows[0]);
}

async function listLiveCreatedBefore(cutoff, executor) {
  const { rows } = await exec(executor).query(
    `SELECT * FROM lp_redeploys WHERE phase = 'redeploying' AND created_at <= $1 ORDER BY created_at ASC`,
    [cutoff]
  );
  return rows.map(mapRow);
}

/** Pasa una fila viva a done o abandoned. Devuelve null si ya no estaba viva. */
async function finish(id, { phase, abandonReason = null, newPositionIdentifier = null, now = Date.now() }, executor) {
  const { rows } = await exec(executor).query(
    `UPDATE lp_redeploys
        SET phase = $2, abandon_reason = $3, new_position_identifier = $4,
            updated_at = $5, finished_at = $5
      WHERE id = $1 AND phase = 'redeploying'
      RETURNING *`,
    [id, phase, abandonReason, newPositionIdentifier, now]
  );
  return mapRow(rows[0]);
}

module.exports = {
  mapRow,
  createRedeploying,
  findByWithdrawTxHash,
  getForUser,
  listLiveForUser,
  findLiveForPosition,
  listLiveCreatedBefore,
  finish,
};

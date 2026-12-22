/**
 * Redespliegues v3 en dos fases (tabla lp_redeploys, migración 079).
 * Una fila viva (phase 'redeploying') significa: el LP se retiró y sus fondos
 * están en la wallet esperando la fase 2 (el mint).
 */
const db = require('../db');
const { parseJson } = require('../utils/json');

const { ConflictError } = require('../errors/app-error');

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
    mintTxHash: row.mint_tx_hash || null,
    withdrawBlock: row.withdraw_block != null ? Number(row.withdraw_block) : null,
    mintTokenFloor: row.mint_token_floor ?? null,
    lastRemindedAt: row.last_reminded_at != null ? Number(row.last_reminded_at) : null,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    finishedAt: row.finished_at != null ? Number(row.finished_at) : null,
  };
}

/**
 * Registra una fase 1 minada. Idempotente por (usuario, hash del retiro):
 * repetir la misma fase 1 devuelve la fila que ya existe. Una segunda fase 1
 * viva de la misma persona para la misma posición es un 409 con el id de la
 * que ya está en curso.
 */
async function createRedeploying(record, executor) {
  const now = record.now ?? Date.now();
  let rows;
  try {
    ({ rows } = await exec(executor).query(
      `INSERT INTO lp_redeploys (
         user_id, action, network, version, wallet_address, position_identifier,
         tick_lower, tick_upper, slippage_bps, withdraw_tx_hashes_json, withdraw_tx_hash,
         released_amount0_raw, released_amount1_raw, phase, created_at, updated_at, withdraw_block,
         mint_token_floor
       )
       VALUES ($1, $2, $3, 'v3', $4, $5, $6, $7, $8, $9, $10, $11, $12, 'redeploying', $13, $13, $14, $15)
       ON CONFLICT (user_id, withdraw_tx_hash) DO NOTHING
       RETURNING *`,
      [
        record.userId, record.action, record.network, record.walletAddress, String(record.positionIdentifier),
        record.tickLower, record.tickUpper, record.slippageBps,
        JSON.stringify(record.withdrawTxHashes), String(record.withdrawTxHashes[0]).toLowerCase(),
        String(record.released.amount0Raw), String(record.released.amount1Raw), now,
        record.withdrawBlock ?? null,
        record.mintTokenFloor != null ? String(record.mintTokenFloor) : null,
      ]
    ));
  } catch (err) {
    if (err.code === '23505' && String(err.constraint || '').startsWith('lp_redeploys_one_live')) {
      const live = await findLiveForPosition({
        userId: record.userId,
        network: record.network,
        walletAddress: record.walletAddress,
        positionIdentifier: record.positionIdentifier,
      }, executor);
      throw new ConflictError(
        'Ya hay un redespliegue en curso para esta posición. Continuá ese o dejalo antes de empezar otro.',
        { code: 'REDEPLOY_ALREADY_LIVE', details: { redeployId: live?.id ?? null } }
      );
    }
    throw err;
  }
  if (rows[0]) return mapRow(rows[0]);
  return findByWithdrawTxHash(record.userId, record.withdrawTxHashes[0], executor);
}

async function findByWithdrawTxHash(userId, txHash, executor) {
  const { rows } = await exec(executor).query(
    'SELECT * FROM lp_redeploys WHERE user_id = $1 AND withdraw_tx_hash = $2',
    [userId, String(txHash).toLowerCase()]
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

async function findLiveForPosition({ userId, network, walletAddress, positionIdentifier }, executor) {
  const { rows } = await exec(executor).query(
    `SELECT * FROM lp_redeploys
      WHERE user_id = $1 AND network = $2 AND lower(wallet_address) = lower($3) AND position_identifier = $4
        AND phase = 'redeploying'`,
    [userId, network, walletAddress, String(positionIdentifier)]
  );
  return mapRow(rows[0]);
}

/** Vivas sin actividad (registro, preparar el mint, mint enviado) desde `cutoff`. */
async function listLiveIdleBefore(cutoff, executor) {
  const { rows } = await exec(executor).query(
    `SELECT * FROM lp_redeploys WHERE phase = 'redeploying' AND updated_at <= $1 ORDER BY updated_at ASC`,
    [cutoff]
  );
  return rows.map(mapRow);
}

/** Actividad en una fila viva: el plazo de abandono vuelve a contar desde aquí. */
async function touch(id, { now = Date.now() } = {}, executor) {
  const { rows } = await exec(executor).query(
    `UPDATE lp_redeploys SET updated_at = $2 WHERE id = $1 AND phase = 'redeploying' RETURNING *`,
    [id, now]
  );
  return mapRow(rows[0]);
}

/** Hash del mint de la fase 2, guardado en cuanto la wallet lo envía. */
async function setMintTxHash(id, txHash, { now = Date.now() } = {}, executor) {
  const { rows } = await exec(executor).query(
    `UPDATE lp_redeploys SET mint_tx_hash = $2, updated_at = $3
      WHERE id = $1 AND phase = 'redeploying' RETURNING *`,
    [id, String(txHash).toLowerCase(), now]
  );
  return mapRow(rows[0]);
}

/**
 * ¿Hay otro usuario del que esta wallet+posición sea un LP orquestado o
 * protegido? Es la única pertenencia que la app conoce para una wallet EVM.
 */
async function hasOtherOwner({ userId, network, walletAddress, positionIdentifier }, executor) {
  const { rows } = await exec(executor).query(
    `SELECT 1 FROM lp_orchestrators
      WHERE user_id <> $1 AND status = 'active' AND network = $2
        AND lower(wallet_address) = lower($3) AND active_position_identifier = $4
     UNION ALL
     SELECT 1 FROM protected_uniswap_pools
      WHERE user_id <> $1 AND status = 'active' AND network = $2
        AND lower(wallet_address) = lower($3) AND position_identifier = $4
     LIMIT 1`,
    [userId, network, walletAddress, String(positionIdentifier)]
  );
  return rows.length > 0;
}

/**
 * Qué pasa con la cobertura si la persona deja los fondos en la wallet:
 *  - 'closes_hedge': un orquestador suyo gestiona el LP con una protección
 *    ligada; al abandonar la apaga y cierra el hedge.
 *  - 'protection_stays': hay una protección activa sin orquestador; abandonar
 *    no la toca (el hedge sigue abierto y la persona decide).
 *  - 'none': nada cubre este LP.
 */
async function abandonEffect({ userId, network, walletAddress, positionIdentifier }, executor) {
  const { rows: [row] } = await exec(executor).query(
    `SELECT
       EXISTS (SELECT 1 FROM lp_orchestrators
                WHERE user_id = $1 AND status = 'active' AND network = $2
                  AND lower(wallet_address) = lower($3) AND active_position_identifier = $4
                  AND active_protected_pool_id IS NOT NULL) AS orchestrated,
       EXISTS (SELECT 1 FROM protected_uniswap_pools
                WHERE user_id = $1 AND status = 'active' AND network = $2
                  AND lower(wallet_address) = lower($3) AND position_identifier = $4) AS protected`,
    [userId, network, walletAddress, String(positionIdentifier)]
  );
  if (row?.orchestrated) return 'closes_hedge';
  if (row?.protected) return 'protection_stays';
  return 'none';
}

/**
 * Reserva el recordatorio de una fila viva: solo si nunca se recordó o el
 * último fue hace minIntervalMs o más. Atómico; devuelve null si no tocaba.
 */
async function claimReminder(id, { now = Date.now(), minIntervalMs }, executor) {
  const { rows } = await exec(executor).query(
    `UPDATE lp_redeploys
        SET last_reminded_at = $2
      WHERE id = $1 AND phase = 'redeploying'
        AND (last_reminded_at IS NULL OR last_reminded_at <= $3)
      RETURNING *`,
    [id, now, now - minIntervalMs]
  );
  return mapRow(rows[0]);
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
  listLiveIdleBefore,
  touch,
  setMintTxHash,
  hasOtherOwner,
  abandonEffect,
  claimReminder,
  finish,
};

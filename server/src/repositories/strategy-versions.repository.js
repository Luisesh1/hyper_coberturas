const db = require('../db');

/**
 * Versiones inmutables de estrategia. La tabla rechaza UPDATE y DELETE, así que
 * aquí solo hay altas y lecturas. `create`, `findByHash` y `nextNumber` reciben
 * el cliente de la transacción que guarda la versión; las lecturas por usuario
 * usan el pool.
 */

const SELECT_VERSION = `
  SELECT v.id, v.strategy_id, v.number, v.parent_version_id, v.script_source,
         v.params_json, v.indicators_json, v.contract, v.content_hash,
         v.change_note, v.created_by_user_id, v.created_at
    FROM strategy_versions v`;

function mapRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    strategyId: row.strategy_id,
    number: row.number,
    parentVersionId: row.parent_version_id,
    changeNote: row.change_note,
    contentHash: row.content_hash,
    createdAt: Number(row.created_at),
    createdBy: row.created_by_user_id,
    scriptSource: row.script_source,
    params: row.params_json,
    indicators: row.indicators_json,
    contract: row.contract,
  };
}

async function create(client, row) {
  const { rows } = await client.query(
    `INSERT INTO strategy_versions (
       strategy_id, number, parent_version_id, script_source, params_json,
       indicators_json, contract, content_hash, change_note, created_by_user_id, created_at
     )
     VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8, $9, $10, $11)
     RETURNING id, strategy_id, number, parent_version_id, script_source,
               params_json, indicators_json, contract, content_hash,
               change_note, created_by_user_id, created_at`,
    [
      row.strategyId,
      row.number,
      row.parentVersionId ?? null,
      row.scriptSource,
      JSON.stringify(row.params ?? {}),
      JSON.stringify(row.indicators ?? []),
      row.contract || 'legacy',
      row.contentHash,
      row.changeNote ?? null,
      row.createdByUserId,
      row.now ?? Date.now(),
    ]
  );
  return mapRow(rows[0]);
}

async function getById(userId, id) {
  const { rows } = await db.query(
    `${SELECT_VERSION}
       JOIN strategies s ON s.id = v.strategy_id
      WHERE s.user_id = $1 AND v.id = $2`,
    [userId, id]
  );
  return mapRow(rows[0]);
}

async function listByStrategy(userId, strategyId) {
  const { rows } = await db.query(
    `${SELECT_VERSION}
       JOIN strategies s ON s.id = v.strategy_id
      WHERE s.user_id = $1 AND v.strategy_id = $2
      ORDER BY v.number DESC`,
    [userId, strategyId]
  );
  return rows.map(mapRow);
}

async function findByHash(client, strategyId, hash) {
  const { rows } = await client.query(
    `${SELECT_VERSION}
      WHERE v.strategy_id = $1 AND v.content_hash = $2
      ORDER BY v.number DESC
      LIMIT 1`,
    [strategyId, hash]
  );
  return mapRow(rows[0]);
}

/**
 * Siguiente número de versión. Bloquea la fila de la estrategia hasta el fin
 * de la transacción, de modo que dos altas simultáneas se turnan y no repiten.
 * Devuelve null si la estrategia no existe.
 */
async function nextNumber(client, strategyId) {
  const { rows: locked } = await client.query(
    'SELECT id FROM strategies WHERE id = $1 FOR UPDATE',
    [strategyId]
  );
  if (!locked[0]) return null;
  const { rows } = await client.query(
    'SELECT COALESCE(MAX(number), 0) + 1 AS next FROM strategy_versions WHERE strategy_id = $1',
    [strategyId]
  );
  return rows[0].next;
}

module.exports = { create, findByHash, getById, listByStrategy, nextNumber };

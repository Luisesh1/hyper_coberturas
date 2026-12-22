const db = require('../db');
const { AuthError } = require('../errors/app-error');

/** Lo que hace un agente: el registro de sus escrituras y los experimentos que lanzó. */

/** Se anota antes de empezar: si no se puede, no se escribe nada. Devuelve el id de la fila. */
async function startAudit({ userId, grantId, tool, details, now = Date.now() }) {
  const { rows } = await db.query(
    `INSERT INTO mcp_audit_log (user_id, grant_id, tool, ok, error_code, details_json, created_at)
     VALUES ($1, $2, $3, false, 'UNFINISHED', $4::jsonb, $5) RETURNING id`,
    [userId, grantId, tool, JSON.stringify(details), now]
  );
  return rows[0].id;
}

async function finishAudit(id, { errorCode = null, details }) {
  await db.query(
    'UPDATE mcp_audit_log SET ok = $2, error_code = $3, details_json = $4::jsonb WHERE id = $1',
    [id, errorCode === null, errorCode, JSON.stringify(details)]
  );
}

/**
 * Dentro de la transacción que escribe en nombre de un agente: bloquea su concesión
 * hasta el final y lanza si ya está revocada. Una revocación en curso se espera, así
 * que nada que empezó antes de ella se guarda después.
 */
async function lockLiveGrant(client, grantId) {
  const { rows: [row] } = await client.query('SELECT revoked_at FROM agent_grants WHERE id = $1 FOR SHARE', [grantId]);
  if (!row || row.revoked_at !== null) throw new AuthError('Esta aplicación ya no está conectada');
}

/** { experimentId, requestHash } del que creó esa concesión con esa clave, o null. */
async function findExperiment(grantId, idempotencyKey, client = db) {
  const { rows: [row] } = await client.query(
    'SELECT experiment_id, request_hash FROM agent_experiments WHERE grant_id = $1 AND idempotency_key = $2',
    [grantId, idempotencyKey]
  );
  return row ? { experimentId: row.experiment_id, requestHash: row.request_hash } : null;
}

async function linkExperiment(client, { experimentId, userId, grantId, idempotencyKey, requestHash }) {
  await client.query(
    `INSERT INTO agent_experiments (experiment_id, user_id, grant_id, idempotency_key, request_hash)
     VALUES ($1, $2, $3, $4, $5)`,
    [experimentId, userId, grantId, idempotencyKey, requestHash]
  );
}

/** { botId, requestHash } de la sombra que inició esa concesión con esa clave (start_shadow), o null. */
async function findShadow(grantId, idempotencyKey, client = db) {
  const { rows: [row] } = await client.query(
    'SELECT bot_id, request_hash FROM agent_shadows WHERE grant_id = $1 AND idempotency_key = $2',
    [grantId, idempotencyKey]
  );
  return row ? { botId: row.bot_id, requestHash: row.request_hash } : null;
}

async function linkShadow(client, { botId, userId, grantId, idempotencyKey, requestHash }) {
  await client.query(
    `INSERT INTO agent_shadows (bot_id, user_id, grant_id, idempotency_key, request_hash)
     VALUES ($1, $2, $3, $4, $5)`,
    [botId, userId, grantId, idempotencyKey, requestHash]
  );
}

/** Experimentos en cola del usuario que lanzaron sus agentes, entre todos. */
async function countPending(userId, client = db) {
  const { rows } = await client.query(
    `SELECT count(*)::int AS pending
       FROM experiments e JOIN agent_experiments a ON a.experiment_id = e.id
      WHERE e.user_id = $1 AND e.status = 'pending'`,
    [userId]
  );
  return rows[0].pending;
}

module.exports = {
  countPending, findExperiment, findShadow, finishAudit, linkExperiment, linkShadow, lockLiveGrant, startAudit,
};

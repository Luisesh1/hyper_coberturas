const db = require('../db');
const { NotFoundError } = require('../errors/app-error');
const { cleanText } = require('../utils/pg-text');

/** Decisiones sobre versiones de estrategia. La tabla solo admite altas. */

// created_by_app: nombre de la aplicación, si la anotó un agente. Texto no fiable.
const COLUMNS = `id, user_id, strategy_id, strategy_version_id, decision, reason, experiment_ids, created_at,
  (SELECT g.client_name FROM agent_grants g WHERE g.id = created_by_grant_id) AS created_by_app`;

function mapRow(row) {
  return {
    id: row.id,
    strategyId: row.strategy_id,
    versionId: row.strategy_version_id,
    decision: row.decision,
    reason: row.reason,
    experimentIds: row.experiment_ids,
    createdAt: Number(row.created_at),
    createdBy: row.user_id,
    createdByApp: row.created_by_app ?? null,
  };
}

/**
 * La versión ha de ser del usuario, y los experimentos suyos y de la misma
 * estrategia; si no, NotFoundError, igual que si no existieran. `grantId`: la concesión
 * del agente que la registra, si no es la persona. `client`: el de una transacción abierta.
 */
async function create({ userId, versionId, decision, reason, experimentIds = [], grantId = null, now = Date.now() }, client = db) {
  const ids = [...new Set(experimentIds)];
  const { rows } = await client.query(
    `INSERT INTO strategy_decisions (
       user_id, strategy_id, strategy_version_id, decision, reason, experiment_ids, created_at, created_by_grant_id
     )
     SELECT s.user_id, s.id, v.id, $3, $4, $5::int[], $6, $7
       FROM strategy_versions v
       JOIN strategies s ON s.id = v.strategy_id
      WHERE v.id = $2 AND s.user_id = $1
        AND (SELECT count(*) FROM experiments e
              WHERE e.id = ANY($5::int[]) AND e.user_id = $1 AND e.strategy_id = s.id) = cardinality($5::int[])
     RETURNING ${COLUMNS}`,
    [userId, versionId, decision, cleanText(reason), ids, now, grantId]
  );
  if (!rows[0]) throw new NotFoundError('Versión o experimento no encontrado');
  return mapRow(rows[0]);
}

/** De la más reciente a la más antigua. `cursor` es el `nextCursor` de la página anterior. */
async function listByStrategy(userId, strategyId, { cursor = null, limit = 20 } = {}) {
  const { rows } = await db.query(
    `SELECT ${COLUMNS} FROM strategy_decisions
      WHERE user_id = $1 AND strategy_id = $2 AND ($3::bigint IS NULL OR id < $3)
      ORDER BY id DESC LIMIT $4`,
    [userId, strategyId, cursor, limit + 1]
  );
  const items = rows.slice(0, limit).map(mapRow);
  return { items, nextCursor: rows.length > limit ? items.at(-1).id : null };
}

module.exports = { create, listByStrategy };

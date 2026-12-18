const db = require('../db');
const { NotFoundError, ValidationError } = require('../errors/app-error');

/**
 * Versiones inmutables de estrategia. La tabla rechaza UPDATE y DELETE, así que
 * aquí solo hay altas y lecturas. `create`, `findByHash` y `nextNumber` reciben
 * el cliente de la transacción que guarda la versión; las lecturas por usuario
 * usan el pool.
 */

const SELECT_VERSION = `
  SELECT v.id, v.strategy_id, v.number, v.parent_version_id, v.script_source,
         v.params_json, v.indicators_json, v.contract, v.content_hash,
         v.change_note, v.created_by_user_id, v.created_at,
         -- Nombre de la aplicación, si la guardó un agente: texto no fiable.
         (SELECT g.client_name FROM agent_grants g WHERE g.id = v.created_by_grant_id) AS created_by_app
    FROM strategy_versions v`;

function mapSummary(row) {
  return {
    id: row.id,
    strategyId: row.strategy_id,
    number: row.number,
    parentVersionId: row.parent_version_id,
    changeNote: row.change_note,
    contentHash: row.content_hash,
    createdAt: Number(row.created_at),
    createdByApp: row.created_by_app ?? null,
    createdBy: row.created_by_user_id,
  };
}

function mapRow(row) {
  if (!row) return null;
  return {
    ...mapSummary(row),
    scriptSource: row.script_source,
    params: row.params_json,
    indicators: row.indicators_json,
    contract: row.contract,
  };
}

/**
 * Alta de una versión. Solo se inserta si la estrategia es del usuario que la
 * crea; si no, NotFoundError (igual que una estrategia inexistente). La tabla
 * no admite correcciones posteriores, así que la propiedad se comprueba aquí.
 * Un padre de otra estrategia lo rechaza la clave compuesta (23503).
 * `grantId`: la concesión del agente que la crea, si no es la persona.
 */
async function create(client, row) {
  const { rows } = await client.query(
    `INSERT INTO strategy_versions (
       strategy_id, number, parent_version_id, script_source, params_json,
       indicators_json, contract, content_hash, change_note, created_by_user_id, created_at,
       used_indicators_json, created_by_grant_id
     )
     SELECT s.id, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8, $9, s.user_id, $11, $12::jsonb, $13
       FROM strategies s
      WHERE s.id = $1 AND s.user_id = $10
     RETURNING id, strategy_id, number, parent_version_id, script_source,
               params_json, indicators_json, contract, content_hash,
               change_note, created_by_user_id, created_at,
               (SELECT g.client_name FROM agent_grants g WHERE g.id = $13) AS created_by_app`,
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
      row.usedIndicators ? JSON.stringify(row.usedIndicators) : null,
      row.grantId ?? null,
    ]
  );
  if (!rows[0]) throw new NotFoundError('Estrategia no encontrada');
  return mapRow(rows[0]);
}

/** La concesión del agente que guardó esa versión de la estrategia, o null. */
async function getAuthorGrant(client, strategyId, versionId) {
  const { rows: [row] } = await client.query(
    'SELECT created_by_grant_id FROM strategy_versions WHERE strategy_id = $1 AND id = $2',
    [strategyId, versionId]
  );
  return row?.created_by_grant_id ?? null;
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

/** Los slugs que usa su código, o null si el análisis no lo dejó claro. */
async function getUsedIndicators(versionId) {
  const { rows } = await db.query('SELECT used_indicators_json AS used FROM strategy_versions WHERE id = $1', [versionId]);
  return rows[0]?.used ?? null;
}

/** Exige que la versión sea de esa estrategia y la estrategia del usuario. */
async function assertAssignable(client, userId, strategyId, versionId) {
  const { rows } = await client.query(
    `SELECT 1 FROM strategy_versions v JOIN strategies s ON s.id = v.strategy_id
      WHERE v.id = $1 AND v.strategy_id = $2 AND s.user_id = $3`,
    [versionId, strategyId, userId]
  );
  if (!rows[0]) throw new ValidationError('La versión no es de la estrategia del bot');
}

/** Sin código, parámetros ni indicadores, que pueden pesar 1 MB por versión: se piden con getById. */
async function listByStrategy(userId, strategyId) {
  const { rows } = await db.query(
    `SELECT v.id, v.strategy_id, v.number, v.parent_version_id, v.contract, v.content_hash,
            v.change_note, v.created_by_user_id, v.created_at,
            (SELECT g.client_name FROM agent_grants g WHERE g.id = v.created_by_grant_id) AS created_by_app
       FROM strategy_versions v
       JOIN strategies s ON s.id = v.strategy_id
      WHERE s.user_id = $1 AND v.strategy_id = $2
      ORDER BY v.number DESC`,
    [userId, strategyId]
  );
  return rows.map((row) => ({ ...mapSummary(row), contract: row.contract }));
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
 * NO KEY UPDATE (no UPDATE): choca consigo mismo pero no con el FOR KEY SHARE
 * que toma el alta de un bot, así que no hay deadlock ni se frena a los bots.
 * Devuelve null si la estrategia no existe.
 */
async function nextNumber(client, strategyId) {
  const { rows: locked } = await client.query(
    'SELECT id FROM strategies WHERE id = $1 FOR NO KEY UPDATE',
    [strategyId]
  );
  if (!locked[0]) return null;
  const { rows } = await client.query(
    'SELECT COALESCE(MAX(number), 0) + 1 AS next FROM strategy_versions WHERE strategy_id = $1',
    [strategyId]
  );
  return rows[0].next;
}

module.exports = { assertAssignable, create, findByHash, getAuthorGrant, getById, getUsedIndicators, listByStrategy, nextNumber };

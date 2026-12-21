const db = require('../db');
const { ValidationError } = require('../errors/app-error');

async function listByUser(userId) {
  const { rows } = await db.query(
    `SELECT s.*,
            b.summary_json AS backtest_summary_json,
            b.range_start AS backtest_range_start,
            b.range_end AS backtest_range_end,
            b.updated_at AS backtest_updated_at
     FROM strategies s
     LEFT JOIN strategy_backtests b ON b.strategy_id = s.id
     WHERE s.user_id = $1 AND s.archived_at IS NULL
     ORDER BY s.updated_at DESC, s.id DESC`,
    [userId]
  );
  return rows;
}

/** También devuelve las archivadas: quien la vaya a usar debe mirar `archived_at`. */
async function getById(userId, strategyId) {
  const { rows } = await db.query(
    `SELECT s.*,
            b.summary_json AS backtest_summary_json,
            b.range_start AS backtest_range_start,
            b.range_end AS backtest_range_end,
            b.updated_at AS backtest_updated_at
     FROM strategies s
     LEFT JOIN strategy_backtests b ON b.strategy_id = s.id
     WHERE s.user_id = $1 AND s.id = $2`,
    [userId, strategyId]
  );
  return rows[0] || null;
}

async function create(userId, payload) {
  const { rows } = await db.query(
    `INSERT INTO strategies (
       user_id, name, description, asset_universe_json, timeframe, script_source,
       default_params_json, is_active_draft, created_at, updated_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9)
     RETURNING *`,
    [
      userId,
      payload.name,
      payload.description,
      payload.assetUniverseJson,
      payload.timeframe,
      payload.scriptSource,
      payload.defaultParamsJson,
      payload.isActiveDraft,
      payload.now,
    ]
  );
  return rows[0];
}

async function update(userId, strategyId, payload) {
  const { rows } = await db.query(
    `UPDATE strategies
        SET name = $3,
            description = $4,
            asset_universe_json = $5,
            timeframe = $6,
            script_source = $7,
            default_params_json = $8,
            is_active_draft = $9,
            updated_at = GREATEST($10, updated_at + 1)
      WHERE user_id = $1 AND id = $2 AND archived_at IS NULL
        AND ($11::bigint IS NULL OR updated_at = $11)
      RETURNING *`,
    [
      userId,
      strategyId,
      payload.name,
      payload.description,
      payload.assetUniverseJson,
      payload.timeframe,
      payload.scriptSource,
      payload.defaultParamsJson,
      payload.isActiveDraft,
      payload.now,
      payload.expectedUpdatedAt ?? null,
    ]
  );
  return rows[0] || null;
}

/**
 * Archiva si no tiene bots activos y devuelve los que lo impiden. null si no
 * existe o ya estaba archivada. El candado choca con el de assertUsable: un bot
 * que se está activando o se activa antes (y se ve aquí) o encuentra la
 * estrategia archivada.
 */
async function archive(userId, strategyId, now) {
  return db.transaction(async (client) => {
    const { rows } = await client.query(
      `SELECT id FROM strategies
        WHERE user_id = $1 AND id = $2 AND archived_at IS NULL
        FOR NO KEY UPDATE`,
      [userId, strategyId]
    );
    if (!rows[0]) return null;
    // Solo 'active' se ejecuta o se reanuda solo, también en reintento o degradado. Las
    // sombras activas también cuentan: no tienen cuenta.
    const { rows: activeBots } = await client.query(
      `SELECT b.id, b.asset, COALESCE(a.alias, 'sombra') AS account_alias
         FROM bot_instances b
         LEFT JOIN hyperliquid_accounts a ON a.id = b.hyperliquid_account_id
        WHERE b.user_id = $1 AND b.strategy_id = $2 AND b.status = 'active'
        ORDER BY b.id`,
      [userId, strategyId]
    );
    if (!activeBots.length) {
      await client.query('UPDATE strategies SET archived_at = $3 WHERE user_id = $1 AND id = $2', [userId, strategyId, now]);
    }
    return { activeBots };
  });
}

/**
 * Exige que la estrategia sea del usuario y no esté archivada, y lo mantiene
 * hasta el fin de la transacción de `client`.
 */
async function assertUsable(client, userId, strategyId) {
  const { rows } = await client.query(
    'SELECT id FROM strategies WHERE user_id = $1 AND id = $2 AND archived_at IS NULL FOR SHARE',
    [userId, strategyId]
  );
  if (!rows[0]) throw new ValidationError('La estrategia está archivada o ya no existe');
}

module.exports = {
  archive,
  assertUsable,
  create,
  getById,
  listByUser,
  update,
};

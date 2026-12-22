const db = require('../db');
const { cleanText } = require('../utils/pg-text');

/**
 * Solicitudes para que una sombra pase a real (lab/live-requests.service.js). Todas
 * las consultas filtran por `user_id`: la de otro es como si no existiera.
 */

const COLUMNS = `id, user_id, shadow_id, strategy_id, strategy_version_id, asset, timeframe, config_json, note,
  created_by_grant_id, status, created_at, expires_at, decided_at, decided_by_user_id, decision_reason,
  bot_id, decision_id, shadow_values_json, approved_values_json, kind`;

/** La sombra de la que sale la solicitud: suya y sin archivar. */
async function getShadow(userId, shadowId) {
  const { rows } = await db.query(
    `SELECT id, strategy_id, strategy_version_id, asset, timeframe, leverage, margin_mode, size,
            stop_loss_pct, take_profit_pct, status
       FROM bot_instances
      WHERE user_id = $1 AND id = $2 AND mode = 'shadow' AND archived_at IS NULL`,
    [userId, shadowId]
  );
  return rows[0] || null;
}

async function getById(userId, id, executor = db, { lock = false } = {}) {
  const { rows } = await executor.query(
    `SELECT ${COLUMNS} FROM live_requests WHERE user_id = $1 AND id = $2${lock ? ' FOR UPDATE' : ''}`,
    [userId, id]
  );
  return rows[0] || null;
}

/** La pendiente de esa sombra, bloqueada, o null. */
async function getPendingForShadow(client, userId, shadowId) {
  const { rows } = await client.query(
    `SELECT ${COLUMNS} FROM live_requests
      WHERE user_id = $1 AND shadow_id = $2 AND status = 'pending' AND kind = 'live' FOR UPDATE`,
    [userId, shadowId]
  );
  return rows[0] || null;
}

/** La pendiente de subir los máximos de ese bot, bloqueada, o null. */
async function getPendingRaise(client, userId, botId) {
  const { rows } = await client.query(
    `SELECT ${COLUMNS} FROM live_requests
      WHERE user_id = $1 AND bot_id = $2 AND status = 'pending' AND kind = 'raise' FOR UPDATE`,
    [userId, botId]
  );
  return rows[0] || null;
}

/** El bot real de la persona, con sus máximos, bloqueado para cambiarlos, o null. */
async function getLimitedBot(client, userId, botId) {
  const { rows } = await client.query(
    `SELECT id, strategy_id, strategy_version_id, asset, timeframe, hyperliquid_account_id, source_shadow_id,
            leverage, size, sizing_mode, max_size_usd, max_leverage, max_daily_loss_usd, status
       FROM bot_instances
      WHERE user_id = $1 AND id = $2 AND mode = 'live' AND archived_at IS NULL FOR UPDATE`,
    [userId, botId]
  );
  return rows[0] || null;
}

/** Pone los máximos nuevos del bot. */
async function setBotLimits(client, userId, botId, { maxSizeUsd, maxLeverage, maxDailyLossUsd, now }) {
  const { rowCount } = await client.query(
    `UPDATE bot_instances SET max_size_usd = $3, max_leverage = $4, max_daily_loss_usd = $5, updated_at = $6
      WHERE user_id = $1 AND id = $2 AND mode = 'live'`,
    [userId, botId, maxSizeUsd, maxLeverage, maxDailyLossUsd, now]
  );
  return rowCount === 1;
}

/** La última rechazada después de `since` para esa versión, activo y temporalidad, o null. */
async function getLastRejected(client, userId, { versionId, asset, timeframe, since }) {
  const { rows } = await client.query(
    `SELECT ${COLUMNS} FROM live_requests
      WHERE user_id = $1 AND strategy_version_id = $2 AND asset = $3 AND timeframe = $4
        AND status = 'rejected' AND kind = 'live' AND decided_at > $5
      ORDER BY decided_at DESC, id DESC LIMIT 1`,
    [userId, versionId, asset, timeframe, since]
  );
  return rows[0] || null;
}

/**
 * Cuántas pendientes vigentes tiene la persona y cuántas son de `grantId`, y cuándo
 * pidió esa aplicación la última (para su pausa entre peticiones).
 */
async function countPending(client, userId, { grantId = null, now }) {
  const { rows: [row] } = await client.query(
    `SELECT COUNT(*) FILTER (WHERE status = 'pending' AND expires_at > $3)::int AS pending,
            COUNT(*) FILTER (WHERE status = 'pending' AND expires_at > $3 AND created_by_grant_id = $2)::int AS by_app,
            MAX(created_at) FILTER (WHERE created_by_grant_id = $2) AS last_by_app
       FROM live_requests WHERE user_id = $1`,
    [userId, grantId, now]
  );
  return { pending: row.pending, byApp: row.by_app, lastByApp: row.last_by_app == null ? null : Number(row.last_by_app) };
}

/** `kind`: 'live' (por defecto) o 'raise', con `botId` (el bot cuyos máximos se suben). */
async function insert(client, userId, payload) {
  const { rows } = await client.query(
    `INSERT INTO live_requests (
       user_id, shadow_id, strategy_id, strategy_version_id, asset, timeframe, config_json, note,
       created_by_grant_id, status, created_at, expires_at, shadow_values_json, kind, bot_id
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'pending', $10, $11, $12, $13, $14)
     RETURNING ${COLUMNS}`,
    [
      userId, payload.shadowId, payload.strategyId, payload.versionId, payload.asset, payload.timeframe,
      JSON.stringify(payload.config ?? {}), cleanText(payload.note ?? null), payload.grantId ?? null,
      payload.now, payload.expiresAt, payload.shadowValues ? JSON.stringify(payload.shadowValues) : null,
      payload.kind ?? 'live', payload.kind === 'raise' ? payload.botId : null,
    ]
  );
  return rows[0];
}

/**
 * Cierra una pendiente: 'approved' (con su bot y su decisión), 'rejected' o 'expired'.
 * La de subir conserva su bot.
 */
async function decide(client, userId, id, { status, now, decidedBy = null, reason = null, botId = null, decisionId = null, approvedValues = null }) {
  const { rows } = await client.query(
    `UPDATE live_requests
        SET status = $3, decided_at = $4, decided_by_user_id = $5, decision_reason = $6,
            bot_id = CASE WHEN kind = 'raise' THEN bot_id ELSE $7 END, decision_id = $8,
            approved_values_json = $9::jsonb
      WHERE user_id = $1 AND id = $2 AND status = 'pending'
      RETURNING ${COLUMNS}`,
    [userId, id, status, now, decidedBy, cleanText(reason), botId, decisionId, approvedValues && JSON.stringify(approvedValues)]
  );
  return rows[0] || null;
}

/** De la más reciente a la más antigua, las de un `kind` ('live' por defecto). */
async function listByUser(userId, { cursor = null, limit = 50, kind = 'live' } = {}) {
  const { rows } = await db.query(
    `SELECT ${COLUMNS} FROM live_requests
      WHERE user_id = $1 AND kind = $4 AND ($2::int IS NULL OR id < $2)
      ORDER BY id DESC LIMIT $3`,
    [userId, cursor, limit + 1, kind]
  );
  return { rows: rows.slice(0, limit), nextCursor: rows.length > limit ? rows[limit - 1].id : null };
}

module.exports = {
  countPending, decide, getById, getLastRejected, getLimitedBot, getPendingForShadow, getPendingRaise, getShadow, insert, listByUser, setBotLimits,
};

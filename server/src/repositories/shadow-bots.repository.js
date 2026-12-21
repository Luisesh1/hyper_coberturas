/**
 * Bots en sombra (`mode = 'shadow'`): filas de bot_instances sin cuenta y con capital
 * simulado. Aparte de bots.repository.js, que solo ve los bots `live`. Toda consulta
 * filtra por dueño salvo el repaso del servidor (listActive), que solo da ids.
 */
const db = require('../db');
const { SELECT_BASE } = require('./bots.repository');
const { assertUsable } = require('./strategies.repository');
const { assertAssignable } = require('./strategy-versions.repository');
const { ValidationError } = require('../errors/app-error');

const SHADOW = "b.mode = 'shadow' AND b.archived_at IS NULL";

async function getById(userId, botId) {
  const { rows } = await db.query(`${SELECT_BASE} WHERE b.user_id = $1 AND b.id = $2 AND ${SHADOW}`, [userId, botId]);
  return rows[0] || null;
}

async function listByUser(userId) {
  const { rows } = await db.query(
    `${SELECT_BASE} WHERE b.user_id = $1 AND ${SHADOW} ORDER BY b.updated_at DESC, b.id DESC`,
    [userId]
  );
  return rows;
}

/**
 * Las sombras activas de todos, para el repaso: solo lo que hace falta para saber si
 * toca leer velas. `cursor`: apertura de la última vela ya contada.
 */
async function listActive() {
  const { rows } = await db.query(
    `SELECT b.user_id, b.id, b.timeframe, b.created_at,
            (b.shadow_state_json ->> 'cursor')::bigint AS cursor
       FROM bot_instances b
      WHERE ${SHADOW} AND b.status = 'active'
      ORDER BY b.id`
  );
  return rows.map((row) => ({
    userId: row.user_id, id: row.id, timeframe: row.timeframe, createdAt: Number(row.created_at), cursor: row.cursor == null ? null : Number(row.cursor),
  }));
}

/**
 * Crea la sombra activa si la persona tiene menos de `maxActive`. Bloquea su fila de
 * usuario: dos altas a la vez se turnan y no pasan las dos del límite.
 */
async function create(userId, payload, { maxActive }) {
  return db.transaction(async (client) => {
    await client.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [userId]);
    const { rows: [{ count }] } = await client.query(
      `SELECT COUNT(*)::int AS count FROM bot_instances b WHERE b.user_id = $1 AND ${SHADOW} AND b.status = 'active'`,
      [userId]
    );
    if (count >= maxActive) {
      throw new ValidationError(`Ya tienes ${maxActive} sombras activas, el máximo. Detén una para iniciar otra.`);
    }
    await assertUsable(client, userId, payload.strategyId);
    await assertAssignable(client, userId, payload.strategyId, payload.strategyVersionId);
    const { rows } = await client.query(
      `INSERT INTO bot_instances (
         user_id, strategy_id, strategy_version_id, hyperliquid_account_id, mode, execution_profile,
         asset, timeframe, params_json, leverage, margin_mode, size, sizing_mode, pct_equity,
         stop_loss_pct, take_profit_pct, status, shadow_equity_usd, shadow_state_json,
         created_by_grant_id, created_at, updated_at
       )
       VALUES ($1, $2, $3, NULL, 'shadow', 'parity', $4, $5, '{}', $6, $7, $8, $9, $10, $11, $12,
               'active', $13, $14::jsonb, $15, $16, $16)
       RETURNING id`,
      [
        userId, payload.strategyId, payload.strategyVersionId, payload.asset, payload.timeframe,
        payload.leverage, payload.marginMode, payload.sizeUsd, payload.sizingMode, payload.pctEquity,
        payload.stopLossPct, payload.takeProfitPct, payload.equityUsd, JSON.stringify(payload.state),
        payload.grantId, payload.now,
      ]
    );
    return rows[0].id;
  });
}

/**
 * Guarda lo hecho con una vela (o un hueco): solo si sigue activa y nadie ha
 * avanzado desde `expectedCursor`. Así una vela no se cuenta dos veces, tampoco con
 * dos servidores a la vez, y una sombra detenida no revive. null si no se guardó.
 */
async function saveStep(userId, botId, { expectedCursor, state, lastCandleAt, now }) {
  const { rows } = await db.query(
    `UPDATE bot_instances b
        SET shadow_state_json = $3::jsonb,
            last_candle_at = COALESCE($4::bigint, last_candle_at),
            last_evaluated_at = $5,
            last_error = NULL,
            runtime_state = 'healthy'
      WHERE b.user_id = $1 AND b.id = $2 AND ${SHADOW} AND b.status = 'active'
        AND (b.shadow_state_json ->> 'cursor')::bigint IS NOT DISTINCT FROM $6::bigint
      RETURNING b.id`,
    [userId, botId, JSON.stringify(state), lastCandleAt, now, expectedCursor]
  );
  return rows[0] || null;
}

/**
 * Un fallo sin avanzar. `halt`: la estrategia falla siempre en la misma vela; queda
 * en 'error' para que la mire una persona, sin saltarse la vela.
 */
async function recordFailure(userId, botId, { expectedCursor, state, error, halt, now }) {
  const { rows } = await db.query(
    `UPDATE bot_instances b
        SET shadow_state_json = $3::jsonb,
            last_error = $4,
            last_evaluated_at = $5,
            runtime_state = CASE WHEN $6::boolean THEN 'paused_by_system' ELSE 'retrying' END,
            status = CASE WHEN $6::boolean THEN 'error' ELSE status END,
            system_pause_reason = CASE WHEN $6::boolean THEN $4 ELSE system_pause_reason END,
            updated_at = CASE WHEN $6::boolean THEN $5 ELSE updated_at END
      WHERE b.user_id = $1 AND b.id = $2 AND ${SHADOW} AND b.status = 'active'
        AND (b.shadow_state_json ->> 'cursor')::bigint IS NOT DISTINCT FROM $7::bigint
      RETURNING b.id`,
    [userId, botId, JSON.stringify(state), error, now, halt === true, expectedCursor]
  );
  return rows[0] || null;
}

/** Detiene la sombra. null si no existe o no es suya; una ya detenida se devuelve tal cual. */
async function stop(userId, botId, now) {
  const { rows } = await db.query(
    `UPDATE bot_instances b
        SET status = 'stopped', runtime_state = 'healthy', updated_at = GREATEST($3::bigint, b.updated_at + 1),
            shadow_state_json = jsonb_set(COALESCE(b.shadow_state_json, '{}'::jsonb), '{stoppedAt}', to_jsonb($3::bigint))
      WHERE b.user_id = $1 AND b.id = $2 AND ${SHADOW} AND b.status IN ('active', 'error')
      RETURNING b.id`,
    [userId, botId, now]
  );
  if (rows[0]) return rows[0];
  return getById(userId, botId);
}

module.exports = { create, getById, listActive, listByUser, recordFailure, saveStep, stop };

const db = require('../db');
const { assertUsable } = require('./strategies.repository');
const { AppError } = require('../errors/app-error');

// Al activar: un candado ajeno no debe retener la fila del bot, que es lo que
// necesita una pausa. Con margen: son consultas por clave primaria.
const ACTIVATION_LIMITS = "SET LOCAL lock_timeout = '2s'; SET LOCAL statement_timeout = '2s'";
const TIMEOUT_CODES = ['55P03', '57014']; // lock_not_available, query_canceled
/** Deshace la transacción en curso sin ser un fallo. */
const SUPERSEDED = new Error('La activación ya no procede');

/** Postgres no admite \0 en un texto, ni tampoco medio emoji (surrogate suelto) en un jsonb. */
function cleanText(value) {
  return typeof value === 'string' ? value.toWellFormed().replaceAll('\0', '') : value;
}

function toCleanJson(value) {
  return JSON.stringify(value, (_key, item) => cleanText(item));
}

// Contexto guardado, como jsonb. La versión anterior no limpiaba los textos: se
// quitan aquí sus \u0000 y \ud8xx sueltos (`\\` salta las barras escapadas).
const STORED_CONTEXT = String.raw`regexp_replace(
                COALESCE(NULLIF(runtime_context_json, ''), '{}'),
                '(\\\\)|\\u(?:0000|d[89a-f][0-9a-f][0-9a-f])', '\1', 'g'
              )::jsonb`;

const SELECT_BASE = `
  SELECT b.*,
         s.name AS strategy_name,
         s.timeframe AS strategy_timeframe,
         s.default_params_json AS strategy_default_params_json,
         a.alias AS account_alias,
         a.address AS account_address,
         bt.summary_json AS backtest_summary_json
    FROM bot_instances b
    JOIN strategies s ON s.id = b.strategy_id
    JOIN hyperliquid_accounts a ON a.id = b.hyperliquid_account_id
    LEFT JOIN strategy_backtests bt ON bt.strategy_id = s.id
`;

async function listByUser(userId) {
  const { rows } = await db.query(
    `${SELECT_BASE}
      WHERE b.user_id = $1
      ORDER BY b.updated_at DESC, b.id DESC`,
    [userId]
  );
  return rows;
}

async function getById(userId, botId) {
  const { rows } = await db.query(
    `${SELECT_BASE}
      WHERE b.user_id = $1 AND b.id = $2`,
    [userId, botId]
  );
  return rows[0] || null;
}

async function listActiveByUser(userId) {
  const { rows } = await db.query(
    `${SELECT_BASE}
      WHERE b.user_id = $1 AND b.status = 'active'
      ORDER BY b.id ASC`,
    [userId]
  );
  return rows;
}

async function countOtherActiveByAsset(userId, accountId, asset, botId = null) {
  const params = [userId, accountId, asset];
  const exclusion = botId != null ? ' AND id <> $4' : '';
  if (botId != null) params.push(botId);

  const { rows } = await db.query(
    `SELECT COUNT(*)::int AS count
       FROM bot_instances
      WHERE user_id = $1
        AND hyperliquid_account_id = $2
        AND asset = $3
        AND status = 'active'
        ${exclusion}`,
    params
  );
  return rows[0]?.count || 0;
}

/**
 * Como un UPDATE de un bot, pero solo si su estrategia sigue en uso (`strategyId`,
 * o la que tenga el bot). Bloquea primero el bot y después la estrategia.
 */
async function updateWithUsableStrategy(userId, botId, strategyId, run, { limits } = {}) {
  return db.transaction(async (client) => {
    if (limits) await client.query(limits);
    const { rows } = await client.query(
      'SELECT strategy_id FROM bot_instances WHERE user_id = $1 AND id = $2 FOR NO KEY UPDATE',
      [userId, botId]
    );
    if (!rows[0]) return { rows: [] };
    await assertUsable(client, userId, strategyId ?? rows[0].strategy_id);
    return run(client);
  });
}

async function create(userId, payload) {
  const { rows } = await db.transaction(async (client) => {
    await assertUsable(client, userId, payload.strategyId);
    return client.query(
      `INSERT INTO bot_instances (
         user_id, strategy_id, hyperliquid_account_id, asset, timeframe, params_json, leverage,
         margin_mode, size, stop_loss_pct, take_profit_pct, status, last_error,
         created_at, updated_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, NULL, $13, $13)
       RETURNING *`,
      [
        userId,
        payload.strategyId,
        payload.accountId,
        payload.asset,
        payload.timeframe,
        payload.paramsJson,
        payload.leverage,
        payload.marginMode,
        payload.size,
        payload.stopLossPct,
        payload.takeProfitPct,
        payload.status,
        payload.now,
      ]
    );
  });
  return rows[0];
}

async function update(userId, botId, payload) {
  const { rows } = await updateWithUsableStrategy(userId, botId, payload.strategyId, (client) => client.query(
    `UPDATE bot_instances
        SET strategy_id = $3,
            hyperliquid_account_id = $4,
            asset = $5,
            timeframe = $6,
            params_json = $7,
            leverage = $8,
            margin_mode = $9,
            size = $10,
            stop_loss_pct = $11,
            take_profit_pct = $12,
            updated_at = $13
      WHERE user_id = $1 AND id = $2
      RETURNING *`,
    [
      userId,
      botId,
      payload.strategyId,
      payload.accountId,
      payload.asset,
      payload.timeframe,
      payload.paramsJson,
      payload.leverage,
      payload.marginMode,
      payload.size,
      payload.stopLossPct,
      payload.takeProfitPct,
      payload.now,
    ]
  ));
  return rows[0] || null;
}

async function remove(userId, botId) {
  const { rowCount } = await db.query(
    'DELETE FROM bot_instances WHERE user_id = $1 AND id = $2',
    [userId, botId]
  );
  return rowCount > 0;
}

/**
 * Falla si la estrategia está archivada o si hay que esperar demasiado. Si al ir a
 * confirmar `isCurrent()` es false (se pidió una pausa), no escribe nada. Esa
 * pausa, si ya se está guardando, espera a la fila y queda siempre la última.
 */
async function activateRuntime(userId, botId, run, isCurrent = () => true) {
  try {
    return await updateWithUsableStrategy(userId, botId, null, async (client) => {
      const result = await run(client);
      if (!isCurrent()) throw SUPERSEDED;
      return result;
    }, { limits: ACTIVATION_LIMITS });
  } catch (error) {
    if (error === SUPERSEDED) return { rows: [] };
    if (!TIMEOUT_CODES.includes(error.code)) throw error;
    throw new AppError('No se pudo activar el bot a tiempo porque él o su estrategia se están guardando. Vuelve a intentarlo.', {
      status: 409, code: 'BOT_BUSY', cause: error,
    });
  }
}

/**
 * Escribe el estado completo salvo la marca `pendingProtection`, que conserva la
 * de la fila: solo la cambia updatePendingProtection. Así una pausa calculada
 * antes de existir la marca no puede borrarla. `requireUsableStrategy`: para
 * activar; ver activateRuntime.
 */
async function updateRuntime(userId, botId, payload) {
  const run = (client) => client.query(
    `UPDATE bot_instances
        SET status = $3,
            last_candle_at = $4,
            last_signal_hash = $5,
            last_error = $6,
            last_evaluated_at = $7,
            last_signal_json = $8,
            runtime_state = $9,
            consecutive_failures = $10,
            next_retry_at = $11,
            last_recovery_at = $12,
            last_recovery_action = $13,
            system_pause_reason = $14,
            runtime_context_json = (
              ($15::jsonb - 'pendingProtection') || CASE
                WHEN ${STORED_CONTEXT} ? 'pendingProtection'
                THEN jsonb_build_object('pendingProtection', ${STORED_CONTEXT} -> 'pendingProtection')
                ELSE '{}'::jsonb
              END
            )::text,
            updated_at = $16
      WHERE user_id = $1 AND id = $2 AND (NOT $17::boolean OR status = 'active')
      RETURNING *`,
    [
      userId,
      botId,
      payload.status,
      payload.lastCandleAt,
      payload.lastSignalHash,
      cleanText(payload.lastError),
      payload.lastEvaluatedAt,
      payload.lastSignalJson,
      payload.runtimeState,
      payload.consecutiveFailures,
      payload.nextRetryAt,
      payload.lastRecoveryAt,
      payload.lastRecoveryAction,
      cleanText(payload.systemPauseReason),
      toCleanJson(JSON.parse(payload.runtimeContextJson)),
      payload.updatedAt,
      payload.onlyIfActive === true,
    ]
  );
  const { rows } = payload.requireUsableStrategy
    ? await activateRuntime(userId, botId, run, payload.isCurrent)
    : await run(db);
  return rows[0] || null;
}

/**
 * Guarda o borra (marker null) la marca de posición sin SL/TP. Solo toca esa
 * clave del contexto: no puede cambiar el estado ni pisar otra escritura.
 * `operatedCandle` adelanta la última vela evaluada; nunca la retrasa.
 */
async function updatePendingProtection(userId, botId, marker, now, operatedCandle = null) {
  const { rows } = await db.query(
    `UPDATE bot_instances
        SET runtime_context_json = (
              (${STORED_CONTEXT} - 'pendingProtection') || $3::jsonb
            )::text,
            last_candle_at = CASE WHEN $5::bigint IS NULL THEN last_candle_at
                                  ELSE GREATEST(last_candle_at, $5::bigint) END,
            updated_at = $4
      WHERE user_id = $1 AND id = $2
      RETURNING *`,
    [userId, botId, toCleanJson(marker ? { pendingProtection: marker } : {}), now, operatedCandle]
  );
  return rows[0] || null;
}

/** Deja constancia de un error sin tocar el estado del bot. */
async function updateLastError(userId, botId, lastError, now, { onlyIfInactive = false } = {}) {
  const { rows } = await db.query(
    `UPDATE bot_instances
        SET last_error = $3,
            updated_at = $4
      WHERE user_id = $1 AND id = $2 AND (NOT $5::boolean OR status <> 'active')
      RETURNING *`,
    [userId, botId, cleanText(lastError), now, onlyIfInactive]
  );
  return rows[0] || null;
}

async function appendRun(userId, botId, payload) {
  const { rows } = await db.query(
    `INSERT INTO bot_runs (
       bot_instance_id, user_id, status, action, signal_json, candle_time,
       price, details_json, created_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     RETURNING *`,
    [
      botId,
      userId,
      payload.status,
      payload.action,
      payload.signalJson,
      payload.candleTime,
      payload.price,
      payload.detailsJson,
      payload.createdAt,
    ]
  );
  return rows[0];
}

async function listRuns(userId, botId, { limit = 500 } = {}) {
  const { rows } = await db.query(
    `SELECT *
       FROM bot_runs
      WHERE user_id = $1 AND bot_instance_id = $2
      ORDER BY created_at DESC, id DESC
      LIMIT $3`,
    [userId, botId, limit]
  );
  return rows;
}

module.exports = {
  appendRun,
  countOtherActiveByAsset,
  create,
  getById,
  listActiveByUser,
  listByUser,
  listRuns,
  remove,
  update,
  updateLastError,
  updatePendingProtection,
  updateRuntime,
};

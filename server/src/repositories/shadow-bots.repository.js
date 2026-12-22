/**
 * Bots en sombra (`mode = 'shadow'`): filas de bot_instances sin cuenta y con capital
 * simulado. Aparte de bots.repository.js, que solo ve los bots `live`. Toda consulta
 * filtra por dueño salvo el repaso del servidor (listActive), que solo da ids.
 */
const db = require('../db');
const { SELECT_BASE } = require('./bots.repository');
const { assertUsable } = require('./strategies.repository');
const { assertAssignable } = require('./strategy-versions.repository');
const agentActivity = require('./agent-activity.repository');
const { AppError, ValidationError } = require('../errors/app-error');

const SHADOW = "b.mode = 'shadow' AND b.archived_at IS NULL";

// Lo que necesita una vela: todo menos las operaciones cerradas, que no se leen ni
// se escriben con cada una.
const SELECT_STEP = `
  SELECT b.id, b.user_id, b.strategy_id, b.strategy_version_id, b.mode, b.execution_profile, b.asset,
         b.timeframe, b.params_json, b.leverage, b.margin_mode, b.size, b.sizing_mode, b.pct_equity,
         b.stop_loss_pct, b.take_profit_pct, b.status, b.runtime_state, b.system_pause_reason,
         b.consecutive_failures, b.next_retry_at, b.last_error, b.last_candle_at, b.last_evaluated_at,
         b.shadow_equity_usd, b.shadow_state_json, b.source_shadow_id,
         b.created_by_grant_id, b.created_at, b.updated_at,
         -- Cuántas cerró, sin leerlas: las guardadas y las que ya no caben (dropped, número u objeto).
         CASE WHEN jsonb_typeof(b.shadow_trades_json->'trades') = 'array'
              THEN jsonb_array_length(b.shadow_trades_json->'trades') ELSE 0 END AS closed_trade_count,
         CASE jsonb_typeof(b.shadow_trades_json->'dropped')
              WHEN 'number' THEN (b.shadow_trades_json->>'dropped')::numeric::int
              WHEN 'object' THEN COALESCE((b.shadow_trades_json->'dropped'->>'count')::numeric::int, 0)
              ELSE 0 END AS dropped_trade_count,
         v.number AS strategy_version_number, s.name AS strategy_name, s.timeframe AS strategy_timeframe,
         s.archived_at AS strategy_archived_at
    FROM bot_instances b
    JOIN strategies s ON s.id = b.strategy_id
    LEFT JOIN strategy_versions v ON v.id = b.strategy_version_id
`;

/** `archived`: también si está archivada (solo para el requisito de sombra). */
async function getById(userId, botId, { archived = false } = {}) {
  const where = archived ? "b.mode = 'shadow'" : SHADOW;
  const { rows } = await db.query(`${SELECT_BASE} WHERE b.user_id = $1 AND b.id = $2 AND ${where}`, [userId, botId]);
  return rows[0] || null;
}

/** La sombra sin sus operaciones cerradas: para avanzarla vela a vela. */
async function getForStep(userId, botId) {
  const { rows } = await db.query(`${SELECT_STEP} WHERE b.user_id = $1 AND b.id = $2 AND ${SHADOW}`, [userId, botId]);
  return rows[0] || null;
}

/** Sus operaciones cerradas: { trades, dropped }. */
async function getTrades(userId, botId) {
  const { rows } = await db.query(
    `SELECT b.shadow_trades_json FROM bot_instances b WHERE b.user_id = $1 AND b.id = $2 AND ${SHADOW}`,
    [userId, botId]
  );
  const raw = rows[0]?.shadow_trades_json;
  const value = typeof raw === 'string' ? JSON.parse(raw) : raw;
  return { trades: value?.trades ?? [], dropped: value?.dropped ?? 0 };
}

// Para las listas: sin las operaciones cerradas ni lo que solo usa una vela (el `state`
// de la estrategia, las velas planas, la simulación entera). Del simulador, solo el
// resultado y la posición. Cuántas cerró y cuántas son evidencia, de `tradesSummary`
// (shadow-runtime.js); solo una sombra anterior a él cuenta la columna de operaciones.
const SELECT_LIST = `
  SELECT b.id, b.user_id, b.strategy_id, b.strategy_version_id, b.mode, b.execution_profile, b.asset,
         b.timeframe, b.params_json, b.leverage, b.margin_mode, b.size, b.sizing_mode, b.pct_equity,
         b.stop_loss_pct, b.take_profit_pct, b.status, b.runtime_state, b.system_pause_reason,
         b.consecutive_failures, b.next_retry_at, b.last_error, b.last_candle_at, b.last_evaluated_at,
         b.shadow_equity_usd, b.source_shadow_id, b.created_by_grant_id, b.created_at, b.updated_at,
         (b.shadow_state_json - 'strategy' - 'filled' - 'simulator' - 'failures')
           || jsonb_build_object('simulator', jsonb_build_object(
                'realizedPnl', b.shadow_state_json -> 'simulator' -> 'realizedPnl',
                'position', b.shadow_state_json -> 'simulator' -> 'position')) AS shadow_state_json,
         CASE WHEN jsonb_typeof(b.shadow_state_json -> 'tradesSummary') = 'object'
              THEN (b.shadow_state_json -> 'tradesSummary' ->> 'stored')::int
              WHEN jsonb_typeof(b.shadow_trades_json -> 'trades') = 'array'
              THEN jsonb_array_length(b.shadow_trades_json -> 'trades') ELSE 0 END AS closed_trade_count,
         v.number AS strategy_version_number, s.name AS strategy_name, s.timeframe AS strategy_timeframe,
         s.archived_at AS strategy_archived_at
    FROM bot_instances b
    JOIN strategies s ON s.id = b.strategy_id
    LEFT JOIN strategy_versions v ON v.id = b.strategy_version_id
`;

const MAX_PAGE = 100;

/**
 * Las de la persona, de la más nueva a la más antigua, por páginas (`cursor`: el id de
 * la última ya leída). Filtros: `strategyId`, `versionId`, `asset`, `timeframe`.
 * Devuelve { items, nextCursor }, sin operaciones (SELECT_LIST).
 */
async function listByUser(userId, { strategyId = null, versionId = null, asset = null, timeframe = null, cursor = null, limit = 50 } = {}) {
  const size = Math.max(1, Math.min(MAX_PAGE, Number(limit) || 50));
  const { rows } = await db.query(
    `${SELECT_LIST}
      WHERE b.user_id = $1 AND ${SHADOW}
        AND ($2::int IS NULL OR b.strategy_id = $2) AND ($3::int IS NULL OR b.strategy_version_id = $3)
        AND ($4::text IS NULL OR b.asset = $4) AND ($5::text IS NULL OR b.timeframe = $5)
        AND ($6::int IS NULL OR b.id < $6)
      ORDER BY b.id DESC
      LIMIT $7`,
    [userId, strategyId, versionId, asset, timeframe, cursor, size + 1]
  );
  const items = rows.slice(0, size);
  return { items, nextCursor: rows.length > size ? items.at(-1).id : null };
}

/**
 * Todas las de esa versión, activo y temporalidad, sin operaciones: para el requisito
 * de sombra. También las archivadas: archivar (a mano o solo, archiveOverflow) solo las
 * oculta de las listas; lo que probaron sigue contando.
 */
async function listForGate(userId, { versionId, asset, timeframe }) {
  const { rows } = await db.query(
    `${SELECT_LIST}
      WHERE b.user_id = $1 AND b.mode = 'shadow' AND b.strategy_version_id = $2 AND b.asset = $3 AND b.timeframe = $4
      ORDER BY b.id DESC`,
    [userId, versionId, asset, timeframe]
  );
  return rows;
}

/** Cuántas tiene activas: las que cuentan para el máximo de la política. */
async function countActive(userId) {
  const { rows: [{ count }] } = await db.query(
    `SELECT COUNT(*)::int AS count FROM bot_instances b WHERE b.user_id = $1 AND ${SHADOW} AND b.status = 'active'`,
    [userId]
  );
  return count;
}

// Detenidas que se conservan a la vista: de la persona en total y de cada aplicación.
// Las más antiguas, si no tienen una solicitud pendiente, se archivan solas.
const MAX_STOPPED = 30;
const MAX_STOPPED_PER_APP = 10;

/**
 * Archiva las detenidas que pasan de MAX_STOPPED (y de MAX_STOPPED_PER_APP las de
 * `grantId`), de la más antigua a la más nueva. Nunca una con solicitud pendiente: la
 * persona aún tiene que decidir. Archivar solo la oculta (sigue contando para el requisito
 * de sombra, listForGate); no borra nada.
 */
async function archiveOverflow(client, userId, { grantId = null, now }) {
  const overflow = async (extra, params, keep) => client.query(
    `UPDATE bot_instances b SET archived_at = $2, updated_at = GREATEST($2::bigint, b.updated_at + 1)
      WHERE b.id IN (
        SELECT b.id FROM bot_instances b
         WHERE b.user_id = $1 AND ${SHADOW} AND b.status = 'stopped' ${extra}
           AND NOT EXISTS (SELECT 1 FROM live_requests r WHERE r.user_id = b.user_id AND r.shadow_id = b.id AND r.status = 'pending')
         ORDER BY b.id DESC
         OFFSET ${keep})`,
    [userId, now, ...params]
  );
  if (grantId != null) await overflow('AND b.created_by_grant_id = $3', [grantId], MAX_STOPPED_PER_APP);
  await overflow('', [], MAX_STOPPED);
}

/**
 * La persona archiva una detenida: deja de verse (sigue contando para pasar a real). 404 si no es suya o no
 * existe; 409 si no está detenida o tiene una solicitud pendiente.
 */
async function archive(userId, botId, now) {
  return db.transaction(async (client) => {
    const { rows: [row] } = await client.query(
      `SELECT b.id, b.status,
              EXISTS (SELECT 1 FROM live_requests r WHERE r.user_id = b.user_id AND r.shadow_id = b.id AND r.status = 'pending') AS pending
         FROM bot_instances b WHERE b.user_id = $1 AND b.id = $2 AND ${SHADOW} FOR UPDATE OF b`,
      [userId, botId]
    );
    if (!row) return null;
    if (row.status !== 'stopped') {
      throw new AppError('Solo se archiva una sombra detenida: detenla antes', { status: 409, code: 'SHADOW_NOT_STOPPED' });
    }
    if (row.pending) {
      throw new AppError('Tiene una solicitud de paso a real pendiente: apruébala o recházala antes de archivarla', { status: 409, code: 'SHADOW_HAS_PENDING_REQUEST' });
    }
    await client.query('UPDATE bot_instances SET archived_at = $3, updated_at = GREATEST($3::bigint, updated_at + 1) WHERE user_id = $1 AND id = $2', [userId, botId, now]);
    return { id: row.id };
  });
}

/**
 * Las sombras activas de todos, para el repaso: solo lo que hace falta para saber si
 * toca leer velas. `cursor`: apertura de la última vela ya contada; `startedAt`, cuándo
 * empezó; `nextRetryAt`, antes de cuándo no se reintenta tras un fallo.
 */
async function listActive() {
  const { rows } = await db.query(
    `SELECT b.user_id, b.id, b.timeframe, b.created_at, b.next_retry_at,
            (b.shadow_state_json ->> 'cursor')::bigint AS cursor,
            (b.shadow_state_json ->> 'startedAt')::bigint AS started_at,
            (b.shadow_state_json -> 'market') IS NOT NULL AND (b.shadow_state_json -> 'market') <> 'null'::jsonb AS has_market
       FROM bot_instances b
      WHERE ${SHADOW} AND b.status = 'active'
      ORDER BY b.id`
  );
  const toNumber = (value) => (value == null ? null : Number(value));
  return rows.map((row) => ({
    userId: row.user_id,
    id: row.id,
    timeframe: row.timeframe,
    createdAt: Number(row.created_at),
    startedAt: toNumber(row.started_at) ?? Number(row.created_at),
    cursor: toNumber(row.cursor),
    nextRetryAt: toNumber(row.next_retry_at),
    hasMarket: row.has_market === true,
  }));
}

/**
 * Crea la sombra activa si la persona tiene menos de `maxActive`. Bloquea su fila de
 * usuario: dos altas a la vez se turnan y no pasan las dos del límite.
 *
 * `agent`: { grantId, idempotencyKey, requestHash } si la inicia una aplicación (MCP).
 * Su concesión tiene que seguir viva; la misma clave da la sombra que ya creó (con
 * otra petición, 409) y no cuenta otra vez en el límite, que es el de la persona.
 * Devuelve { id, existing }.
 */
async function create(userId, payload, { maxActive, agent = null }) {
  return db.transaction(async (client) => {
    await client.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [userId]);
    if (agent) {
      await agentActivity.lockLiveGrant(client, agent.grantId);
      const previous = await agentActivity.findShadow(agent.grantId, agent.idempotencyKey, client);
      if (previous) {
        if (previous.requestHash !== agent.requestHash) {
          throw new AppError('Esa idempotencyKey ya se usó con otra petición: usa una nueva', { status: 409, code: 'IDEMPOTENCY_CONFLICT' });
        }
        return { id: previous.botId, existing: true };
      }
    }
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
         shadow_trades_json, created_by_grant_id, created_at, updated_at
       )
       VALUES ($1, $2, $3, NULL, 'shadow', 'parity', $4, $5, '{}', $6, $7, $8, $9, $10, $11, $12,
               'active', $13, $14::jsonb, '{"trades":[],"dropped":0}'::jsonb, $15, $16, $16)
       RETURNING id`,
      [
        userId, payload.strategyId, payload.strategyVersionId, payload.asset, payload.timeframe,
        payload.leverage, payload.marginMode, payload.sizeUsd, payload.sizingMode, payload.pctEquity,
        payload.stopLossPct, payload.takeProfitPct, payload.equityUsd, JSON.stringify(payload.state),
        agent?.grantId ?? null, payload.now,
      ]
    );
    const { id } = rows[0];
    if (agent) await agentActivity.linkShadow(client, { ...agent, botId: id, userId });
    return { id, existing: false };
  });
}

/**
 * Guarda lo hecho con una vela (o un hueco): solo si sigue activa y nadie ha
 * avanzado desde `expectedCursor`. Así una vela no se cuenta dos veces, tampoco con
 * dos servidores a la vez, y una sombra detenida no revive. `trades` ({ trades,
 * dropped }) solo cuando cierra alguna operación. null si no se guardó.
 */
async function saveStep(userId, botId, { expectedCursor, state, trades = null, lastCandleAt, now }) {
  const { rows } = await db.query(
    `UPDATE bot_instances b
        SET shadow_state_json = $3::jsonb,
            shadow_trades_json = COALESCE($7::jsonb, b.shadow_trades_json),
            last_candle_at = COALESCE($4::bigint, last_candle_at),
            last_evaluated_at = $5,
            last_error = NULL,
            consecutive_failures = 0,
            next_retry_at = NULL,
            runtime_state = 'healthy'
      WHERE b.user_id = $1 AND b.id = $2 AND ${SHADOW} AND b.status = 'active'
        AND (b.shadow_state_json ->> 'cursor')::bigint IS NOT DISTINCT FROM $6::bigint
      RETURNING b.id`,
    [userId, botId, JSON.stringify(state), lastCandleAt, now, expectedCursor, trades && JSON.stringify(trades)]
  );
  return rows[0] || null;
}

/**
 * Un fallo ajeno a la estrategia (datos, red, estado ilegible): no avanza, lo enseña
 * al dueño y no se reintenta hasta `next_retry_at`, cada vez más tarde. Devuelve
 * { nextRetryAt, failures } o null si ya no está activa.
 */
async function recordRetry(userId, botId, { error, now, baseMs, maxMs }) {
  const { rows } = await db.query(
    `UPDATE bot_instances b
        SET consecutive_failures = b.consecutive_failures + 1,
            next_retry_at = $4::bigint + LEAST($6::bigint, $5::bigint * (2 ^ LEAST(b.consecutive_failures, 20))::bigint),
            last_error = $3,
            last_evaluated_at = $4,
            runtime_state = 'retrying'
      WHERE b.user_id = $1 AND b.id = $2 AND ${SHADOW} AND b.status = 'active'
      RETURNING b.next_retry_at, b.consecutive_failures`,
    [userId, botId, error, now, baseMs, maxMs]
  );
  return rows[0] ? { nextRetryAt: Number(rows[0].next_retry_at), failures: rows[0].consecutive_failures } : null;
}

/** La para en 'error' (con `stoppedAt`): no puede seguir sin que la mire una persona. */
async function halt(userId, botId, { error, now }) {
  const { rows } = await db.query(
    `UPDATE bot_instances b
        SET status = 'error', runtime_state = 'paused_by_system', last_error = $3, system_pause_reason = $3,
            last_evaluated_at = $4, updated_at = GREATEST($4::bigint, b.updated_at + 1),
            shadow_state_json = jsonb_set(COALESCE(b.shadow_state_json, '{}'::jsonb), '{stoppedAt}', to_jsonb($4::bigint))
      WHERE b.user_id = $1 AND b.id = $2 AND ${SHADOW} AND b.status = 'active'
      RETURNING b.id`,
    [userId, botId, error, now]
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
        SET shadow_state_json = CASE WHEN $6::boolean THEN jsonb_set($3::jsonb, '{stoppedAt}', to_jsonb($5::bigint)) ELSE $3::jsonb END,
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

/**
 * Detiene la sombra. null si no existe o no es suya; una ya detenida se devuelve tal cual.
 * `grantId`: la aplicación (MCP stop_shadow) que la detiene. Su concesión tiene que seguir
 * viva (una revocación en curso se espera) y queda en el estado, `stoppedBy`, con su nombre.
 */
async function stop(userId, botId, now, { grantId = null } = {}) {
  const stopped = await db.transaction(async (client) => {
    let stoppedBy = null;
    if (grantId != null) {
      await agentActivity.lockLiveGrant(client, grantId);
      // Una aplicación solo detiene las que inició ella: las de la persona y las de otra, no.
      const { rows: [shadow] } = await client.query(
        `SELECT b.created_by_grant_id FROM bot_instances b WHERE b.user_id = $1 AND b.id = $2 AND ${SHADOW}`,
        [userId, botId]
      );
      if (shadow && Number(shadow.created_by_grant_id) !== Number(grantId)) {
        throw new AppError('Esta sombra no la inició esta aplicación: solo la persona puede detenerla, desde la web.', {
          status: 403, code: 'SHADOW_NOT_STARTED_BY_APP',
        });
      }
      const { rows: [grant] } = await client.query('SELECT client_name FROM agent_grants WHERE user_id = $1 AND id = $2', [userId, grantId]);
      stoppedBy = { grantId, app: grant?.client_name ?? null };
    }
    const { rows } = await client.query(
      `UPDATE bot_instances b
          SET status = 'stopped', runtime_state = 'healthy', updated_at = GREATEST($3::bigint, b.updated_at + 1),
              shadow_state_json = jsonb_set(
                jsonb_set(COALESCE(b.shadow_state_json, '{}'::jsonb), '{stoppedAt}', to_jsonb($3::bigint)),
                '{stoppedBy}', $4::jsonb)
        WHERE b.user_id = $1 AND b.id = $2 AND ${SHADOW} AND b.status IN ('active', 'error')
        RETURNING b.id, b.created_by_grant_id`,
      [userId, botId, now, JSON.stringify(stoppedBy)]
    );
    if (rows[0]) await archiveOverflow(client, userId, { grantId: rows[0].created_by_grant_id, now });
    return rows[0] ?? null;
  });
  return stopped ?? getById(userId, botId);
}

module.exports = {
  MAX_STOPPED, MAX_STOPPED_PER_APP, archive, countActive, create, getById, getForStep, getTrades, halt, listActive, listByUser,
  listForGate, recordFailure, recordRetry, saveStep, stop,
};

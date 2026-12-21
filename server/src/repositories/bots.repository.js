const db = require('../db');
const { assertUsable } = require('./strategies.repository');
const { assertAssignable } = require('./strategy-versions.repository');
const walletPurpose = require('../services/wallet-purpose/wallet-purpose.service');
const { AppError, ValidationError } = require('../errors/app-error');
const { cleanText, toCleanJson } = require('../utils/pg-text');

// Al activar: un candado ajeno no debe retener la fila del bot, que es lo que
// necesita una pausa. Con margen: son consultas por clave primaria.
const ACTIVATION_LIMITS = "SET LOCAL lock_timeout = '2s'; SET LOCAL statement_timeout = '2s'";
const TIMEOUT_CODES = ['55P03', '57014']; // lock_not_available, query_canceled
const NO_VERSION = 'El bot no tiene una versión de estrategia asignada. Pulsa «Actualizar bot» para guardar la actual y asignársela antes de activarlo.';
const ASSET_TAKEN = 'Ya existe otro bot activo para esa cuenta y asset';
/** Con qué opera un bot, además de su versión, cuenta y activo. */
const SETTINGS = ['timeframe', 'params_json', 'leverage', 'margin_mode', 'size', 'stop_loss_pct', 'take_profit_pct', 'sizing_mode', 'pct_equity', 'execution_profile'];
/** Deshace la transacción en curso sin ser un fallo. */
const SUPERSEDED = new Error('La activación ya no procede');

// Contexto guardado, como jsonb. La versión anterior no limpiaba los textos: se
// quitan aquí sus \u0000 y \ud8xx sueltos (`\\` salta las barras escapadas).
const STORED_CONTEXT = String.raw`regexp_replace(
                COALESCE(NULLIF(runtime_context_json, ''), '{}'),
                '(\\\\)|\\u(?:0000|d[89a-f][0-9a-f][0-9a-f])', '\1', 'g'
              )::jsonb`;

// Un bot archivado es como si no existiera: solo quedan su fila y su historial.
// LEFT JOIN de la cuenta: una sombra no tiene (shadow-bots.repository.js). Lo de
// este archivo es solo de los bots `live`: una sombra aquí no existe (404).
const SELECT_BASE = `
  SELECT b.*,
         v.number AS strategy_version_number, v.contract AS strategy_version_contract,
         s.name AS strategy_name,
         s.timeframe AS strategy_timeframe,
         s.archived_at AS strategy_archived_at,
         s.default_params_json AS strategy_default_params_json,
         a.alias AS account_alias,
         a.address AS account_address,
         bt.summary_json AS backtest_summary_json,
         -- Excepción a los requisitos para su versión, activo y temporalidad de ahora
         -- (lab/live-gates.js). Sin versión se enseña la de antes del Laboratorio, si la
         -- tiene, pero no basta para activarlo: antes hay que fijarle una versión.
         (SELECT e.reason FROM bot_gate_exemptions e
           WHERE e.bot_id = b.id AND e.version_id IS NOT DISTINCT FROM b.strategy_version_id
             AND e.asset = b.asset AND e.timeframe = b.timeframe
           ORDER BY e.id DESC LIMIT 1) AS gate_exemption
    FROM bot_instances b
    JOIN strategies s ON s.id = b.strategy_id
    LEFT JOIN hyperliquid_accounts a ON a.id = b.hyperliquid_account_id
    LEFT JOIN strategy_versions v ON v.id = b.strategy_version_id
    LEFT JOIN strategy_backtests bt ON bt.strategy_id = s.id
`;

async function listByUser(userId) {
  const { rows } = await db.query(
    `${SELECT_BASE}
      WHERE b.user_id = $1 AND b.archived_at IS NULL AND b.mode = 'live'
      ORDER BY b.updated_at DESC, b.id DESC`,
    [userId]
  );
  return rows;
}

async function getById(userId, botId) {
  const { rows } = await db.query(
    `${SELECT_BASE}
      WHERE b.user_id = $1 AND b.id = $2 AND b.archived_at IS NULL AND b.mode = 'live'`,
    [userId, botId]
  );
  return rows[0] || null;
}

async function listActiveByUser(userId) {
  const { rows } = await db.query(
    `${SELECT_BASE}
      WHERE b.user_id = $1 AND b.status = 'active' AND b.archived_at IS NULL AND b.mode = 'live'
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
 * Lo necesario para comparar la versión fijada de cada bot con el borrador de su
 * estrategia. Los indicadores van como huellas: no hace falta traer su código.
 */
async function listDraftStates(userId, botId = null) {
  const [{ rows: states }, { rows: indicators }] = await Promise.all([
    db.query(
      `SELECT b.id, b.strategy_version_id, b.params_json, s.default_params_json,
              s.script_source = v.script_source AS same_script,
              v.params_json AS version_params,
              v.used_indicators_json AS used_indicators,
              (SELECT jsonb_object_agg(item ->> 'slug', md5(item ->> 'scriptSource'))
                 FROM jsonb_array_elements(v.indicators_json) item
                WHERE s.script_source = v.script_source) AS pinned_indicators
         FROM bot_instances b
         JOIN strategies s ON s.id = b.strategy_id
         LEFT JOIN strategy_versions v ON v.id = b.strategy_version_id
        WHERE b.user_id = $1 AND b.archived_at IS NULL AND ($2::int IS NULL OR b.id = $2::int)`,
      [userId, botId]
    ),
    db.query('SELECT slug, md5(script_source) AS digest FROM strategy_indicators WHERE user_id = $1', [userId]),
  ]);
  return { states, library: Object.fromEntries(indicators.map(({ slug, digest }) => [slug, digest])) };
}

function changedMeanwhile(action) {
  return new AppError(`El bot cambió mientras se ${action}. Vuelve a intentarlo.`, { status: 409, code: 'BOT_CHANGED' });
}

/**
 * Como un UPDATE de un bot, pero solo si su estrategia sigue en uso (`strategyId`,
 * o la que tenga el bot). Bloquea primero el bot y después la estrategia.
 * `check(bot)` recibe la fila ya bloqueada y lanza si no procede.
 */
async function updateWithUsableStrategy(userId, botId, strategyId, run, { limits, check } = {}) {
  return db.transaction(async (client) => {
    if (limits) await client.query(limits);
    const { rows } = await client.query(
      `SELECT strategy_id, strategy_version_id, hyperliquid_account_id, asset, status, updated_at, ${SETTINGS.join(', ')}
         FROM bot_instances WHERE user_id = $1 AND id = $2 AND archived_at IS NULL AND mode = 'live' FOR NO KEY UPDATE`,
      [userId, botId]
    );
    if (!rows[0]) return { rows: [] };
    check?.(rows[0]);
    await assertUsable(client, userId, strategyId ?? rows[0].strategy_id);
    return run(client);
  });
}

/**
 * Crea el bot con `client`, dentro de una transacción que ya está abierta: la
 * estrategia ha de seguir usable, la versión ser suya y la cuenta queda reservada
 * para bots. `sourceShadowId`, los límites (`maxSizeUsd`, `maxLeverage`,
 * `maxDailyLossUsd`) y el valor de partida del día: los de un paso a real.
 */
async function insertBot(client, userId, payload) {
  await assertUsable(client, userId, payload.strategyId);
  if (payload.strategyVersionId != null) await assertAssignable(client, userId, payload.strategyId, payload.strategyVersionId);
  await walletPurpose.claim(client, { userId, accountId: payload.accountId, purpose: 'bots', empty: payload.emptyWallet });
  const { rows } = await client.query(
    `INSERT INTO bot_instances (
       user_id, strategy_id, hyperliquid_account_id, asset, timeframe, params_json, leverage,
       margin_mode, size, stop_loss_pct, take_profit_pct, status, last_error,
       created_at, updated_at, strategy_version_id, sizing_mode, pct_equity, execution_profile,
       source_shadow_id, max_daily_loss_usd, max_size_usd, max_leverage, day_start_equity, day_start_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, NULL, $13, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23)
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
      payload.strategyVersionId ?? null,
      payload.sizingMode ?? 'usd',
      payload.pctEquity ?? null,
      payload.executionProfile ?? 'legacy',
      payload.sourceShadowId ?? null,
      payload.maxDailyLossUsd ?? null,
      payload.maxSizeUsd ?? null,
      payload.maxLeverage ?? null,
      payload.dayStartEquity ?? null,
      payload.dayStartAt ?? null,
    ]
  );
  return rows[0];
}

async function create(userId, payload) {
  return db.transaction((client) => insertBot(client, userId, payload));
}

/**
 * Edita un bot que no esté activo. `expectedUpdatedAt`: la fila que se comprobó
 * contra el exchange; si ha cambiado después (p. ej. se activó y se pausó), 409.
 * `withoutPosition`: se comprobó que no hay posición, así que sobran su registro,
 * la marca de «sin SL/TP» y el último error, que son de la configuración anterior.
 * Al asignar versión a un bot que no tenía, deja de estar pausado por eso.
 * Si cambia de cuenta, la nueva queda reservada para bots.
 */
async function update(userId, botId, payload) {
  let changesAccount = false;
  const check = (bot) => {
    if (bot.status === 'active') throw new ValidationError('No se puede editar un bot activo. Paúsalo primero.');
    if (payload.expectedUpdatedAt != null && bot.updated_at !== payload.expectedUpdatedAt) throw changedMeanwhile('guardaba');
    changesAccount = bot.hyperliquid_account_id !== payload.accountId;
  };
  const { rows } = await updateWithUsableStrategy(userId, botId, payload.strategyId, async (client) => {
    if (payload.strategyVersionId != null) await assertAssignable(client, userId, payload.strategyId, payload.strategyVersionId);
    if (changesAccount) {
      await walletPurpose.claim(client, { userId, accountId: payload.accountId, purpose: 'bots', empty: payload.emptyWallet });
    }
    return client.query(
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
              strategy_version_id = $14,
              sizing_mode = $16,
              pct_equity = $17,
              execution_profile = COALESCE($18, execution_profile),
              managed_position_json = CASE WHEN $15::boolean THEN NULL ELSE managed_position_json END,
              strategy_state_json = CASE WHEN $15::boolean THEN NULL ELSE strategy_state_json END,
              last_error = CASE WHEN $15::boolean THEN NULL ELSE last_error END,
              runtime_context_json = CASE WHEN $15::boolean THEN (${STORED_CONTEXT} - 'pendingProtection' - 'unownedPosition')::text ELSE runtime_context_json END,
              system_pause_reason = CASE WHEN strategy_version_id IS NULL AND $14::int IS NOT NULL THEN NULL ELSE system_pause_reason END,
              runtime_state = CASE WHEN strategy_version_id IS NULL AND $14::int IS NOT NULL THEN 'healthy'
                                   WHEN $15::boolean AND runtime_state = 'degraded' THEN 'healthy' ELSE runtime_state END,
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
        payload.strategyVersionId ?? null,
        payload.withoutPosition === true,
        payload.sizingMode ?? 'usd',
        payload.pctEquity ?? null,
        // Sin indicarlo se queda el que tenía: solo una persona lo cambia (bots.service.js).
        payload.executionProfile ?? null,
      ]
    );
  }, { check });
  return rows[0] || null;
}

/**
 * Archiva: la fila y sus bot_runs se conservan. Con las mismas condiciones que
 * editar. Devuelve false si no existe o ya estaba archivado.
 */
async function archive(userId, botId, { expectedUpdatedAt, now }) {
  return db.transaction(async (client) => {
    const { rows } = await client.query(
      "SELECT status, updated_at FROM bot_instances WHERE user_id = $1 AND id = $2 AND archived_at IS NULL AND mode = 'live' FOR NO KEY UPDATE",
      [userId, botId]
    );
    if (!rows[0]) return false;
    if (rows[0].status === 'active') throw new ValidationError('No se puede archivar un bot activo. Deténlo primero.');
    if (rows[0].updated_at !== expectedUpdatedAt) throw changedMeanwhile('archivaba');
    await client.query(
      'UPDATE bot_instances SET archived_at = $3, managed_position_json = NULL, updated_at = $3 WHERE user_id = $1 AND id = $2',
      [userId, botId, now]
    );
    return true;
  });
}

/**
 * Falla si la estrategia está archivada, si el bot no tiene versión, si su cuenta
 * no se puede reservar para bots, si ya no es
 * lo que se comprobó contra el exchange (`expected`, y sus `settings` si vienen) o contra
 * los requisitos (`expected.gated`), si otro
 * bot se activó a la vez en el mismo activo o si hay que esperar
 * demasiado. Si al ir a confirmar `isCurrent()` es false (se pidió una pausa), no escribe nada. Esa
 * pausa, si ya se está guardando, espera a la fila y queda siempre la última.
 * `expected.onActivated(client)`: se ejecuta en la misma transacción solo si se activa.
 */
async function activateRuntime(userId, botId, run, isCurrent = () => true, expected = null) {
  let accountId;
  const check = (bot) => {
    accountId = bot.hyperliquid_account_id;
    if (bot.strategy_version_id == null) throw new ValidationError(NO_VERSION);
    if (expected && (bot.strategy_version_id !== expected.strategyVersionId
      || bot.hyperliquid_account_id !== expected.accountId || bot.asset !== expected.asset
      || (expected.settings && SETTINGS.some((name) => bot[name] !== expected.settings[name])))) throw changedMeanwhile('activaba');
    // Lo que se comprobó contra los requisitos para operar en real (lab/live-gates.js):
    // si entretanto cambió la versión, la cuenta, el activo o la temporalidad, no se activa.
    const gated = expected?.gated;
    if (gated && (bot.strategy_version_id !== gated.strategyVersionId || bot.hyperliquid_account_id !== gated.accountId
      || bot.asset !== gated.asset || bot.timeframe !== gated.timeframe)) throw changedMeanwhile('activaba');
  };
  try {
    return await updateWithUsableStrategy(userId, botId, null, async (client) => {
      await walletPurpose.claim(client, { userId, accountId, purpose: 'bots', empty: expected?.emptyWallet });
      const result = await run(client);
      if (!isCurrent()) throw SUPERSEDED;
      // En la misma transacción: lo que solo vale si se activa (la excepción con motivo).
      if (result.rows[0] && expected?.onActivated) await expected.onActivated(client);
      return result;
    }, { limits: ACTIVATION_LIMITS, check });
  } catch (error) {
    if (error === SUPERSEDED) return { rows: [] };
    if (error.constraint === 'bot_instances_active_asset_unique') throw new ValidationError(ASSET_TAKEN);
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
      WHERE user_id = $1 AND id = $2 AND archived_at IS NULL AND (NOT $17::boolean OR status = 'active')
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
    ? await activateRuntime(userId, botId, run, payload.isCurrent, payload.expected)
    : await run(db);
  return rows[0] || null;
}

/**
 * Guarda o borra (marker null) la marca de posición sin SL/TP. Solo toca esa
 * clave del contexto: no puede cambiar el estado ni pisar otra escritura.
 * `operatedCandle` adelanta la última vela evaluada; nunca la retrasa. `now` null: lo
 * corrigen las ejecuciones; no cambia `updated_at` (ver updateManagedPosition).
 */
async function updatePendingProtection(userId, botId, marker, now, operatedCandle = null) {
  const { rows } = await db.query(
    `UPDATE bot_instances
        SET runtime_context_json = (
              (${STORED_CONTEXT} - 'pendingProtection') || $3::jsonb
            )::text,
            last_candle_at = CASE WHEN $5::bigint IS NULL THEN last_candle_at
                                  ELSE GREATEST(last_candle_at, $5::bigint) END,
            updated_at = COALESCE($4::bigint, updated_at)
      WHERE user_id = $1 AND id = $2
      RETURNING *`,
    [userId, botId, toCleanJson(marker ? { pendingProtection: marker } : {}), now, operatedCandle]
  );
  return rows[0] || null;
}

/**
 * Guarda o borra (null) la posición que abrió el bot (ver bot-managed-position.js).
 * Solo toca esa columna: ni una pausa la pisa ni cambia ella el estado.
 * `onlyIfActive`: antes de enviar una orden; sin fila, no debe enviarse.
 * `expected`: lo corrigen las ejecuciones, y solo si en la base sigue ese registro. No
 * cambia `updated_at`: nadie ha cambiado el bot, y quien lo esté editando o archivando
 * no debe recibir un 409 por un cierre que él mismo ha hecho ver.
 */
async function updateManagedPosition(userId, botId, record, now, { onlyIfActive = false, expected = null } = {}) {
  const { rows } = await db.query(
    `UPDATE bot_instances
        SET managed_position_json = $3::jsonb,
            updated_at = CASE WHEN $6::jsonb IS NULL THEN GREATEST($4::bigint, updated_at + 1) ELSE updated_at END
      WHERE user_id = $1 AND id = $2 AND (NOT $5::boolean OR status = 'active')
        AND ($6::jsonb IS NULL OR managed_position_json = $6::jsonb)
      RETURNING *`,
    [userId, botId, record ? JSON.stringify(record) : null, now, onlyIfActive, expected && JSON.stringify(expected)]
  );
  return rows[0] || null;
}

/**
 * Estado de un bot `parity` entre velas: el `state` de su estrategia y las órdenes
 * del operador (live-operator.js). Solo con el bot activo, para que una edición, que
 * lo borra, no lo reviva. No cambia `updated_at`: no es un cambio de ajustes.
 */
async function updateStrategyState(userId, botId, state, now) {
  const { rows } = await db.query(
    `UPDATE bot_instances
        SET strategy_state_json = $3::jsonb
      WHERE user_id = $1 AND id = $2 AND status = 'active' AND $4::bigint IS NOT NULL
      RETURNING *`,
    [userId, botId, state ? JSON.stringify(state) : null, now]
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

/**
 * El valor del bot a las 00:00 UTC de `at` (lab/risk-limits.js). Solo si lo que
 * tenía era de un día anterior: dos procesos a la vez no lo cambian dos veces. No
 * toca `updated_at` (no es un cambio de ajustes). Devuelve la fila o null.
 */
async function setDayStart(userId, botId, { equity, at }) {
  const { rows } = await db.query(
    `UPDATE bot_instances SET day_start_equity = $3, day_start_at = $4
      WHERE user_id = $1 AND id = $2 AND (day_start_at IS NULL OR day_start_at < $4)
      RETURNING day_start_equity, day_start_at`,
    [userId, botId, equity, at]
  );
  return rows[0] || null;
}

/** El valor de partida del día guardado (otro proceso pudo ponerlo antes). */
async function getDayStart(userId, botId) {
  const { rows } = await db.query(
    'SELECT day_start_equity, day_start_at FROM bot_instances WHERE user_id = $1 AND id = $2',
    [userId, botId]
  );
  return rows[0] || null;
}

/** Lo realizado por el bot en sus ejecuciones, neto de comisiones; con `before`, solo lo anterior. */
async function realizedPnl(userId, botId, { before = null } = {}) {
  const { rows: [row] } = await db.query(
    `SELECT COALESCE(SUM(closed_pnl - fee), 0)::float8 AS pnl
       FROM bot_fills
      WHERE user_id = $1 AND bot_instance_id = $2 AND ($3::bigint IS NULL OR time < $3)`,
    [userId, botId, before]
  );
  return Number(row.pnl);
}

/**
 * Las ejecuciones del bot desde `since` (incluido), en orden: { time, side, price, size,
 * closedPnl, role }. Para saber qué posición tenía a esa hora (lab/risk-limits.js).
 */
async function listFillsSince(userId, botId, since) {
  const { rows } = await db.query(
    `SELECT time, side, price::float8 AS price, size::float8 AS size, closed_pnl::float8 AS closed_pnl, role
       FROM bot_fills
      WHERE user_id = $1 AND bot_instance_id = $2 AND time >= $3
      ORDER BY time, id`,
    [userId, botId, since]
  );
  return rows.map((row) => ({
    time: Number(row.time), side: row.side, price: Number(row.price), size: Number(row.size), closedPnl: Number(row.closed_pnl), role: row.role,
  }));
}

module.exports = {
  getDayStart,
  listFillsSince,
  insertBot,
  realizedPnl,
  setDayStart,
  ASSET_TAKEN,
  NO_VERSION,
  SELECT_BASE,
  appendRun,
  archive,
  changedMeanwhile,
  countOtherActiveByAsset,
  create,
  getById,
  listActiveByUser,
  listByUser,
  listDraftStates,
  listRuns,
  update,
  updateLastError,
  updateManagedPosition,
  updatePendingProtection,
  updateRuntime,
  updateStrategyState,
};

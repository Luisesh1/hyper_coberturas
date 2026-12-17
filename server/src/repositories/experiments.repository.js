const { randomUUID } = require('crypto');
const db = require('../db');
const { NotFoundError } = require('../errors/app-error');
const { cleanText, toCleanJson } = require('../utils/pg-text');

/**
 * Experimentos y su cola. Un experimento tiene una o más ejecuciones (una por
 * combinación); la cola reparte ejecuciones y el estado del experimento resume
 * el de las suyas.
 *
 * Reserva: reclamar da un token. Quien ya no lo tiene —venció y lo recuperó otro
 * intento, o se canceló— no puede renovar, terminar ni devolver. Mientras nadie
 * la recupere, una reserva vencida sigue siendo de quien la tenía.
 *
 * Candados: siempre la ejecución antes que su experimento. Solo reclamar y
 * recuperar toman los de varios experimentos, y se turnan con SQL.queueLock. Con
 * él tomado no se espera a nadie más de CLAIM_WAIT: pararía la cola de todos.
 */

const DEFAULT_LEASE_MS = 60_000;
const DEFAULT_MAX_ATTEMPTS = 3;
const FINAL = ['completed', 'failed'];
const CLAIM_WAIT = "SET LOCAL lock_timeout = '1s'";
const LOCK_NOT_AVAILABLE = '55P03';

const EXPERIMENT_COLUMNS = `e.id, e.user_id, e.strategy_id, e.strategy_version_id, e.hypothesis, e.kind,
  e.config_json, e.status, e.created_at, e.started_at, e.finished_at`;

const RUN_COLUMNS = `r.id, r.experiment_id, r.ordinal, r.params_json, r.from_ms, r.to_ms, r.actual_from_ms,
  r.actual_to_ms, r.partial, r.status, r.attempts, r.metrics_json, r.candle_set_id, r.engine_version,
  r.error_code, r.error_message, r.created_at, r.started_at, r.finished_at, c.fingerprint`;

const RUN_DETAIL = `${RUN_COLUMNS}, r.user_id, r.operations_json, r.equity_json,
  e.strategy_id, e.strategy_version_id, e.kind, e.config_json`;

const RUN_FROM = `experiment_runs r
  JOIN experiments e ON e.id = r.experiment_id
  LEFT JOIN candle_sets c ON c.id = r.candle_set_id`;

const SQL = {
  // Candados consultivos. Primer número: 760218 es de opciones; 760219, la cola
  // entera; 760220, las altas de un usuario. La cola no toma el de las altas.
  queueLock: 'SELECT pg_advisory_xact_lock(760219, 1)',
  createLock: 'SELECT pg_advisory_xact_lock(760220, $1::int)',

  hasWork: `
    SELECT EXISTS (SELECT 1 FROM experiment_runs WHERE status = 'pending')
        OR EXISTS (SELECT 1 FROM experiment_runs WHERE status = 'running' AND lease_until <= $1) AS any`,

  /** Usuarios con trabajo, por turno; entre los nunca atendidos, el que más lleva esperando. */
  usersByTurn: `
    SELECT t.user_id
      FROM experiment_queue_turns t
      CROSS JOIN LATERAL (
        SELECT r.id FROM experiment_runs r
         WHERE r.user_id = t.user_id AND r.status = 'pending'
         ORDER BY r.id LIMIT 1
      ) next
     ORDER BY t.last_turn, next.id`,

  nextRun: `
    SELECT id, experiment_id FROM experiment_runs
     WHERE user_id = $1 AND status = 'pending'
     ORDER BY id LIMIT 1
     FOR UPDATE SKIP LOCKED`,

  /** Toma también el experimento: si alguien lo tiene, se recupera en la próxima pasada. */
  recoverExpired: `
    WITH expired AS (
      SELECT r.id FROM experiment_runs r
        JOIN experiments e ON e.id = r.experiment_id
       WHERE r.status = 'running' AND r.lease_until <= $1
       ORDER BY r.id
       FOR NO KEY UPDATE OF r, e SKIP LOCKED
    )
    UPDATE experiment_runs r
       SET status = CASE WHEN r.attempts >= $2 THEN 'failed' ELSE 'pending' END,
           lease_token = NULL,
           lease_until = NULL,
           started_at = CASE WHEN r.attempts >= $2 THEN r.started_at END,
           finished_at = CASE WHEN r.attempts >= $2 THEN $1::bigint END,
           error_code = CASE WHEN r.attempts >= $2 THEN 'LEASE_EXPIRED' END,
           error_message = CASE WHEN r.attempts >= $2
             THEN 'La prueba se interrumpió en todos sus intentos (' || r.attempts || ')' END
      FROM expired
     WHERE r.id = expired.id
     RETURNING r.id, r.experiment_id, r.user_id, r.status`,
};

const toMs = (value) => (value == null ? null : Number(value));

function mapExperiment(row) {
  if (!row) return null;
  return {
    id: row.id,
    userId: row.user_id,
    strategyId: row.strategy_id,
    versionId: row.strategy_version_id,
    hypothesis: row.hypothesis,
    kind: row.kind,
    config: row.config_json,
    status: row.status,
    createdAt: Number(row.created_at),
    startedAt: toMs(row.started_at),
    finishedAt: toMs(row.finished_at),
  };
}

function mapRunSummary(row) {
  return {
    id: row.id,
    experimentId: row.experiment_id,
    ordinal: row.ordinal,
    params: row.params_json,
    from: Number(row.from_ms),
    to: Number(row.to_ms),
    actualFrom: toMs(row.actual_from_ms),
    actualTo: toMs(row.actual_to_ms),
    partial: row.partial,
    status: row.status,
    attempts: row.attempts,
    metrics: row.metrics_json,
    candleSetId: row.candle_set_id,
    fingerprint: row.fingerprint,
    engineVersion: row.engine_version,
    error: row.error_code ? { code: row.error_code, message: row.error_message } : null,
    createdAt: Number(row.created_at),
    startedAt: toMs(row.started_at),
    finishedAt: toMs(row.finished_at),
  };
}

function mapRun(row) {
  if (!row) return null;
  return {
    ...mapRunSummary(row),
    userId: row.user_id,
    strategyId: row.strategy_id,
    versionId: row.strategy_version_id,
    kind: row.kind,
    config: row.config_json,
    operations: row.operations_json,
    equitySeries: row.equity_json,
  };
}

// ── Alta y lectura ───────────────────────────────────────────────────────────

/**
 * Hace que las altas del usuario se turnen hasta el fin de la transacción y cuenta
 * sus experimentos sin terminar: para comprobar un máximo antes de crear otro. No
 * frena la cola.
 */
async function lockUserQueue(client, userId) {
  await client.query(SQL.createLock, [userId]);
  const { rows } = await client.query(
    `SELECT count(*) FILTER (WHERE status = 'pending')::int AS pending,
            count(*) FILTER (WHERE status = 'running')::int AS running
       FROM experiments
      WHERE user_id = $1 AND status IN ('pending', 'running')`,
    [userId]
  );
  return rows[0];
}

/**
 * Alta de un experimento con sus ejecuciones, en la transacción de `client`.
 * Sin `runs`, una sola con el periodo de `config` y los parámetros de la versión.
 * Si la versión no es del usuario, NotFoundError (igual que si no existe).
 */
async function createExperiment(client, { userId, versionId, hypothesis = null, kind = 'single', config, runs, now = Date.now() }) {
  const items = runs ?? [{ from: config.from, to: config.to }];
  if (!items.length) throw new Error('Un experimento necesita al menos una ejecución');
  const { rows } = await client.query(
    `INSERT INTO experiments AS e (
       user_id, strategy_id, strategy_version_id, hypothesis, kind, config_json, created_at
     )
     SELECT s.user_id, s.id, v.id, $3, $4, $5::jsonb, $6
       FROM strategy_versions v
       JOIN strategies s ON s.id = v.strategy_id
      WHERE v.id = $2 AND s.user_id = $1
     RETURNING ${EXPERIMENT_COLUMNS}`,
    [userId, versionId, cleanText(hypothesis), kind, toCleanJson(config), now]
  );
  if (!rows[0]) throw new NotFoundError('Versión no encontrada');
  await client.query(
    `INSERT INTO experiment_runs (experiment_id, user_id, ordinal, params_json, from_ms, to_ms, created_at)
     SELECT $1, $2, (item.n - 1)::int, item.value -> 'params', (item.value ->> 'from')::bigint, (item.value ->> 'to')::bigint, $4
       FROM jsonb_array_elements($3::jsonb) WITH ORDINALITY AS item(value, n)
      ORDER BY item.n`,
    [rows[0].id, userId, toCleanJson(items.map(({ params = {}, from, to }) => ({ params, from, to }))), now]
  );
  await client.query('INSERT INTO experiment_queue_turns (user_id) VALUES ($1) ON CONFLICT DO NOTHING', [userId]);
  return mapExperiment(rows[0]);
}

async function getExperiment(userId, id) {
  const { rows } = await db.query(`SELECT ${EXPERIMENT_COLUMNS} FROM experiments e WHERE e.user_id = $1 AND e.id = $2`, [userId, id]);
  return mapExperiment(rows[0]);
}

/** Del más reciente al más antiguo. `cursor` es el `nextCursor` de la página anterior. */
async function listExperiments(userId, { strategyId = null, status = null, cursor = null, limit = 20 } = {}) {
  const { rows } = await db.query(
    `SELECT ${EXPERIMENT_COLUMNS} FROM experiments e
      WHERE e.user_id = $1
        AND ($2::int IS NULL OR e.strategy_id = $2)
        AND ($3::text IS NULL OR e.status = $3)
        AND ($4::int IS NULL OR e.id < $4)
      ORDER BY e.id DESC
      LIMIT $5`,
    [userId, strategyId, status, cursor, limit + 1]
  );
  const items = rows.slice(0, limit).map(mapExperiment);
  return { items, nextCursor: rows.length > limit ? items.at(-1).id : null };
}

/** Ejecuciones de esos experimentos, sin operaciones ni curva: se piden con getRun. */
async function listRuns(userId, experimentIds) {
  const { rows } = await db.query(
    `SELECT ${RUN_COLUMNS} FROM ${RUN_FROM}
      WHERE e.user_id = $1 AND r.experiment_id = ANY($2::int[])
      ORDER BY r.experiment_id, r.ordinal`,
    [userId, experimentIds]
  );
  return rows.map(mapRunSummary);
}

/** Completas y en el orden pedido. Las ajenas o inexistentes faltan. */
async function getRuns(userId, runIds) {
  const { rows } = await db.query(
    `SELECT ${RUN_DETAIL} FROM ${RUN_FROM} WHERE e.user_id = $1 AND r.id = ANY($2::int[])`,
    [userId, runIds]
  );
  const byId = new Map(rows.map((row) => [row.id, mapRun(row)]));
  return runIds.filter((id) => byId.has(id)).map((id) => byId.get(id));
}

async function getRun(userId, runId) {
  return (await getRuns(userId, [runId]))[0] ?? null;
}

// ── Cola ─────────────────────────────────────────────────────────────────────

/**
 * Ajusta el estado del experimento al de sus ejecuciones, ya cambiadas en esta
 * transacción. Primero lo bloquea y después las lee, en otra sentencia: si dos
 * terminan a la vez, la segunda ve a la primera. Uno ya terminado no cambia.
 * Con alguna completada acaba como 'completed'; si fallaron todas, como 'failed'.
 */
async function syncExperiment(client, experimentId, now) {
  await client.query('SELECT 1 FROM experiments WHERE id = $1 FOR NO KEY UPDATE', [experimentId]);
  await client.query(
    `UPDATE experiments e
        SET status = s.status,
            started_at = CASE WHEN s.status = 'pending' THEN NULL ELSE COALESCE(e.started_at, $2) END,
            finished_at = CASE WHEN s.status IN ('completed', 'failed') THEN $2::bigint END
       FROM (
         SELECT CASE
                  WHEN bool_and(status = 'pending') THEN 'pending'
                  WHEN bool_or(status IN ('pending', 'running')) THEN 'running'
                  WHEN bool_or(status = 'completed') THEN 'completed'
                  ELSE 'failed'
                END AS status
           FROM experiment_runs WHERE experiment_id = $1
       ) s
      WHERE e.id = $1 AND e.status IN ('pending', 'running') AND e.status <> s.status`,
    [experimentId, now]
  );
}

async function recoverExpired(client, now, maxAttempts) {
  const { rows } = await client.query(SQL.recoverExpired, [now, maxAttempts]);
  const changed = rows
    .map((row) => ({ runId: row.id, experimentId: row.experiment_id, userId: row.user_id, status: row.status }))
    .sort((a, b) => a.runId - b.runId);
  for (const experimentId of new Set(changed.map((run) => run.experimentId))) {
    await syncExperiment(client, experimentId, now);
  }
  return changed;
}

/**
 * Devuelve a la cola las ejecuciones con la reserva vencida, o las da por
 * fallidas si gastaron sus intentos. claimNextRun ya lo hace; llamarla antes
 * sirve para saber cuáles cambiaron: [{ runId, experimentId, userId, status }].
 */
async function recoverExpiredRuns({ now, maxAttempts = DEFAULT_MAX_ATTEMPTS } = {}) {
  return db.transaction(async (client) => {
    await client.query(SQL.queueLock);
    return recoverExpired(client, now ?? Date.now(), maxAttempts);
  });
}

/** Reserva la ejecución más antigua del usuario, o null si otro la tiene tomada. */
async function claimFromUser(client, userId, now, leaseMs) {
  const { rows: [next] } = await client.query(SQL.nextRun, [userId]);
  if (!next) return null;
  await client.query('SELECT 1 FROM experiments WHERE id = $1 FOR NO KEY UPDATE', [next.experiment_id]);
  // Con todo ya tomado: la espera no se descuenta de la reserva.
  const startedAt = now ?? Date.now();
  const leaseToken = randomUUID();
  const leaseUntil = startedAt + leaseMs;
  await client.query(
    `UPDATE experiment_runs
        SET status = 'running', attempts = attempts + 1, lease_token = $2, lease_until = $3, started_at = $4
      WHERE id = $1`,
    [next.id, leaseToken, leaseUntil, startedAt]
  );
  await syncExperiment(client, next.experiment_id, startedAt);
  await client.query(
    "UPDATE experiment_queue_turns SET last_turn = nextval('experiment_queue_turn_seq') WHERE user_id = $1",
    [userId]
  );
  const { rows } = await client.query(`SELECT ${RUN_DETAIL} FROM ${RUN_FROM} WHERE r.id = $1`, [next.id]);
  return { ...mapRun(rows[0]), leaseToken, leaseUntil };
}

/**
 * Reserva la siguiente ejecución, o null si no hay. Va primero el usuario
 * atendido hace más tiempo y, dentro de cada uno, la más antigua. Cuenta un
 * intento. Los trabajadores se turnan (SQL.queueLock) para que dos a la vez no
 * atiendan al mismo usuario. Si lo de un usuario está bloqueado, pasa al
 * siguiente; si lo está todo, null: lo pendiente sigue en la cola.
 */
async function claimNextRun({ now, leaseMs = DEFAULT_LEASE_MS, maxAttempts = DEFAULT_MAX_ATTEMPTS } = {}) {
  const { rows: [work] } = await db.query(SQL.hasWork, [now ?? Date.now()]);
  if (!work.any) return null;

  return db.transaction(async (client) => {
    await client.query(SQL.queueLock);
    await client.query(CLAIM_WAIT);
    await recoverExpired(client, now ?? Date.now(), maxAttempts);
    const { rows: users } = await client.query(SQL.usersByTurn);
    for (const { user_id: userId } of users) {
      await client.query('SAVEPOINT claim_user');
      try {
        const run = await claimFromUser(client, userId, now, leaseMs);
        if (run) return run;
      } catch (err) {
        if (err.code !== LOCK_NOT_AVAILABLE) throw err;
        await client.query('ROLLBACK TO SAVEPOINT claim_user');
      }
    }
    return null;
  });
}

/** false: ya no es suya (cancelada o recuperada por otro intento); hay que dejar de trabajar en ella. */
async function renewLease(runId, token, { now = Date.now(), leaseMs = DEFAULT_LEASE_MS } = {}) {
  const { rowCount } = await db.query(
    "UPDATE experiment_runs SET lease_until = $3 WHERE id = $1 AND lease_token = $2 AND status = 'running'",
    [runId, token, now + leaseMs]
  );
  return rowCount === 1;
}

/**
 * Guarda el resultado y cierra la ejecución. `status`: 'completed' o 'failed'.
 * false si la reserva ya no es suya: no se ha guardado nada.
 */
async function finishRun(runId, token, {
  status, metrics, operations, equitySeries, candleSetId, engineVersion, actualFrom, actualTo, partial, error, now = Date.now(),
}) {
  if (!FINAL.includes(status)) throw new Error(`Estado final no válido: ${status}`);
  const failure = status === 'failed' ? { code: error?.code || 'RUN_FAILED', message: error?.message ?? null } : {};
  return db.transaction(async (client) => {
    const { rows: [run] } = await client.query(
      `UPDATE experiment_runs
          SET status = $3, lease_token = NULL, lease_until = NULL, finished_at = $4,
              metrics_json = $5::jsonb, operations_json = $6::jsonb, equity_json = $7::jsonb,
              candle_set_id = $8, engine_version = $9, actual_from_ms = $10, actual_to_ms = $11, partial = $12,
              error_code = $13, error_message = $14
        WHERE id = $1 AND lease_token = $2 AND status = 'running'
        RETURNING experiment_id`,
      [
        runId, token, status, now,
        toCleanJson(metrics ?? undefined), toCleanJson(operations ?? undefined), toCleanJson(equitySeries ?? undefined),
        candleSetId, engineVersion, actualFrom, actualTo, partial,
        failure.code, cleanText(failure.message),
      ]
    );
    if (!run) return false;
    await syncExperiment(client, run.experiment_id, now);
    return true;
  });
}

/**
 * Devuelve la ejecución a la cola sin gastar el intento: el ejecutor no estaba
 * disponible, o el servidor se apaga. No espera: quien llama decide cuándo
 * volver a reclamar. false si la reserva ya no es suya.
 */
async function releaseRun(runId, token, { now = Date.now() } = {}) {
  return db.transaction(async (client) => {
    const { rows: [run] } = await client.query(
      `UPDATE experiment_runs
          SET status = 'pending', attempts = attempts - 1, lease_token = NULL, lease_until = NULL, started_at = NULL
        WHERE id = $1 AND lease_token = $2 AND status = 'running'
        RETURNING experiment_id`,
      [runId, token]
    );
    if (!run) return false;
    await syncExperiment(client, run.experiment_id, now);
    return true;
  });
}

/**
 * Cancela lo que no haya terminado, también lo que está en marcha, que pierde su
 * reserva. Devuelve el experimento como queda: si ya había acabado, no cambia.
 * null si no es del usuario o no existe.
 */
async function cancelExperiment(userId, id, { now = Date.now() } = {}) {
  return db.transaction(async (client) => {
    await client.query(
      `UPDATE experiment_runs
          SET status = 'cancelled', lease_token = NULL, lease_until = NULL, finished_at = $3
        WHERE user_id = $1 AND experiment_id = $2 AND status IN ('pending', 'running')`,
      [userId, id, now]
    );
    await client.query(
      `UPDATE experiments SET status = 'cancelled', finished_at = $3
        WHERE user_id = $1 AND id = $2 AND status IN ('pending', 'running')`,
      [userId, id, now]
    );
    const { rows } = await client.query(`SELECT ${EXPERIMENT_COLUMNS} FROM experiments e WHERE e.user_id = $1 AND e.id = $2`, [userId, id]);
    return mapExperiment(rows[0]);
  });
}

module.exports = {
  SQL,
  cancelExperiment,
  claimNextRun,
  createExperiment,
  finishRun,
  getExperiment,
  getRun,
  getRuns,
  listExperiments,
  listRuns,
  lockUserQueue,
  recoverExpiredRuns,
  releaseRun,
  renewLease,
};

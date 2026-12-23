const { randomUUID } = require('crypto');
const db = require('../db');
const agentActivity = require('./agent-activity.repository');
const { setImmediate: yieldLoop } = require('node:timers/promises');
const { NotFoundError, ValidationError } = require('../errors/app-error');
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
const MB = 1024 * 1024;
// Operaciones y curva de una ejecución. 20.000 operaciones sencillas son unos 9 MB.
const MAX_DETAIL_BYTES = 16 * MB;
const MAX_METRICS_BYTES = 1 * MB;
const SLICE_LENGTH = 200;

// created_by_app / cancelled_by_app: la aplicación, si la lanzó o la canceló un agente.
// Lo elige ella: texto no fiable.
const EXPERIMENT_COLUMNS = `e.id, e.user_id, e.strategy_id, e.strategy_version_id, e.hypothesis, e.kind,
  e.config_json, e.status, e.created_at, e.started_at, e.finished_at, e.portfolio_json,
  (SELECT g.client_name FROM agent_experiments a JOIN agent_grants g ON g.id = a.grant_id
    WHERE a.experiment_id = e.id) AS created_by_app,
  (SELECT g.client_name FROM agent_grants g
    WHERE g.user_id = e.user_id AND g.id = e.cancelled_by_grant_id) AS cancelled_by_app`;

const RUN_COLUMNS = `r.id, r.experiment_id, r.ordinal, r.params_json, r.from_ms, r.to_ms, r.actual_from_ms,
  r.actual_to_ms, r.partial, r.status, r.attempts, r.metrics_json, r.candle_set_id, r.engine_version,
  r.error_code, r.error_message, r.created_at, r.started_at, r.finished_at, c.fingerprint, r.run_config_json`;

// Sin operaciones: pueden pesar 16 MB, y leerlas de una vez pararía las coberturas (getRun).
// La configuración de un tramo de cartera es la suya (run_config_json); la de las demás, la del experimento.
const RUN_DETAIL = `${RUN_COLUMNS}, r.user_id, r.equity_json,
  e.strategy_id, e.strategy_version_id, e.kind, COALESCE(r.run_config_json, e.config_json) AS config_json`;

const RUN_FROM = `experiment_runs r
  JOIN experiments e ON e.id = r.experiment_id
  LEFT JOIN candle_sets c ON c.id = r.candle_set_id`;

/** Lo que espera como mucho una prueba de un agente detrás de las de su persona. */
const AGENT_PATIENCE_MS = 30 * 60_000;

const SQL = {
  // Candados consultivos. Primer número: 760218 es de opciones; 760219, la cola
  // entera; 760220, las altas de un usuario. La cola no toma el de las altas.
  queueLock: 'SELECT pg_advisory_xact_lock(760219, 1)',
  createLock: 'SELECT pg_advisory_xact_lock(760220, $1::int)',

  hasWork: `
    SELECT EXISTS (SELECT 1 FROM experiment_runs WHERE status = 'pending' AND retry_after <= $1)
        OR EXISTS (SELECT 1 FROM experiment_runs WHERE status = 'running' AND lease_until <= $1) AS any`,

  /** Usuarios con trabajo, por turno; entre los nunca atendidos, el que más lleva esperando. */
  usersByTurn: `
    SELECT t.user_id
      FROM experiment_queue_turns t
      CROSS JOIN LATERAL (
        SELECT r.id FROM experiment_runs r
         WHERE r.user_id = t.user_id AND r.status = 'pending' AND r.retry_after <= $1
         ORDER BY r.id LIMIT 1
      ) next
     ORDER BY t.last_turn, next.id`,

  /**
   * Lo de la persona antes que lo de sus agentes, aunque estos lo pidieran antes. Lo de
   * un agente que ya lleva más de AGENT_PATIENCE_MS esperando compite por orden de
   * llegada: así su espera tiene un tope aunque la persona no deje de lanzar pruebas.
   * Un barrido o un walk-forward ocupa como mucho un hueco del ejecutor: con una de
   * sus pruebas en marcha, las demás esperan y pasan las de otros experimentos.
   */
  nextRun: `
    SELECT r.id, r.experiment_id FROM experiment_runs r
      JOIN experiments x ON x.id = r.experiment_id
     WHERE r.user_id = $1 AND r.status = 'pending' AND r.retry_after <= $2
       AND NOT EXISTS (
         SELECT 1 FROM experiment_runs o JOIN experiments e ON e.id = o.experiment_id
          WHERE o.experiment_id = r.experiment_id AND o.status = 'running' AND e.kind <> 'single')
     ORDER BY (GREATEST(r.created_at, x.last_claimed_at) >= $2::bigint - ${AGENT_PATIENCE_MS}
               AND EXISTS (SELECT 1 FROM agent_experiments a WHERE a.experiment_id = r.experiment_id)),
              x.last_turn, r.id
     LIMIT 1
     FOR UPDATE OF r SKIP LOCKED`,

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

/** Condición SQL: el experimento `alias` respalda a un bot sin archivar. */
const isEvidence = (alias) => `EXISTS (
  SELECT 1 FROM bot_instances b
   WHERE b.archived_at IS NULL AND b.strategy_id = ${alias}.strategy_id
     AND (b.strategy_version_id = ${alias}.strategy_version_id OR EXISTS (
       SELECT 1 FROM strategy_decisions d
        WHERE d.strategy_id = b.strategy_id AND d.strategy_version_id = b.strategy_version_id
          AND ${alias}.id = ANY(d.experiment_ids))))`;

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
    createdByApp: row.created_by_app ?? null,
    cancelledByApp: row.cancelled_by_app ?? null,
    // El combinado de una cartera, o null mientras no esté (las demás no lo llevan).
    ...(row.kind === 'portfolio' && { portfolio: row.portfolio_json ?? null }),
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
    // El activo de un tramo de cartera.
    ...(row.run_config_json && { asset: row.run_config_json.asset }),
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
    equitySeries: row.equity_json,
  };
}

// ── Alta y lectura ───────────────────────────────────────────────────────────

/** { pending, running }: los experimentos del usuario sin terminar. */
async function countActive(userId, client = db) {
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
 * Como countActive, y además hace que las altas del usuario se turnen hasta el fin de
 * la transacción: para comprobar un máximo antes de crear otro. No frena la cola.
 */
async function lockUserQueue(client, userId) {
  await client.query(SQL.createLock, [userId]);
  return countActive(userId, client);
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
    `INSERT INTO experiment_runs (experiment_id, user_id, ordinal, params_json, from_ms, to_ms, created_at, run_config_json)
     SELECT $1, $2, (item.n - 1)::int, item.value -> 'params', (item.value ->> 'from')::bigint, (item.value ->> 'to')::bigint, $4,
            item.value -> 'config'
       FROM jsonb_array_elements($3::jsonb) WITH ORDINALITY AS item(value, n)
      ORDER BY item.n`,
    [rows[0].id, userId, toCleanJson(items.map(({ params = {}, from, to, config: own }) => ({ params, from, to, ...(own && { config: own }) }))), now]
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

/** Las de un experimento, sin operaciones ni curva, con `client` (dentro de una transacción). */
async function listRunsOf(client, experimentId) {
  const { rows } = await client.query(
    `SELECT ${RUN_COLUMNS} FROM ${RUN_FROM} WHERE r.experiment_id = $1 ORDER BY r.ordinal`,
    [experimentId]
  );
  return rows.map(mapRunSummary);
}

/** En el orden pedido, con su curva y sin operaciones. Las ajenas o inexistentes faltan. */
async function getRuns(userId, runIds) {
  const { rows } = await db.query(
    `SELECT ${RUN_DETAIL} FROM ${RUN_FROM} WHERE e.user_id = $1 AND r.id = ANY($2::int[])`,
    [userId, runIds]
  );
  const byId = new Map(rows.map((row) => [row.id, mapRun(row)]));
  return runIds.filter((id) => byId.has(id)).map((id) => byId.get(id));
}

/** Completa, o null. Las operaciones llegan en filas de 500: se leen sin parar el proceso. */
async function getRun(userId, runId) {
  const [run] = await getRuns(userId, [runId]);
  if (!run) return null;
  const { rows } = await db.query(
    `SELECT slice.items FROM experiment_runs r
       LEFT JOIN LATERAL (
         SELECT (n - 1) / 500 AS part, jsonb_agg(value ORDER BY n) AS items
           FROM jsonb_array_elements(r.operations_json) WITH ORDINALITY AS item(value, n)
          GROUP BY 1
       ) slice ON true
      WHERE r.id = $1 AND r.operations_json IS NOT NULL
      ORDER BY slice.part`,
    [runId]
  );
  return { ...run, operations: rows.length ? rows.flatMap(({ items }) => items ?? []) : null };
}

// ── Cola ─────────────────────────────────────────────────────────────────────

/**
 * Ajusta el estado del experimento al de sus ejecuciones, ya cambiadas en esta
 * transacción. Primero lo bloquea y después las lee, en otra sentencia: si dos
 * terminan a la vez, la segunda ve a la primera. Uno ya terminado no cambia.
 * Con alguna completada acaba como 'completed'; si fallaron todas, como 'failed'.
 */
async function syncExperiment(client, experimentId, now) {
  const { rows: [{ kind } = {}] } = await client.query('SELECT kind FROM experiments WHERE id = $1 FOR NO KEY UPDATE', [experimentId]);
  const isPortfolio = kind === 'portfolio';
  if (isPortfolio) {
    // Sin un tramo no hay cartera: lo que faltaba ya no se calcula.
    await client.query(
      `UPDATE experiment_runs SET status = 'cancelled', finished_at = $2
        WHERE experiment_id = $1 AND status = 'pending'
          AND EXISTS (SELECT 1 FROM experiment_runs WHERE experiment_id = $1 AND status = 'failed')`,
      [experimentId, now]
    );
  }
  await client.query(
    `UPDATE experiments e
        SET status = s.status,
            started_at = CASE WHEN s.status = 'pending' THEN NULL ELSE COALESCE(e.started_at, $2) END,
            finished_at = CASE WHEN s.status IN ('completed', 'failed') THEN $2::bigint END
       FROM (
         SELECT CASE
                  WHEN bool_and(status = 'pending') THEN 'pending'
                  WHEN $3 AND bool_or(status = 'failed') THEN 'failed'
                  WHEN bool_or(status IN ('pending', 'running')) THEN 'running'
                  -- Una cartera con todos sus tramos termina al guardar el combinado (savePortfolio).
                  WHEN $3 THEN 'running'
                  WHEN bool_or(status = 'completed') THEN 'completed'
                  ELSE 'failed'
                END AS status
           FROM experiment_runs WHERE experiment_id = $1
       ) s
      WHERE e.id = $1 AND e.status IN ('pending', 'running') AND e.status <> s.status`,
    [experimentId, now, isPortfolio]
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
  const { rows: [next] } = await client.query(SQL.nextRun, [userId, now ?? Date.now()]);
  if (!next) return null;
  await client.query('SELECT 1 FROM experiments WHERE id = $1 FOR NO KEY UPDATE', [next.experiment_id]);
  // Con todo ya tomado: la espera no se descuenta de la reserva.
  const startedAt = now ?? Date.now();
  // Su turno dentro del usuario pasa al final, y la paciencia con un agente vuelve a contar.
  await client.query(
    "UPDATE experiments SET last_turn = nextval('experiment_queue_turn_seq'), last_claimed_at = $2 WHERE id = $1",
    [next.experiment_id, startedAt]
  );
  const leaseToken = randomUUID();
  const leaseUntil = startedAt + leaseMs;
  const { rows: [{ requeues }] } = await client.query(
    `UPDATE experiment_runs
        SET status = 'running', attempts = attempts + 1, lease_token = $2, lease_until = $3, started_at = $4
      WHERE id = $1 RETURNING requeues`,
    [next.id, leaseToken, leaseUntil, startedAt]
  );
  await syncExperiment(client, next.experiment_id, startedAt);
  await client.query(
    "UPDATE experiment_queue_turns SET last_turn = nextval('experiment_queue_turn_seq') WHERE user_id = $1",
    [userId]
  );
  const { rows } = await client.query(`SELECT ${RUN_DETAIL} FROM ${RUN_FROM} WHERE r.id = $1`, [next.id]);
  return { ...mapRun(rows[0]), requeues, leaseToken, leaseUntil };
}

/**
 * Reserva la siguiente ejecución, o null si no hay. Va primero el usuario
 * atendido hace más tiempo y, dentro de cada uno, el experimento atendido hace más
 * tiempo (un barrido da una ejecución por turno) y de él la más antigua. Cuenta un
 * intento, y `requeues` dice cuántas veces se ha devuelto sin gastarlo. Se salta
 * las que aún esperan (`retryAfter` de releaseRun). Los trabajadores se turnan (SQL.queueLock) para que dos a la vez no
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
    const { rows: users } = await client.query(SQL.usersByTurn, [now ?? Date.now()]);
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

/** Si hay reservas vencidas que recuperar. Barata: no toma candados. */
async function hasExpiredRuns({ now = Date.now() } = {}) {
  const { rows } = await db.query(
    "SELECT EXISTS (SELECT 1 FROM experiment_runs WHERE status = 'running' AND lease_until <= $1) AS any", [now]
  );
  return rows[0].any;
}

/**
 * Una ejecución terminada del mismo usuario que daría el mismo resultado que
 * `run`: misma versión, parámetros, configuración, velas, motor y demás datos
 * (`inputsFingerprint`: funding, límites y otras series). El periodo pedido
 * no se mira: con las mismas velas se evalúa lo mismo. No valen las podadas ni las
 * que se quedaron sin alguna comparativa. null si no hay. Solo el resumen: el detalle
 * se copia con `copyDetailFrom` de finishRun. `needsWindowCheck` (legacy): solo las que
 * comprobaron la ventana en vivo; sin aviso, una anterior no diría si lo necesitaba.
 */
async function findReusableRun(run, {
  candleSetId, engineVersion, inputsFingerprint, needsWindowCheck = false,
}) {
  const { rows } = await db.query(
    `SELECT ${RUN_COLUMNS} FROM ${RUN_FROM}
      WHERE e.user_id = $1 AND e.strategy_id = $2 AND e.strategy_version_id = $3
        AND r.candle_set_id = $4 AND r.engine_version = $5 AND r.status = 'completed' AND r.id <> $6
        AND r.params_json = $7::jsonb
        AND COALESCE(r.run_config_json, e.config_json) - '{from,to,repeat}'::text[] = $8::jsonb - '{from,to,repeat}'::text[]
        AND r.operations_json IS NOT NULL AND r.equity_json IS NOT NULL
        AND r.metrics_json #> '{benchmarks,error}' IS NULL
        AND r.metrics_json #>> '{inputs,fingerprint}' = $9
        AND (NOT $10::boolean OR r.metrics_json @> '{"liveWindowChecked":true}'::jsonb)
      ORDER BY r.id DESC LIMIT 1`,
    [run.userId, run.strategyId, run.versionId, candleSetId, engineVersion, run.id, toCleanJson(run.params), toCleanJson(run.config), inputsFingerprint, needsWindowCheck]
  );
  return rows[0] ? mapRunSummary(rows[0]) : null;
}

/** false: ya no es suya (cancelada o recuperada por otro intento); hay que dejar de trabajar en ella. */
async function renewLease(runId, token, { now = Date.now(), leaseMs = DEFAULT_LEASE_MS } = {}) {
  const { rowCount } = await db.query(
    "UPDATE experiment_runs SET lease_until = $3 WHERE id = $1 AND lease_token = $2 AND status = 'running'",
    [runId, token, now + leaseMs]
  );
  return rowCount === 1;
}

/** Como toCleanJson, cediendo el turno cada pocos elementos. */
async function toJsonInSlices(items) {
  if (!Array.isArray(items)) return toCleanJson(items ?? undefined);
  const slices = [];
  for (let i = 0; i < items.length; i += SLICE_LENGTH) {
    slices.push(toCleanJson(items.slice(i, i + SLICE_LENGTH)).slice(1, -1));
    await yieldLoop();
  }
  return `[${slices.join(',')}]`;
}

/** Serializa el resultado y rechaza el que no cabe. */
async function serializeResult({ metrics, operations, equitySeries }) {
  const json = [toCleanJson(metrics ?? undefined), await toJsonInSlices(operations), await toJsonInSlices(equitySeries)];
  const [metricsBytes, ...detailBytes] = json.map((text) => Buffer.byteLength(text ?? ''));
  const detail = detailBytes[0] + detailBytes[1];
  if (detail > MAX_DETAIL_BYTES || metricsBytes > MAX_METRICS_BYTES) {
    throw new ValidationError(
      `El resultado ocupa ${Math.ceil((detail + metricsBytes) / MB)} MB y el máximo es ${MAX_DETAIL_BYTES / MB}. Prueba con un periodo más corto o con menos operaciones.`
    );
  }
  return json;
}

/**
 * Guarda el resultado y cierra la ejecución. `status`: 'completed' o 'failed'.
 * `copyDetailFrom`: id de la ejecución de la que se copian operaciones y curva.
 * ValidationError si es demasiado grande: no se guarda nada y sigue reservada.
 * false si la reserva ya no es suya: no se ha guardado nada.
 */
async function finishRun(runId, token, {
  status, metrics, operations, equitySeries, copyDetailFrom = null, candleSetId, engineVersion, actualFrom, actualTo, partial, error, now = Date.now(),
}) {
  if (!FINAL.includes(status)) throw new Error(`Estado final no válido: ${status}`);
  const failure = status === 'failed' ? { code: error?.code || 'RUN_FAILED', message: error?.message ?? null } : {};
  const [metricsJson, operationsJson, equityJson] = await serializeResult({ metrics, operations, equitySeries });
  return db.transaction(async (client) => {
    const { rows: [run] } = await client.query(
      `UPDATE experiment_runs
          SET status = $3, lease_token = NULL, lease_until = NULL, finished_at = $4,
              metrics_json = $5::jsonb,
              operations_json = COALESCE($6::jsonb, (SELECT operations_json FROM experiment_runs WHERE id = $15)),
              equity_json = COALESCE($7::jsonb, (SELECT equity_json FROM experiment_runs WHERE id = $15)),
              candle_set_id = $8, engine_version = $9, actual_from_ms = $10, actual_to_ms = $11, partial = $12,
              error_code = $13, error_message = $14
        WHERE id = $1 AND lease_token = $2 AND status = 'running'
        RETURNING experiment_id`,
      [
        runId, token, status, now,
        metricsJson, operationsJson, equityJson,
        candleSetId, engineVersion, actualFrom, actualTo, partial,
        failure.code, cleanText(failure.message), copyDetailFrom,
      ]
    );
    if (!run) return false;
    await syncExperiment(client, run.experiment_id, now);
    return true;
  });
}

/**
 * Devuelve la ejecución a la cola. Por defecto sin gastar el intento: el ejecutor no
 * estaba disponible, o el servidor se apaga. `refund: false` lo da por gastado; quien
 * llama mira antes si quedan. Con `retryAfter` (ms) nadie la reclama antes, y si no
 * gasta intento cuenta en `requeues`. false si la reserva ya no es suya.
 */
async function releaseRun(runId, token, { refund = true, retryAfter = null, now = Date.now() } = {}) {
  return db.transaction(async (client) => {
    const { rows: [run] } = await client.query(
      `UPDATE experiment_runs
          SET status = 'pending', attempts = attempts - $3::int, lease_token = NULL, lease_until = NULL, started_at = NULL,
              requeues = requeues + $4::int, retry_after = COALESCE($5::bigint, retry_after)
        WHERE id = $1 AND lease_token = $2 AND status = 'running'
        RETURNING experiment_id`,
      [runId, token, refund ? 1 : 0, refund && retryAfter !== null ? 1 : 0, retryAfter]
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
/** `grantId`: la cancela un agente. Queda a su nombre; si lo desconectan a la vez, no se cancela. */
async function cancelExperiment(userId, id, { now = Date.now(), grantId = null } = {}) {
  return db.transaction(async (client) => {
    if (grantId !== null) await agentActivity.lockLiveGrant(client, grantId);
    await client.query(
      `UPDATE experiment_runs
          SET status = 'cancelled', lease_token = NULL, lease_until = NULL, finished_at = $3
        WHERE user_id = $1 AND experiment_id = $2 AND status IN ('pending', 'running')`,
      [userId, id, now]
    );
    await client.query(
      `UPDATE experiments SET status = 'cancelled', finished_at = $3, cancelled_by_grant_id = $4
        WHERE user_id = $1 AND id = $2 AND status IN ('pending', 'running')`,
      [userId, id, now, grantId]
    );
    const { rows } = await client.query(`SELECT ${EXPERIMENT_COLUMNS} FROM experiments e WHERE e.user_id = $1 AND e.id = $2`, [userId, id]);
    return mapExperiment(rows[0]);
  });
}

/**
 * Añade ejecuciones a un experimento que sigue en marcha o acaba de terminar (las
 * pruebas de un walk-forward, que dependen de su entrenamiento), en la transacción
 * de `client`. Uno terminado vuelve a 'running'; uno cancelado o fallido no cambia
 * y devuelve []. Devuelve las ejecuciones creadas.
 */
async function addRuns(client, experimentId, runs, { now = Date.now() } = {}) {
  if (!runs.length) return [];
  const { rows: [experiment] } = await client.query(
    'SELECT id, user_id, status FROM experiments WHERE id = $1 FOR NO KEY UPDATE',
    [experimentId]
  );
  if (!experiment || !['pending', 'running', 'completed'].includes(experiment.status)) return [];
  const { rows } = await client.query(
    `INSERT INTO experiment_runs (experiment_id, user_id, ordinal, params_json, from_ms, to_ms, created_at)
     SELECT $1, $2, last.ordinal + item.n::int, item.value -> 'params', (item.value ->> 'from')::bigint, (item.value ->> 'to')::bigint, $4
       FROM jsonb_array_elements($3::jsonb) WITH ORDINALITY AS item(value, n)
      CROSS JOIN (SELECT COALESCE(max(ordinal), -1) AS ordinal FROM experiment_runs WHERE experiment_id = $1) last
      ORDER BY item.n
     RETURNING id`,
    [experimentId, experiment.user_id, toCleanJson(runs.map(({ params = {}, from, to }) => ({ params, from, to }))), now]
  );
  if (experiment.status === 'completed') {
    await client.query("UPDATE experiments SET status = 'running', finished_at = NULL WHERE id = $1", [experimentId]);
  }
  await client.query('INSERT INTO experiment_queue_turns (user_id) VALUES ($1) ON CONFLICT DO NOTHING', [experiment.user_id]);
  return rows.map(({ id }) => id);
}

// ── Carteras ─────────────────────────────────────────────────────────────────

/** Carteras con todos sus tramos terminados y sin combinado: [{ id, userId }]. */
async function listPortfoliosToCombine({ limit = 10 } = {}) {
  const { rows } = await db.query(
    `SELECT e.id, e.user_id FROM experiments e
      WHERE e.kind = 'portfolio' AND e.status = 'running' AND e.portfolio_json IS NULL
        AND NOT EXISTS (SELECT 1 FROM experiment_runs r WHERE r.experiment_id = e.id AND r.status <> 'completed')
      ORDER BY e.id LIMIT $1`,
    [limit]
  );
  return rows.map((row) => ({ id: row.id, userId: row.user_id }));
}

/**
 * Lo que necesita el combinado: el experimento y cada tramo con su configuración,
 * operaciones y curva. null si no es una cartera.
 */
async function getPortfolioInputs(experimentId) {
  const { rows: [row] } = await db.query(`SELECT ${EXPERIMENT_COLUMNS} FROM experiments e WHERE e.id = $1 AND e.kind = 'portfolio'`, [experimentId]);
  if (!row) return null;
  const { rows } = await db.query(
    `SELECT id, status, run_config_json, operations_json, equity_json, metrics_json #> '{inputs,maxLeverage}' AS max_leverage
       FROM experiment_runs WHERE experiment_id = $1 ORDER BY ordinal`,
    [experimentId]
  );
  return {
    experiment: mapExperiment(row),
    legs: rows.map((leg) => ({
      runId: leg.id, status: leg.status, config: leg.run_config_json, operations: leg.operations_json, equitySeries: leg.equity_json, maxLeverage: leg.max_leverage ?? null,
    })),
  };
}

/**
 * Guarda el combinado y da la cartera por terminada, si sigue en marcha con todos sus
 * tramos terminados. Repetirlo no cambia nada. false si no se guardó.
 */
async function savePortfolio(experimentId, { summary, detail, now = Date.now() }) {
  return db.transaction(async (client) => {
    const { rowCount } = await client.query(
      `UPDATE experiments e
          SET portfolio_json = $2::jsonb, portfolio_detail_json = $3::jsonb, status = 'completed', finished_at = $4
        WHERE e.id = $1 AND e.kind = 'portfolio' AND e.status = 'running' AND e.portfolio_json IS NULL
          AND NOT EXISTS (SELECT 1 FROM experiment_runs r WHERE r.experiment_id = e.id AND r.status <> 'completed')`,
      [experimentId, toCleanJson(summary), toCleanJson(detail), now]
    );
    return rowCount === 1;
  });
}

/**
 * «Calcular de nuevo» sin repetir los tramos: sustituye de una vez el resultado de una
 * cartera terminada o fallida por uno ya calculado, si todos sus tramos siguen terminados
 * y con su detalle. false si no (otro proceso la cambió): entonces no se toca nada.
 */
async function replacePortfolio(experimentId, { summary, detail, now = Date.now() }) {
  const { rowCount } = await db.query(
    `UPDATE experiments e SET portfolio_json = $2::jsonb, portfolio_detail_json = $3::jsonb, status = 'completed', finished_at = $4
      WHERE e.id = $1 AND e.kind = 'portfolio' AND e.status IN ('completed', 'failed')
        AND NOT EXISTS (SELECT 1 FROM experiment_runs r WHERE r.experiment_id = e.id
          AND (r.status <> 'completed' OR r.operations_json IS NULL OR r.equity_json IS NULL))`,
    [experimentId, toCleanJson(summary), toCleanJson(detail), now]
  );
  return rowCount === 1;
}

/** Los tramos terminaron pero no hay combinado posible (sin periodo común...): falla con el motivo. */
async function failPortfolio(experimentId, { code, message, now = Date.now() }) {
  const { rowCount } = await db.query(
    `UPDATE experiments SET status = 'failed', finished_at = $3, portfolio_json = $2::jsonb
      WHERE id = $1 AND kind = 'portfolio' AND status = 'running' AND portfolio_json IS NULL`,
    [experimentId, toCleanJson({ error: { code, message: cleanText(message) } }), now]
  );
  return rowCount === 1;
}

/** La curva de la cuenta y sus operaciones, o null (no es suya, no es cartera o aún no está). */
async function getPortfolioDetail(userId, experimentId) {
  const { rows: [row] } = await db.query(
    "SELECT portfolio_detail_json FROM experiments WHERE user_id = $1 AND id = $2 AND kind = 'portfolio'",
    [userId, experimentId]
  );
  return row?.portfolio_detail_json ?? null;
}

// ── Poda ─────────────────────────────────────────────────────────────────────

/**
 * Vacía operaciones y curva de hasta `limit` ejecuciones acabadas antes de
 * `before`. Métricas y filas se quedan. Conserva las que son evidencia de un bot sin
 * archivar: las de su versión y las citadas en decisiones sobre ella. Devuelve
 * cuántas ha vaciado.
 */
async function pruneRunDetails({ before, limit }) {
  const { rowCount } = await db.query(
    `WITH old AS (
       SELECT r.id FROM experiment_runs r
         JOIN experiments e ON e.id = r.experiment_id
        WHERE r.finished_at < $1 AND r.status IN ('completed', 'failed', 'cancelled')
          AND (r.operations_json IS NOT NULL OR r.equity_json IS NOT NULL)
          AND NOT ${isEvidence('e')}
        ORDER BY r.id LIMIT $2
        FOR UPDATE OF r SKIP LOCKED
     )
     UPDATE experiment_runs r SET operations_json = NULL, equity_json = NULL FROM old WHERE r.id = old.id`,
    [before, limit]
  );
  return rowCount;
}

module.exports = {
  SQL,
  addRuns,
  cancelExperiment,
  AGENT_PATIENCE_MS,
  claimNextRun,
  countActive,
  createExperiment,
  failPortfolio,
  getPortfolioDetail,
  getPortfolioInputs,
  listPortfoliosToCombine,
  replacePortfolio,
  savePortfolio,
  findReusableRun,
  finishRun,
  getExperiment,
  getRun,
  getRuns,
  hasExpiredRuns,
  isEvidence,
  listExperiments,
  listRuns,
  listRunsOf,
  lockUserQueue,
  pruneRunDetails,
  recoverExpiredRuns,
  releaseRun,
  renewLease,
};

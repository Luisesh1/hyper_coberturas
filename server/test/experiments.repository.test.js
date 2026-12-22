/**
 * Cola y registro de experimentos contra Postgres real. Solo corre con
 * TEST_DATABASE_URL apuntando a una base desechable (CI la define); cada caso
 * crea y borra su propio esquema.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const db = require('../src/db');
const experiments = require('../src/repositories/experiments.repository');
const candleSets = require('../src/repositories/candle-sets.repository');
const decisions = require('../src/repositories/strategy-decisions.repository');
const { cleanText, toCleanJson } = require('../src/utils/pg-text');
const { createSchema } = require('./helpers/pg-schema');

const DATABASE_URL = process.env.TEST_DATABASE_URL;
const skip = !DATABASE_URL && 'TEST_DATABASE_URL no definido';
const MIGRATION = path.join(__dirname, '../src/db/migrations/055_lab_experiments.sql');
const NEW_TABLES = ['candle_sets', 'experiment_queue_turns', 'experiment_runs', 'experiments', 'strategy_decisions'];
const LEASE = { leaseMs: 1000 };

/** Usuarios 1, 2 y 3; cada uno con la estrategia y la versión de su mismo id. La 4 es otra del usuario 1. */
async function setup(t) {
  const pool = await createSchema(t, DATABASE_URL);
  await pool.query(`
    INSERT INTO users(id,username,password_hash,name,created_at,updated_at)
      VALUES (1,'u1','x','U1',1,1),(2,'u2','x','U2',1,1),(3,'u3','x','U3',1,1);
    INSERT INTO strategies(id,user_id,name,script_source,created_at,updated_at)
      VALUES (1,1,'A','s',1,1),(2,2,'B','s',1,1),(3,3,'C','s',1,1),(4,1,'D','s',1,1);
    INSERT INTO strategy_versions(id,strategy_id,number,script_source,content_hash,created_by_user_id,created_at)
      VALUES (1,1,1,'s','h',1,1),(2,2,1,'s','h',2,1),(3,3,1,'s','h',3,1),(4,4,1,'s','h',1,1);`);
  return pool;
}

const CONFIG = { asset: 'BTC', timeframe: '1h', datasource: 'hyperliquid', from: 1000, to: 2000 };

function create(userId, overrides = {}) {
  return db.transaction((client) => experiments.createExperiment(client, {
    userId, versionId: userId, hypothesis: 'sube', kind: 'single', config: CONFIG, now: 10, ...overrides,
  }));
}
const sweep = (userId, n, overrides = {}) => create(userId, {
  kind: 'sweep', runs: Array.from({ length: n }, (_, i) => ({ params: { i }, from: 1000, to: 2000 })), ...overrides,
});
const claim = (now, extra = {}) => experiments.claimNextRun({ now, ...LEASE, ...extra });
const onlyRun = async (userId, experimentId) => {
  const runs = await experiments.listRuns(userId, [experimentId]);
  assert.equal(runs.length, 1);
  return experiments.getRun(userId, runs[0].id);
};
const statusOf = async (userId, id) => (await experiments.getExperiment(userId, id)).status;
const OK = { status: 'completed', metrics: { netPnl: 5 }, operations: [{ id: 'o1' }], equitySeries: [[1, 2]], engineVersion: 'legacy-1' };

// ── Migración ────────────────────────────────────────────────────────────────

test('055 se puede repetir, solo añade tablas y no usa CASCADE', { skip }, async (t) => {
  const pool = await setup(t);
  const e = await create(1);
  await pool.query(fs.readFileSync(MIGRATION, 'utf8'));
  assert.equal(await statusOf(1, e.id), 'pending');

  const { rows } = await pool.query(
    `SELECT conrelid::regclass::text AS t, conname, confdeltype AS d FROM pg_constraint
      WHERE contype = 'f' AND conrelid::regclass::text = ANY($1)`, [NEW_TABLES]);
  assert.equal(rows.length, 9); // siete de 055, y de 057 la autoría de una decisión y quién canceló una prueba
  assert.deepEqual(rows.filter((r) => r.d !== 'r'), [], 'todas RESTRICT');
  // La versión anterior no conoce estas tablas: ninguna de las suyas puede depender de ellas.
  const { rows: inbound } = await pool.query(
    `SELECT conrelid::regclass::text AS t FROM pg_constraint
      WHERE contype = 'f' AND confrelid::regclass::text = ANY($1) AND NOT conrelid::regclass::text = ANY($1)`, [NEW_TABLES]);
  assert.deepEqual(inbound.map(({ t }) => t).sort(), ['agent_experiments', 'bot_gate_exemptions', 'live_requests'],
    'solo tablas también nuevas: agent_experiments (057), live_requests y bot_gate_exemptions (072)');
});

/** Nodos del plan que leen experiment_runs: [tipo, índice]. */
function runScans(plan) {
  const own = plan['Relation Name'] === 'experiment_runs' && plan['Node Type'] !== 'ModifyTable'
    ? [[plan['Node Type'], plan['Index Name'] ?? null]] : [];
  return own.concat(...(plan.Plans ?? []).map(runScans));
}

test('las consultas de la cola usan sus índices aunque haya mucho historial', { skip }, async (t) => {
  const pool = await setup(t);
  await sweep(1, 3);
  await claim(1);
  const e = await create(1);
  await pool.query(
    `INSERT INTO experiment_runs (experiment_id, user_id, ordinal, from_ms, to_ms, status, created_at)
     SELECT $1, 1, g, 1, 2, 'completed', 1 FROM generate_series(1000, 21000) g`, [e.id]);
  await pool.query('ANALYZE experiment_runs');
  const queries = {
    previa: [experiments.SQL.hasWork, [5000], ['experiment_runs_lease_idx', 'experiment_runs_pending_idx']],
    turnos: [experiments.SQL.usersByTurn, [5000], ['experiment_runs_pending_idx']],
    // Las en marcha (pocas, una por hueco) por su índice parcial: un barrido ocupa un hueco.
    siguiente: [experiments.SQL.nextRun, [1, 5000], ['experiment_runs_lease_idx', 'experiment_runs_pending_idx']],
    vencidas: [experiments.SQL.recoverExpired, [5000, 3], ['experiment_runs_lease_idx', 'experiment_runs_pkey']],
  };
  for (const [name, [sql, params, indexes]] of Object.entries(queries)) {
    const { rows } = await pool.query(`EXPLAIN (FORMAT JSON) ${sql}`, params);
    const scans = runScans(rows[0]['QUERY PLAN'][0].Plan);
    assert.deepEqual(scans.filter(([type]) => type === 'Seq Scan'), [], `${name}: sin recorrer la tabla`);
    assert.deepEqual([...new Set(scans.map(([, index]) => index))].sort(), indexes, name);
  }
});

// ── Alta y lectura ───────────────────────────────────────────────────────────

test('crear guarda el experimento y una ejecución por combinación', { skip }, async (t) => {
  await setup(t);
  const single = await create(1);
  assert.deepEqual(single, {
    id: single.id, userId: 1, strategyId: 1, versionId: 1, hypothesis: 'sube', kind: 'single',
    config: CONFIG, status: 'pending', createdAt: 10, startedAt: null, finishedAt: null, createdByApp: null, cancelledByApp: null,
  });
  const run = await onlyRun(1, single.id);
  assert.deepEqual([run.status, run.from, run.to, run.params, run.attempts], ['pending', 1000, 2000, {}, 0]);
  assert.equal('leaseToken' in run, false, 'la reserva no sale en las lecturas');

  const many = await sweep(1, 3);
  const runs = await experiments.listRuns(1, [many.id]);
  assert.deepEqual(runs.map((r) => r.params), [{ i: 0 }, { i: 1 }, { i: 2 }]);
  assert.equal('operations' in runs[0], false, 'la lista no trae las operaciones');
});

test('una versión ajena o inexistente da el mismo error y no deja nada', { skip }, async (t) => {
  const pool = await setup(t);
  const messages = [];
  for (const versionId of [2, 999]) {
    await assert.rejects(create(1, { versionId }), (err) => { messages.push(err.message); return err.status === 404; });
  }
  assert.equal(messages[0], messages[1]);
  assert.equal((await pool.query('SELECT 1 FROM experiments')).rowCount, 0);
});

test('lo ajeno se comporta como si no existiera', { skip }, async (t) => {
  await setup(t);
  const e = await create(1);
  const run = await onlyRun(1, e.id);
  assert.equal(await experiments.getExperiment(2, e.id), null);
  assert.equal(await experiments.getRun(2, run.id), null);
  assert.deepEqual(await experiments.listRuns(2, [e.id]), []);
  assert.deepEqual(await experiments.getRuns(2, [run.id]), []);
  assert.deepEqual((await experiments.listExperiments(2)).items, []);
  assert.equal(await experiments.cancelExperiment(2, e.id), null);
  assert.equal(await statusOf(1, e.id), 'pending');
});

test('el listado pagina por cursor sin repetir ni saltar, y filtra', { skip }, async (t) => {
  await setup(t);
  const ids = [];
  for (let i = 0; i < 5; i++) ids.push((await create(1, { versionId: i % 2 ? 4 : 1 })).id);
  await create(2);
  const first = await experiments.listExperiments(1, { limit: 2 });
  const newer = await create(1); // llega entre página y página
  const second = await experiments.listExperiments(1, { limit: 2, cursor: first.nextCursor });
  const third = await experiments.listExperiments(1, { limit: 2, cursor: second.nextCursor });
  assert.deepEqual([first, second, third].flatMap((p) => p.items.map((e) => e.id)), [...ids].reverse());
  assert.equal(third.nextCursor, null);

  assert.deepEqual((await experiments.listExperiments(1, { strategyId: 4 })).items.map((e) => e.id), [ids[3], ids[1]]);
  await experiments.cancelExperiment(1, ids[0]);
  assert.deepEqual((await experiments.listExperiments(1, { status: 'cancelled' })).items.map((e) => e.id), [ids[0]]);
  assert.ok((await experiments.listExperiments(1, { status: 'pending' })).items.some((e) => e.id === newer.id));
});

test('comparar devuelve las ejecuciones en el orden pedido, con versión, configuración y huella', { skip }, async (t) => {
  await setup(t);
  const set = await candleSets.save({ ...CANDLES, fingerprint: 'fp' });
  const a = await create(1);
  const b = await create(1, { versionId: 4 });
  const first = await claim(100);
  await experiments.finishRun(first.id, first.leaseToken, { ...OK, candleSetId: set.id, actualFrom: 1200, actualTo: 1900, partial: true, now: 150 });
  const [ra, rb] = [await onlyRun(1, a.id), await onlyRun(1, b.id)];
  const compared = await experiments.getRuns(1, [rb.id, ra.id, 999]);
  assert.deepEqual(compared.map((r) => [r.id, r.versionId, r.config.asset]), [[rb.id, 4, 'BTC'], [ra.id, 1, 'BTC']]);
  assert.deepEqual([compared[1].fingerprint, compared[1].actualFrom, compared[1].actualTo, compared[1].partial], ['fp', 1200, 1900, true]);
  assert.equal(compared[0].fingerprint, null);
});

test('dos altas simultáneas no superan el máximo de pendientes', { skip }, async (t) => {
  const pool = await setup(t);
  const guarded = async (client) => {
    const { pending } = await experiments.lockUserQueue(client, 1);
    if (pending >= 1) return null;
    return experiments.createExperiment(client, { userId: 1, versionId: 1, kind: 'single', config: CONFIG, now: 1 });
  };
  const first = await pool.connect();
  let second;
  let isSettled = false;
  try {
    await first.query('BEGIN');
    assert.ok(await guarded(first));
    second = db.transaction(guarded).finally(() => { isSettled = true; });
    await new Promise((resolve) => { setTimeout(resolve, 200); });
    assert.equal(isSettled, false, 'la segunda espera a que se confirme la primera');
  } finally {
    await first.query('COMMIT');
    first.release();
  }
  assert.equal(await second, null);
  assert.deepEqual(await Promise.all([db.transaction(guarded), db.transaction(guarded)]), [null, null]);
  await claim(5);
  assert.deepEqual(await db.transaction((c) => experiments.lockUserQueue(c, 1)), { pending: 0, running: 1 });
});

// ── Cola ─────────────────────────────────────────────────────────────────────

test('reclamar devuelve lo necesario para ejecutar y marca el experimento en marcha', { skip }, async (t) => {
  await setup(t);
  const e = await create(1);
  const run = await claim(100);
  assert.deepEqual(
    [run.experimentId, run.userId, run.versionId, run.strategyId, run.kind, run.config, run.from, run.to, run.status, run.attempts, run.leaseUntil, run.startedAt],
    [e.id, 1, 1, 1, 'single', CONFIG, 1000, 2000, 'running', 1, 1100, 100]);
  assert.ok(run.leaseToken);
  const stored = await experiments.getExperiment(1, e.id);
  assert.deepEqual([stored.status, stored.startedAt, stored.finishedAt], ['running', 100, null]);
  assert.equal(await claim(101), null, 'cola vacía');
});

test('trabajadores simultáneos nunca reclaman lo mismo', { skip }, async (t) => {
  await setup(t);
  for (let i = 0; i < 6; i++) await create(1);
  const runs = await Promise.all(Array.from({ length: 8 }, () => claim(100)));
  const ids = runs.filter(Boolean).map((r) => r.id);
  assert.equal(ids.length, 6, 'ninguno se va de vacío habiendo trabajo');
  assert.equal(new Set(ids).size, 6);
  assert.equal(new Set(runs.filter(Boolean).map((r) => r.leaseToken)).size, 6);
});

test('va primero el usuario atendido hace más tiempo: A con 50 y B con 1, B entra en segundo lugar', { skip }, async (t) => {
  await setup(t);
  await sweep(1, 50);
  await create(2);
  const order = [];
  for (let i = 0; i < 4; i++) { // misma hora: no depende del reloj
    const run = await claim(100);
    order.push(run.userId);
    await experiments.finishRun(run.id, run.leaseToken, OK); // un barrido no ocupa más de un hueco
  }
  assert.deepEqual(order, [1, 2, 1, 1]);
});

test('los turnos rotan entre todos, también con trabajadores simultáneos y con el reloj hacia atrás', { skip }, async (t) => {
  await setup(t);
  await sweep(1, 6);
  await sweep(2, 6);
  await sweep(3, 6);
  const order = [];
  for (const now of [900, 500, 100, 800, 50, 10]) {
    const run = await claim(now);
    order.push(run.userId);
    await experiments.finishRun(run.id, run.leaseToken, OK);
  }
  assert.deepEqual(order, [1, 2, 3, 1, 2, 3]);
  const together = await Promise.all([claim(5), claim(5), claim(5)]);
  assert.deepEqual(together.map((r) => r.userId).sort(), [1, 2, 3]);
  // Cada barrido ya tiene una en marcha: ninguno ocupa un segundo hueco.
  assert.equal(await claim(5), null);
});

/** Lo lanza un agente de `userId` con la aplicación `name`, como hace el MCP. */
async function byAgent(pool, userId, experiment, name = 'Claude') {
  const { rows: [{ id: grantId }] } = await pool.query(
    `WITH c AS (INSERT INTO oauth_clients (id, name, redirect_uris, created_at)
                VALUES ('c-' || gen_random_uuid(), $2, ARRAY['https://x.test/cb'], 1) RETURNING id)
     INSERT INTO agent_grants (user_id, client_id, client_name, redirect_uri, scopes, resource, created_at)
     SELECT $1, c.id, $2, 'https://x.test/cb', ARRAY['read','research'], 'https://h.test/mcp', 1 FROM c RETURNING id`,
    [userId, name]);
  await pool.query(
    `INSERT INTO agent_experiments (experiment_id, user_id, grant_id, idempotency_key, request_hash)
     VALUES ($1, $2, $3, gen_random_uuid()::text, 'h')`, [experiment.id, userId, grantId]);
  return experiment;
}

test('lo de un agente espera a lo de la persona, aunque llegara antes', { skip }, async (t) => {
  const pool = await setup(t);
  const agent = await byAgent(pool, 1, await sweep(1, 2));
  const own = await create(1, { now: 20 });
  await create(2, { now: 30 });
  const order = [];
  for (let i = 0; i < 4; i++) {
    const run = await claim(100);
    order.push([run.userId, run.experimentId]);
    await experiments.finishRun(run.id, run.leaseToken, OK); // un barrido no ocupa más de un hueco
  }
  assert.deepEqual(order, [[1, own.id], [2, 3], [1, agent.id], [1, agent.id]], 'la persona primero; el turno entre usuarios no cambia');
  assert.equal(await claim(101), null);
});

test('lo de un agente que lleva más de 30 minutos esperando compite por orden de llegada', { skip }, async (t) => {
  const pool = await setup(t);
  const MIN = 60_000;
  const agent = await byAgent(pool, 1, await create(1, { now: 0 }));
  const own = await create(1, { now: 5 * MIN });
  assert.equal(experiments.AGENT_PATIENCE_MS, 30 * MIN);
  // A los 30 minutos justos todavía espera; pasados, va por orden de llegada, y llegó antes.
  const { rows: [{ id: first }] } = await pool.query(experiments.SQL.nextRun, [1, 30 * MIN]);
  assert.equal((await pool.query('SELECT experiment_id FROM experiment_runs WHERE id = $1', [first])).rows[0].experiment_id, own.id);
  assert.equal((await claim(30 * MIN + 1)).experimentId, agent.id);
  assert.equal((await claim(30 * MIN + 2)).experimentId, own.id);
});

/** Toma y termina de una en una; devuelve de qué experimento era cada una. */
async function drain(now, step = 1) {
  const order = [];
  for (let at = now; ; at += step) {
    const run = await claim(at);
    if (!run) return order;
    order.push(run.experimentId);
    await experiments.finishRun(run.id, run.leaseToken, OK);
  }
}

test('un barrido de una persona no deja esperando a la prueba que lanza después: se turnan', { skip }, async (t) => {
  await setup(t);
  const big = await sweep(1, 5);
  const quick = await create(1, { now: 20 });
  const names = { [big.id]: 'sweep', [quick.id]: 'single' };
  assert.deepEqual((await drain(100)).map((id) => names[id]), ['sweep', 'single', 'sweep', 'sweep', 'sweep', 'sweep']);
});

test('dos barridos de la misma persona se turnan, y el reparto entre usuarios sigue igual', { skip }, async (t) => {
  await setup(t);
  const a = await sweep(1, 3);
  const b = await sweep(1, 3, { versionId: 4, now: 11 });
  const other = await sweep(2, 2, { now: 12 });
  const names = { [a.id]: 'a', [b.id]: 'b', [other.id]: 'u2' };
  assert.deepEqual((await drain(100)).map((id) => names[id]), ['a', 'u2', 'b', 'u2', 'a', 'b', 'a', 'b']);
});

test('un barrido de un agente que lleva rato esperando no se adelanta a lo que la persona lanza después', { skip }, async (t) => {
  const pool = await setup(t);
  const MIN = 60_000;
  const agent = await byAgent(pool, 1, await sweep(1, 5, { now: 0 }));
  const own = [await create(1, { now: 31 * MIN }), await create(1, { now: 31 * MIN + 1 })];
  const names = { [agent.id]: 'agent', [own[0].id]: 'person', [own[1].id]: 'person' };
  // Tras 30 minutos le toca una, y la paciencia vuelve a contar desde ahí: no las cinco seguidas.
  const order = await drain(32 * MIN);
  assert.deepEqual(order.map((id) => names[id]), ['agent', 'person', 'person', 'agent', 'agent', 'agent', 'agent']);
});

test('dos trabajadores a la vez: lo de la persona sale antes que lo del agente', { skip }, async (t) => {
  const pool = await setup(t);
  const agent = await byAgent(pool, 1, await sweep(1, 3));
  // Dos pruebas sueltas: de un barrido solo correría una a la vez.
  const own = [await create(1, { now: 20 }), await create(1, { now: 21 })];
  const [a, b] = await Promise.all([claim(100), claim(100)]);
  assert.deepEqual([a, b].map((run) => run.experimentId).sort(), own.map(({ id }) => id).sort());
  assert.equal((await claim(101)).experimentId, agent.id);
  assert.equal(await claim(102), null, 'el barrido del agente tampoco ocupa dos huecos');
});

test('cada prueba dice qué aplicación la lanzó; las de la persona, ninguna', { skip }, async (t) => {
  const pool = await setup(t);
  const agent = await byAgent(pool, 1, await create(1), 'Claude <b>');
  const own = await create(1);
  assert.equal((await experiments.getExperiment(1, agent.id)).createdByApp, 'Claude <b>');
  assert.equal((await experiments.getExperiment(1, own.id)).createdByApp, null);
  const { items } = await experiments.listExperiments(1, { strategyId: 1 });
  assert.deepEqual(items.map(({ id, createdByApp }) => [id, createdByApp]), [[own.id, null], [agent.id, 'Claude <b>']]);
});

test('el turno recuerda al usuario aunque su cola se vacíe', { skip }, async (t) => {
  await setup(t);
  await create(2);
  assert.equal((await claim(1)).userId, 2);
  await create(1);
  assert.equal((await claim(2)).userId, 1);
  await create(1); // más antiguo en la cola, pero el 1 acaba de ser atendido
  await create(2);
  assert.equal((await claim(3)).userId, 2);
});

test('una ejecución bloqueada por otra transacción no frena la cola', { skip }, async (t) => {
  const pool = await setup(t);
  await create(1);
  await create(2);
  const client = await pool.connect();
  try {
    await client.query("BEGIN; SELECT 1 FROM experiment_runs WHERE user_id = 1 FOR UPDATE");
    assert.equal((await claim(1)).userId, 2);
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
});

/** Ejecuta `fn` con otra transacción abierta que ya ha hecho `hold`. */
async function whileHeld(pool, hold, fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await hold(client);
    return await fn(client);
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
}
function within(ms, promise) {
  let timer;
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`más de ${ms} ms`)), ms); });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

test('un alta sin confirmar no frena la cola, ni la de su usuario ni la de los demás', { skip }, async (t) => {
  const pool = await setup(t);
  await create(1);
  await create(2);
  await whileHeld(pool, async (client) => {
    await experiments.lockUserQueue(client, 1);
    await experiments.createExperiment(client, { userId: 1, versionId: 1, config: CONFIG });
  }, async () => {
    assert.equal((await within(500, claim(1))).userId, 1);
    assert.equal((await within(500, claim(1))).userId, 2);
  });
});

test('un experimento bloqueado no para a los demás: se espera poco y se pasa al siguiente', { skip }, async (t) => {
  const pool = await setup(t);
  const stuck = await create(1);
  await create(2);
  const expired = await create(3);
  await whileHeld(pool, (client) => client.query('SELECT 1 FROM experiments WHERE id = $1 FOR UPDATE', [stuck.id]), async () => {
    assert.equal((await within(5000, claim(1))).userId, 2);
    assert.equal((await within(5000, claim(1))).userId, 3);
    assert.equal(await within(5000, claim(1)), null);
  });
  assert.equal((await claim(1)).userId, 1, 'sigue en la cola, sin gastar intento');
  assert.equal((await onlyRun(1, stuck.id)).attempts, 1);

  // Tampoco la recuperación de otra reserva vencida.
  await whileHeld(pool, (client) => client.query('SELECT 1 FROM experiments WHERE id = $1 FOR UPDATE', [expired.id]), async () => {
    const recovered = await within(500, experiments.recoverExpiredRuns({ now: 5000 }));
    assert.deepEqual(recovered.map((r) => r.userId).sort(), [1, 2]);
  });
  assert.deepEqual((await experiments.recoverExpiredRuns({ now: 5000 })).map((r) => r.userId), [3]);
});

test('sin `now`, la hora se lee al tener el turno: la reserva no nace vencida', { skip }, async (t) => {
  const pool = await setup(t);
  await create(1);
  const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
  const waitTurn = async (start) => {
    let pending;
    const releasedAt = await whileHeld(pool, (client) => client.query(experiments.SQL.queueLock), async () => {
      pending = start();
      await sleep(400);
      return Date.now();
    });
    return { releasedAt, result: await pending };
  };
  const claimed = await waitTurn(() => experiments.claimNextRun({ leaseMs: 200 }));
  assert.ok(claimed.result.startedAt >= claimed.releasedAt);
  assert.equal(claimed.result.leaseUntil, claimed.result.startedAt + 200);

  const { id, leaseToken } = claimed.result;
  assert.equal(await experiments.renewLease(id, leaseToken, { leaseMs: 200 }), true);
  const { result } = await waitTurn(() => experiments.recoverExpiredRuns()); // vence durante la espera
  assert.deepEqual(result.map((r) => r.runId), [id]);
});

test('renovar alarga la reserva solo con su token', { skip }, async (t) => {
  await setup(t);
  await create(1);
  const run = await claim(100);
  assert.equal(await experiments.renewLease(run.id, run.leaseToken, { now: 900, leaseMs: 1000 }), true);
  assert.equal(await experiments.renewLease(run.id, 'otro', { now: 900, leaseMs: 1000 }), false);
  assert.equal(await claim(1500), null, 'sigue reservada');
  assert.equal((await claim(1900)).attempts, 2, 'vencida al llegar a su hora');
  assert.equal(await experiments.renewLease(run.id, run.leaseToken, { now: 1900, leaseMs: 1000 }), false);
});

test('una reserva vencida se recupera y el resultado tardío no pisa al intento nuevo', { skip }, async (t) => {
  await setup(t);
  const e = await create(1);
  const old = await claim(100);
  const next = await claim(1100);
  assert.equal(next.id, old.id);
  assert.equal(next.attempts, 2);
  assert.notEqual(next.leaseToken, old.leaseToken);
  assert.equal(await experiments.finishRun(old.id, old.leaseToken, { ...OK, metrics: { netPnl: -1 } }), false);
  assert.equal(await experiments.releaseRun(old.id, old.leaseToken), false);
  assert.equal(await statusOf(1, e.id), 'running');
  assert.equal(await experiments.finishRun(next.id, next.leaseToken, { ...OK, now: 1200 }), true);
  assert.equal(await experiments.finishRun(next.id, next.leaseToken, { status: 'failed' }), false, 'solo se termina una vez');
  const run = await onlyRun(1, e.id);
  assert.deepEqual([run.status, run.metrics, run.operations, run.equitySeries, run.engineVersion, run.finishedAt],
    ['completed', OK.metrics, OK.operations, OK.equitySeries, 'legacy-1', 1200]);
  const stored = await experiments.getExperiment(1, e.id);
  assert.deepEqual([stored.status, stored.finishedAt], ['completed', 1200]);
});

test('tras el tercer intento vencido falla la ejecución y también su experimento', { skip }, async (t) => {
  await setup(t);
  const e = await create(1);
  for (const now of [0, 1000, 2000]) assert.ok(await claim(now));
  assert.equal(await claim(3000), null);
  const run = await onlyRun(1, e.id);
  assert.deepEqual([run.status, run.attempts, run.error.code, run.finishedAt], ['failed', 3, 'LEASE_EXPIRED', 3000]);
  const stored = await experiments.getExperiment(1, e.id);
  assert.deepEqual([stored.status, stored.finishedAt], ['failed', 3000]);
});

test('recoverExpiredRuns dice qué ha cambiado, para avisar al usuario', { skip }, async (t) => {
  await setup(t);
  const a = await create(1);
  const b = await create(2);
  await claim(0, { maxAttempts: 1 });
  await claim(0, { maxAttempts: 1 });
  assert.deepEqual(await experiments.recoverExpiredRuns({ now: 999 }), []);
  const failed = await experiments.recoverExpiredRuns({ now: 1000, maxAttempts: 1 });
  assert.deepEqual(failed.map(({ userId, experimentId, status }) => [userId, experimentId, status]), [[1, a.id, 'failed'], [2, b.id, 'failed']]);

  const c = await create(1);
  await claim(2000);
  const requeued = await experiments.recoverExpiredRuns({ now: 3000 });
  assert.deepEqual(requeued.map((r) => [r.experimentId, r.status]), [[c.id, 'pending']]);
  assert.equal(await statusOf(1, c.id), 'pending');
});

test('devolver a la cola no gasta intento, las veces que haga falta', { skip }, async (t) => {
  await setup(t);
  const e = await create(1);
  for (let i = 0; i < 5; i++) {
    const run = await claim(i);
    assert.equal(run.attempts, 1);
    assert.equal(await experiments.releaseRun(run.id, run.leaseToken), true);
    const stored = await experiments.getExperiment(1, e.id);
    assert.deepEqual([stored.status, stored.startedAt], ['pending', null]);
  }
});

// ── Cancelar ─────────────────────────────────────────────────────────────────

test('cancelar en marcha nunca acaba como completada', { skip }, async (t) => {
  await setup(t);
  const e = await create(1);
  const run = await claim(100);
  const cancelled = await experiments.cancelExperiment(1, e.id, { now: 200 });
  assert.deepEqual([cancelled.status, cancelled.finishedAt], ['cancelled', 200]);
  assert.equal(await experiments.renewLease(run.id, run.leaseToken), false, 'así se entera el trabajador');
  assert.equal(await experiments.finishRun(run.id, run.leaseToken, OK), false);
  assert.equal(await experiments.releaseRun(run.id, run.leaseToken), false);
  assert.equal(await claim(99999), null, 'tampoco vuelve al vencer');
  const stored = await onlyRun(1, e.id);
  assert.deepEqual([stored.status, stored.metrics, await statusOf(1, e.id)], ['cancelled', null, 'cancelled']);
});

test('cancelar un barrido conserva lo terminado; cancelar algo acabado no lo cambia', { skip }, async (t) => {
  await setup(t);
  const e = await sweep(1, 3);
  const done = await claim(1);
  await experiments.finishRun(done.id, done.leaseToken, OK);
  await claim(2);
  await experiments.cancelExperiment(1, e.id);
  assert.deepEqual((await experiments.listRuns(1, [e.id])).map((r) => r.status), ['completed', 'cancelled', 'cancelled']);

  const other = await create(1);
  const run = await claim(3);
  await experiments.finishRun(run.id, run.leaseToken, OK);
  assert.equal((await experiments.cancelExperiment(1, other.id)).status, 'completed');
});

test('cancelar y terminar a la vez deja ejecución y experimento de acuerdo, sin interbloqueos', { skip }, async (t) => {
  await setup(t);
  for (let i = 0; i < 15; i++) {
    const e = await sweep(1, 3);
    const first = await claim(i);
    await experiments.finishRun(first.id, first.leaseToken, OK);
    const run = await claim(i); // una a la vez: el barrido ocupa un hueco
    await Promise.all([
      experiments.finishRun(run.id, run.leaseToken, OK),
      experiments.cancelExperiment(1, e.id),
    ]);
    const statuses = (await experiments.listRuns(1, [e.id])).map((r) => r.status);
    const expected = statuses.includes('cancelled') ? 'cancelled' : 'completed';
    assert.equal(await statusOf(1, e.id), expected);
    assert.ok(statuses.every((s) => s === 'completed' || s === 'cancelled'));
  }
});

// ── Varias ejecuciones por experimento ───────────────────────────────────────

test('un barrido acaba cuando acaban todas, una detrás de otra', { skip }, async (t) => {
  await setup(t);
  for (let i = 0; i < 10; i++) {
    const e = await sweep(1, 3);
    const failed = await claim(i);
    assert.equal(await claim(i), null, 'la segunda espera a que acabe la primera');
    await experiments.finishRun(failed.id, failed.leaseToken, { status: 'failed', error: { code: 'SCRIPT', message: 'x' } });
    assert.equal(await statusOf(1, e.id), 'running');
    for (let j = 0; j < 2; j++) {
      const run = await claim(i);
      await experiments.finishRun(run.id, run.leaseToken, OK);
    }
    assert.equal(await statusOf(1, e.id), 'completed', 'con alguna completada hay resultado');
  }
  const bad = await sweep(1, 2);
  for (let i = 0; i < 2; i++) {
    const run = await claim(50);
    await experiments.finishRun(run.id, run.leaseToken, { status: 'failed', error: { code: 'SCRIPT', message: 'a\0b' } });
  }
  assert.equal(await statusOf(1, bad.id), 'failed');
  const [first] = await experiments.listRuns(1, [bad.id]);
  assert.deepEqual(first.error, { code: 'SCRIPT', message: 'ab' });
});

test('finishRun solo admite estados finales y aguanta textos que Postgres rechaza', { skip }, async (t) => {
  await setup(t);
  const e = await create(1);
  const run = await claim(1);
  for (const status of ['pending', 'running', 'cancelled', undefined]) {
    await assert.rejects(experiments.finishRun(run.id, run.leaseToken, { status }), /final/);
  }
  assert.equal(await experiments.finishRun(run.id, run.leaseToken, { ...OK, operations: [{ reason: 'a\0\ud800' }] }), true);
  assert.equal((await onlyRun(1, e.id)).operations[0].reason, 'a�');
});

test('toCleanJson limpia también las claves y no cambia nada más', { skip }, async (t) => {
  const dirty = { 'a\0b': 1, ok: { 'c\ud800': ['d\0', { '\0e': null }] } };
  assert.equal(toCleanJson(dirty), '{"ab":1,"ok":{"c\ufffd":["d",{"e":null}]}}');
  assert.deepEqual(Object.keys(dirty), ['a\0b', 'ok'], 'no modifica el original');
  const clean = {
    z: 1, 2: 'b', a: [undefined, NaN, () => 1, 'ñ😀'], u: undefined, d: new Date(0), n: null,
    j: { toJSON: () => ({ x: 1 }) }, s: Object('t'), ['__proto__']: 3,
  };
  assert.equal(toCleanJson(clean), JSON.stringify(clean));
  for (const value of [undefined, null, [], 'x', 0]) assert.equal(toCleanJson(value), JSON.stringify(value));
  assert.equal(cleanText('a\0'), 'a');

  await setup(t);
  const e = await create(1, { config: { ...CONFIG, 'k\0': 1 } });
  assert.equal(e.config.k, 1);
  const run = await claim(1);
  assert.equal(await experiments.finishRun(run.id, run.leaseToken, { ...OK, metrics: { 'm\0': 2 } }), true);
  assert.deepEqual((await onlyRun(1, e.id)).metrics, { m: 2 });
});

// ── Velas ────────────────────────────────────────────────────────────────────

const CANDLES = {
  asset: 'BTC', timeframe: '1h', datasource: 'hyperliquid', from: 1000, to: 2000,
  candles: [{ time: 1000, open: 1.5, close: 2 }, { time: 2000, open: 2, close: 3 }],
};

test('las velas se guardan una vez por huella y vuelven idénticas', { skip }, async (t) => {
  const pool = await setup(t);
  const saved = await Promise.all([1, 2, 3].map((now) => candleSets.save({ ...CANDLES, fingerprint: 'f1', now })));
  assert.equal(new Set(saved.map((s) => s.id)).size, 1);
  assert.equal((await pool.query('SELECT 1 FROM candle_sets')).rowCount, 1);
  const byPrint = await candleSets.getByFingerprint('f1');
  assert.deepEqual(byPrint.candles, CANDLES.candles);
  assert.deepEqual([byPrint.id, byPrint.asset, byPrint.from, byPrint.to, byPrint.candleCount], [saved[0].id, 'BTC', 1000, 2000, 2]);
  assert.deepEqual(await candleSets.getById(byPrint.id), byPrint);
  assert.equal(await candleSets.getByFingerprint('nada'), null);
  await assert.rejects(candleSets.save({ ...CANDLES, asset: 'ETH', fingerprint: 'f1' }), /huella/);
});

test('podar velas y operaciones conserva métricas, huella y decisiones; las velas se pueden reponer', { skip }, async (t) => {
  const pool = await setup(t);
  const set = await candleSets.save({ ...CANDLES, fingerprint: 'f1', now: 1 });
  const e = await create(1);
  const run = await claim(1);
  await experiments.finishRun(run.id, run.leaseToken, { ...OK, candleSetId: set.id });
  await pool.query('UPDATE candle_sets SET candles_gz = NULL');
  await pool.query('UPDATE experiment_runs SET operations_json = NULL, equity_json = NULL');
  const stored = await onlyRun(1, e.id);
  assert.deepEqual([stored.metrics, stored.fingerprint, stored.operations], [OK.metrics, 'f1', null]);
  assert.equal((await candleSets.getByFingerprint('f1')).candles, null);

  assert.equal((await candleSets.save({ ...CANDLES, fingerprint: 'f1', now: 9 })).id, set.id);
  assert.deepEqual((await candleSets.getById(set.id)).candles, CANDLES.candles);
  assert.equal((await pool.query('SELECT last_used_at AS at FROM candle_sets')).rows[0].at, '9');
});

// ── Decisiones ───────────────────────────────────────────────────────────────

const decide = (overrides = {}) => decisions.create({
  userId: 1, versionId: 1, decision: 'continuar', reason: 'aguanta la caída', experimentIds: [], now: 5, ...overrides,
});

test('las decisiones se añaden y se leen, pero no se editan ni borran', { skip }, async (t) => {
  const pool = await setup(t);
  const e = await create(1);
  const first = await decide({ experimentIds: [e.id, e.id] });
  assert.deepEqual(first, {
    id: first.id, strategyId: 1, versionId: 1, decision: 'continuar', reason: 'aguanta la caída',
    experimentIds: [e.id], createdAt: 5, createdBy: 1, createdByApp: null,
  });
  const second = await decide({ decision: 'descartar' });
  await decide({ versionId: 4 });
  assert.deepEqual((await decisions.listByStrategy(1, 1)).items.map((d) => d.id), [second.id, first.id]);
  // Con CASCADE: sin él, ya lo impide la clave foránea de live_requests (072) antes del trigger.
  for (const sql of ["UPDATE strategy_decisions SET reason = 'otro'", 'DELETE FROM strategy_decisions', 'TRUNCATE strategy_decisions CASCADE']) {
    await assert.rejects(pool.query(sql), /solo se añaden/);
  }
  await assert.rejects(decide({ decision: 'quizas' }), { code: '23514' });
});

test('no se decide sobre lo ajeno ni con pruebas ajenas o de otra estrategia', { skip }, async (t) => {
  await setup(t);
  const foreign = await create(2);
  const otherStrategy = await create(1, { versionId: 4 });
  await assert.rejects(decide({ versionId: 2 }), { status: 404 });
  await assert.rejects(decide({ versionId: 999 }), { status: 404 });
  for (const id of [foreign.id, otherStrategy.id, 999]) {
    await assert.rejects(decide({ experimentIds: [id] }), { status: 404 });
  }
  await decide();
  assert.deepEqual(await decisions.listByStrategy(2, 1), { items: [], nextCursor: null });
});

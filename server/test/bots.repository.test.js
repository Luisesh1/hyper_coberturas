/**
 * Integración contra Postgres real: solo corre con BOTS_TEST_DATABASE_URL
 * apuntando a una base desechable. Aplica la migración 001 en un esquema
 * temporal y lo borra al terminar.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { createSchema } = require('./helpers/pg-schema');

const DATABASE_URL = process.env.BOTS_TEST_DATABASE_URL;
const skip = !DATABASE_URL && 'BOTS_TEST_DATABASE_URL no definido';

const MARKER = { side: 'long', asset: 'BTC', referencePrice: 100 };

function runtimePayload(overrides = {}) {
  return {
    status: 'paused', lastCandleAt: null, lastSignalHash: null, lastError: null, lastEvaluatedAt: null,
    lastSignalJson: 'null', runtimeState: 'healthy', consecutiveFailures: 0, nextRetryAt: null,
    lastRecoveryAt: null, lastRecoveryAction: null, systemPauseReason: null, runtimeContextJson: '{}',
    updatedAt: 2, onlyIfActive: false, ...overrides,
  };
}

// Un script puede poner en su error medio emoji o un byte nulo: jsonb rechaza los dos.
const DIRTY = 'fallo \ud83d y \0 nulo \u{1F600} C:\\u0000 fin';
const CLEAN = 'fallo \ufffd y  nulo \u{1F600} C:\\u0000 fin';

test('las escrituras de estado limpian los textos que Postgres rechaza', async (t) => {
  const db = require('../src/db');
  const repo = require('../src/repositories/bots.repository');
  const originalQuery = db.query;
  const calls = [];
  db.query = async (_text, params) => { calls.push(params); return { rows: [{}] }; };
  t.after(() => { db.query = originalQuery; });

  const context = { message: DIRTY, degradedStartedAt: 5, runnerOutage: { note: [DIRTY] }, none: null };
  await repo.updateRuntime(1, 2, runtimePayload({
    lastError: DIRTY, systemPauseReason: DIRTY, runtimeContextJson: JSON.stringify(context),
  }));
  await repo.updatePendingProtection(1, 2, { ...MARKER, lastRetryError: DIRTY }, 3);
  await repo.updateLastError(1, 2, DIRTY, 3);
  await repo.updateLastError(1, 2, null, 3);

  const [runtime, marker, lastError, cleared] = calls;
  assert.equal(runtime[5], CLEAN);
  assert.equal(runtime[13], CLEAN);
  assert.deepEqual(JSON.parse(runtime[14]), { message: CLEAN, degradedStartedAt: 5, runnerOutage: { note: [CLEAN] }, none: null });
  assert.deepEqual(JSON.parse(marker[2]), { pendingProtection: { ...MARKER, lastRetryError: CLEAN } });
  assert.equal(lastError[2], CLEAN);
  assert.equal(cleared[2], null);
});

test('marca de proteccion de los bots contra Postgres', { skip }, async (t) => {
  const { Pool } = require('pg');
  const db = require('../src/db');
  const repo = require('../src/repositories/bots.repository');
  const schema = `bots_test_${process.pid}_${Date.now()}`;
  const scoped = new Pool({ connectionString: DATABASE_URL, options: `-c search_path=${schema}` });
  const original = { query: db.query, transaction: db.transaction };
  db.query = (text, params) => scoped.query(text, params);
  db.transaction = (fn) => fn(scoped);
  t.after(async () => {
    Object.assign(db, original);
    await scoped.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await scoped.end();
  });

  await scoped.query(`CREATE SCHEMA ${schema}`);
  await scoped.query(fs.readFileSync(path.join(__dirname, '../src/db/migrations/001_initial_schema.sql'), 'utf8'));
  // Aquí solo importa la fila del bot, no sus usuario, cuenta y estrategia.
  const { rows: keys } = await scoped.query(
    "SELECT conname FROM pg_constraint WHERE conrelid = 'bot_instances'::regclass AND contype = 'f'",
  );
  for (const { conname } of keys) await scoped.query(`ALTER TABLE bot_instances DROP CONSTRAINT "${conname}"`);

  // Crear un bot exige una estrategia sin archivar (la columna llega en la 052).
  await scoped.query(`ALTER TABLE strategies ADD COLUMN archived_at BIGINT;
    INSERT INTO users(id, username, password_hash, name, created_at, updated_at) VALUES (1, 'u', 'x', 'U', 1, 1);
    INSERT INTO strategies(id, user_id, name, script_source, created_at, updated_at) VALUES (1, 1, 'S', 's', 1, 1)`);

  const newBot = async () => (await repo.create(1, {
    strategyId: 1, accountId: 1, asset: 'BTC', timeframe: '15m', paramsJson: '{}', leverage: 1, marginMode: 'cross',
    size: 1, stopLossPct: 1, takeProfitPct: 1, status: 'active', now: 1,
  })).id;
  const context = (row) => JSON.parse(row.runtime_context_json);

  await t.test('una pausa calculada antes de la marca la conserva', async () => {
    const id = await newBot();
    const marked = await repo.updatePendingProtection(1, id, MARKER, 3);
    assert.equal(marked.status, 'active', 'guardar la marca no cambia el estado');
    const paused = await repo.updateRuntime(1, id, runtimePayload({ runtimeContextJson: '{"stage":"x"}' }));
    assert.equal(paused.status, 'paused');
    assert.deepEqual(context(paused), { stage: 'x', pendingProtection: MARKER });
  });

  await t.test('se ignora la marca que venga en el estado', async () => {
    const id = await newBot();
    const payload = runtimePayload({ runtimeContextJson: JSON.stringify({ stage: 'x', pendingProtection: { side: 'short' } }) });
    assert.deepEqual(context(await repo.updateRuntime(1, id, payload)), { stage: 'x' });
    await repo.updatePendingProtection(1, id, MARKER, 3);
    assert.deepEqual(context(await repo.updateRuntime(1, id, payload)), { stage: 'x', pendingProtection: MARKER });
  });

  await t.test('una marca borrada no vuelve con una escritura atrasada', async () => {
    const id = await newBot();
    await repo.updatePendingProtection(1, id, MARKER, 3);
    const cleared = await repo.updatePendingProtection(1, id, null, 4, 70);
    assert.deepEqual(context(cleared), {});
    assert.equal(Number(cleared.last_candle_at), 70);
    const late = await repo.updateRuntime(1, id, runtimePayload({ runtimeContextJson: JSON.stringify({ pendingProtection: MARKER }) }));
    assert.deepEqual(context(late), {});
  });

  await t.test('medio emoji o un byte nulo en un mensaje no impiden guardar', async () => {
    const id = await newBot();
    const marked = await repo.updatePendingProtection(1, id, { ...MARKER, lastRetryError: DIRTY }, 3);
    assert.equal(context(marked).pendingProtection.lastRetryError, CLEAN);
    const row = await repo.updateRuntime(1, id, runtimePayload({
      lastError: DIRTY, systemPauseReason: DIRTY, nextRetryAt: 99, runtimeContextJson: JSON.stringify({ message: DIRTY }),
    }));
    assert.equal(Number(row.next_retry_at), 99, 'el backoff se guarda');
    assert.equal(row.last_error, CLEAN);
    assert.equal(row.system_pause_reason, CLEAN);
    assert.equal(context(row).message, CLEAN);
    assert.equal((await repo.updateLastError(1, id, DIRTY, 5)).last_error, CLEAN);
  });

  await t.test('una fila que ya los tenia, de la version anterior, se puede seguir escribiendo', async () => {
    const id = await newBot();
    const store = (value) => scoped.query('UPDATE bot_instances SET runtime_context_json = $2 WHERE id = $1', [id, JSON.stringify(value)]);
    await store({ message: DIRTY, path: 'a\\\\b "\0"' });
    const marked = await repo.updatePendingProtection(1, id, MARKER, 3);
    assert.deepEqual(context(marked), {
      message: 'fallo  y  nulo \u{1F600} C:\\u0000 fin', path: 'a\\\\b ""', pendingProtection: MARKER,
    });
    await store({ message: DIRTY });
    assert.deepEqual(context(await repo.updateRuntime(1, id, runtimePayload({ runtimeContextJson: '{"stage":"x"}' }))), { stage: 'x' });
  });
});

const BASE_ROWS = `
  INSERT INTO users(id,username,password_hash,name,created_at,updated_at) VALUES (1,'u1','x','U1',1,1);
  INSERT INTO hyperliquid_accounts(id,user_id,alias,address,private_key_encrypted,created_at,updated_at) VALUES (1,1,'A','0x01','-',1,1);
  INSERT INTO strategies(id,user_id,name,script_source,created_at,updated_at) VALUES (1,1,'S','s',1,1);
  INSERT INTO bot_instances(id,user_id,strategy_id,hyperliquid_account_id,asset,status,created_at,updated_at)
    VALUES (1,1,1,1,'BTC','stopped',1,1);`;
const activation = (isCurrent) => runtimePayload({ status: 'active', requireUsableStrategy: true, isCurrent, updatedAt: 9 });

test('activar con la estrategia bloqueada más del límite da 409 y suelta el bot', { skip }, async (t) => {
  const pool = await createSchema(t, DATABASE_URL);
  const repo = require('../src/repositories/bots.repository');
  await pool.query(BASE_ROWS);
  const holder = await pool.connect();
  try {
    await holder.query('BEGIN');
    await holder.query('SELECT 1 FROM strategies WHERE id = 1 FOR UPDATE');
    const startedAt = Date.now();
    await assert.rejects(repo.updateRuntime(1, 1, activation(() => true)), { status: 409, code: 'BOT_BUSY' });
    assert.ok(Date.now() - startedAt < 4_000, `${Date.now() - startedAt} ms`);
    // Con la estrategia aún bloqueada, una pausa no espera.
    assert.equal((await repo.updateRuntime(1, 1, runtimePayload())).status, 'paused');
  } finally {
    await holder.query('ROLLBACK');
    holder.release();
  }
});

test('una pausa pedida antes de confirmar la activación la deshace', { skip }, async (t) => {
  const pool = await createSchema(t, DATABASE_URL);
  const repo = require('../src/repositories/bots.repository');
  await pool.query(BASE_ROWS);
  let asked = 0;
  // La activación ya ha escrito dentro de su transacción cuando se comprueba.
  const superseded = await repo.updateRuntime(1, 1, activation(() => { asked += 1; return false; }));
  assert.equal(asked, 1);
  assert.equal(superseded, null);
  const { rows } = await pool.query('SELECT status, updated_at FROM bot_instances');
  assert.deepEqual(rows, [{ status: 'stopped', updated_at: '1' }]);
  assert.equal((await repo.updateRuntime(1, 1, activation(() => true))).status, 'active');
});

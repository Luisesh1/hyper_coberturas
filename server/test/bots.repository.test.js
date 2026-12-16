/**
 * Integración contra Postgres real: solo corre con BOTS_TEST_DATABASE_URL
 * apuntando a una base desechable. Aplica la migración 001 en un esquema
 * temporal y lo borra al terminar.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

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

test('marca de proteccion de los bots contra Postgres', { skip }, async (t) => {
  const { Pool } = require('pg');
  const db = require('../src/db');
  const repo = require('../src/repositories/bots.repository');
  const schema = `bots_test_${process.pid}_${Date.now()}`;
  const scoped = new Pool({ connectionString: DATABASE_URL, options: `-c search_path=${schema}` });
  const originalQuery = db.query;
  db.query = (text, params) => scoped.query(text, params);
  t.after(async () => {
    db.query = originalQuery;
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
});

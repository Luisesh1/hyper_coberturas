/** Poda del laboratorio contra Postgres real (TEST_DATABASE_URL, desechable). */
const test = require('node:test');
const assert = require('node:assert/strict');

const repository = require('../src/repositories/experiments.repository');
const candleSets = require('../src/repositories/candle-sets.repository');
const decisions = require('../src/repositories/strategy-decisions.repository');
const { createLabRetentionService } = require('../src/services/lab/lab-retention.service');
const { CONFIG, LAB, RESULT, enqueue, setup } = require('./helpers/experiments-lab');

const DATABASE_URL = process.env.TEST_DATABASE_URL;
const skip = !DATABASE_URL && 'TEST_DATABASE_URL no definido';
const DAY = 24 * 3_600_000;
const NOW = 400 * DAY;
const OLD = NOW - (181 * DAY);
const RECENT = NOW - (179 * DAY);

const saveCandles = (asset, now) => candleSets.save({
  fingerprint: `${asset}-${now}`, asset, timeframe: '1h', datasource: 'hyperliquid', from: CONFIG.from, to: CONFIG.to, candles: [{ time: 1 }], now,
});

async function finished(userId, asset, now) {
  const set = await saveCandles(asset, now);
  await enqueue(userId, { config: { ...CONFIG, asset }, now });
  const run = await repository.claimNextRun({ now });
  await repository.finishRun(run.id, run.leaseToken, { ...RESULT, status: 'completed', candleSetId: set.id, now });
  return { runId: run.id, experimentId: run.experimentId, setId: set.id, userId };
}

const retention = (limits) => createLabRetentionService({
  config: LAB, logger: { info() {}, warn() {} }, limits: { batchSize: 2, maxBatches: 50, pauseMs: 0, ...limits },
});
const hasDetail = async ({ userId, runId }) => (await repository.getRun(userId, runId)).operations !== null;
const hasCandles = async ({ setId }) => (await candleSets.getById(setId)).candles !== null;

test('quita operaciones, curva y velas antiguas; métricas, filas y decisiones se quedan', { skip }, async (t) => {
  await setup(t, DATABASE_URL);
  const old = [];
  for (const asset of ['A', 'B', 'C', 'D', 'E']) old.push(await finished(1, asset, OLD));
  const recent = await finished(1, 'F', RECENT);
  await decisions.create({ userId: 1, versionId: 1001, decision: 'continuar', reason: 'bien', experimentIds: [old[0].experimentId], now: OLD });

  assert.deepEqual(await retention().runOnce({ now: NOW }), { runs: 5, candleSets: 5 });
  for (const item of old) {
    assert.deepEqual([await hasDetail(item), await hasCandles(item)], [false, false]);
    const run = await repository.getRun(1, item.runId);
    assert.deepEqual([run.metrics, run.equitySeries, run.status, run.fingerprint !== null], [RESULT.metrics, null, 'completed', true]);
  }
  assert.deepEqual([await hasDetail(recent), await hasCandles(recent)], [true, true]);
  assert.equal((await decisions.listByStrategy(1, 1)).items.length, 1);
  assert.deepEqual(await retention().runOnce({ now: NOW }), { runs: 0, candleSets: 0 });
});

test('no toca las velas que necesita una prueba sin terminar', { skip }, async (t) => {
  await setup(t, DATABASE_URL);
  const needed = await saveCandles('ETH', OLD);
  const other = await saveCandles('SOL', OLD);
  const used = await finished(1, 'BTC', OLD);
  const pending = await enqueue(2, { config: { ...CONFIG, asset: 'ETH' } });
  await retention().runOnce({ now: NOW });
  assert.deepEqual([await hasCandles({ setId: needed.id }), await hasCandles({ setId: other.id }), await hasCandles(used)], [true, false, false]);
  await repository.cancelExperiment(2, pending.id);
  await retention().runOnce({ now: NOW });
  assert.equal(await hasCandles({ setId: needed.id }), false);
});

test('conserva la evidencia de un bot hasta que se archiva', { skip }, async (t) => {
  const pool = await setup(t, DATABASE_URL);
  await pool.query(`INSERT INTO strategy_versions(id,strategy_id,number,script_source,content_hash,created_by_user_id,created_at) VALUES (1003,1,2,'s','h2',1,1)`);
  const byVersion = await finished(1, 'A', OLD);
  const foreign = await finished(2, 'B', OLD);
  await enqueue(1, { versionId: 1003, config: { ...CONFIG, asset: 'C' }, now: OLD });
  const run = await repository.claimNextRun({ now: OLD });
  const set = await saveCandles('C', OLD);
  const extra = await saveCandles('EXTRA', OLD);
  await repository.finishRun(run.id, run.leaseToken, {
    ...RESULT,
    metrics: { ...RESULT.metrics, inputs: { extra: [{ candleSetId: extra.id }] } },
    status: 'completed',
    candleSetId: set.id,
    now: OLD,
  });
  const cited = { userId: 1, runId: run.id, setId: set.id };
  const citedExtra = { setId: extra.id };
  await decisions.create({ userId: 1, versionId: 1001, decision: 'real', reason: 'evidencia', experimentIds: [run.experimentId] });
  await pool.query(`INSERT INTO hyperliquid_accounts(id,user_id,alias,address,private_key_encrypted,created_at,updated_at) VALUES (1,1,'A','0x1','x',1,1)`);
  await pool.query(`INSERT INTO bot_instances(user_id,strategy_id,strategy_version_id,hyperliquid_account_id,asset,timeframe,status,created_at,updated_at)
    VALUES (1,1,1001,1,'BTC','1h','paused',1,1)`);

  await retention().runOnce({ now: NOW });
  for (const item of [byVersion, cited]) assert.deepEqual([await hasDetail(item), await hasCandles(item)], [true, true]);
  assert.equal(await hasCandles(citedExtra), true, 'las velas de otra temporalidad también son evidencia');
  assert.deepEqual([await hasDetail(foreign), await hasCandles(foreign)], [false, false]);
  await pool.query('UPDATE bot_instances SET archived_at = 1');
  await retention().runOnce({ now: NOW });
  for (const item of [byVersion, cited]) assert.deepEqual([await hasDetail(item), await hasCandles(item)], [false, false]);
  assert.equal(await hasCandles(citedExtra), false);
});

test('trabaja en lotes acotados y un fallo no sale de aquí', async () => {
  const calls = [];
  const full = { pruneRunDetails: async ({ limit }) => { calls.push(limit); return limit; } };
  const service = (experiments) => createLabRetentionService({
    experiments, candleSets: { pruneCandles: async () => 0 }, config: LAB, logger: { info() {}, warn() {} }, limits: { batchSize: 2, maxBatches: 3, pauseMs: 0 },
  });
  assert.deepEqual(await service(full).runOnce(), { runs: 6, candleSets: 0 });
  assert.deepEqual(calls, [2, 2, 2]);
  assert.equal(await service({ pruneRunDetails: async () => { throw new Error('sin base'); } }).runOnce(), null);
});

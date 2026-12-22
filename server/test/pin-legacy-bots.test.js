/** Bots anteriores a las versiones. Solo corre con BOTS_TEST_DATABASE_URL, contra un Postgres desechable. */
const test = require('node:test');
const assert = require('node:assert/strict');

const db = require('../src/db');
const logger = require('../src/services/logger.service');
const botsService = require('../src/services/bots.service');
const { pinLegacyBots, pinLegacyBotsAtStartup } = require('../src/services/lab/pin-legacy-bots');
const { BotRuntime } = require('../src/services/bot.service');
const botsRepository = require('../src/repositories/bots.repository');
const { position, setupLab } = require('./helpers/bot-lab');

const DATABASE_URL = process.env.BOTS_TEST_DATABASE_URL;
const skip = !DATABASE_URL && 'BOTS_TEST_DATABASE_URL no definido';
const MARKER = { asset: 'BTC', accountId: 1, side: 'long', referencePrice: 100, confirmed: true, missing: ['sl'] };
const OWN = { side: 'long', size: 1, openedAt: 5, entryPrice: 100 };

const insert = (pool, { id, status = 'active', context = '{}', managed = null, archived = null }) => pool.query(
  `INSERT INTO bot_instances(id,user_id,strategy_id,hyperliquid_account_id,asset,size,status,runtime_context_json,managed_position_json,archived_at,next_retry_at,created_at,updated_at)
   VALUES ($1,1,1,1,$6,100,$2,$3,$4,$5,7,1,1)`, [id, status, context, managed && JSON.stringify(managed), archived, id === 101 ? 'BTC' : `A${id}`]);
const rows = async (pool, table = 'bot_instances') => (await pool.query(`SELECT * FROM ${table} ORDER BY id`)).rows;

test('un bot sin versión queda pausado con el motivo, sin perder su protección; repetirlo no cambia nada', { skip }, async (t) => {
  const { pool, ex } = await setupLab(t, DATABASE_URL);
  const pinned = await botsService.createBot(1, { strategyId: 1, accountId: 1, asset: 'ETH', sizeUsd: 10, leverage: 1 });
  await pool.query("UPDATE bot_instances SET status = 'active'");
  await insert(pool, { id: 101, context: JSON.stringify({ stage: 'protection', pendingProtection: MARKER }), managed: OWN });
  await insert(pool, { id: 102, status: 'stopped' });
  await insert(pool, { id: 103, context: 'no es json' });
  await insert(pool, { id: 104, status: 'stopped', archived: 5 });

  assert.equal(await db.transaction(pinLegacyBots), 3);
  const after = await rows(pool);
  const byId = new Map(after.map((row) => [row.id, row]));
  for (const id of [101, 102, 103]) {
    const row = byId.get(id);
    assert.deepEqual([row.status, row.runtime_state, row.next_retry_at, row.strategy_version_id], ['paused', 'paused_by_system', null, null]);
    assert.match(row.system_pause_reason, /no tiene una versión.*Actualizar/);
    assert.ok(row.last_error.startsWith(row.system_pause_reason));
  }
  assert.match(byId.get(101).last_error, /LONG de BTC.*sin SL\/TP/);
  assert.deepEqual(JSON.parse(byId.get(101).runtime_context_json).pendingProtection, MARKER);
  assert.deepEqual(byId.get(101).managed_position_json, OWN);
  assert.equal(byId.get(pinned.id).status, 'active');
  assert.equal(byId.get(104).status, 'stopped');
  assert.deepEqual((await rows(pool, 'strategy_versions')).map((version) => version.id), [pinned.version.id], 'no inventa versiones');
  const runs = await rows(pool, 'bot_runs');
  assert.deepEqual(runs.map((run) => [run.bot_instance_id, run.action]), [[101, 'system_paused'], [102, 'system_paused'], [103, 'system_paused']]);

  assert.equal(await db.transaction(pinLegacyBots), 0);
  assert.deepEqual(await rows(pool), after);
  assert.deepEqual(await rows(pool, 'bot_runs'), runs);

  // No se puede activar; al guardarlo se le asigna versión y el motivo desaparece.
  const runtime = new BotRuntime(1, await botsRepository.getById(1, 102), { tg: null });
  t.after(() => runtime.destroy());
  await assert.rejects(runtime.activate(), { status: 400 });
  const fixed = await botsService.updateBotVersion(1, 102);
  assert.deepEqual([fixed.version.number, fixed.lastError, fixed.runtime.systemPauseReason, fixed.runtime.state], [1, null, null, 'healthy']);
  await runtime.activate();
  ex.positions = [position('long', 1)];
  await assert.rejects(botsService.updateBotVersion(1, 101), { status: 400 });
});

test('el motivo dice cuándo conserva la excepción; uno ya pausado con el texto de antes no se vuelve a tocar', { skip }, async (t) => {
  const { pool } = await setupLab(t, DATABASE_URL);
  const { NO_VERSION_REASON } = require('../src/services/lab/pin-legacy-bots');
  assert.match(NO_VERSION_REASON, /no cambias su activo ni su temporalidad.*otra versión/);
  const previous = 'Este bot no tiene una versión de estrategia asignada y no puede operar. Pulsa «Actualizar bot» para guardar la versión actual y asignársela, y después actívalo. Si tiene una posición abierta, antes tienes que cerrarla: el bot no la gestiona.';
  await insert(pool, { id: 105, status: 'paused' });
  await pool.query('UPDATE bot_instances SET system_pause_reason = $1, last_error = $1 WHERE id = 105', [previous]);
  const before = await rows(pool);
  assert.equal(await db.transaction(pinLegacyBots), 0);
  assert.deepEqual(await rows(pool), before);
  assert.deepEqual(await rows(pool, 'bot_runs'), []);
});

test('dos arranques a la vez pausan una sola vez; una fila mala no impide las demás ni arrancar', { skip }, async (t) => {
  const { pool } = await setupLab(t, DATABASE_URL);
  for (const id of [1, 2, 3]) await insert(pool, { id });
  await pool.query(`CREATE FUNCTION boom() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'fila mala'; END $$ LANGUAGE plpgsql;
    CREATE TRIGGER boom BEFORE UPDATE ON bot_instances FOR EACH ROW WHEN (OLD.id = 2) EXECUTE FUNCTION boom();`);
  const counts = await Promise.all([db.transaction(pinLegacyBots), db.transaction(pinLegacyBots)]);
  assert.deepEqual(counts.sort(), [0, 2]);
  assert.deepEqual((await rows(pool)).map((row) => row.status), ['paused', 'active', 'paused']);
  assert.equal((await rows(pool, 'bot_runs')).length, 2);
  await pool.query('DROP TRIGGER boom ON bot_instances');
  assert.equal(await db.transaction(pinLegacyBots), 1);
});

test('si no se puede ni consultar, el arranque sigue y queda registrado', async (t) => {
  const errors = [];
  const original = logger.error;
  logger.error = (...args) => errors.push(args);
  t.after(() => { logger.error = original; });
  await pinLegacyBotsAtStartup(async () => { throw new Error('DB down'); });
  assert.equal(errors.length, 1);
});

/**
 * Migración 053 contra Postgres real: solo corre con BOTS_TEST_DATABASE_URL
 * apuntando a una base desechable. Telegram está simulado.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { runMigrations } = require('../src/db/migrator');
const { up } = require('../src/db/migrations/053_wallet_purposes');
const { sendPendingNotices } = require('../src/services/wallet-purpose/notices');
const telegramRegistry = require('../src/services/telegram.registry');
const { pinLegacyBotsAtStartup } = require('../src/services/lab/pin-legacy-bots');
const db = require('../src/db');
const { correctBotWalletsAtStartup } = require('../src/services/wallet-purpose/assign');
const { createSchema } = require('./helpers/pg-schema');

const DATABASE_URL = process.env.BOTS_TEST_DATABASE_URL;
const skip = !DATABASE_URL && 'BOTS_TEST_DATABASE_URL no definido';
const MIGRATIONS = path.join(__dirname, '../src/db/migrations');

const W = (digit) => `0x${String(digit).repeat(40)}`;
const MIXED = '0xAbCdEf0000000000000000000000000000001111';

/** Base con el esquema 052 y `rows`; `migrate()` aplica lo que falta. */
async function setup(t, rows) {
  const pool = await createSchema(t, DATABASE_URL, { migrate: false });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hasta-052-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const file of fs.readdirSync(MIGRATIONS).filter((name) => Number.parseInt(name, 10) <= 52)) {
    fs.symlinkSync(path.join(MIGRATIONS, file), path.join(dir, file));
  }
  await runMigrations(pool, { dir });
  await pool.query(rows);
  // `migrate()` aplica hasta la 053, la que se prueba: migraciones posteriores
  // pueden anadir columnas a estas tablas sin que eso sea un cambio de la 053.
  const through053 = fs.mkdtempSync(path.join(os.tmpdir(), 'hasta-053-'));
  t.after(() => fs.rmSync(through053, { recursive: true, force: true }));
  for (const file of fs.readdirSync(MIGRATIONS).filter((name) => Number.parseInt(name, 10) <= 53)) {
    fs.symlinkSync(path.join(MIGRATIONS, file), path.join(through053, file));
  }
  return { pool, migrate: () => runMigrations(pool, { dir: through053 }) };
}

const USERS = `INSERT INTO users(id,username,password_hash,name,created_at,updated_at) VALUES (1,'u1','x','U1',1,1),(2,'u2','x','U2',1,1);
  INSERT INTO strategies(id,user_id,name,script_source,created_at,updated_at) VALUES (1,1,'RSI <b>','s',1,1),(2,2,'MACD','s',1,1);`;
const orchestrator = (id, userId, config) => `INSERT INTO lp_orchestrators(id,user_id,name,network,version,wallet_address,token0_address,token1_address,token0_symbol,token1_symbol,status,initial_total_usd,strategy_config_json,protection_config_json,accounting_json,created_at,updated_at)
  VALUES (${id},${userId},'o','n','v3','0x','0x','0x','A','B','active',1,'{}','${config}','{}',1,1);`;
const bot = (id, userId, accountId, asset, status, extra = '{}') => `INSERT INTO bot_instances(id,user_id,strategy_id,hyperliquid_account_id,asset,status,runtime_context_json,managed_position_json,created_at,updated_at)
  VALUES (${id},${userId},${userId},${accountId},'${asset}','${status}','${extra}','{"side":"long"}',1,1);`;

// La cuenta 1 (usuario 1, cobertura) y la 2 (usuario 2, bots) son la misma wallet.
const TYPICAL = `${USERS}
  INSERT INTO hyperliquid_accounts(id,user_id,alias,address,created_at,updated_at) VALUES
    (1,1,'mixta','${MIXED}',1,1),(2,2,'la misma','${MIXED.toLowerCase()}',1,1),(3,1,'bots','${W(3)}',1,1),(4,1,'libre','${W(4)}',1,1),(5,1,'lp','${W(5)}',1,1);
  INSERT INTO hedges(id,user_id,hyperliquid_account_id,asset,entry_price,exit_price,size,status,created_at) VALUES (1,1,1,'ETH',1,1,1,'open_protected',1),(2,1,3,'ETH',1,1,1,'closed',1);
  INSERT INTO protected_uniswap_pools(id,user_id,hyperliquid_account_id,network,version,wallet_address,pool_address,position_identifier,token0_symbol,token1_symbol,token0_address,token1_address,range_lower_price,range_upper_price,price_current,inferred_asset,hedge_size,hedge_notional_usd,configured_hedge_notional_usd,leverage,margin_mode,status,pool_snapshot_json,created_at,updated_at)
    VALUES (1,1,1,'n','v3','0x','0x','9','A','B','0x','0x',1,2,1.5,'ETH',1,1,1,1,'isolated','active','{}',1,1);
  ${orchestrator(1, 1, '{"accountId":5}')}
  ${bot(11, 2, 2, 'ETH', 'active')}${bot(12, 2, 2, 'BTC', 'paused')}${bot(13, 1, 3, 'ETH', 'active')}`;

const UNTOUCHED = ['hedges', 'protected_uniswap_pools', 'lp_orchestrators', 'hyperliquid_accounts', 'cycles'];
const snapshot = async (pool, tables = UNTOUCHED) => Object.fromEntries(await Promise.all(tables.map(async (table) => (
  [table, (await pool.query(`SELECT * FROM ${table} ORDER BY id`)).rows]
))));
const purposes = async (pool) => Object.fromEntries((await pool.query('SELECT address, purpose FROM wallet_purposes')).rows.map((r) => [r.address, r.purpose]));
const bots = async (pool) => Object.fromEntries((await pool.query('SELECT * FROM bot_instances ORDER BY id')).rows.map((r) => [r.id, r]));
const notices = async (pool) => (await pool.query('SELECT user_id, message, sent_at FROM wallet_purpose_notices ORDER BY user_id')).rows;

test('la mixta queda para coberturas con sus bots activos en pausa; nada más cambia', { skip }, async (t) => {
  const { pool, migrate } = await setup(t, TYPICAL);
  const before = await snapshot(pool);
  const botsBefore = await bots(pool);
  await migrate();

  assert.deepEqual(await snapshot(pool), before, 'coberturas, protecciones, orquestadores y cuentas, idénticos');
  assert.deepEqual(await purposes(pool), { [MIXED.toLowerCase()]: 'hedge', [W(3)]: 'bots', [W(5)]: 'hedge' });
  const after = await bots(pool);
  // Las migraciones posteriores añaden columnas: se comparan las que ya había.
  const asBefore = (row, before) => Object.fromEntries(Object.keys(before).map((key) => [key, row[key]]));
  assert.deepEqual([asBefore(after[12], botsBefore[12]), asBefore(after[13], botsBefore[13])], [botsBefore[12], botsBefore[13]], 'ni el que ya estaba en pausa ni el de una wallet solo de bots');
  assert.deepEqual([after[11].status, after[11].runtime_state, after[11].system_pause_reason], ['paused', 'paused_by_system', 'mixed_account']);
  assert.match(after[11].last_error, /^Cuenta compartida con coberturas/);
  assert.deepEqual(after[11].managed_position_json, botsBefore[11].managed_position_json, 'lo que sabía de su posición se conserva');
  const { rows: runs } = await pool.query('SELECT bot_instance_id, action FROM bot_runs');
  assert.deepEqual(runs, [{ bot_instance_id: 11, action: 'system_paused' }]);

  const [notice, ...more] = await notices(pool);
  assert.deepEqual([notice.user_id, more], [2, []]);
  assert.match(notice.message, /Bot #11 MACD \(ETH\)/);
  await migrate(); // otro arranque
  await pinLegacyBotsAtStartup(db.transaction); // el arranque también pausa los que no tienen versión: no tapa el motivo
  assert.equal((await bots(pool))[11].system_pause_reason, 'mixed_account');
  assert.equal((await notices(pool)).length, 1);
});

test('coberturas sin cuenta reconocible: sus posibles wallets quedan sin asignar y los bots, en pausa', { skip }, async (t) => {
  const { pool, migrate } = await setup(t, `${USERS}
    INSERT INTO hyperliquid_accounts(id,user_id,alias,address,created_at,updated_at) VALUES
      (1,1,'bots','${W(1)}',1,1),(2,2,'de otro','${W(2)}',1,1),(3,1,'cobertura','${W(3)}',1,1),(4,1,'rota','0x12',1,1);
    INSERT INTO hedges(id,user_id,hyperliquid_account_id,asset,entry_price,exit_price,size,status,created_at) VALUES
      (1,1,NULL,'SOL',1,1,1,'open',1),(2,1,3,'ETH',1,1,1,'open',1),(3,1,4,'ETH',1,1,1,'open',1),(4,NULL,NULL,'ETH',1,1,1,'open',1);
    ${orchestrator(1, 1, 'esto no es json')}
    ${bot(11, 1, 1, 'ETH', 'active', '{"pendingProtection":{"side":"long"}}')}${bot(12, 2, 2, 'ETH', 'active')}`);
  const before = await snapshot(pool);
  await migrate();
  assert.deepEqual(await snapshot(pool), before);
  assert.deepEqual(await purposes(pool), { [W(2)]: 'bots', [W(3)]: 'hedge' });
  const after = await bots(pool);
  assert.deepEqual([after[11].status, after[11].runtime_state, after[12].status], ['paused', 'paused_by_system', 'active']);
  assert.match(after[11].system_pause_reason, /coberturas sin cuenta reconocible/);
  const [notice, ...more] = await notices(pool);
  assert.deepEqual([notice.user_id, more], [1, []]);
  assert.match(notice.message, /Hay 3 coberturas sin cuenta reconocible/);
  assert.match(notice.message, /Bot #11 RSI &lt;b&gt; \(ETH\)/);
});

const trigger = (table, when, event = 'UPDATE') => `
  CREATE FUNCTION boom_${table}() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'dato raro'; END $$ LANGUAGE plpgsql;
  CREATE TRIGGER boom BEFORE ${event} ON ${table} FOR EACH ROW ${when} EXECUTE FUNCTION boom_${table}();`;
const isApplied = async (pool) => (await pool.query('SELECT 1 FROM schema_migrations WHERE version = 53')).rows.length === 1;

test('si la pausa completa falla, se pausa con lo mínimo, se asigna y se avisa', { skip }, async (t) => {
  const { pool, migrate } = await setup(t, `${TYPICAL} ${trigger('bot_runs', '', 'INSERT')}`);
  await migrate();
  assert.deepEqual(await purposes(pool), { [MIXED.toLowerCase()]: 'hedge', [W(3)]: 'bots', [W(5)]: 'hedge' });
  assert.equal((await bots(pool))[11].status, 'paused');
  assert.match((await notices(pool))[0].message, /Bots pausados[^]*Bot #11/);
  assert.ok(await isApplied(pool));
});

test('un bot que no se puede pausar, o una wallet que no se puede asignar, se avisa a su dueño y no impide arrancar', { skip }, async (t) => {
  const { pool, migrate } = await setup(t, `${TYPICAL} ${trigger('bot_instances', '')}`);
  await migrate();
  assert.deepEqual(await purposes(pool), { [MIXED.toLowerCase()]: 'hedge', [W(3)]: 'bots', [W(5)]: 'hedge' });
  assert.equal((await bots(pool))[11].status, 'active');
  const [notice, ...more] = await notices(pool);
  assert.deepEqual([notice.user_id, more], [2, []]);
  assert.match(notice.message, /No se pudieron pausar estos bots[^]*Bot #11/);
  assert.ok(await isApplied(pool));

  // Al asignar: mismo `up`, con la inserción de una wallet fallando.
  await pool.query('DELETE FROM wallet_purposes; DELETE FROM wallet_purpose_notices');
  await pool.query(trigger('wallet_purposes', `WHEN (NEW.address = '${W(3)}')`, 'INSERT'));
  await db.transaction(up);
  assert.deepEqual(await purposes(pool), { [MIXED.toLowerCase()]: 'hedge', [W(5)]: 'hedge' });
  const owner = (await notices(pool)).find(({ user_id: userId }) => userId === 1);
  assert.match(owner.message, /No se pudo asignar el uso de estas cuentas[^]*0x3333\.\.\.3333/);
});

test('si falla toda la asignación, arranca igual y avisa a cada usuario con cuentas', { skip }, async (t) => {
  const { pool, migrate } = await setup(t, TYPICAL);
  await pool.query('ALTER TABLE lp_orchestrators RENAME COLUMN inferred_asset TO otro');
  await migrate();
  assert.deepEqual(await purposes(pool), {});
  const all = await notices(pool);
  assert.deepEqual(all.map(({ user_id: userId }) => userId), [1, 2]);
  assert.match(all[0].message, /No se pudo asignar el uso de tus cuentas/);
  assert.ok(await isApplied(pool));
});

test('al arrancar, una wallet de bots con coberturas vivas pasa a coberturas; sus bots, a pausa; un aviso', { skip }, async (t) => {
  const { pool, migrate } = await setup(t, TYPICAL);
  await migrate();
  await pool.query(`DELETE FROM wallet_purpose_notices; UPDATE wallet_purposes SET purpose = 'bots'; UPDATE bot_instances SET status = 'active' WHERE id = 11`);
  const before = await snapshot(pool);
  await correctBotWalletsAtStartup(db.transaction);
  await correctBotWalletsAtStartup(db.transaction);
  assert.deepEqual(await purposes(pool), { [MIXED.toLowerCase()]: 'hedge', [W(3)]: 'bots', [W(5)]: 'hedge' });
  assert.deepEqual(await snapshot(pool), before);
  const after = await bots(pool);
  assert.deepEqual([after[11].status, after[11].system_pause_reason, after[13].status], ['paused', 'mixed_account', 'active']);
  const all = await notices(pool);
  assert.deepEqual(all.map(({ user_id: userId }) => userId), [1, 1, 2], 'el usuario 1 tiene dos wallets corregidas');
  assert.ok(all.filter(({ user_id: userId }) => userId === 1).every(({ message }) => !/Bot #/.test(message)), 'los bots de otro no se nombran');
  assert.match(all[2].message, /Bot #11/);
});

test('la revisión al arrancar no espera a un candado ajeno ni impide arrancar', { skip }, async (t) => {
  const { pool, migrate } = await setup(t, TYPICAL);
  await migrate();
  await pool.query("UPDATE wallet_purposes SET purpose = 'bots'");
  const client = await pool.connect();
  await client.query('BEGIN; SELECT 1 FROM wallet_purposes FOR UPDATE');
  const started = Date.now();
  await correctBotWalletsAtStartup(db.transaction);
  const elapsed = Date.now() - started;
  await client.query('ROLLBACK');
  client.release(); // antes de los assert: cerrar el pool espera a que se devuelva
  assert.ok(elapsed < 4_500, `${elapsed} ms`);
  await correctBotWalletsAtStartup(async () => { throw new Error('base caída'); });
  await correctBotWalletsAtStartup(db.transaction);
  assert.equal((await purposes(pool))[W(5)], 'hedge');
});

test('con un candado ocupado la migración falla, para repetirse en el siguiente arranque', async () => {
  const busy = Object.assign(new Error('lock timeout'), { code: '55P03' });
  await assert.rejects(up({ query: async (sql) => { if (/WITH refs/.test(sql)) throw busy; return { rows: [] }; } }), busy);
  const strange = { query: async (sql) => { if (/WITH refs/.test(sql)) throw new Error('dato raro'); return { rows: [] }; } };
  await up(strange);
});

test('el aviso se envía una vez por Telegram, también tras reiniciar; si falla, se repite al arrancar', { skip }, async (t) => {
  const { migrate, pool } = await setup(t, TYPICAL);
  await migrate();
  const original = telegramRegistry.getOrCreate;
  t.after(() => { telegramRegistry.getOrCreate = original; });
  const sent = [];
  const telegram = { enabled: false, reply: { message_id: 1 }, send: async (message) => { sent.push(message); return telegram.reply; } };
  telegramRegistry.getOrCreate = async (userId) => { assert.equal(userId, 2); return telegram; };

  await sendPendingNotices();
  assert.equal(sent.length, 0, 'sin Telegram configurado queda pendiente');
  Object.assign(telegram, { enabled: true, reply: null });
  await sendPendingNotices();
  assert.equal((await notices(pool))[0].sent_at, null, 'no llegó: sigue pendiente');
  telegram.reply = { message_id: 1 };
  await Promise.all([sendPendingNotices(), sendPendingNotices()]);
  await sendPendingNotices();
  assert.equal(sent.length, 2);
});

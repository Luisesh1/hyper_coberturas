/**
 * Versiones inmutables y archivado contra Postgres real. Solo corre con
 * TEST_DATABASE_URL apuntando a una base desechable (CI la define). Cada caso
 * crea su propio esquema temporal, aplica las migraciones en él y lo borra al
 * terminar, así que no toca la base migrada ni a los otros tests con Postgres.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const DATABASE_URL = process.env.TEST_DATABASE_URL;
const skip = !DATABASE_URL && 'TEST_DATABASE_URL no definido';
const MIGRATIONS_DIR = path.join(__dirname, '../src/db/migrations');
const NEW_COLUMNS = ['archived_at', 'strategy_version_id', 'managed_position_json', 'execution_profile'];

function migrationFiles() {
  return fs.readdirSync(MIGRATIONS_DIR).filter((f) => /^\d+_.*\.sql$/.test(f)).sort();
}
const readMigration = (file) => fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
const M052 = '052_strategy_versions.sql';

async function withSchema(t, { upTo = Infinity } = {}) {
  const { Pool } = require('pg');
  const schema = `sv_test_${process.pid}_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  const admin = new Pool({ connectionString: DATABASE_URL, max: 1 });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({ connectionString: DATABASE_URL, options: `-c search_path=${schema}`, max: 4 });
  t.after(async () => {
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  for (const file of migrationFiles()) {
    if (parseInt(file, 10) > upTo) break;
    await pool.query(readMigration(file));
  }
  return pool;
}

const FIXTURES = `
INSERT INTO users(id,username,password_hash,name,created_at,updated_at)
  VALUES (1,'u1','x','U1',1,1),(2,'u2','x','U2',1,1);
INSERT INTO strategies(id,user_id,name,script_source,created_at,updated_at)
  VALUES (1,1,'RSI','s',1,1),(2,1,'sin-bots','s',1,1),(3,2,'ajena','s',1,1);
INSERT INTO hyperliquid_accounts(id,user_id,alias,address,private_key_encrypted,created_at,updated_at) VALUES
  (1,1,'con-bot','0x01','K1',1,1),(2,1,'con-proteccion','0x02','K2',1,1),(3,1,'libre','0x03','K3',1,1);
INSERT INTO bot_instances(id,user_id,strategy_id,hyperliquid_account_id,asset,status,created_at,updated_at) VALUES
  (1,1,1,1,'BTC','active',1,1),(2,1,1,1,'ETH','stopped',1,1);
INSERT INTO bot_runs(id,bot_instance_id,user_id,status,action,created_at) VALUES
  (1,1,1,'ok','open',1),(2,1,1,'ok','close',1),(3,2,1,'ok','none',1);
INSERT INTO protected_uniswap_pools(id,user_id,hyperliquid_account_id,network,version,wallet_address,position_identifier,
  token0_symbol,token1_symbol,range_lower_price,range_upper_price,inferred_asset,hedge_size,hedge_notional_usd,
  configured_hedge_notional_usd,leverage,status,pool_snapshot_json,created_at,updated_at) VALUES
  (1,1,2,'eth','v3','0xw','p1','ETH','USDC',1,2,'ETH',1,1,1,3,'active','{}',1,1),
  (2,1,2,'eth','v3','0xw','p2','ETH','USDC',1,2,'ETH',1,1,1,3,'inactive','{}',1,1),
  (3,1,2,'eth','v3','0xw','p3','ETH','USDC',1,2,'ETH',1,1,1,3,'inactive','{}',1,1);
INSERT INTO lp_orchestrators(id,user_id,hyperliquid_account_id,name,network,version,wallet_address,token0_address,
  token1_address,token0_symbol,token1_symbol,inferred_asset,status,initial_total_usd,strategy_config_json,
  accounting_json,active_protected_pool_id,created_at,updated_at) VALUES
  (1,1,2,'orq-activo','eth','v3','0xw','0x','0x','ETH','USDC','ETH','active',1,'{}','{}',1,1,1),
  (2,1,NULL,'orq-archivado','eth','v3','0xw','0x','0x','ETH','USDC','ETH','stopped',1,'{}','{}',NULL,1,1);
`;

const TABLES = ['users', 'strategies', 'hyperliquid_accounts', 'bot_instances', 'bot_runs',
  'protected_uniswap_pools', 'lp_orchestrators', 'strategy_backtests'];

/** Filas y huella de contenido por tabla, ignorando las columnas que añade 052. */
async function snapshot(pool) {
  const out = {};
  for (const table of TABLES) {
    const { rows } = await pool.query(
      `SELECT count(*)::int AS n,
              md5(coalesce(string_agg((to_jsonb(t) - $1::text[])::text, '|' ORDER BY t.id), '')) AS h
         FROM ${table} t`, [NEW_COLUMNS]);
    out[table] = rows[0];
  }
  return out;
}

/** Forma del esquema: restricciones, columnas, índices y disparadores. */
async function shape(pool) {
  const q = async (sql) => (await pool.query(sql)).rows.map((r) => JSON.stringify(r));
  return {
    constraints: await q(`SELECT conrelid::regclass::text t, conname, contype, convalidated,
        pg_get_constraintdef(oid) def FROM pg_constraint
        WHERE connamespace = current_schema()::regnamespace ORDER BY 1,2`),
    columns: await q(`SELECT table_name, column_name, data_type, is_nullable, column_default
        FROM information_schema.columns WHERE table_schema = current_schema() ORDER BY 1,2`),
    indexes: await q(`SELECT tablename, indexname, indexdef FROM pg_indexes
        WHERE schemaname = current_schema() ORDER BY 1,2`),
    triggers: await q(`SELECT tgrelid::regclass::text t, tgname, pg_get_triggerdef(oid) def FROM pg_trigger
        WHERE NOT tgisinternal AND tgrelid = 'strategy_versions'::regclass ORDER BY 1,2`),
  };
}

function versionRow(overrides = {}) {
  return {
    strategyId: 1, number: 1, parentVersionId: null, scriptSource: 'return null;',
    params: { period: 14 }, indicators: [{ slug: 'rsi', scriptSource: 'x' }], contract: 'legacy',
    contentHash: 'h1', changeNote: 'primera', createdByUserId: 1, now: 100, ...overrides,
  };
}

test('052 conserva las filas de una base en la migración 051 y se puede repetir', { skip }, async (t) => {
  const pool = await withSchema(t, { upTo: 51 });
  await pool.query(FIXTURES);
  const before = await snapshot(pool);
  assert.deepEqual(Object.values(before).map((s) => s.n), [2, 3, 3, 2, 3, 3, 2, 0]);

  await pool.query(readMigration(M052));
  assert.deepEqual(await snapshot(pool), before, 'la primera vez no cambia ninguna fila');
  const first = await shape(pool);

  await pool.query(readMigration(M052));
  assert.deepEqual(await snapshot(pool), before, 'la segunda vez tampoco');
  assert.deepEqual(await shape(pool), first, 'ni el esquema');

  const { rows } = await pool.query(
    'SELECT id, execution_profile, archived_at, strategy_version_id, managed_position_json FROM bot_instances ORDER BY id');
  assert.deepEqual(rows, [1, 2].map((id) => ({
    id, execution_profile: 'legacy', archived_at: null, strategy_version_id: null, managed_position_json: null,
  })));
  const { rows: strat } = await pool.query('SELECT archived_at FROM strategies');
  assert.ok(strat.every((r) => r.archived_at === null));
});

test('las claves foráneas pasan a RESTRICT y ninguna tabla nueva usa CASCADE', { skip }, async (t) => {
  const pool = await withSchema(t);
  const { rows } = await pool.query(
    `SELECT conrelid::regclass::text t, a.attname col, c.confdeltype d, c.convalidated ok
       FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
      WHERE c.contype = 'f' AND c.connamespace = current_schema()::regnamespace AND array_length(c.conkey, 1) = 1
        AND (c.conrelid::regclass::text, a.attname) IN
          (('bot_instances','strategy_id'),('bot_instances','hyperliquid_account_id'),
           ('protected_uniswap_pools','hyperliquid_account_id'),('bot_runs','bot_instance_id'))`);
  assert.equal(rows.length, 4);
  for (const r of rows) {
    assert.equal(r.d, 'r', `${r.t}.${r.col} debe ser RESTRICT`);
    assert.equal(r.ok, true, `${r.t}.${r.col} validada`);
  }
  const { rows: pinned } = await pool.query(
    `SELECT confdeltype d, convalidated ok FROM pg_constraint WHERE conrelid = 'bot_instances'::regclass
        AND conname = 'bot_instances_version_same_strategy_fkey'`);
  assert.deepEqual(pinned, [{ d: 'r', ok: true }]);
  const { rows: cascades } = await pool.query(
    `SELECT conname FROM pg_constraint WHERE contype = 'f' AND confdeltype = 'c'
        AND conrelid::regclass::text = 'strategy_versions'`);
  assert.deepEqual(cascades, []);
  const { rows: setNull } = await pool.query(
    `SELECT conname FROM pg_constraint WHERE contype = 'f' AND confdeltype IN ('n','d')
        AND conrelid::regclass::text = 'strategy_versions'`);
  assert.deepEqual(setNull, []);
});

test('una versión no admite UPDATE, DELETE ni TRUNCATE', { skip }, async (t) => {
  const pool = await withSchema(t);
  const repo = require('../src/repositories/strategy-versions.repository');
  await pool.query(FIXTURES);
  const version = await repo.create(pool, versionRow());

  await assert.rejects(pool.query('UPDATE strategy_versions SET change_note = $1 WHERE id = $2', ['x', version.id]), /inmutables/);
  await assert.rejects(pool.query('UPDATE strategy_versions SET script_source = $1', ['x']), /inmutables/);
  await assert.rejects(pool.query('DELETE FROM strategy_versions WHERE id = $1', [version.id]), /inmutables/);
  // Sin CASCADE lo frena antes la clave de parent_version_id; con CASCADE, el disparador.
  await assert.rejects(pool.query('TRUNCATE strategy_versions'), /cannot truncate|inmutables/);
  await assert.rejects(pool.query('TRUNCATE strategy_versions CASCADE'), /inmutables/);
  await assert.rejects(pool.query('TRUNCATE strategies CASCADE'), /inmutables/);
  const { rows } = await pool.query('SELECT script_source, change_note FROM strategy_versions');
  assert.deepEqual(rows, [{ script_source: 'return null;', change_note: 'primera' }]);
});

test('borrar un usuario o una estrategia con versiones falla y no pierde nada', { skip }, async (t) => {
  const pool = await withSchema(t);
  const repo = require('../src/repositories/strategy-versions.repository');
  await pool.query(FIXTURES);
  await repo.create(pool, versionRow({ strategyId: 2 }));
  const before = await snapshot(pool);

  await assert.rejects(pool.query('DELETE FROM strategies WHERE id = 2'), { code: '23503' });
  await assert.rejects(pool.query('DELETE FROM users WHERE id = 1'), (err) => err.code === '23503' || /inmutables/.test(err.message));
  const { rows } = await pool.query('SELECT count(*)::int AS n FROM strategy_versions');
  assert.equal(rows[0].n, 1);
  assert.deepEqual(await snapshot(pool), before);
});

test('no se borra lo que tiene bots, protecciones o historial', { skip }, async (t) => {
  const pool = await withSchema(t);
  await pool.query(FIXTURES);
  const before = await snapshot(pool);

  await assert.rejects(pool.query('DELETE FROM strategies WHERE id = 1'), { code: '23503' }, 'estrategia con bots');
  await assert.rejects(pool.query('DELETE FROM hyperliquid_accounts WHERE id = 1'), { code: '23503' }, 'cuenta con bots');
  await assert.rejects(pool.query('DELETE FROM hyperliquid_accounts WHERE id = 2'), { code: '23503' }, 'cuenta con protecciones');
  await assert.rejects(pool.query('DELETE FROM bot_instances WHERE id = 1'), { code: '23503' }, 'bot con historial');
  assert.deepEqual(await snapshot(pool), before);

  await pool.query('DELETE FROM strategies WHERE id = 2');
  await pool.query('DELETE FROM hyperliquid_accounts WHERE id = 3');
});

test('dos create simultáneos dan los números 1 y 2', { skip }, async (t) => {
  const pool = await withSchema(t);
  const repo = require('../src/repositories/strategy-versions.repository');
  await pool.query(FIXTURES);

  const save = async (hash) => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const number = await repo.nextNumber(client, 1);
      await new Promise((resolve) => setTimeout(resolve, 50));
      const row = await repo.create(client, versionRow({ number, contentHash: hash }));
      await client.query('COMMIT');
      return row.number;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  };
  const numbers = await Promise.all([save('a'), save('b')]);
  assert.deepEqual(numbers.sort(), [1, 2]);
  await assert.rejects(pool.query(
    `INSERT INTO strategy_versions(strategy_id, number, script_source, params_json, indicators_json, contract,
       content_hash, created_by_user_id, created_at) VALUES (1, 1, 's', '{}', '[]', 'legacy', 'z', 1, 1)`), { code: '23505' });
});

test('el repositorio crea, lee y busca versiones sin salirse del usuario', { skip }, async (t) => {
  const pool = await withSchema(t);
  const db = require('../src/db');
  const repo = require('../src/repositories/strategy-versions.repository');
  const originalQuery = db.query;
  db.query = (text, params) => pool.query(text, params);
  t.after(() => { db.query = originalQuery; });
  await pool.query(FIXTURES);

  assert.equal(await repo.nextNumber(pool, 1), 1);
  const v1 = await repo.create(pool, versionRow());
  assert.equal(await repo.nextNumber(pool, 1), 2);
  const v2 = await repo.create(pool, versionRow({
    number: 2, parentVersionId: v1.id, contentHash: 'h2', contract: 'v2', changeNote: null, indicators: [], params: {},
  }));
  assert.deepEqual(v1, {
    id: v1.id, strategyId: 1, number: 1, parentVersionId: null, changeNote: 'primera', contentHash: 'h1',
    createdAt: 100, createdBy: 1, createdByApp: null, scriptSource: 'return null;', params: { period: 14 },
    indicators: [{ slug: 'rsi', scriptSource: 'x' }], contract: 'legacy',
  });
  assert.equal(v2.parentVersionId, v1.id);
  assert.equal(v2.contract, 'v2');

  assert.deepEqual(await repo.getById(1, v2.id), v2);
  assert.equal(await repo.getById(2, v2.id), null, 'un recurso ajeno es como uno inexistente');
  assert.equal(await repo.getById(1, 999999), null);
  const { scriptSource: _s, params: _p, indicators: _i, ...summary } = v1;
  const listed = await repo.listByStrategy(1, 1);
  assert.deepEqual(listed.map((v) => v.number), [2, 1]);
  assert.deepEqual(listed[1], summary, 'la lista no trae el contenido');
  assert.deepEqual(await repo.listByStrategy(2, 1), []);
  assert.deepEqual(await repo.findByHash(pool, 1, 'h1'), v1);
  assert.equal(await repo.findByHash(pool, 1, 'nada'), null);
  assert.equal(await repo.findByHash(pool, 2, 'h1'), null);

  await assert.rejects(repo.create(pool, versionRow({ contract: 'v3', number: 3, contentHash: 'h3' })), { code: '23514' });
});

test('el bot nuevo es legacy, sin archivar ni posición gestionada', { skip }, async (t) => {
  const pool = await withSchema(t);
  await pool.query(FIXTURES);
  await pool.query(`INSERT INTO bot_instances(id,user_id,strategy_id,hyperliquid_account_id,asset,created_at,updated_at)
                    VALUES (9,1,2,3,'SOL',1,1)`);
  const { rows } = await pool.query('SELECT execution_profile, archived_at, strategy_version_id, managed_position_json FROM bot_instances WHERE id = 9');
  assert.deepEqual(rows, [{ execution_profile: 'legacy', archived_at: null, strategy_version_id: null, managed_position_json: null }]);
  await pool.query(`UPDATE bot_instances SET execution_profile = 'parity', managed_position_json = '{"side":"long"}' WHERE id = 9`);
  await assert.rejects(pool.query(`UPDATE bot_instances SET execution_profile = 'otro' WHERE id = 9`), { code: '23514' });
  await pool.query('UPDATE strategies SET archived_at = 5 WHERE id = 2');
  await pool.query('UPDATE bot_instances SET archived_at = 5 WHERE id = 9');
});

test('create no acepta una estrategia ajena ni una versión padre de otra estrategia', { skip }, async (t) => {
  const pool = await withSchema(t);
  const repo = require('../src/repositories/strategy-versions.repository');
  const { NotFoundError } = require('../src/errors/app-error');
  await pool.query(FIXTURES);

  // La estrategia 1 es del usuario 1: el usuario 2 no puede colgarle una versión.
  await assert.rejects(repo.create(pool, versionRow({ strategyId: 1, createdByUserId: 2 })), NotFoundError);
  await assert.rejects(repo.create(pool, versionRow({ strategyId: 999, createdByUserId: 1 })), NotFoundError);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM strategy_versions')).rows[0].n, 0);

  // El padre ha de ser de la misma estrategia.
  const other = await repo.create(pool, versionRow({ strategyId: 2, contentHash: 'otra' }));
  await assert.rejects(
    repo.create(pool, versionRow({ strategyId: 1, parentVersionId: other.id, contentHash: 'hija' })),
    { code: '23503' });
  const own = await repo.create(pool, versionRow({ strategyId: 1, contentHash: 'propia' }));
  const child = await repo.create(pool, versionRow({ strategyId: 1, number: 2, parentVersionId: own.id, contentHash: 'hija' }));
  assert.equal(child.parentVersionId, own.id);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM strategy_versions')).rows[0].n, 3);
});

test('nextNumber no se bloquea mutuamente con dos altas de bot en la misma estrategia', { skip }, async (t) => {
  const pool = await withSchema(t);
  const repo = require('../src/repositories/strategy-versions.repository');
  await pool.query(FIXTURES);
  const [a, b] = [await pool.connect(), await pool.connect()];
  const insertBot = (client, id) => client.query(
    `INSERT INTO bot_instances(id,user_id,strategy_id,hyperliquid_account_id,asset,created_at,updated_at)
     VALUES ($1,1,1,3,'SOL',1,1)`, [id]);
  try {
  await a.query('BEGIN');
  await b.query('BEGIN');
  await insertBot(a, 21);
  await insertBot(b, 22);
  // Con FOR UPDATE esto da 40P01 (deadlock detectado); con FOR NO KEY UPDATE, uno espera al otro.
  const runs = [['a', a], ['b', b]].map(([name, client]) =>
    repo.nextNumber(client, 1).then((n) => ({ name, client, n }), async (err) => {
      await a.query('ROLLBACK').catch(() => {});
      await b.query('ROLLBACK').catch(() => {});
      throw err;
    }));
  const first = await Promise.race(runs).catch((err) => assert.fail(`nextNumber falló: ${err.code} ${err.message}`));
  await first.client.query('COMMIT');
  const second = await Promise.all(runs).then((all) => all.find((r) => r.name !== first.name));
  await second.client.query('COMMIT');
  assert.equal(first.n, 1);
  assert.equal(second.n, 1, 'ninguno guardó aún: el segundo ve el mismo siguiente número, pero sin deadlock');
  } finally {
    await a.query('ROLLBACK').catch(() => {});
    await b.query('ROLLBACK').catch(() => {});
    a.release();
    b.release();
  }
});

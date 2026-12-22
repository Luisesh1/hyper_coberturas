/**
 * Lista de riesgos del despliegue contra Postgres real (TEST_DATABASE_URL).
 * Crea una base propia, la migra, mete filas de cada caso y corre el script
 * como en produccion: por stdin de `node -`.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const DATABASE_URL = process.env.TEST_DATABASE_URL;
const skip = !DATABASE_URL && 'TEST_DATABASE_URL no definido';
const SERVER = path.resolve(__dirname, '..');
const SCRIPT = path.join(SERVER, 'src/scripts/list-hedge-deploy-risks.js');

function runScript(url, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['-'], { cwd: SERVER, env: { PATH: process.env.PATH, DATABASE_URL: url, ...env } });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('close', (code) => resolve({ code, out }));
    child.stdin.end(fs.readFileSync(SCRIPT));
  });
}

async function withMigratedDatabase(t) {
  const { Pool } = require('pg');
  const name = `hedge_risks_test_${process.pid}_${Date.now()}`;
  const admin = new Pool({ connectionString: DATABASE_URL, max: 1 });
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(DATABASE_URL);
  url.pathname = `/${name}`;
  const db = new Pool({ connectionString: url.toString(), max: 1 });
  // pg-pool resuelve end() en cuanto pide cerrar, sin esperar al socket: el
  // DROP ... WITH (FORCE) puede llegar antes y el cliente que cerraba recibe
  // "terminating connection due to administrator command". Es lo esperado al
  // borrar la base; sin oyente, era un fallo suelto del test (revision 2, m-17).
  db.on('error', () => {});
  t.after(async () => {
    await db.end().catch(() => {});
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.end();
  });
  const migrated = spawnSync(process.execPath, ['src/scripts/migrate.js'], {
    cwd: SERVER, env: { PATH: process.env.PATH, DATABASE_URL: url.toString() }, encoding: 'utf8',
  });
  assert.equal(migrated.status, 0, migrated.stderr);
  return { url: url.toString(), db };
}

async function seed(db) {
  const { rows: [user] } = await db.query(
    `INSERT INTO users (username, password_hash, name, role, created_at, updated_at)
     VALUES ('risk', 'x', 'risk', 'user', 0, 0) RETURNING id`,
  );
  const { rows: [account] } = await db.query(
    `INSERT INTO hyperliquid_accounts (user_id, alias, address, is_default, created_at, updated_at)
     VALUES ($1, 'a', $2, true, 0, 0) RETURNING id`,
    [user.id, `0x${'a'.repeat(40)}`],
  );
  let n = 0;
  const protection = async (fields) => {
    n += 1;
    const row = {
      network: 'ethereum', protection_mode: 'static', status: 'active', token0_symbol: 'WETH', token1_symbol: 'USDC',
      inferred_asset: 'ETH', ...fields,
    };
    const { rows: [p] } = await db.query(
      `INSERT INTO protected_uniswap_pools (
         user_id, hyperliquid_account_id, network, version, wallet_address, pool_address, position_identifier,
         token0_symbol, token1_symbol, range_lower_price, range_upper_price, inferred_asset, hedge_size,
         hedge_notional_usd, configured_hedge_notional_usd, leverage, protection_mode, status, pool_snapshot_json, created_at, updated_at,
         dynamic_state_json, strategy_state_json, hedge_price_orientation, deactivation_requested_at, last_onchain_action
       ) VALUES ($1, $2, $3, 'v3', $4, $4, $5, $6, $7, 1, 2, $8, 1, 1, 1, 5, $9, $10, '{}', 0, 0, $11, $12, $13, $14, $15)
       RETURNING id`,
      [user.id, account.id, row.network, `0x${String(n).padStart(40, '0')}`, String(n), row.token0_symbol, row.token1_symbol,
        row.inferred_asset, row.protection_mode, row.status, row.dynamic_state_json ?? null, row.strategy_state_json ?? null,
        row.hedge_price_orientation ?? null, row.deactivation_requested_at ?? null, row.last_onchain_action ?? null],
    );
    return p.id;
  };
  const ids = {
    legacyDynamic: await protection({ protection_mode: 'dynamic', token0_symbol: 'USDC', token1_symbol: 'WETH',
      dynamic_state_json: '{"phase":"upper_regime_confirmed"}' }),
    legacyStaticExotic: await protection({ token0_symbol: 'WETH', token1_symbol: 'CBBTC' }),
    legacyToken1: await protection({}),
    newToken0: await protection({ protection_mode: 'dynamic', token0_symbol: 'USDC', token1_symbol: 'WETH',
      hedge_price_orientation: 'volatile_usd' }),
    inactiveArmed: await protection({ status: 'inactive', last_onchain_action: 'close-to-usdc' }),
    dnInactiveShort: await protection({ protection_mode: 'delta_neutral', status: 'inactive',
      strategy_state_json: '{"status":"healthy","lastActualQty":0.5}' }),
    dnPending: await protection({ protection_mode: 'delta_neutral', deactivation_requested_at: 123 }),
    dnBrokenState: await protection({ protection_mode: 'delta_neutral', status: 'inactive', strategy_state_json: '' }),
    testnet: await protection({ network: 'base-sepolia' }),
  };
  await db.query(
    `INSERT INTO hedges (user_id, hyperliquid_account_id, asset, direction, entry_price, exit_price, size, leverage,
       status, protected_pool_id, protected_role, created_at)
     VALUES ($1, $2, 'ETH', 'short', 3000, 3001, 1, 5, 'entry_pending', $3, 'downside', 0),
            ($1, $2, 'ETH', 'long', 3500, 3499, 1, 5, 'cancelled', $3, 'upside', 0)`,
    [user.id, account.id, ids.inactiveArmed],
  );
  return ids;
}

const idsIn = (out, section) => out.split('\n')
  .filter((l) => l.startsWith(`${section} `))
  .map((l) => Number((l.match(/ (?:id|protection)=(\d+)/) || [])[1]));

test('lista cada caso de la checklist y nada mas, sin escribir ni tocar el exchange', { skip }, async (t) => {
  const { url, db } = await withMigratedDatabase(t);
  const ids = await seed(db);
  const before = await db.query('SELECT md5(string_agg(t::text, \'|\' ORDER BY id)) AS h FROM protected_uniswap_pools t');

  const { code, out } = await runScript(url);

  assert.equal(code, 0, out);
  assert.deepEqual(idsIn(out, 'legacy_orientation').sort(), [ids.legacyDynamic, ids.legacyStaticExotic].sort(), out);
  assert.match(out, new RegExp(`legacy_orientation id=${ids.legacyDynamic} .*phase=upper_regime_confirmed`));
  assert.deepEqual(idsIn(out, 'inactive_with_armed_hedges'), [ids.inactiveArmed], out);
  assert.deepEqual(idsIn(out, 'dn_inactive_with_short_hint'), [ids.dnInactiveShort], out);
  assert.deepEqual(idsIn(out, 'dn_deactivation_pending'), [ids.dnPending], out);
  assert.deepEqual(idsIn(out, 'testnet_active'), [ids.testnet], out);
  assert.match(out, /hedge_deploy_risks_total=6/);
  assert.doesNotMatch(out, /0x[0-9a-f]{40}/i, 'no imprime direcciones');
  const after = await db.query('SELECT md5(string_agg(t::text, \'|\' ORDER BY id)) AS h FROM protected_uniswap_pools t');
  assert.equal(after.rows[0].h, before.rows[0].h, 'no escribe nada');
});

test('funciona sobre el esquema de antes del despliegue (sin las columnas nuevas)', { skip }, async (t) => {
  const { url, db } = await withMigratedDatabase(t);
  const ids = await seed(db);
  await db.query('ALTER TABLE protected_uniswap_pools DROP COLUMN hedge_price_orientation, DROP COLUMN deactivation_requested_at');

  const { code, out } = await runScript(url);

  assert.equal(code, 0, out);
  // Sin la columna, toda estatica/dinamica con el estable como token0 es antigua.
  assert.deepEqual(
    idsIn(out, 'legacy_orientation').sort(),
    [ids.legacyDynamic, ids.legacyStaticExotic, ids.newToken0].sort(),
    out,
  );
  assert.deepEqual(idsIn(out, 'dn_deactivation_pending'), [], out);
});

// Revision 2, m-16: las columnas se buscan en el esquema que se consulta.
test('otra tabla con el mismo nombre en otro esquema no confunde la deteccion de columnas', { skip }, async (t) => {
  const { url, db } = await withMigratedDatabase(t);
  const ids = await seed(db);
  await db.query('ALTER TABLE protected_uniswap_pools DROP COLUMN hedge_price_orientation, DROP COLUMN deactivation_requested_at');
  await db.query('CREATE SCHEMA other');
  await db.query('CREATE TABLE other.protected_uniswap_pools (hedge_price_orientation TEXT, deactivation_requested_at BIGINT)');

  const { code, out } = await runScript(url);

  assert.equal(code, 0, out);
  assert.deepEqual(idsIn(out, 'dn_deactivation_pending'), [], out);
  assert.ok(idsIn(out, 'legacy_orientation').includes(ids.newToken0), out);
});

test('en resumen (log publico del despliegue) solo salen cuentas por categoria', { skip }, async (t) => {
  const { url, db } = await withMigratedDatabase(t);
  await seed(db);

  const { code, out } = await runScript(url, { HEDGE_RISKS_SUMMARY: 'true' });

  assert.equal(code, 0, out);
  const lines = out.trim().split('\n');
  assert.ok(lines.every((l) => /^hedge_deploy_risks_[a-z0-9_]+=\d+$/.test(l)), out);
  const counts = Object.fromEntries(lines.map((l) => l.replace('hedge_deploy_risks_', '').split('=')).map(([k, v]) => [k, Number(v)]));
  assert.deepEqual(counts, {
    dynamic_token0_stable: 1,
    static_token0_stable: 0,
    dynamic_no_stable_pair: 0,
    static_no_stable_pair: 1,
    inactive_with_armed_hedges: 1,
    dn_inactive_with_short_hint: 1,
    dn_deactivation_pending: 1,
    testnet_active: 1,
    total: 6,
  });
});

// Revision 2, m-15: una consulta que espera (p. ej. a un candado) no cuelga el informe.
test('la lectura va con statement_timeout, dentro de la transaccion de solo lectura', async (t) => {
  const { Pool } = require('pg');
  const sent = [];
  t.mock.method(Pool.prototype, 'connect', async () => ({
    query: async (sql) => {
      sent.push(String(sql).trim().split('\n')[0]);
      return { rows: /EXISTS/.test(sql) ? [{ found: true }] : [] };
    },
    release() {},
  }));
  const { main } = require('../src/scripts/list-hedge-deploy-risks');
  const out = [];
  assert.equal(await main({ log: (l) => out.push(l), summary: true }), 0, out.join('\n'));
  assert.equal(sent[0], 'BEGIN READ ONLY');
  assert.equal(sent[1], "SET LOCAL statement_timeout = '15s'");
});

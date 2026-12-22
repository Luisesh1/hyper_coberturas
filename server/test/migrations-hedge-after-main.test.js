/**
 * 063 y 064 (fix/hedge-audit) llegan a produccion despues de que main ya
 * aplicara 070-082. El migrador aplica cada version que no consta en
 * schema_migrations, sea cual sea la mas alta aplicada: aqui se prueba contra
 * Postgres real con una base que ya tiene todo lo de main hasta la ultima.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const DATABASE_URL = process.env.TEST_DATABASE_URL;
const skip = !DATABASE_URL && 'TEST_DATABASE_URL no definido';
const MIGRATIONS = path.join(__dirname, '../src/db/migrations');
const OURS = ['063_protection_hedge_price_orientation.sql', '064_protection_deactivation_requested_at.sql'];

test('una base con todo main aplicado (sin 063/064) aplica 063 y 064, y una segunda vuelta no aplica nada', { skip }, async (t) => {
  const { Pool } = require('pg');
  const { runMigrations } = require('../src/db/migrator');
  const all = fs.readdirSync(MIGRATIONS).filter((f) => /^\d+_.+\.(sql|js)$/.test(f));
  for (const f of OURS) assert.ok(all.includes(f), f);
  const last = Math.max(...all.map((f) => parseInt(f, 10)));
  assert.ok(last > 64, `la ultima de main (${last}) va despues de las nuestras`);

  // Copia de las migraciones de main: todas menos las dos nuestras. Junto a
  // migrations/, para que los require relativos de las .js (053) resuelvan igual.
  const mainOnly = fs.mkdtempSync(path.join(MIGRATIONS, '..', '.mig-main-'));
  t.after(() => fs.rmSync(mainOnly, { recursive: true, force: true }));
  for (const f of all.filter((f) => !OURS.includes(f))) fs.copyFileSync(path.join(MIGRATIONS, f), path.join(mainOnly, f));

  const name = `hedge_mig_${process.pid}_${Date.now()}`;
  const admin = new Pool({ connectionString: DATABASE_URL, max: 1 });
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(DATABASE_URL);
  url.pathname = `/${name}`;
  const db = new Pool({ connectionString: url.toString(), max: 2 });
  db.on('error', () => {});
  t.after(async () => {
    await db.end().catch(() => {});
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.end();
  });
  const applied = async () => (await db.query('SELECT version FROM schema_migrations ORDER BY version')).rows.map((r) => r.version);
  const columns = async () => (await db.query(
    `SELECT column_name FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = 'protected_uniswap_pools'
        AND column_name IN ('hedge_price_orientation', 'deactivation_requested_at') ORDER BY 1`,
  )).rows.map((r) => r.column_name);

  // Produccion hoy: todo main, hasta la ultima.
  await runMigrations(db, { dir: mainOnly });
  const before = await applied();
  assert.equal(Math.max(...before), last);
  assert.ok(!before.includes(63) && !before.includes(64));
  assert.deepEqual(await columns(), []);

  // Despliegue de esta rama.
  await runMigrations(db);
  const after = await applied();
  assert.deepEqual(after.filter((v) => !before.includes(v)), [63, 64]);
  assert.deepEqual(await columns(), ['deactivation_requested_at', 'hedge_price_orientation']);

  // Idempotente: otra vuelta (p. ej. el `npm run migrate` del final del despliegue).
  await runMigrations(db);
  assert.deepEqual(await applied(), after);
});

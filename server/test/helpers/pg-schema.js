/**
 * Esquema temporal en un Postgres desechable con todas las migraciones. El
 * módulo db apunta a él, con transacciones reales, hasta que acaba el test.
 */
const fs = require('fs');
const path = require('path');

const MIGRATIONS_DIR = path.join(__dirname, '../../src/db/migrations');

async function createSchema(t, databaseUrl, { max = 8 } = {}) {
  const { Pool } = require('pg');
  const db = require('../../src/db');
  const schema = `lab_test_${process.pid}_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  const admin = new Pool({ connectionString: databaseUrl, max: 1 });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}`, max });
  const original = { query: db.query, transaction: db.transaction };
  db.query = (text, params) => pool.query(text, params);
  db.transaction = async (fn) => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  };
  t.after(async () => {
    Object.assign(db, original);
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  for (const file of fs.readdirSync(MIGRATIONS_DIR).filter((f) => /^\d+_.*\.sql$/.test(f)).sort()) {
    await pool.query(fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8'));
  }
  return pool;
}

module.exports = { createSchema };

/**
 * migrator.js — Ejecuta migraciones versionadas desde db/migrations/.
 *
 * - Lee archivos NNN_nombre.sql y NNN_nombre.js (exporta `up(client)`), por número
 * - Registra cada migración aplicada en la tabla `schema_migrations`
 * - Solo ejecuta migraciones pendientes
 * - Cada migración corre dentro de una transacción; `up` no debe abrir ni cerrar otra
 */

const fs = require('fs');
const path = require('path');
const logger = require('../services/logger.service');

const MIGRATIONS_DIR = path.join(__dirname, 'migrations');

async function ensureMigrationsTable(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version  INTEGER PRIMARY KEY,
      name     VARCHAR(255) NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
}

async function getAppliedVersions(pool) {
  const { rows } = await pool.query('SELECT version FROM schema_migrations ORDER BY version');
  return new Set(rows.map((r) => r.version));
}

function loadMigrationFiles(dir) {
  const migrations = fs.readdirSync(dir)
    .map((file) => ({ file, match: file.match(/^(\d+)_(.+)\.(sql|js)$/) }))
    .filter(({ match }) => match)
    .map(({ file, match }) => ({
      version: parseInt(match[1], 10),
      name: match[2],
      file,
      path: path.join(dir, file),
      isScript: match[3] === 'js',
    }))
    .sort((a, b) => a.version - b.version);

  migrations.forEach((migration, index) => {
    const previous = migrations[index - 1];
    if (previous?.version === migration.version) {
      throw new Error(`Dos migraciones con el mismo número: ${previous.file} y ${migration.file}`);
    }
  });
  return migrations;
}

async function applyMigration(client, migration) {
  if (!migration.isScript) {
    await client.query(fs.readFileSync(migration.path, 'utf-8'));
    return;
  }
  const { up } = require(migration.path);
  if (typeof up !== 'function') throw new Error(`${migration.file} no exporta up(client)`);
  await up(client);
}

async function runMigrations(pool, { dir = MIGRATIONS_DIR } = {}) {
  const migrations = loadMigrationFiles(dir);
  await ensureMigrationsTable(pool);

  const applied = await getAppliedVersions(pool);
  let count = 0;

  for (const migration of migrations) {
    if (applied.has(migration.version)) continue;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await applyMigration(client, migration);
      await client.query(
        'INSERT INTO schema_migrations (version, name) VALUES ($1, $2)',
        [migration.version, migration.name]
      );
      await client.query('COMMIT');
      count++;
      logger.info('migration_applied', { version: migration.version, name: migration.name });
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      logger.error('migration_failed', { version: migration.version, name: migration.name, error: err.message });
      throw err;
    } finally {
      client.release();
    }
  }

  if (count === 0) {
    logger.info('migrations_up_to_date');
  } else {
    logger.info('migrations_complete', { applied: count });
  }
}

module.exports = { runMigrations };

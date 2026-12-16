const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { runMigrations } = require('../src/db/migrator');

/** Base de mentira: apunta lo que se ejecuta y qué versiones constan. */
function setup(t, files, { applied = [] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'migraciones-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), content);
  const log = [];
  const query = async (sql, params) => {
    if (/SELECT version/.test(sql)) return { rows: applied.map((version) => ({ version })) };
    if (!/CREATE TABLE IF NOT EXISTS schema_migrations/.test(sql)) log.push(params ? `apuntar ${params[0]}` : sql);
    return { rows: [] };
  };
  const pool = { query, connect: async () => ({ query, release() {} }) };
  return { log, run: () => runMigrations(pool, { dir }) };
}

const UP = (sql) => `module.exports.up = async (client) => { await client.query('${sql}'); };`;

test('una migración .js corre en su orden y en la misma transacción que su registro', async (t) => {
  const { log, run } = setup(t, { '010_c.sql': 'C', '002_b.js': UP('B'), '001_a.sql': 'A', 'notas.txt': 'no' });
  await run();
  assert.deepEqual(log, [
    'BEGIN', 'A', 'apuntar 1', 'COMMIT',
    'BEGIN', 'B', 'apuntar 2', 'COMMIT',
    'BEGIN', 'C', 'apuntar 10', 'COMMIT',
  ]);
});

test('si up() falla se deshace, no consta como aplicada y no se sigue', async (t) => {
  const { log, run } = setup(t, {
    '001_a.js': "module.exports.up = async (client) => { await client.query('A'); throw new Error('roto'); };",
    '002_b.sql': 'B',
  });
  await assert.rejects(run(), /roto/);
  assert.deepEqual(log, ['BEGIN', 'A', 'ROLLBACK']);
});

test('una .js ya aplicada ni se carga; sin up(), falla', async (t) => {
  const done = setup(t, { '001_a.js': "throw new Error('no debía cargarse');" }, { applied: [1] });
  await done.run();
  assert.deepEqual(done.log, []);
  const empty = setup(t, { '001_a.js': '' });
  await assert.rejects(empty.run(), /001_a\.js no exporta up/);
});

test('dos archivos con el mismo número se rechazan antes de tocar nada', async (t) => {
  const { log, run } = setup(t, { '001_a.sql': 'A', '002_b.sql': 'B', '002_c.js': UP('C') });
  await assert.rejects(run(), /002_b\.sql y 002_c\.js/);
  assert.deepEqual(log, []);
});

/**
 * Puerta previa al despliegue contra Postgres real (TEST_DATABASE_URL). Crea
 * una base propia para que las sesiones de otros tests no cuenten.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const DATABASE_URL = process.env.TEST_DATABASE_URL;
const skip = !DATABASE_URL && 'TEST_DATABASE_URL no definido';
const SCRIPT = path.resolve(__dirname, '../src/scripts/predeploy-db-check.js');

/** Igual que en produccion: el archivo entra por stdin de `node -`. `onOutput` recibe toda la salida hasta el momento. */
function runCheck(env, onOutput = () => {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['-'], {
      cwd: path.resolve(__dirname, '..'),
      env: { PATH: process.env.PATH, PREDEPLOY_POLL_SECONDS: '0.1', ...env },
    });
    let out = '';
    const read = (d) => { out += d; onOutput(out); };
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    child.on('close', (code) => resolve({ code, out }));
    child.stdin.end(fs.readFileSync(SCRIPT));
  });
}

/** `botTable: false` deja la base sin `bot_instances`: la consulta de bots falla. */
async function withDatabase(t, { botTable = true } = {}) {
  const { Pool, Client } = require('pg');
  const name = `predeploy_test_${process.pid}_${Date.now()}`;
  const admin = new Pool({ connectionString: DATABASE_URL, max: 1 });
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(DATABASE_URL);
  url.pathname = `/${name}`;
  const clients = [];
  t.after(async () => {
    await Promise.all(clients.map((c) => c.end().catch(() => {})));
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.end();
  });
  if (botTable) {
    const setup = new Client({ connectionString: url.toString() });
    await setup.connect();
    await setup.query('CREATE TABLE bot_instances (id SERIAL PRIMARY KEY, status VARCHAR(20) NOT NULL)');
    await setup.end();
  }
  const cancel = async (client) => {
    await admin.query('SELECT pg_cancel_backend($1)', [client.processID]);
  };
  const connect = async (applicationName) => {
    const u = new URL(url);
    if (applicationName) u.searchParams.set('application_name', applicationName);
    const client = new Client({ connectionString: u.toString() });
    client.on('error', () => {}); // DROP DATABASE ... FORCE las corta al final
    await client.connect();
    clients.push(client);
    return client;
  };
  return { url: url.toString(), connect, cancel };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('base libre: pasa y no imprime la direccion de conexion', { skip }, async (t) => {
  const db = await withDatabase(t);
  const idle = await db.connect('app'); // sesion sin transaccion: no cuenta
  await idle.query('SELECT 1');
  const result = await runCheck({ DATABASE_URL: db.url, PREDEPLOY_WAIT_SECONDS: '0' });
  assert.equal(result.code, 0, result.out);
  assert.match(result.out, /predeploy_db_check=pass/);
  assert.doesNotMatch(result.out, /postgres:\/\/|testbot:/);
});

/** Vista que hace pasar por otra direccion a las sesiones cuyo application_name acaba en @remote. */
async function shadowActivity(db) {
  const { Client } = require('pg');
  const setup = new Client({ connectionString: db.url });
  await setup.connect();
  await setup.query(`CREATE SCHEMA fake;
    CREATE VIEW fake.pg_stat_activity AS
      SELECT datname, pid, application_name, state, xact_start, backend_type,
             CASE
               WHEN application_name LIKE '%@remote' THEN '10.9.9.9'::inet
               WHEN application_name LIKE '%@socket' THEN NULL::inet
               ELSE client_addr
             END AS client_addr
        FROM pg_catalog.pg_stat_activity`);
  await setup.end();
}

test('una transaccion larga abierta desde otra direccion aborta con el servidor sin tocar', { skip }, async (t) => {
  const db = await withDatabase(t);
  await shadowActivity(db);
  const holder = await db.connect('app@remote');
  await holder.query('BEGIN');
  await holder.query('SELECT 1');
  await sleep(1300);
  const result = await runCheck({
    DATABASE_URL: db.url, PGOPTIONS: '-c search_path=fake,pg_catalog',
    PREDEPLOY_MAX_TX_SECONDS: '1', PREDEPLOY_WAIT_SECONDS: '0.3',
  });
  assert.equal(result.code, 10, result.out);
  assert.match(result.out, /Despliegue abortado/);
  assert.match(result.out, /sigue en marcha/);
  assert.doesNotMatch(result.out, /SELECT 1/, 'no vuelca texto de consultas');
});

test('una transaccion corta no bloquea', { skip }, async (t) => {
  const db = await withDatabase(t);
  const holder = await db.connect('app');
  await holder.query('BEGIN');
  await holder.query('SELECT 1');
  const result = await runCheck({ DATABASE_URL: db.url, PREDEPLOY_MAX_TX_SECONDS: '30', PREDEPLOY_WAIT_SECONDS: '0' });
  assert.equal(result.code, 0, result.out);
});

test('una sesion pg_dump aborta aunque aun no lleve una transaccion larga', { skip }, async (t) => {
  const db = await withDatabase(t);
  const dump = await db.connect('pg_dump');
  await dump.query('SELECT 1');
  const result = await runCheck({ DATABASE_URL: db.url, PREDEPLOY_MAX_TX_SECONDS: '30', PREDEPLOY_WAIT_SECONDS: '0' });
  assert.equal(result.code, 10, result.out);
  assert.match(result.out, /pg_dump/);
});

test('espera un momento y despliega si el volcado termina a tiempo', { skip }, async (t) => {
  const db = await withDatabase(t);
  const dump = await db.connect('pg_dump');
  await dump.query('SELECT 1');
  let ended = null;
  // Termina cuando la comprobacion ya lo ha visto, tarde lo que tarde en arrancar.
  const result = await runCheck({ DATABASE_URL: db.url, PREDEPLOY_WAIT_SECONDS: '10' }, (out) => {
    if (out.includes('Base ocupada')) ended ??= dump.end().catch(() => {});
  });
  assert.equal(result.code, 0, result.out);
  assert.match(result.out, /Base ocupada/);
  assert.match(result.out, /predeploy_db_check=pass/);
});

test('un fallo de la propia comprobacion aborta con codigo 2', { skip }, async () => {
  const bad = await runCheck({ DATABASE_URL: 'postgres://nadie:secreto@127.0.0.1:1/nada', PREDEPLOY_WAIT_SECONDS: '0' });
  assert.equal(bad.code, 2, bad.out);
  assert.match(bad.out, /no se pudo comprobar la base/);
  assert.doesNotMatch(bad.out, /secreto|nadie/);
  const none = await runCheck({ PREDEPLOY_WAIT_SECONDS: '0' });
  assert.notEqual(none.code, 0, 'sin DATABASE_URL no puede dar luz verde');
});

test('las sesiones de la propia máquina no cuentan, las de otra dirección sí, y pg_dump siempre', { skip }, async (t) => {
  const db = await withDatabase(t);
  const { Client } = require('pg');
  await shadowActivity(db);
  const checker = new Client({ connectionString: db.url, options: '-c search_path=fake,pg_catalog' });
  checker.on('error', () => {});
  await checker.connect();
  t.after(() => checker.end().catch(() => {}));
  const { findBlockers } = require('../src/scripts/predeploy-db-check');
  const names = async () => (await findBlockers(checker, 1)).map((b) => b.application).sort();

  const hold = async (application) => {
    const client = await db.connect(application);
    await client.query('BEGIN');
    await client.query('SELECT 1');
    return client;
  };
  await hold('app-local');                 // la misma direccion que la comprobacion
  await sleep(1300);
  assert.deepEqual(await names(), [], 'transaccion ociosa de la propia maquina: no bloquea');

  // La misma direccion, pero con una consulta EN CURSO: sobrevive a parar el contenedor y
  // tendria candados cuando llegue la migracion, asi que bloquea.
  const running = await hold('app-running');
  running.query('SELECT pg_sleep(30)').catch(() => {});
  await sleep(1300);
  assert.deepEqual(await names(), ['app-running'], 'transaccion con consulta activa de la propia maquina: bloquea');
  await db.cancel(running);
  await running.query('ROLLBACK').catch(() => {});
  await sleep(200);
  assert.deepEqual(await names(), [], 'al terminar la consulta vuelve a ser ociosa o desaparece');

  await hold('app@remote');
  await hold('app@socket');
  await sleep(1300);
  assert.deepEqual(await names(), ['app@remote', 'app@socket'], 'la misma transaccion desde otra direccion (o socket) si bloquea');

  const dumps = [await db.connect('pg_dump'), await db.connect('pg_dump@remote'), await db.connect('pg_dump@socket')];
  for (const d of dumps) await d.query('SELECT 1');
  const blocked = await names();
  for (const n of ['pg_dump', 'pg_dump@remote', 'pg_dump@socket']) assert.ok(blocked.includes(n), `${n} bloquea desde cualquier direccion`);
});

test('una consulta que no responde termina dentro del limite con el codigo de fallo', { skip }, async (t) => {
  const db = await withDatabase(t);
  const { Client } = require('pg');
  const setup = new Client({ connectionString: db.url });
  await setup.connect();
  await setup.query(`CREATE SCHEMA fake;
    CREATE VIEW fake.pg_stat_activity AS
      SELECT a.datname, a.pid, a.application_name, a.state, a.xact_start, a.backend_type, a.client_addr
        FROM pg_catalog.pg_stat_activity a CROSS JOIN LATERAL (SELECT pg_sleep(60)) slow`);
  await setup.end();
  await db.connect('pg_dump'); // una fila que pase los filtros y llegue al pg_sleep
  const started = Date.now();
  const result = await runCheck({
    DATABASE_URL: db.url, PGOPTIONS: '-c search_path=fake,pg_catalog',
    PREDEPLOY_QUERY_TIMEOUT_MS: '800', PREDEPLOY_WAIT_SECONDS: '120',
  });
  assert.equal(result.code, 2, result.out);
  assert.match(result.out, /no se pudo comprobar la base/);
  assert.ok(Date.now() - started < 10_000, `tardo ${Date.now() - started} ms`);
});

test('el limite por consulta de la comprobacion es de 10 s por defecto', () => {
  assert.match(fs.readFileSync(SCRIPT, 'utf8'), /query_timeout: num\('PREDEPLOY_QUERY_TIMEOUT_MS', 10_000\)/);
});

const onlyBots = { PREDEPLOY_ONLY_BOTS: 'true' };

test('bots: sin wallet_purposes y sin bots, pasa', { skip }, async (t) => {
  const db = await withDatabase(t);
  const result = await runCheck({ DATABASE_URL: db.url, PREDEPLOY_WAIT_SECONDS: '0' });
  assert.equal(result.code, 0, result.out);
  assert.equal(result.out, 'predeploy_bots_check=pass\npredeploy_db_check=pass\n');
});

test('bots: sin wallet_purposes, un solo bot en pausa aborta con codigo 11 y sin datos', { skip }, async (t) => {
  const db = await withDatabase(t);
  const client = await db.connect('app');
  await client.query("INSERT INTO bot_instances (id, status) VALUES (987654, 'paused')");
  for (const env of [{}, onlyBots]) {
    const result = await runCheck({ DATABASE_URL: db.url, PREDEPLOY_WAIT_SECONDS: '0', ...env });
    assert.equal(result.code, 11, result.out);
    assert.doesNotMatch(result.out, /predeploy_(bots|db)_check=/);
    assert.doesNotMatch(result.out, /\d/, 'ni ids ni cantidades');
  }
});

test('bots: con wallet_purposes la comprobacion se salta aunque haya bots', { skip }, async (t) => {
  const db = await withDatabase(t);
  const client = await db.connect('app');
  await client.query("CREATE TABLE wallet_purposes (address TEXT); INSERT INTO bot_instances (status) VALUES ('active')");
  const result = await runCheck({ DATABASE_URL: db.url, PREDEPLOY_WAIT_SECONDS: '0' });
  assert.equal(result.code, 0, result.out);
  assert.equal(result.out, 'predeploy_bots_check=skipped\npredeploy_db_check=pass\n');
});

test('bots: si la consulta falla aborta con codigo 2, nunca supone cero', { skip }, async (t) => {
  const db = await withDatabase(t, { botTable: false });
  for (const env of [{}, onlyBots]) {
    const result = await runCheck({ DATABASE_URL: db.url, PREDEPLOY_WAIT_SECONDS: '0', ...env });
    assert.equal(result.code, 2, result.out);
    assert.doesNotMatch(result.out, /predeploy_(bots|db)_check=/);
  }
});

test('bots: con PREDEPLOY_ONLY_BOTS no mira los volcados ni da por buena la base', { skip }, async (t) => {
  const db = await withDatabase(t);
  const dump = await db.connect('pg_dump');
  await dump.query('SELECT 1');
  const result = await runCheck({ DATABASE_URL: db.url, PREDEPLOY_WAIT_SECONDS: '0', ...onlyBots });
  assert.equal(result.code, 0, result.out);
  assert.equal(result.out, 'predeploy_bots_check=pass\n');
});

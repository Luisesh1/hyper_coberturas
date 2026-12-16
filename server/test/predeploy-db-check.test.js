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
const DEPLOY = fs.readFileSync(path.resolve(__dirname, '../../.github/workflows/deploy.yml'), 'utf8');

/** Igual que en produccion: el archivo entra por stdin de `node -`. */
function runCheck(env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['-'], {
      cwd: path.resolve(__dirname, '..'),
      env: { PATH: process.env.PATH, PREDEPLOY_POLL_SECONDS: '0.1', ...env },
    });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('close', (code) => resolve({ code, out }));
    child.stdin.end(fs.readFileSync(SCRIPT));
  });
}

async function withDatabase(t) {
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
  const connect = async (applicationName) => {
    const u = new URL(url);
    if (applicationName) u.searchParams.set('application_name', applicationName);
    const client = new Client({ connectionString: u.toString() });
    await client.connect();
    clients.push(client);
    return client;
  };
  return { url: url.toString(), connect };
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

test('una transaccion larga abierta aborta con el servidor sin tocar', { skip }, async (t) => {
  const db = await withDatabase(t);
  const holder = await db.connect('app');
  await holder.query('BEGIN');
  await holder.query('SELECT 1');
  await sleep(1300);
  const result = await runCheck({ DATABASE_URL: db.url, PREDEPLOY_MAX_TX_SECONDS: '1', PREDEPLOY_WAIT_SECONDS: '0.3' });
  assert.equal(result.code, 1, result.out);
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
  assert.equal(result.code, 1, result.out);
  assert.match(result.out, /pg_dump/);
});

test('espera un momento y despliega si el volcado termina a tiempo', { skip }, async (t) => {
  const db = await withDatabase(t);
  const dump = await db.connect('pg_dump');
  await dump.query('SELECT 1');
  setTimeout(() => dump.end().catch(() => {}), 700);
  const result = await runCheck({ DATABASE_URL: db.url, PREDEPLOY_WAIT_SECONDS: '10' });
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

test('el despliegue ejecuta la puerta antes de tocar el servidor y aborta si falla', () => {
  const gate = DEPLOY.indexOf('predeploy-db-check.js');
  assert.ok(gate > 0, 'deploy.yml usa la puerta');
  const firstUp = DEPLOY.indexOf('docker compose -f docker-compose.prod.yml up -d');
  assert.ok(gate < firstUp, 'antes del primer up -d');
  assert.ok(gate > DEPLOY.indexOf("git checkout '$TARGET_SHA'"), 'con el archivo ya descargado');
  assert.match(DEPLOY, /exec -T server node - < server\/src\/scripts\/predeploy-db-check\.js\s*\\\n\s*\|\| stop '[^']*servidor anterior no se ha tocado/);
});

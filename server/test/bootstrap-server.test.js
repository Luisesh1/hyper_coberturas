const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const { closePool, createRequestTracker, startHttpServer } = require('../src/bootstrap/server');

test('request tracker decrementa una sola vez aunque response emita finish y close', () => {
  const tracker = createRequestTracker();
  const firstResponse = new EventEmitter();
  const secondResponse = new EventEmitter();

  tracker.track({}, firstResponse);
  tracker.track({}, secondResponse);
  assert.equal(tracker.inFlight(), 2);

  firstResponse.emit('finish');
  firstResponse.emit('close');
  assert.equal(tracker.inFlight(), 1);

  secondResponse.emit('close');
  assert.equal(tracker.inFlight(), 0);
});

test('al apagar avisa antes de esperar a las peticiones, y un fallo ahí no corta el apagado', async (t) => {
  const calls = [];
  const handlers = {};
  t.mock.method(process, 'on', (signal, handler) => { handlers[signal] = handler; });
  t.mock.method(process, 'exit', () => { calls.push('exit'); });
  const server = Object.assign(new EventEmitter(), { listen: (_port, ready) => ready(), close: () => calls.push('close') });
  await startHttpServer({
    server,
    port: 0,
    beforeDrain() { calls.push('before'); throw new Error('roto'); },
    async onShutdown() { calls.push('shutdown'); },
  });
  const response = new EventEmitter();
  server.emit('request', {}, response);
  const done = handlers.SIGTERM();
  assert.deepEqual(calls, ['close', 'before']);
  response.emit('finish');
  await done;
  assert.deepEqual(calls, ['close', 'before', 'shutdown', 'exit']);
});

test('cerrar la base no espera a una consulta atascada', async () => {
  const started = Date.now();
  await closePool({ end: () => new Promise(() => {}) }, 50);
  assert.ok(Date.now() - started < 1_000);
  await closePool({ end: async () => { throw new Error('roto'); } }, 50);
  let isClosed = false;
  await closePool({ end: async () => { await new Promise((resolve) => { setTimeout(resolve, 20); }); isClosed = true; } });
  assert.equal(isClosed, true, 'si cierra a tiempo, se espera');
});

test('con Postgres de verdad tampoco espera', { skip: !process.env.TEST_DATABASE_URL && 'TEST_DATABASE_URL no definido' }, async () => {
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const client = await pool.connect();
  const { rows: [{ pid }] } = await client.query('SELECT pg_backend_pid() AS pid');
  const stuck = client.query('SELECT pg_sleep(60)').catch(() => {});
  client.on('error', () => {});
  const started = Date.now();
  await closePool(pool, 200);
  assert.ok(Date.now() - started < 1_500);
  const admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  await admin.query('SELECT pg_terminate_backend($1)', [pid]);
  await admin.end();
  await stuck;
  client.release(true);
});

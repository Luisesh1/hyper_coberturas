/** El trabajador del laboratorio en el arranque y el apagado: siempre detrás de las coberturas. */
const test = require('node:test');
const assert = require('node:assert/strict');

const HEDGE_LOOPS = ['protected-pool-refresh', 'protected-pool-dynamic', 'delta-neutral-integrity', 'protected-pool-delta-neutral', 'lp-orchestrator-monitor'];
const OTHERS = [
  'decision-log-retention', 'wallet-metrics', 'uniswap-operation', 'telegram-command', 'cross-chain/cross-chain-monitor',
  'alerts/alerts-scheduler', 'options/options-strategy-runner', 'options/options-iv-recorder', 'options/options-premium-sampler',
  'options/options-backtest', 'options/options-auto-trading', 'lab/lab-retention', 'lab/experiment-worker',
];
const ASYNC_START = ['alerts/alerts-scheduler', 'options/options-backtest'];

function setup(t, { workerStart = () => {}, workerStop = async () => {}, initSchema = async () => {} } = {}) {
  const calls = [];
  const services = Object.fromEntries([...HEDGE_LOOPS, ...OTHERS].map((name) => [name, require(`../src/services/${name}.service`)]));
  for (const [name, service] of Object.entries(services)) {
    const isWorker = name === 'lab/experiment-worker';
    t.mock.method(service, 'start', () => {
      calls.push(`start ${name}`);
      if (isWorker) workerStart();
      return ASYNC_START.includes(name) ? Promise.resolve() : undefined;
    });
    t.mock.method(service, 'stop', () => {
      calls.push(`stop ${name}`);
      return isWorker ? workerStop().finally(() => calls.push('worker stopped')) : undefined;
    });
  }
  t.mock.method(services['protected-pool-delta-neutral'], 'drain', async () => {});
  const db = require('../src/db');
  t.mock.method(db, 'ensureConnection', async () => {});
  t.mock.method(db, 'initSchema', async () => { calls.push('migrated'); return initSchema(); });
  t.mock.method(require('../src/websocket/hyperliquidWs'), 'connect', () => {});
  t.mock.method(require('../src/services/wallet-purpose/notices'), 'sendPendingNotices', () => {});
  t.mock.method(require('../src/services/hedge.registry'), 'destroyAll', async () => { calls.push('hedges destroyed'); });
  const bots = require('../src/services/bot.registry');
  t.mock.method(bots, 'flushPendingStops', async () => {});
  t.mock.method(bots, 'destroyAll', async () => { calls.push('bots destroyed'); });
  const ws = require('../src/websocket/wsServer');
  const original = { ...ws };
  Object.assign(ws, { createWsServer: () => { calls.push('ws'); return {}; }, loadActiveUsers: async () => {} });
  const path = require.resolve('../src/bootstrap/infra');
  delete require.cache[path];
  const { bootstrapInfra } = require(path);
  t.after(() => { Object.assign(ws, original); delete require.cache[path]; });
  return { bootstrapInfra, calls };
}

test('arranca después de todos los bucles de coberturas y los demás servicios', async (t) => {
  const { bootstrapInfra, calls } = setup(t);
  await bootstrapInfra({});
  const order = calls.filter((call) => call.startsWith('start')).map((call) => call.slice(6));
  assert.deepEqual(order.slice(-2), ['lab/experiment-worker', 'lab/lab-retention']);
  for (const name of HEDGE_LOOPS) assert.ok(order.includes(name), name);
});

test('si el trabajador no arranca, el servidor sigue', async (t) => {
  const { bootstrapInfra, calls } = setup(t, { workerStart: () => { throw new Error('roto'); } });
  const infra = await bootstrapInfra({});
  assert.ok(calls.includes('start protected-pool-delta-neutral'));
  await infra.shutdown();
});

test('al apagar devuelve las pruebas sin retrasar a las coberturas, y se espera a que acabe', async (t) => {
  let finish;
  const { bootstrapInfra, calls } = setup(t, { workerStop: () => new Promise((resolve) => { finish = resolve; }) });
  const infra = await bootstrapInfra({});
  const done = infra.shutdown().then(() => calls.push('shutdown'));
  await new Promise((resolve) => { setTimeout(resolve, 30); });
  for (const name of HEDGE_LOOPS) assert.ok(calls.includes(`stop ${name}`), name);
  assert.ok(calls.includes('hedges destroyed') && calls.includes('bots destroyed'));
  assert.equal(calls.includes('shutdown'), false);
  finish();
  await done;
  assert.deepEqual(calls.slice(-2), ['worker stopped', 'shutdown']);
});

test('un fallo al parar el trabajador no corta el apagado', async (t) => {
  const { bootstrapInfra, calls } = setup(t, { workerStop: async () => { throw new Error('sin base'); } });
  await (await bootstrapInfra({})).shutdown();
  assert.ok(calls.includes('bots destroyed'));
});

test('las pruebas se devuelven antes de esperar al HTTP, y al final solo se aguarda a que acabe', async (t) => {
  let finish;
  const { bootstrapInfra, calls } = setup(t, { workerStop: () => new Promise((resolve) => { finish = resolve; }) });
  const infra = await bootstrapInfra({});
  assert.equal(infra.beforeDrain(), undefined, 'no hay nada que esperar');
  assert.deepEqual(calls.filter((call) => call.startsWith('stop')), ['stop lab/experiment-worker'], 'las coberturas siguen');
  const done = infra.shutdown().then(() => calls.push('shutdown'));
  await new Promise((resolve) => { setTimeout(resolve, 30); });
  assert.equal(calls.includes('shutdown'), false);
  finish();
  await done;
  assert.equal(calls.filter((call) => call === 'stop lab/experiment-worker').length, 1);
});

// Revision 2, N-1: el servidor migra al arrancar, antes de cualquier bucle o
// socket, e index.js no escucha HTTP hasta que bootstrapInfra termina. El
// `npm run migrate` del final del despliegue no aplica nada nuevo.
test('migra antes de abrir el socket o arrancar ningun bucle', async (t) => {
  const { bootstrapInfra, calls } = setup(t);
  await bootstrapInfra({});
  assert.equal(calls[0], 'migrated');
});

test('si la migracion falla, no arranca nada y el arranque falla', async (t) => {
  const { bootstrapInfra, calls } = setup(t, { initSchema: async () => { throw new Error('lock timeout'); } });
  await assert.rejects(bootstrapInfra({}), /lock timeout/);
  assert.deepEqual(calls, ['migrated']);
});

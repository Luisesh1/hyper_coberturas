/** Los avisos del laboratorio llegan solo a su dueño, y sin nada de la estrategia. */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { once } = require('node:events');
const WebSocket = require('ws');

const authService = require('../src/services/auth.service');
const hedgeRegistry = require('../src/services/hedge.registry');
const botRegistry = require('../src/services/bot.registry');
const hlWsClient = require('../src/websocket/hyperliquidWs');
const labEvents = require('../src/services/lab/lab-events');
const { createWsServer } = require('../src/websocket/wsServer');

const EXPERIMENT = {
  id: 5, userId: 1, strategyId: 2, versionId: 3, hypothesis: 'mi idea secreta', kind: 'single', config: { asset: 'BTC' },
  status: 'failed', createdAt: 1, startedAt: 2, finishedAt: 3,
};

test('lab_event va solo a los sockets de su dueño', async (t) => {
  t.mock.method(hlWsClient, 'subscribe', () => {});
  t.mock.method(hlWsClient, 'addSubscriber', () => () => {});
  t.mock.method(hedgeRegistry, 'onCreate', () => {});
  t.mock.method(botRegistry, 'onCreate', () => {});
  t.mock.method(authService, 'validateSessionToken', async (token) => ({ id: Number(token), role: 'user', name: 'u' }));
  const server = http.createServer();
  const wss = createWsServer(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const clients = [];
  t.after(() => { clients.forEach(({ socket }) => socket.terminate()); wss.close(); server.close(); });
  for (const user of [1, 1, 2]) {
    const socket = new WebSocket(`ws://127.0.0.1:${server.address().port}/ws?token=${user}`);
    const client = { user, socket, messages: [] };
    clients.push(client);
    socket.on('message', (data) => client.messages.push(JSON.parse(data)));
    await once(socket, 'message'); // connected
  }

  labEvents.publish('updated', EXPERIMENT, { id: 9, status: 'failed', errorCode: 'VALIDATION_ERROR', message: 'línea 3: const x' });
  await Promise.all(clients.slice(0, 2).map(({ socket }) => once(socket, 'message')));
  await new Promise((resolve) => { setTimeout(resolve, 50); });
  const received = clients.map(({ messages }) => messages.filter(({ type }) => type === 'lab_event'));
  assert.deepEqual(received.map((list) => list.length), [1, 1, 0]);
  assert.deepEqual(received[0][0], {
    type: 'lab_event',
    event: 'updated',
    experiment: { id: 5, strategyId: 2, versionId: 3, kind: 'single', status: 'failed', createdAt: 1, startedAt: 2, finishedAt: 3 },
    run: { id: 9, status: 'failed', errorCode: 'VALIDATION_ERROR', waiting: null, reason: null },
  });
});

test('un oyente que falla no llega a quien publica', (t) => {
  t.after(labEvents.subscribe(() => { throw new Error('socket roto'); }));
  labEvents.publish('created', EXPERIMENT);
});

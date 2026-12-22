/** El aviso de fills nuevos, o de un bot editado, llega solo al dueño del bot, sin los fills. */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { once } = require('node:events');
const WebSocket = require('ws');

const authService = require('../src/services/auth.service');
const hedgeRegistry = require('../src/services/hedge.registry');
const botRegistry = require('../src/services/bot.registry');
const botFills = require('../src/services/lab/bot-fills.service');
const botOperations = require('../src/services/lab/bot-operations.service');
const hlWsClient = require('../src/websocket/hyperliquidWs');
const { createWsServer } = require('../src/websocket/wsServer');

test('bot_operations va solo a los sockets del dueño del bot', async (t) => {
  t.mock.method(hlWsClient, 'subscribe', () => {});
  t.mock.method(hlWsClient, 'addSubscriber', () => () => {});
  t.mock.method(hedgeRegistry, 'onCreate', () => {});
  t.mock.method(botRegistry, 'onCreate', () => {});
  t.mock.method(authService, 'validateSessionToken', async (token) => ({ id: Number(token), role: 'user', name: 'u' }));
  const listeners = [];
  t.mock.method(botFills, 'onStored', (listener) => { listeners.push(listener); return () => {}; });
  const changes = [];
  t.mock.method(botOperations, 'onChanged', (listener) => { changes.push(listener); return () => {}; });
  const server = http.createServer();
  const wss = createWsServer(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const clients = [];
  t.after(() => { clients.forEach(({ socket }) => socket.terminate()); wss.close(); server.close(); });
  for (const user of [1, 2]) {
    const socket = new WebSocket(`ws://127.0.0.1:${server.address().port}/ws?token=${user}`);
    const client = { socket, messages: [] };
    clients.push(client);
    socket.on('message', (data) => client.messages.push(JSON.parse(data)));
    await once(socket, 'message'); // connected
  }

  assert.equal(listeners.length, 1);
  listeners[0]({ userId: 1, botId: 7 });
  await once(clients[0].socket, 'message');
  await new Promise((resolve) => { setTimeout(resolve, 50); });
  const received = clients.map(({ messages }) => messages.filter(({ type }) => type === 'bot_operations'));
  assert.deepEqual(received, [[{ type: 'bot_operations', botId: 7 }], []]);

  // Editado: también solo al dueño.
  assert.equal(changes.length, 1);
  changes[0]({ userId: 2, botId: 9 });
  await once(clients[1].socket, 'message');
  await new Promise((resolve) => { setTimeout(resolve, 50); });
  const afterEdit = clients.map(({ messages }) => messages.filter(({ type }) => type === 'bot_operations').map(({ botId }) => botId));
  assert.deepEqual(afterEdit, [[7], [9]]);
});

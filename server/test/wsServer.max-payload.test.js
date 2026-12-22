/**
 * Un mensaje enorme cierra solo la conexion que lo manda (antes de parsearlo
 * y aunque no se haya autenticado); el resto sigue igual.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { once } = require('node:events');
const jwt = require('jsonwebtoken');
const WebSocket = require('ws');

const authService = require('../src/services/auth.service');
const hedgeRegistry = require('../src/services/hedge.registry');
const botRegistry = require('../src/services/bot.registry');
const hlWsClient = require('../src/websocket/hyperliquidWs');
const { createWsServer } = require('../src/websocket/wsServer');

// El mensaje legitimo mas grande del cliente: `auth` con el token de una
// persona con usuario (100) y nombre (255) al maximo de la tabla, en UTF-8 de 3 bytes.
const BIGGEST_TOKEN = jwt.sign(
  { userId: 123456, username: '€'.repeat(100), name: '€'.repeat(255), role: 'superuser', tv: 999999 },
  'x'.repeat(64),
  { expiresIn: '7d' },
);

async function startServer(t) {
  t.mock.method(hlWsClient, 'subscribe', () => {});
  t.mock.method(hlWsClient, 'addSubscriber', () => () => {});
  t.mock.method(hedgeRegistry, 'onCreate', () => {});
  t.mock.method(botRegistry, 'onCreate', () => {});
  t.mock.method(authService, 'validateSessionToken', async () => ({ id: 1, role: 'user', name: 'u' }));
  const server = http.createServer();
  const wss = createWsServer(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const sockets = [];
  t.after(() => { sockets.forEach((s) => s.terminate()); wss.close(); server.close(); });
  const open = async () => {
    const socket = new WebSocket(`ws://127.0.0.1:${server.address().port}/ws`);
    socket.on('error', () => {});
    sockets.push(socket);
    await once(socket, 'open');
    return socket;
  };
  return { open };
}

const nextMessage = async (socket) => JSON.parse((await once(socket, 'message'))[0]);

test('el auth mas grande que puede mandar el cliente pasa', async (t) => {
  const { open } = await startServer(t);
  const socket = await open();
  socket.send(JSON.stringify({ type: 'auth', token: BIGGEST_TOKEN }));
  assert.equal((await nextMessage(socket)).type, 'connected');
});

test('un mensaje enorme cierra esa conexion (1009) y las demas siguen', async (t) => {
  const { open } = await startServer(t);
  const healthy = await open();
  healthy.send(JSON.stringify({ type: 'auth', token: 'ok' }));
  assert.equal((await nextMessage(healthy)).type, 'connected');

  for (const authenticate of [false, true]) {
    const attacker = await open();
    if (authenticate) {
      attacker.send(JSON.stringify({ type: 'auth', token: 'ok' }));
      assert.equal((await nextMessage(attacker)).type, 'connected');
    }
    const replies = [];
    attacker.on('message', (data) => replies.push(JSON.parse(data)));
    const closed = once(attacker, 'close');
    attacker.send(JSON.stringify({ type: 'ping', pad: 'x'.repeat(1024 * 1024) }));
    const [code] = await closed;
    assert.equal(code, 1009, `autenticado=${authenticate}`);
    assert.deepEqual(replies, [], 'no se llega a parsear ni a contestar');
  }

  assert.equal(healthy.readyState, WebSocket.OPEN);
  healthy.send(JSON.stringify({ type: 'ping' }));
  assert.equal((await nextMessage(healthy)).type, 'pong');
});

test('un mensaje enorme se anota como aviso, no como error', async (t) => {
  const logger = require('../src/services/logger.service');
  const warns = t.mock.method(logger, 'warn', () => {});
  const errors = t.mock.method(logger, 'error', () => {});
  const { open } = await startServer(t);
  const attacker = await open();
  const closed = once(attacker, 'close');
  attacker.send('x'.repeat(64 * 1024));
  await closed;
  await new Promise((resolve) => { setImmediate(resolve); });
  assert.deepEqual(errors.mock.calls.map(({ arguments: [message] }) => message).filter((m) => m.startsWith('ws_')), []);
  const warned = warns.mock.calls.find(({ arguments: [message] }) => message === 'ws_client_error');
  assert.ok(warned, 'se anota');
  assert.equal(warned.arguments[1].code, 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH');
});

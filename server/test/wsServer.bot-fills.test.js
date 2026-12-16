/** Las ejecuciones de los bots por WebSocket: de quién son lo decide el servidor, y no pasan por las coberturas. */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { EventEmitter } = require('events');

const hedgeRegistry = require('../src/services/hedge.registry');
const botRegistry = require('../src/services/bot.registry');
const botFills = require('../src/services/lab/bot-fills.service');
const accountsService = require('../src/services/hyperliquid-accounts.service');
const hlWsClient = require('../src/websocket/hyperliquidWs');
const { createWsServer } = require('../src/websocket/wsServer');

const addressOf = (accountId) => `0x${String(accountId).padStart(40, 'a')}`;

function setup(t, { subscriptions = [] } = {}) {
  const state = { ingested: [], synced: [], hedgeFills: [], subscriptions: [...subscriptions] };
  const hedge = { onFill: (fill) => state.hedgeFills.push(fill) };
  const patches = [
    [hlWsClient, {
      subscriptions: state.subscriptions,
      subscribe: (subscription) => { state.subscriptions.push(subscription); },
      addSubscriber: (callback) => { state.emit = callback; return () => {}; },
    }],
    [hedgeRegistry, { onCreate: () => {}, get: () => hedge, getAll: () => [hedge] }],
    [botRegistry, { onCreate: (callback) => { state.addBot = callback; } }],
    [botFills, { ingestFills: async (args) => { state.ingested.push(args); }, requestSync: (account) => { state.synced.push(account); } }],
    [accountsService, { getAccount: async (_userId, accountId) => ({ address: addressOf(accountId).toUpperCase().replace('0X', '0x') }) }],
  ].map(([target, replacement]) => {
    const original = Object.fromEntries(Object.keys(replacement).map((name) => [name, target[name]]));
    Object.assign(target, replacement);
    return () => Object.assign(target, original);
  });
  const server = http.createServer();
  const wss = createWsServer(server);
  t.after(() => { wss.close(); server.close(); patches.forEach((restore) => restore()); });
  state.bot = async (userId, accountId) => {
    const runtime = Object.assign(new EventEmitter(), { userId, bot: { accountId, status: 'active' } });
    state.addBot(runtime);
    await new Promise(setImmediate);
    return runtime;
  };
  state.followed = () => state.subscriptions.filter(({ type }) => type === 'userFills').map(({ user }) => user);
  return state;
}

test('los fills de la wallet de un bot van a su cuenta y nunca a las coberturas', async (t) => {
  const s = setup(t);
  await s.bot(7, 70);
  assert.deepEqual(s.followed(), [addressOf(70)]);
  assert.deepEqual(s.synced, [{ userId: 7, accountId: 70 }], 'al arrancar se repasan');
  const fills = [{ oid: 1 }];
  s.emit({ channel: 'userFills', data: { isSnapshot: true, user: addressOf(70).toUpperCase(), userId: 99, fills } });
  assert.deepEqual(s.ingested, [{ userId: 7, accountId: 70, fills }]);
  s.emit({ channel: 'userFills', data: { user: addressOf(71), fills } });
  s.emit({ channel: 'userFills', data: { fills } });
  s.emit({ channel: 'userFills' });
  assert.deepEqual([s.ingested.length, s.hedgeFills.length], [1, 0]);
});

test('al activarse en otra cuenta, se sigue la nueva', async (t) => {
  const s = setup(t);
  const runtime = await s.bot(7, 70);
  runtime.bot.accountId = 71;
  runtime.emit('status', { status: 'paused' });
  runtime.emit('status', { status: 'active' });
  runtime.emit('status', { status: 'active' });
  await new Promise(setImmediate);
  assert.deepEqual(s.followed(), [addressOf(70), addressOf(71)]);
});

test('los bots no ocupan el sitio de las coberturas: como mucho tres wallets, y ninguna si ya hay siete', async (t) => {
  const s = setup(t);
  for (const accountId of [1, 2, 3, 4]) await s.bot(1, accountId);
  assert.equal(s.followed().length, 3);
  const hedges = Array.from({ length: 7 }, (_, i) => ({ type: 'orderUpdates', user: addressOf(100 + i) }));
  const busy = setup(t, { subscriptions: hedges });
  await busy.bot(1, 1);
  assert.deepEqual([busy.followed(), busy.synced.length], [[], 1]);
});

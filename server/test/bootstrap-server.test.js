const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const { createRequestTracker, startHttpServer } = require('../src/bootstrap/server');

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

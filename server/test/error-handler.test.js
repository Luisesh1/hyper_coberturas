const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// El modo producción se fija al cargar la configuración: hace falta otro proceso.
const SCRIPT = `
  const { errorHandler } = require('./src/middleware/errorHandler');
  const { RunnerRequeueError, RunnerUnavailableError, ConfigError } = require('./src/errors/app-error');
  const answer = (error) => {
    const res = { status(code) { this.code = code; return this; }, json(body) { this.body = body; } };
    errorHandler(error, { method: 'POST', path: '/x' }, res, () => {});
    return { status: res.code, body: res.body };
  };
  console.log('RESULT' + JSON.stringify([
    new RunnerUnavailableError(undefined, { cause: 'ECONNREFUSED' }),
    new RunnerUnavailableError('connect /run/strategy/runner.sock', { status: 503 }),
    new RunnerUnavailableError(undefined, { status: 503 }, 'killed'),
    new RunnerUnavailableError('La máquina está muy ocupada y el script no ha podido terminar.', { status: 503 }, 'busy'),
    new RunnerRequeueError(),
    new Error('password=secreta'),
    new ConfigError('HL_API_URL interna'),
    Object.assign(new Error('fallo del proveedor'), { status: 502, code: 'EXTERNAL_SERVICE_ERROR' }),
  ].map(answer)));
`;

test('en producción solo se explica que el ejecutor no está; los demás 5xx siguen ocultos', () => {
  const child = spawnSync(process.execPath, ['-e', SCRIPT], {
    cwd: path.join(__dirname, '..'),
    encoding: 'utf8',
    env: {
      ...process.env,
      NODE_ENV: 'production',
      JWT_SECRET: 'x'.repeat(64),
      SETTINGS_ENCRYPTION_KEY: 'y'.repeat(64),
      DATABASE_URL: 'postgresql://nadie@127.0.0.1:9/nada',
      CLIENT_URL: 'https://ejemplo.test',
      STRATEGY_RUNNER_MODE: 'socket',
      HL_API_URL: 'https://api.hyperliquid.xyz',
      HL_WS_URL: 'wss://api.hyperliquid.xyz/ws',
      HL_NETWORK: '',
    },
  });
  assert.equal(child.status, 0, child.stderr);
  const answers = JSON.parse(child.stdout.split('\n').find((line) => line.startsWith('RESULT')).slice(6));
  const [down, internal, killed, busy, requeued, ...hidden] = answers;
  for (const { status, body } of [down, internal, killed, busy, requeued]) {
    assert.equal(status, 503);
    assert.doesNotMatch(JSON.stringify(body), /ECONNREFUSED|sock|details|stack/);
  }
  // Cada caso con su código: quien muestra el texto por código no dice «no responde» a todo.
  assert.deepEqual([down, internal, killed, busy, requeued].map(({ body }) => body.code), [
    'RUNNER_UNAVAILABLE', 'RUNNER_UNAVAILABLE', 'RUNNER_KILLED', 'RUNNER_BUSY', 'RUNNER_REQUEUE',
  ]);
  assert.match(down.body.error, /Vuelve a intentarlo en unos minutos/);
  assert.equal(internal.body.error, down.body.error);
  assert.match(killed.body.error, /memoria/);
  assert.match(busy.body.error, /muy ocupada/);
  assert.match(requeued.body.error, /le falta memoria/);
  for (const { status, body } of hidden) {
    assert.ok(status >= 500);
    assert.equal(body.error, 'Error interno del servidor');
    assert.equal(body.details, undefined);
  }
});

test('fuera de producción, un script muerto o sin máquina también lleva su código', () => {
  const { errorHandler } = require('../src/middleware/errorHandler');
  const { RunnerUnavailableError } = require('../src/errors/app-error');
  const answer = (error) => {
    const res = { status(code) { this.code = code; return this; }, json(body) { this.body = body; } };
    errorHandler(error, { method: 'POST', path: '/x' }, res, () => {});
    return res.body;
  };
  assert.equal(answer(new RunnerUnavailableError('No se pudo ejecutar el script', { cause: 'SIGKILL' }, 'killed')).code, 'RUNNER_KILLED');
  assert.equal(answer(new RunnerUnavailableError(undefined, null, 'busy')).code, 'RUNNER_BUSY');
});

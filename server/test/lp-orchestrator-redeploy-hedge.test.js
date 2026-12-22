const test = require('node:test');
const assert = require('node:assert/strict');

const { createRedeployHedgeAdapter } = require('../src/services/lp-orchestrator/redeploy-hedge');

/**
 * Interfaz con la cobertura durante un redespliegue v3. La rama de la
 * cobertura la implementa; hasta entonces el adaptador solo deja constancia y
 * valida lo que recibe, para que el contrato no se degrade en silencio.
 */

function makeLogger() {
  const lines = [];
  return { lines, info: (msg, data) => lines.push({ msg, data }), warn: () => {}, error: () => {} };
}

test('markRedeploying registra la marca y dice que todavía no se aplica', async () => {
  const logger = makeLogger();
  const hedge = createRedeployHedgeAdapter({ logger });
  const out = await hedge.markRedeploying(42, {
    operationId: 5, released: { amount0Raw: '1', amount1Raw: '2' }, since: 1000,
  });
  assert.deepEqual(out, { applied: false, reason: 'hedge_interface_pending' });
  assert.deepEqual(logger.lines, [{
    msg: 'lp_redeploy_hedge_mark',
    data: { protectedPoolId: 42, operationId: 5, released: { amount0Raw: '1', amount1Raw: '2' }, since: 1000 },
  }]);
});

test('clearRedeploying registra el desenlace', async () => {
  const logger = makeLogger();
  const hedge = createRedeployHedgeAdapter({ logger });
  const out = await hedge.clearRedeploying(42, { operationId: 5, outcome: 'abandoned' });
  assert.deepEqual(out, { applied: false, reason: 'hedge_interface_pending' });
  assert.deepEqual(logger.lines, [{
    msg: 'lp_redeploy_hedge_clear', data: { protectedPoolId: 42, operationId: 5, outcome: 'abandoned' },
  }]);
});

test('rechaza llamadas que no cumplen el contrato', async () => {
  const hedge = createRedeployHedgeAdapter({ logger: makeLogger() });
  await assert.rejects(() => hedge.markRedeploying(null, { operationId: 5, released: {}, since: 1 }), /protectedPoolId/);
  await assert.rejects(() => hedge.markRedeploying(42, { released: {}, since: 1 }), /operationId/);
  await assert.rejects(() => hedge.clearRedeploying(42, { operationId: 5, outcome: 'otro' }), /outcome/);
});

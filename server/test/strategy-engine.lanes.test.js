/** Lo que pide un agente va a su carril, nunca al hueco de lo que la persona tiene en pantalla. */
const test = require('node:test');
const assert = require('node:assert/strict');

const client = require('../src/strategy-runner/client');
const { assertJob } = require('../src/strategy-runner/run-job');
const { runAsAgent } = require('../src/services/agent-work');

const sent = [];
// Antes de cargar el servicio: toma runJob al cargarse.
client.runJob = async (job) => { sent.push(job); return { contract: 'v2', data: {}, params: {}, plots: [] }; };
const strategyEngine = require('../src/services/strategy-engine.service');

const AGENT = { userId: 1, grantId: 7 };

test('describir el código de un agente va al carril agent; el de la persona, al interactivo', async () => {
  sent.length = 0;
  await strategyEngine.describeStrategy({ source: 'x' });
  await runAsAgent(AGENT, () => strategyEngine.describeStrategy({ source: 'x' }));
  await runAsAgent(AGENT, () => strategyEngine.validateStrategy({ source: 'x', context: {} }));
  // Un carril pedido a propósito, como el de la cola, se respeta.
  await runAsAgent(AGENT, () => strategyEngine.describeStrategy({ source: 'x', lane: 'batch' }));
  assert.deepEqual(sent.map(({ type, lane }) => `${type}:${lane}`), [
    'describe:interactive', 'describe:agent', 'validate:agent', 'describe:batch',
  ]);
});

test('el carril agent acepta describir, pero no backtests', () => {
  for (const type of ['validate', 'analyze', 'indicator', 'describe']) {
    assert.doesNotThrow(() => assertJob({ type, lane: 'agent', timeoutMs: 1_500 }), type);
  }
  assert.throws(() => assertJob({ type: 'backtest', lane: 'agent', timeoutMs: 1_500 }), /carril agent/);
});

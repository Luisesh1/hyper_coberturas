/** El motor con la estrategia en este mismo proceso: mismos mensajes, sin aislamiento. */
const core = require('../../src/services/strategy-engine.core');
const { createStrategyClient } = require('../../src/strategy-runner/strategy-client');
const { createStrategyHost } = require('../../src/strategy-runner/strategy-host');

/** `onMessage` ve cada mensaje que recibe la estrategia. */
function createAsk({ onMessage } = {}) {
  const handle = createStrategyHost();
  return createStrategyClient(async (line) => {
    onMessage?.(JSON.parse(line));
    return Buffer.from(await handle(line));
  });
}

const run = (job) => (payload, options) => job(payload, createAsk(options));

module.exports = {
  createAsk,
  runBacktest: run(core.runBacktest),
  runDescription: run(core.runDescription),
  runValidation: run(core.runValidation),
};

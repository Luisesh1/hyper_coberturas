/**
 * Contrato de un código y lo que declara (`data`, `params`, `plots`). Lo dice el
 * ejecutor aislado, que tiene que cargar el módulo: solo se le pregunta si el código
 * nombra `onBar`, sin el que no puede ser v2.
 */
const { createHash } = require('node:crypto');
const strategyEngine = require('../strategy-engine.service');
const { LEGACY_DEFINITION } = require('../../strategy-runner/contract/params');

const MAX_CACHED = 50;
const cache = new Map(); // huella del código e indicadores → definición, de antigua a nueva

const keyOf = (source, indicators) => createHash('sha256')
  .update(JSON.stringify([source, indicators.map(({ slug, scriptSource }) => [slug, scriptSource])]))
  .digest('hex');

/** { contract: 'legacy' | 'v2', data, params, plots }. ValidationError si el módulo no vale. */
async function describeSource(source, indicators = []) {
  if (!/\bonBar\b/.test(source)) return LEGACY_DEFINITION;
  const key = keyOf(source, indicators);
  const cached = cache.get(key);
  if (cached) return cached;
  const definition = await strategyEngine.describeStrategy({ source, customIndicators: indicators });
  cache.set(key, definition);
  if (cache.size > MAX_CACHED) cache.delete(cache.keys().next().value);
  return definition;
}

/** El de una StrategyVersion. El contrato se fijó al guardarla. */
async function describeVersion({ contract, scriptSource, indicators }) {
  return contract === 'v2' ? describeSource(scriptSource, indicators) : LEGACY_DEFINITION;
}

module.exports = { describeSource, describeVersion };

/**
 * La guía y las plantillas de verdad (server/src/strategy-runner/contract/guide.js),
 * para que las pruebas del editor no copien una versión que se quede vieja.
 */
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const SERVER = '../../../../../server/src/strategy-runner/contract';
const { getStrategyGuide } = require(`${SERVER}/guide.js`);
const { readDefinition } = require(`${SERVER}/params.js`);
const { describeModule } = require(`${SERVER}/runtime-v2.js`);

export const GUIDE = getStrategyGuide();

/** Lo que respondería el servidor al describir `source` (solo plantillas de confianza). */
export function describeSource(source) {
  const module = { exports: {} };
  new Function('module', source)(module); // eslint-disable-line no-new-func
  return readDefinition(describeModule(module.exports));
}

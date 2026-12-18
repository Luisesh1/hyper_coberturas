/**
 * Lo que hace un agente (MCP) va detrás de lo que la persona tiene en pantalla: el
 * ejecutor y las velas lo leen de aquí, sin que cada servicio tenga que pasarlo.
 */
const { AsyncLocalStorage } = require('node:async_hooks');

const storage = new AsyncLocalStorage();

/** Ejecuta `fn` como trabajo del agente `{ userId, grantId }`. */
const runAsAgent = (agent, fn) => storage.run(agent, fn);

/** El agente que pidió lo que se está haciendo, o undefined si lo pidió la persona. */
const currentAgent = () => storage.getStore();

module.exports = { currentAgent, runAsAgent };

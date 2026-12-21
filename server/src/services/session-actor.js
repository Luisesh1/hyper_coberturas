/**
 * Quién actúa: una persona con sesión web. Solo lo crea el middleware de la sesión
 * (requireWebSession); un servicio que exige una persona (aprobar el paso a real)
 * lo comprueba con isWebPerson y rechaza cualquier otra cosa, también un objeto con
 * los mismos campos.
 *
 * Un token de aplicación (MCP/OAuth) nunca llega aquí: no es una sesión y authenticate
 * responde 401 en todas las rutas de /api (mcp-shadow-live.test.js lo prueba con un
 * token real y todos los permisos). Si alguna vez lo fuera, requireWebSession y esta
 * comprobación son la segunda y la tercera barrera.
 */
const minted = new WeakSet();

function mintWebPerson(userId) {
  const actor = Object.freeze({ kind: 'person', via: 'web_session', userId });
  minted.add(actor);
  return actor;
}

const isWebPerson = (actor, userId) => minted.has(actor) && actor.userId === userId;

module.exports = { isWebPerson, mintWebPerson };

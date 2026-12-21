/**
 * Quién actúa: una persona con sesión web. Solo lo crea el middleware de la sesión
 * (requireWebSession); un servicio que exige una persona (aprobar el paso a real)
 * lo comprueba con isWebPerson y rechaza cualquier otra cosa, también un objeto con
 * los mismos campos.
 *
 * TODO(merge fase 3): un token de MCP/OAuth nunca llega aquí. Su middleware pone
 * `req.user.tokenId` (o `req.auth.kind = 'token'`) y requireWebSession responde 401;
 * añadir la prueba con un token real en live-requests.test.js.
 */
const minted = new WeakSet();

function mintWebPerson(userId) {
  const actor = Object.freeze({ kind: 'person', via: 'web_session', userId });
  minted.add(actor);
  return actor;
}

const isWebPerson = (actor, userId) => minted.has(actor) && actor.userId === userId;

module.exports = { isWebPerson, mintWebPerson };

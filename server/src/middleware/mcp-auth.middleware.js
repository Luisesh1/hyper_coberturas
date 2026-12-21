const config = require('../config');
const service = require('../services/agent-oauth.service');

/**
 * Valor de WWW-Authenticate: dónde se pide acceso y con qué permisos. Sirve también
 * para el `_meta["mcp/www_authenticate"]` de una herramienta sin permiso suficiente.
 */
function buildChallenge({ scopes = ['read'], error, description } = {}) {
  const parts = [`resource_metadata="${config.agentOauth.resourceMetadataUrl}"`, `scope="${scopes.join(' ')}"`];
  if (error) parts.push(`error="${error}"`);
  if (description) parts.push(`error_description="${description}"`);
  return `Bearer ${parts.join(', ')}`;
}

/** El agente del token de la cabecera, o null. Una sesión web no vale. */
async function findAgent(req) {
  const [, raw] = /^Bearer +(\S+)$/i.exec(req.headers.authorization || '') || [];
  return raw ? service.verifyAccessToken(raw) : null;
}

/** 401 con lo que necesita el cliente para pedir acceso. */
function sendUnauthorized(req, res) {
  const problem = req.headers.authorization && { error: 'invalid_token', description: 'The access token is not valid or has expired' };
  res.set('WWW-Authenticate', buildChallenge(problem || {}));
  return res.status(401).json(problem
    ? { error: problem.error, error_description: problem.description }
    : { error: 'unauthorized', error_description: 'Authentication is required' });
}

/**
 * Exige un token de agente en la cabecera y deja `req.agent`. `onRejected(req, res)`
 * puede responder a un rechazo en lugar del 401; si devuelve false, sigue el 401.
 */
function requireAgent({ onRejected = () => false } = {}) {
  return async (req, res, next) => {
    let agent;
    try {
      agent = await findAgent(req);
    } catch (error) {
      return next(error); // un fallo nuestro no es un token malo
    }
    if (agent) {
      req.agent = agent;
      return next();
    }
    return (await onRejected(req, res)) || sendUnauthorized(req, res);
  };
}

module.exports = { buildChallenge, requireAgent };

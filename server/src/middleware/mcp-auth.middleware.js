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

/** Exige un token de agente en la cabecera y deja `req.agent`. Una sesión web no vale. */
async function requireAgent(req, res, next) {
  const [, raw] = /^Bearer +(\S+)$/i.exec(req.headers.authorization || '') || [];
  try {
    const agent = raw ? await service.verifyAccessToken(raw) : null;
    if (agent) {
      req.agent = agent;
      return next();
    }
  } catch (error) {
    return next(error); // un fallo nuestro no es un token malo
  }
  const problem = req.headers.authorization && { error: 'invalid_token', description: 'The access token is not valid or has expired' };
  res.set('WWW-Authenticate', buildChallenge(problem || {}));
  return res.status(401).json(problem
    ? { error: problem.error, error_description: problem.description }
    : { error: 'unauthorized', error_description: 'Authentication is required' });
}

module.exports = { buildChallenge, requireAgent };

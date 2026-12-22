/**
 * auth.middleware.js
 *
 * Middlewares de autenticación y autorización JWT.
 *
 * authenticate        — verifica el token y agrega req.user
 * requireSuperuser    — solo permite acceso a superusers
 * requireSelfOrSuper  — permite al propio usuario o a superusers
 * requireWebSession   — solo una persona con sesión web (req.actor); un token, 401
 */

const jwt    = require('jsonwebtoken');
const authService = require('../services/auth.service');
const { AuthError, ForbiddenError } = require('../errors/app-error');
const { mintWebPerson } = require('../services/session-actor');

function extractToken(req) {
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Bearer ')) return auth.slice(7);
  return null;
}

async function authenticate(req, res, next) {
  const token = extractToken(req);
  if (!token) {
    return next(new AuthError('Token requerido'));
  }

  try {
    req.user = await authService.validateSessionToken(token);
    // Aquí solo entran sesiones de la web (el JWT de entrar). Los tokens de una
    // aplicación conectada no son JWT de sesión: van por /mcp, con su middleware.
    req.auth = Object.freeze({ kind: 'session' });
    next();
  } catch (err) {
    if (err instanceof AuthError) {
      return next(err);
    }
    if (err instanceof jwt.JsonWebTokenError || err instanceof jwt.TokenExpiredError) {
      return next(new AuthError('Token inválido o expirado'));
    }
    return next(new AuthError('Sesión inválida'));
  }
}

function requireSuperuser(req, res, next) {
  if (req.user?.role !== 'superuser') {
    return next(new ForbiddenError('Acceso restringido a superusuarios'));
  }
  next();
}

// Permite al propio usuario (por :id) o a superusers
function requireSelfOrSuper(req, res, next) {
  const targetId = parseInt(req.params.id, 10);
  if (req.user?.role === 'superuser' || req.user?.userId === targetId) {
    return next();
  }
  return next(new ForbiddenError('Sin permisos para esta operación'));
}

/**
 * Lo que solo puede hacer una persona en la web, como aprobar que una estrategia
 * opere con dinero real. Con un token de aplicación, 401.
 */
function requireWebSession(req, res, next) {
  if (req.auth?.kind !== 'session' || !req.user?.userId) {
    return next(new AuthError('Esto solo se puede hacer con tu sesión en la web, no con una clave de aplicación'));
  }
  req.actor = mintWebPerson(req.user.userId);
  next();
}

module.exports = { authenticate, requireSuperuser, requireSelfOrSuper, requireWebSession };

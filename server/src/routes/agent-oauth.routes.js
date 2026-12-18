/**
 * Acceso de agentes.
 * - oauthRouter: lo que usa la aplicación (/.well-known/oauth-*, /oauth/*). Público.
 * - accessRouter: lo que usa la persona en la web (/api/agent-access). Exige sesión.
 */
const express = require('express');
const { rateLimit } = require('express-rate-limit');
const asyncHandler = require('../middleware/async-handler');
const { authenticate } = require('../middleware/auth.middleware');
const { requestContext } = require('../middleware/request-context.middleware');
const { requestLogger } = require('../middleware/request-logger.middleware');
const { validate } = require('../middleware/validate.middleware');
const { requireIntParam } = require('../middleware/parse-params');
const { consentDecisionSchema, consentSchema } = require('../schemas/agent-oauth.schema');
const service = require('../services/agent-oauth.service');
const logger = require('../services/logger.service');

const { OAuthError } = service;
const BODY_LIMIT = '16kb';

const ERROR_PAGE = `<!doctype html>
<html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>No se puede conectar</title>
<style>body{max-width:34rem;margin:0 auto;padding:3rem 1.25rem;background:#0f1117;color:#e2e8f0;font:1rem/1.5 system-ui,sans-serif}h1{font-size:1.4rem;line-height:1.2}</style></head>
<body><h1>No se puede conectar esta aplicación</h1>
<p>La petición no es válida o la aplicación no está registrada, así que no se ha compartido nada.</p>
<p>Quita la conexión en la aplicación y vuelve a añadirla.</p></body></html>`;

const tooMany = { error: 'temporarily_unavailable', error_description: 'Too many requests, try again later' };
const OAUTH_PATHS = ['/oauth', '/.well-known/oauth-protected-resource', '/.well-known/oauth-authorization-server'];

/**
 * En vez del general, cuyo aviso no tiene el formato de OAuth: el cliente oficial lo
 * tomaría por un fallo del servidor y, al renovar, volvería a pedir permiso a la persona.
 */
const oauthLimiter = rateLimit({
  windowMs: 60_000, max: 120, standardHeaders: true, legacyHeaders: false, message: tooMany,
});

const registerLimiter = rateLimit({
  windowMs: 60 * 60_000,
  max: 20,
  // Una sola conexión IPv6 suele tener un /48 entero: por /56 bastaría con 50 para llenar el máximo.
  ipv6Subnet: 48,
  standardHeaders: true,
  legacyHeaders: false,
  message: tooMany,
});

const noStore = (_req, res, next) => {
  res.set({ 'Cache-Control': 'no-store', Pragma: 'no-cache' });
  next();
};

/** Los parámetros de la URL: un texto, o una lista si se repite. */
function readQuery(req) {
  const query = new URL(req.originalUrl, 'http://localhost').searchParams;
  return Object.fromEntries(service.AUTHORIZE_PARAMS.filter((name) => query.has(name)).map((name) => {
    const values = query.getAll(name);
    return [name, values.length > 1 ? values : values[0]];
  }));
}

/** El formulario de /token y /revoke. Un parámetro repetido no vale (OAuth 2.1, 3.2). */
function readForm(req) {
  const form = { ...req.body };
  if (Object.values(form).some((value) => typeof value !== 'string')) throw new OAuthError('invalid_request', 'Parameters must not be repeated');
  return form;
}

const oauthRouter = express.Router();
oauthRouter.use(OAUTH_PATHS, requestContext, requestLogger, oauthLimiter);

oauthRouter.get(['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp'], (_req, res) => {
  res.json(service.protectedResourceMetadata());
});
oauthRouter.get('/.well-known/oauth-authorization-server', (_req, res) => {
  res.json(service.authorizationServerMetadata());
});

oauthRouter.get('/oauth/authorize', noStore, asyncHandler(async (req, res) => {
  res.set({
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
  });
  try {
    res.redirect(302, await service.startAuthorization(readQuery(req)));
  } catch (error) {
    if (!(error instanceof OAuthError)) throw error;
    // Sin una dirección de vuelta comprobada no se redirige, ni se repite nada de lo recibido.
    res.status(400).type('html').send(ERROR_PAGE);
  }
}));

oauthRouter.post('/oauth/register', noStore, registerLimiter, express.json({ limit: BODY_LIMIT }), asyncHandler(async (req, res) => {
  res.status(201).json(await service.registerClient(req.body));
}));

const form = express.urlencoded({ extended: false, limit: BODY_LIMIT });
oauthRouter.post('/oauth/token', noStore, form, asyncHandler(async (req, res) => {
  res.json(await service.exchangeToken(readForm(req)));
}));
oauthRouter.post('/oauth/revoke', noStore, form, asyncHandler(async (req, res) => {
  await service.revokeToken(readForm(req));
  res.status(200).end();
}));

oauthRouter.use('/oauth', (_req, res) => {
  res.status(404).json({ error: 'not_found', error_description: 'Unknown OAuth endpoint' });
});

// Formato de OAuth, sin contar nunca lo que falló por dentro.
// eslint-disable-next-line no-unused-vars
oauthRouter.use((err, req, res, _next) => {
  if (err instanceof OAuthError) {
    logger.warn('agent_oauth_error', { requestId: req.requestId, path: req.path, code: err.code });
    return res.status(err.status).json({ error: err.code, error_description: err.message });
  }
  const status = err.status >= 400 && err.status < 500 ? err.status : 500;
  if (status === 500) logger.error('agent_oauth_failed', { requestId: req.requestId, path: req.path, message: err.message });
  return res.status(status).json(status === 500
    ? { error: 'server_error', error_description: 'Something went wrong, try again later' }
    : { error: 'invalid_request', error_description: 'The request body is not valid' });
});

// ── Web ──────────────────────────────────────────────────────────────────────

const accessRouter = express.Router();
accessRouter.use(authenticate, noStore);

accessRouter.post('/consent', validate(consentSchema), asyncHandler(async (req, res) => {
  res.json({ success: true, data: await service.previewConsent(req.user, req.body.request) });
}));

accessRouter.post('/consent/decision', validate(consentDecisionSchema), asyncHandler(async (req, res) => {
  res.json({ success: true, data: await service.decideConsent(req.user, req.body) });
}));

accessRouter.get('/status', (_req, res) => {
  res.json({ success: true, data: service.accessStatus() });
});

accessRouter.get('/grants', asyncHandler(async (req, res) => {
  res.json({ success: true, data: await service.listGrants(req.user.userId) });
}));

accessRouter.delete('/grants/:id', asyncHandler(async (req, res) => {
  await service.revokeGrant(req.user.userId, requireIntParam(req, 'id'));
  res.json({ success: true, data: null });
}));

module.exports = { accessRouter, oauthRouter };

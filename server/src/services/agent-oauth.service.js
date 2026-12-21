const crypto = require('node:crypto');
const db = require('../db');
const config = require('../config');
const logger = require('./logger.service');
const repository = require('../repositories/agent-oauth.repository');
const { AppError, NotFoundError, ValidationError } = require('../errors/app-error');
const { cleanText } = require('../utils/pg-text');
const { isAllowedRedirect, isLoopback, isRegisteredRedirect } = require('../utils/oauth-redirects');

/**
 * OAuth 2.1 de los agentes: códigos con PKCE y tokens opacos que solo valen para /mcp.
 * Nada de aquí sirve como sesión web. Los mensajes de error van en inglés porque los
 * lee la aplicación; los de la pantalla de consentimiento, en español.
 */

const SCOPES = ['read', 'research', 'propose'];
// `propose`: pedir que una sombra pase a real (propose_live). Solo deja la solicitud: la
// aprueba la persona en la web. Ninguno deja crear ni activar un bot real.
const OFFERED_SCOPES = ['read', 'research', 'propose'];
const DEFAULT_SCOPES = ['read'];
// No es un permiso: pide renovar sin volver a preguntar, y aquí siempre se puede. ChatGPT
// y Claude solo lo piden, y solo renuevan sin volver a pedir permiso, si se anuncia.
const OFFLINE_ACCESS = 'offline_access';

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const CODE_TTL_MS = MINUTE_MS;
const ACCESS_TTL_MS = 60 * MINUTE_MS;
const REFRESH_TTL_MS = 30 * DAY_MS;
const CONSENT_TTL_MS = 10 * MINUTE_MS;
const UNUSED_CLIENT_TTL_MS = 7 * DAY_MS;
// Lo que hicieron los agentes: solo identificadores, y se guarda tres meses.
const AUDIT_RETENTION_MS = 90 * DAY_MS;
const PURGE_INTERVAL_MS = 60 * MINUTE_MS;
const MAX_REDIRECT_URIS = 10;
const MAX_NAME_LENGTH = 80;
// Registrarse es anónimo: sin un máximo, llenaría la base.
const MAX_UNUSED_CLIENTS = 1_000;
const CROWDED_CLIENT_TTL_MS = 60 * MINUTE_MS;
const MAX_REFRESHES_PER_HOUR = 30; // lo normal es una
const MAX_ROW_ID = 2_147_483_647;
const MAX_STATE_LENGTH = 2_048;

const AUTHORIZE_PARAMS = ['client_id', 'redirect_uri', 'response_type', 'scope', 'state', 'code_challenge', 'code_challenge_method', 'resource'];

/** Error con el formato de OAuth. `redirectTo`: se puede contar a la aplicación en su dirección. */
class OAuthError extends AppError {
  constructor(error, description, { status = 400, redirectTo = null } = {}) {
    super(description, { status, code: error });
    this.redirectTo = redirectTo;
  }
}

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');
const randomSecret = (prefix) => `${prefix}_${crypto.randomBytes(32).toString('base64url')}`;
const oauth = () => config.agentOauth;

function safeEqual(a, b) {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function requireEnabled() {
  if (!oauth().enabled) throw new NotFoundError('El acceso de agentes no está configurado en este servidor');
}

/** La misma dirección de /mcp. Solo se toleran mayúsculas en el esquema y el host. */
function isOurResource(value) {
  return typeof value === 'string' && URL.canParse(value) && new URL(value).href === oauth().resource;
}

// ── Metadatos ────────────────────────────────────────────────────────────────

function protectedResourceMetadata() {
  const { issuer, resource } = oauth();
  return { resource, authorization_servers: [issuer], scopes_supported: OFFERED_SCOPES, bearer_methods_supported: ['header'], resource_name: 'HyperCover' };
}

function authorizationServerMetadata() {
  const { issuer } = oauth();
  return {
    issuer,
    authorization_endpoint: `${issuer}/oauth/authorize`,
    token_endpoint: `${issuer}/oauth/token`,
    registration_endpoint: `${issuer}/oauth/register`,
    revocation_endpoint: `${issuer}/oauth/revoke`,
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: ['none'],
    revocation_endpoint_auth_methods_supported: ['none'],
    code_challenge_methods_supported: ['S256'],
    scopes_supported: [...OFFERED_SCOPES, OFFLINE_ACCESS],
    authorization_response_iss_parameter_supported: true,
  };
}

// ── Limpieza ─────────────────────────────────────────────────────────────────

let nextPurgeAt = 0;

async function purgeExpired(now = Date.now()) {
  await repository.purge({ expiredBefore: now - DAY_MS, unusedBefore: now - UNUSED_CLIENT_TTL_MS, auditBefore: now - AUDIT_RETENTION_MS });
}

/** Como mucho una vez por hora, y sin estropear la petición que la lanza. */
async function purgeIfDue(now) {
  if (now < nextPurgeAt) return;
  nextPurgeAt = now + PURGE_INTERVAL_MS;
  try {
    await purgeExpired(now);
  } catch (error) {
    logger.warn('agent_oauth_purge_failed', { error: error.message });
  }
}

// ── Registro ─────────────────────────────────────────────────────────────────

/**
 * Sin controles ni caracteres invisibles o de dirección, que permiten falsear el texto, y
 * con dos acentos por letra como mucho: muchos juntos tapan lo que hay alrededor.
 */
function cleanClientName(value) {
  const text = cleanText(typeof value === 'string' ? value : '')
    .replace(/\s+/g, ' ')
    .replace(/[\p{C}\p{Default_Ignorable_Code_Point}\u2800]/gu, '')
    .replace(/(\p{M}{2})\p{M}+/gu, '$1')
    .replace(/ +/g, ' ')
    .trim();
  const name = [...text].slice(0, MAX_NAME_LENGTH).join('').trim();
  return /[\p{L}\p{N}]/u.test(name) ? name : 'Aplicación sin nombre';
}

/** Si hay demasiadas sin usar, las de hace más de una hora dejan sitio a la nueva. */
async function assertRoomForClient(now) {
  if (await repository.countUnusedClients() < MAX_UNUSED_CLIENTS) return;
  await repository.deleteUnusedClients(now - CROWDED_CLIENT_TTL_MS);
  if (await repository.countUnusedClients() < MAX_UNUSED_CLIENTS) return;
  logger.warn('agent_oauth_clients_full', { max: MAX_UNUSED_CLIENTS });
  throw new OAuthError('temporarily_unavailable', 'Too many pending registrations, try again later', { status: 429 });
}

async function registerClient(metadata) {
  const uris = metadata?.redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0 || uris.length > MAX_REDIRECT_URIS
    || !uris.every((uri) => isAllowedRedirect(uri, oauth().redirectUris))) {
    throw new OAuthError('invalid_redirect_uri', 'Every redirect_uri must be one of the addresses this server allows');
  }
  const now = Date.now();
  await purgeIfDue(now);
  await assertRoomForClient(now);
  const client = { id: `hcc_${crypto.randomUUID()}`, name: cleanClientName(metadata.client_name), redirectUris: [...new Set(uris)], now };
  await repository.insertClient(client);
  logger.info('agent_oauth_client_registered', { clientId: client.id });
  // RFC 7591 permite cambiar lo pedido: aquí todas son públicas, sin secreto.
  return {
    client_id: client.id,
    client_id_issued_at: Math.floor(now / 1_000),
    client_name: client.name,
    redirect_uris: client.redirectUris,
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
    scope: OFFERED_SCOPES.join(' '),
  };
}

// ── Autorización ─────────────────────────────────────────────────────────────

/** Vuelta a la aplicación. `iss` va siempre, también con error (RFC 9207). */
function buildRedirect(redirectUri, params, state) {
  const url = new URL(redirectUri);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  if (state !== undefined) url.searchParams.set('state', state);
  url.searchParams.set('iss', oauth().issuer);
  return url.href;
}

/** Permisos pedidos, en orden y con los que implican, o null si alguno no se ofrece. */
function parseScopes(raw) {
  const asked = String(raw ?? '').split(' ').filter((scope) => scope && scope !== OFFLINE_ACCESS);
  if (asked.length === 0) return DEFAULT_SCOPES;
  if (!asked.every((scope) => OFFERED_SCOPES.includes(scope))) return null;
  return OFFERED_SCOPES.filter((scope) => asked.includes(scope) || scope === 'read');
}

/**
 * Comprueba una petición de autorización. `params` es un objeto con un texto por
 * parámetro o una lista si venía repetido. Mientras la aplicación y su dirección no
 * estén comprobadas, el error no lleva `redirectTo`: no se devuelve a nadie.
 */
async function validateAuthorization(params) {
  requireEnabled();
  const { client_id: clientId, redirect_uri: redirectUri, state } = params;
  const client = typeof clientId === 'string' ? await repository.getClient(cleanText(clientId)) : null;
  if (!client) throw new OAuthError('invalid_client', 'Unknown client');
  if (!isAllowedRedirect(redirectUri, oauth().redirectUris) || !isRegisteredRedirect(redirectUri, client.redirectUris)) {
    throw new OAuthError('invalid_redirect_uri', 'redirect_uri is not registered');
  }
  if (Array.isArray(state) || (state?.length ?? 0) > MAX_STATE_LENGTH) throw new OAuthError('invalid_request', 'state is not valid');

  const fail = (error, description) => {
    throw new OAuthError(error, description, { redirectTo: buildRedirect(redirectUri, { error, error_description: description }, state) });
  };
  const repeated = AUTHORIZE_PARAMS.find((name) => Array.isArray(params[name]));
  if (repeated) fail('invalid_request', `${repeated} must not be repeated`);
  if (!params.response_type) fail('invalid_request', 'response_type is required');
  if (params.response_type !== 'code') fail('unsupported_response_type', 'response_type must be code');
  if (params.code_challenge_method !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(params.code_challenge ?? '')) {
    fail('invalid_request', 'PKCE with code_challenge_method S256 is required');
  }
  if (!isOurResource(params.resource)) fail('invalid_target', 'resource must be the URL of this MCP server');
  const scopes = parseScopes(params.scope);
  if (!scopes) fail('invalid_scope', `Available scopes: ${OFFERED_SCOPES.join(' ')}`);
  return { client, redirectUri, state, scopes, codeChallenge: params.code_challenge };
}

/** A dónde va el navegador: a la pantalla de consentimiento o, con un error, a la aplicación. */
async function startAuthorization(params) {
  try {
    const { client, redirectUri, state, scopes, codeChallenge } = await validateAuthorization(params);
    const request = new URLSearchParams({
      response_type: 'code', client_id: client.id, redirect_uri: redirectUri, scope: scopes.join(' '),
      code_challenge: codeChallenge, code_challenge_method: 'S256', resource: oauth().resource,
      ...(state !== undefined && { state }),
    });
    // En la consulta y no en el fragmento: un portal de acceso delante de la web (Authelia) lo perdería.
    return `${oauth().consentUrl}?${request}`;
  } catch (error) {
    if (error.redirectTo) return error.redirectTo;
    throw error;
  }
}

// ── Consentimiento ───────────────────────────────────────────────────────────

/**
 * El justificante ata la aprobación a esta persona y a la petición exacta que vio, y
 * protege de CSRF. La clave es derivada: no vale para firmar sesiones ni al revés.
 */
function signConsent(userId, request, expiresAt, nonce) {
  const key = crypto.createHmac('sha256', config.jwt.secret).update('agent-consent-v1').digest();
  const content = [userId, request.client.id, request.redirectUri, request.scopes, request.codeChallenge, request.state ?? null, oauth().resource, expiresAt, nonce];
  return crypto.createHmac('sha256', key).update(JSON.stringify(content)).digest('base64url');
}

/** Como validateAuthorization, con el error en español para la pantalla. */
async function readConsentRequest(params) {
  try {
    return await validateAuthorization(params);
  } catch (error) {
    if (!(error instanceof OAuthError)) throw error;
    throw new ValidationError('La petición de acceso no es válida. Vuelve a la aplicación y conéctala otra vez.');
  }
}

async function previewConsent(user, params) {
  const request = await readConsentRequest(params);
  // Mientras la persona decide, la aplicación no cuenta como abandonada. Solo aquí, con
  // sesión: si bastara /oauth/authorize, cualquiera mantendría vivas mil sin usar y
  // nadie podría registrar otra.
  await repository.touchClient(request.client.id, Date.now());
  const expiresAt = Date.now() + CONSENT_TTL_MS;
  const nonce = crypto.randomBytes(16).toString('base64url');
  return {
    client: { name: request.client.name },
    redirect: { uri: request.redirectUri, host: new URL(request.redirectUri).host, isLocal: isLoopback(request.redirectUri) },
    scopes: request.scopes,
    user: { name: user.name, username: user.username },
    ticket: `${expiresAt}.${nonce}.${signConsent(user.userId, request, expiresAt, nonce)}`,
  };
}

/** { redirectTo } con el código o con el rechazo. */
async function decideConsent(user, { request: params, ticket, decision }) {
  const request = await readConsentRequest(params);
  const [expiresAt, nonce, signature] = String(ticket).split('.');
  if (!signature || !safeEqual(signature, signConsent(user.userId, request, Number(expiresAt), nonce))) {
    throw new ValidationError('Esta pantalla ya no corresponde a la petición. Vuelve a cargarla.');
  }
  const now = Date.now();
  if (Number(expiresAt) <= now) {
    throw new AppError('La petición ha estado abierta demasiado tiempo. Vuelve a cargarla.', { status: 400, code: 'CONSENT_EXPIRED' });
  }
  if (decision === 'deny') {
    return { redirectTo: buildRedirect(request.redirectUri, { error: 'access_denied', error_description: 'The user denied the request' }, request.state) };
  }
  const code = randomSecret('hck');
  try {
    await repository.insertCode({
      codeHash: sha256(code), consentHash: sha256(nonce), clientId: request.client.id, userId: user.userId, redirectUri: request.redirectUri,
      codeChallenge: request.codeChallenge, scopes: request.scopes, resource: oauth().resource, now, expiresAt: now + CODE_TTL_MS,
    });
  } catch (error) {
    if (error.code !== '23505') throw error;
    throw new AppError('Ya has respondido a esta petición. Si la aplicación no se conectó, empieza de nuevo desde ella.', { status: 409, code: 'CONSENT_ALREADY_USED' });
  }
  logger.info('agent_oauth_consent_approved', { userId: user.userId, clientId: request.client.id, scopes: request.scopes });
  return { redirectTo: buildRedirect(request.redirectUri, { code }, request.state) };
}

// ── Tokens ───────────────────────────────────────────────────────────────────

async function issueTokens(client, { grantId, grantScopes, scopes, now }) {
  const access = randomSecret('hca');
  const refresh = randomSecret('hcr');
  await repository.insertToken(client, { hash: sha256(access), grantId, kind: 'access', scopes, now, expiresAt: now + ACCESS_TTL_MS });
  await repository.insertToken(client, { hash: sha256(refresh), grantId, kind: 'refresh', scopes: grantScopes, now, expiresAt: now + REFRESH_TTL_MS });
  return { access_token: access, token_type: 'Bearer', expires_in: ACCESS_TTL_MS / 1_000, refresh_token: refresh, scope: scopes.join(' ') };
}

/** Se llama después de confirmar la transacción: lanzar dentro desharía la revocación. */
function finishExchange({ tokens, revoked, error }) {
  if (revoked) logger.warn('agent_oauth_grant_revoked', revoked);
  if (error) throw error;
  if (!tokens) throw new OAuthError('invalid_grant', 'The code or refresh token is not valid');
  return tokens;
}

function matchesChallenge(verifier, challenge) {
  return safeEqual(crypto.createHash('sha256').update(verifier).digest('base64url'), challenge);
}

async function exchangeCode(clientId, params) {
  const { code, redirect_uri: redirectUri, code_verifier: verifier } = params;
  if (!code || !redirectUri || !verifier) throw new OAuthError('invalid_request', 'code, redirect_uri and code_verifier are required');
  if (!isOurResource(params.resource)) throw new OAuthError('invalid_target', 'resource must be the URL of this MCP server');
  const codeHash = sha256(code);
  const outcome = await db.transaction(async (client) => {
    const stored = await repository.lockCode(client, codeHash);
    const now = Date.now(); // tras la espera: en ella el código puede haber dejado de valer
    if (!stored) return {};
    if (stored.grantId !== null) {
      await repository.revokeGrant(client, stored.grantId, 'code_reused', now);
      return { revoked: { grantId: stored.grantId, userId: stored.userId, reason: 'code_reused' } };
    }
    const valid = stored.clientId === clientId && stored.expiresAt > now && stored.userActive && stored.redirectUri === redirectUri
      && stored.resource === oauth().resource && matchesChallenge(verifier, stored.codeChallenge);
    if (!valid) return {};
    // Volver a conectar sustituye a la conexión anterior de la misma aplicación.
    for (const previous of await repository.listLiveGrants(client, stored)) {
      if (isRegisteredRedirect(redirectUri, [previous.redirectUri])) await repository.revokeGrant(client, previous.id, 'replaced', now);
    }
    const grantId = await repository.createGrantFromCode(client, codeHash, stored, now);
    return { tokens: await issueTokens(client, { grantId, grantScopes: stored.scopes, scopes: stored.scopes, now }) };
  });
  return finishExchange(outcome);
}

async function refreshTokens(clientId, params) {
  if (!params.refresh_token) throw new OAuthError('invalid_request', 'refresh_token is required');
  // La concesión ya está atada a su recurso: si no se repite, vale el mismo (RFC 8707, 2.2).
  if (params.resource !== undefined && !isOurResource(params.resource)) {
    throw new OAuthError('invalid_target', 'resource must be the URL of this MCP server');
  }
  const hash = sha256(params.refresh_token);
  const outcome = await db.transaction(async (client) => {
    const stored = await repository.lockToken(client, hash);
    const now = Date.now();
    if (!stored || stored.kind !== 'refresh' || stored.clientId !== clientId) return {};
    if (stored.used) {
      await repository.revokeGrant(client, stored.grantId, 'refresh_reused', now);
      return { revoked: { grantId: stored.grantId, userId: stored.userId, reason: 'refresh_reused' } };
    }
    if (!stored.alive || stored.expiresAt <= now || stored.resource !== oauth().resource) return {};
    const scopes = params.scope ? parseScopes(params.scope) : stored.scopes;
    if (!scopes?.every((scope) => stored.scopes.includes(scope))) {
      return { error: new OAuthError('invalid_scope', 'The requested scope was not granted') };
    }
    // Antes de gastar el token: el mismo vale cuando pase la espera.
    if (await repository.countRefreshes(client, stored.grantId, now - (60 * MINUTE_MS)) >= MAX_REFRESHES_PER_HOUR) {
      return { error: new OAuthError('temporarily_unavailable', 'Too many refreshes, try again later', { status: 429 }) };
    }
    await repository.markTokenUsed(client, hash, now);
    return { tokens: await issueTokens(client, { grantId: stored.grantId, grantScopes: stored.scopes, scopes, now }) };
  });
  return finishExchange(outcome);
}

async function requireClient(params) {
  if (!params.client_id) throw new OAuthError('invalid_request', 'client_id is required');
  const client = await repository.getClient(cleanText(params.client_id));
  if (!client) throw new OAuthError('invalid_client', 'Unknown client', { status: 401 });
  return client.id;
}

/** POST /oauth/token. `params` ya trae un solo texto por parámetro. */
async function exchangeToken(params) {
  if (!params.grant_type) throw new OAuthError('invalid_request', 'grant_type is required');
  const exchange = new Map([['authorization_code', exchangeCode], ['refresh_token', refreshTokens]]).get(params.grant_type);
  if (!exchange) throw new OAuthError('unsupported_grant_type', 'Use authorization_code or refresh_token');
  const clientId = await requireClient(params);
  const tokens = await exchange(clientId, params);
  await purgeIfDue(Date.now());
  return tokens;
}

/** RFC 7009: desconecta la aplicación con cualquiera de sus tokens. Uno desconocido no es un error. */
async function revokeToken(params) {
  const clientId = await requireClient(params);
  if (!params.token) throw new OAuthError('invalid_request', 'token is required');
  const stored = await repository.getToken(sha256(params.token));
  if (stored?.clientId === clientId) await repository.revokeGrant(db, stored.grantId, 'client', Date.now());
}

/**
 * La identidad de un token de acceso, o null si no vale. Se mira en la base cada vez:
 * revocar una concesión o desactivar a la persona surte efecto en la petición siguiente.
 */
async function verifyAccessToken(raw) {
  if (!oauth().enabled || typeof raw !== 'string' || !/^hca_[A-Za-z0-9_-]{43}$/.test(raw)) return null;
  const now = Date.now();
  const stored = await repository.getToken(sha256(raw));
  if (!stored || stored.kind !== 'access' || !stored.alive || stored.expiresAt <= now || stored.resource !== oauth().resource) return null;
  if (stored.lastUsedAt === null || stored.lastUsedAt <= now - MINUTE_MS) await repository.touchGrant(stored.grantId, now);
  return {
    userId: stored.userId,
    grantId: stored.grantId,
    clientName: stored.clientName,
    redirectHost: new URL(stored.redirectUri).host,
    scopes: stored.scopes,
  };
}

// ── Concesiones ──────────────────────────────────────────────────────────────

/** Para Ajustes: la dirección que se pega en la aplicación, o que está apagado. */
function accessStatus() {
  return oauth().enabled ? { enabled: true, url: oauth().resource } : { enabled: false, url: null };
}

async function listGrants(userId) {
  const grants = await repository.listGrants(userId, Date.now());
  return grants.map(({ redirectUri, ...grant }) => ({ ...grant, redirectHost: new URL(redirectUri).host }));
}

async function revokeGrant(userId, grantId) {
  if (grantId > MAX_ROW_ID || !await repository.revokeOwnGrant(userId, grantId, Date.now())) throw new NotFoundError('Conexión no encontrada');
  logger.info('agent_oauth_grant_revoked', { userId, grantId, reason: 'user' });
}

/** Emergencia: desconecta todos los agentes de todo el mundo. Ver el runbook del MCP. */
async function revokeAllGrants(now = Date.now()) {
  const count = await db.transaction((client) => repository.revokeAllGrants(client, now));
  logger.warn('agent_oauth_all_revoked', { grants: count });
  return count;
}

module.exports = {
  AUTHORIZE_PARAMS,
  OAuthError,
  OFFERED_SCOPES,
  SCOPES,
  accessStatus,
  authorizationServerMetadata,
  decideConsent,
  exchangeToken,
  listGrants,
  previewConsent,
  protectedResourceMetadata,
  purgeExpired,
  revokeAllGrants,
  registerClient,
  revokeGrant,
  revokeToken,
  startAuthorization,
  verifyAccessToken,
};

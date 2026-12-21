const { isValidPattern } = require('../utils/oauth-redirects');

const DEFAULT_REDIRECT_URIS = [
  'https://chatgpt.com/connector_platform_oauth_redirect',
  'https://chatgpt.com/connector/oauth/{id}',
  'https://claude.ai/api/mcp/auth_callback',
  'http://127.0.0.1:{port}',
  'http://localhost:{port}',
];

function parsePublicUrl(raw, isProd) {
  if (!raw) return { problem: 'MCP_PUBLIC_URL no está definida' };
  if (!URL.canParse(raw)) return { problem: 'MCP_PUBLIC_URL no es una dirección válida' };
  const url = new URL(raw);
  const isLocal = !isProd && ['localhost', '127.0.0.1'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(isLocal && url.protocol === 'http:')) return { problem: 'MCP_PUBLIC_URL debe ser https' };
  if (url.href !== `${url.origin}/`) return { problem: 'MCP_PUBLIC_URL debe ser solo el origen, sin ruta' };
  return { origin: url.origin };
}

/**
 * OAuth de los agentes. La dirección pública solo sale de MCP_PUBLIC_URL: si falta en
 * producción o no vale, queda apagado (con el motivo en `problem`) y no se deduce de
 * CLIENT_URL ni de las cabeceras.
 */
function resolveAgentOauth(env, isProd) {
  const raw = String(env.MCP_PUBLIC_URL || '').trim() || (isProd ? '' : 'http://localhost:5174');
  const { origin, problem } = parsePublicUrl(raw, isProd);
  if (problem) return { enabled: false, problem };
  const listed = String(env.MCP_OAUTH_REDIRECT_URIS || '').split(',').map((item) => item.trim()).filter(Boolean);
  const redirectUris = listed.length ? listed.filter(isValidPattern) : DEFAULT_REDIRECT_URIS;
  return {
    enabled: true,
    problem: null,
    issuer: origin,
    resource: `${origin}/mcp`,
    resourceMetadataUrl: `${origin}/.well-known/oauth-protected-resource/mcp`,
    consentUrl: `${origin}/autorizar-agente`,
    redirectUris,
    // Cuántas de MCP_OAUTH_REDIRECT_URIS no valen: se avisa al arrancar.
    ignoredRedirectUris: listed.length ? listed.length - redirectUris.length : 0,
  };
}

module.exports = { resolveAgentOauth };

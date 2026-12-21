/**
 * Direcciones a las que se puede devolver un código de autorización. Se comparan como
 * texto, sin normalizar. En la lista, `{id}` es un identificador y una dirección que
 * acaba en `:{port}` vale para cualquier puerto y ruta: solo se admite en el propio equipo.
 */
const LOOPBACK = /^http:\/\/(localhost|127\.0\.0\.1)(?::(\d{1,5}))?((?:\/[\w.~!$&'()*+,;=:@%-]*)*)$/;
const LOOPBACK_PATTERN = /^http:\/\/(localhost|127\.0\.0\.1):\{port\}$/;

const MAX_URI_LENGTH = 512;

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** { host, path } de una dirección del propio equipo, o null. */
function parseLoopback(uri) {
  const match = LOOPBACK.exec(uri);
  if (!match || Number(match[2] || 0) > 65_535) return null;
  return { host: match[1], path: match[3] };
}

/** Una entrada de la lista es https sin usuario ni fragmento, o del propio equipo con `:{port}`. */
function isValidPattern(pattern) {
  if (LOOPBACK_PATTERN.test(pattern)) return true;
  const sample = pattern.replaceAll('{id}', 'id');
  if (!/^https:\/\/[^\s{}\\#@*]+$/.test(sample) || !URL.canParse(sample)) return false;
  // `{id}` en el host dejaría elegir el destino.
  return !new RegExp('^https://[^/]*\\{').test(pattern);
}

function matchesPattern(uri, pattern) {
  const local = LOOPBACK_PATTERN.exec(pattern);
  if (local) return parseLoopback(uri)?.host === local[1];
  const source = pattern.split('{id}').map(escapeRegExp).join('[A-Za-z0-9_-]{1,128}');
  return new RegExp(`^${source}$`).test(uri);
}

function isAllowedRedirect(uri, patterns) {
  return typeof uri === 'string' && uri.length <= MAX_URI_LENGTH && !/\s/.test(uri) && patterns.some((pattern) => matchesPattern(uri, pattern));
}

/** Igual a una de las registradas. En el propio equipo no cuenta el puerto (RFC 8252, 7.3). */
function isRegisteredRedirect(uri, registered) {
  if (registered.includes(uri)) return true;
  const local = parseLoopback(uri);
  if (!local) return false;
  return registered.some((item) => {
    const other = parseLoopback(item);
    return other?.host === local.host && other.path === local.path;
  });
}

const isLoopback = (uri) => parseLoopback(uri) !== null;

module.exports = { isAllowedRedirect, isLoopback, isRegisteredRedirect, isValidPattern };

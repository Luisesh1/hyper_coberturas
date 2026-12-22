// Lazy require para evitar ciclo: dev-log-sink importa config, config no
// importa logger, pero dev-log-sink podría querer loguear su propio init.
// Cargamos perezoso por si acaso.
let _devLogSink = null;
function getDevLogSink() {
  if (_devLogSink !== null) return _devLogSink;
  try {
    _devLogSink = require('./dev-log-sink.service');
  } catch {
    _devLogSink = { isEnabled: () => false, publish: () => null };
  }
  return _devLogSink;
}

// ──────────────────────────────────────────────────────────────────
// Redacción de secretos en logs.
// Cubre: claves privadas EVM (`0x` + 64 hex), firmas, JWT, y campos
// sensibles por nombre. Se aplica recursivamente sobre el meta antes
// de serializar. Ante un fallo de redacción, retornamos el original
// (no queremos tirar logs por un bug en el redactor).
// ──────────────────────────────────────────────────────────────────
// El nombre se compara en minúsculas y sin separadores: `apiKey`, `API_KEY`
// y `x-mbx-apikey` son el mismo campo.
const SENSITIVE_KEY_EXACT = new Set([
  'authorization', 'cookie', 'setcookie', 'jwt', 'token', 'accesstoken', 'refreshtoken', 'idtoken',
  'sessiontoken', 'authtoken', 'bottoken', 'apitoken', 'bearertoken', 'seed', 'signature', 'sig',
  'session', 'dkey',
]);
// Cualquier campo que contenga estas palabras (`currentPassword`, `apiSecret`,
// `privateKeyEncrypted`, `PGPASSWORD`...). `token` no va aquí: `tokenId`,
// `tokenIn` o `fromToken` son datos normales de pools y swaps.
const SENSITIVE_KEY_PART_RE = /password|passwd|passphrase|secret|privatekey|apikey|mnemonic|seedphrase|encryptionkey/;
function isSensitiveKey(key) {
  const name = String(key).toLowerCase().replace(/[^a-z0-9]/g, '');
  return SENSITIVE_KEY_EXACT.has(name) || SENSITIVE_KEY_PART_RE.test(name);
}
// `0x` + 64 hex (claves/firmas canónicas) y `0x` + 128/130 hex (sigs).
const HEX_SECRET_RE = /0x[a-fA-F0-9]{64}(?:[a-fA-F0-9]{2})?(?:[a-fA-F0-9]{64})?/g;
// 64 hex sueltos: una clave privada sin `0x` (normalizePrivateKey las acepta).
const BARE_HEX_SECRET_RE = /(?<![A-Za-z0-9])[a-fA-F0-9]{64}(?![A-Za-z0-9])/g;
// Bearer tokens y JWTs comunes
const BEARER_RE = /(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi;
const JWT_RE = /eyJ[A-Za-z0-9_-]+?\.[A-Za-z0-9_-]+?\.[A-Za-z0-9_-]+/g;
// API keys en URLs de RPC: Alchemy (/v2/<key>), dRPC (?dkey= o /<red>/<key>).
const RPC_PATH_KEY_RE = /((?:alchemy\.com|infura\.io|quiknode\.pro)\/v[23]\/)[A-Za-z0-9_-]{12,}/gi;
const RPC_QUERY_KEY_RE = /([?&](?:dkey|apikey|api_key)=)[^&"'\s\\]+/gi;
const DRPC_PATH_KEY_RE = /(drpc\.(?:org|live)\/[a-z0-9-]+\/)[A-Za-z0-9_-]{12,}/gi;

// Códigos y tokens de los agentes (agent-oauth.service).
const AGENT_SECRET_RE = /\bhc[akr]_[A-Za-z0-9_-]{43}/g;

const REDACTED = '[REDACTED]';
const TRUNCATED = '[Truncated]';
const CIRCULAR = '[Circular]';

function redactString(value) {
  if (typeof value !== 'string') return value;
  return value
    .replace(HEX_SECRET_RE, REDACTED)
    .replace(BARE_HEX_SECRET_RE, REDACTED)
    .replace(BEARER_RE, `$1${REDACTED}`)
    .replace(JWT_RE, REDACTED)
    .replace(AGENT_SECRET_RE, REDACTED)
    .replace(RPC_PATH_KEY_RE, `$1${REDACTED}`)
    .replace(RPC_QUERY_KEY_RE, `$1${REDACTED}`)
    .replace(DRPC_PATH_KEY_RE, `$1${REDACTED}`);
}

const MAX_DEPTH = 6;

/**
 * Copia de `input` sin secretos. Lo que pasa de MAX_DEPTH sale como `[Truncated]` y
 * lo que vuelve a un objeto que lo contiene, como `[Circular]`: nunca el original.
 * De un Error salen también su nombre y su mensaje (no son enumerables).
 */
function redact(input, depth = 0, ancestors = new WeakSet()) {
  if (input == null) return input;
  const type = typeof input;
  if (type === 'string') return redactString(input);
  // JSON no sabe escribir un BigInt (ethers v6 los da para cantidades y gas).
  if (type === 'bigint') return input.toString();
  if (type !== 'object') return input;
  if (input instanceof Date) return Number.isNaN(input.getTime()) ? 'Invalid Date' : input.toISOString();
  if (depth > MAX_DEPTH) return TRUNCATED;
  if (ancestors.has(input)) return CIRCULAR;
  ancestors.add(input);
  try {
    if (Array.isArray(input)) return input.map((v) => redact(v, depth + 1, ancestors));
    const out = {};
    const entries = Object.entries(input);
    if (input instanceof Error) entries.unshift(['name', input.name], ['message', input.message]);
    for (const [k, v] of entries) {
      // Un booleano o un vacío no guardan ningún secreto (`hasPrivateKey: true`).
      if (isSensitiveKey(k) && v != null && typeof v !== 'boolean') {
        out[k] = REDACTED;
      } else {
        out[k] = redact(v, depth + 1, ancestors);
      }
    }
    return out;
  } finally {
    ancestors.delete(input);
  }
}

function log(level, message, meta = {}) {
  const head = {
    ts: new Date().toISOString(),
    level,
    message: typeof message === 'string' ? redactString(message) : message,
  };
  let payload;
  let line;
  try {
    payload = { ...head, ...redact(meta) };
    line = JSON.stringify(payload);
  } catch {
    // Nunca el meta original: puede llevar justo lo que no se pudo ocultar.
    payload = { ...head, message: redactString(String(message)), redactionFailed: true };
    line = JSON.stringify(payload);
  }
  if (level === 'error') {
    console.error(line);
  } else if (level === 'warn') {
    console.warn(line);
  } else {
    console.log(line);
  }

  // Alimentar el sink in-memory de dev solo para warn/error (filtro de
  // profundidad: errores y warnings, sin info ruidosa). En producción
  // isEnabled() devuelve false → no-op.
  if (level === 'warn' || level === 'error') {
    const sink = getDevLogSink();
    if (sink.isEnabled()) {
      sink.publish({
        ...payload,
        source: payload.source || 'server',
      });
    }
  }
}

module.exports = {
  info(message, meta) {
    log('info', message, meta);
  },
  warn(message, meta) {
    log('warn', message, meta);
  },
  error(message, meta) {
    log('error', message, meta);
  },
  // Expuestos para tests unitarios.
  _internal: { redact, redactString },
};

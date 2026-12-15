'use strict';

const { ethers } = require('ethers');
const rpcUsage = require('./rpc-usage');

/**
 * JsonRpcProvider que reparte las peticiones entre varios RPC.
 *
 * - Nivel 1 (`primary`): RPC con API key (Alchemy, dRPC, ...). Round-robin
 *   entre ellos para que ninguno se sature solo.
 * - Nivel 2 (`fallback`): nodos públicos; solo si todo el nivel 1 falla.
 * - Un endpoint que responde 429 / 5xx / error de red / cuota agotada entra en
 *   cooldown y la MISMA petición se reintenta al momento en el siguiente.
 *   Mientras dura el cooldown no recibe tráfico (salvo como último recurso).
 *
 * Sustituye al `ethers.FallbackProvider` con quorum 1, que devolvía el primer
 * error (un 429 cuenta como "respuesta") sin probar el siguiente proveedor, y
 * al throttle por defecto de ethers (12 reintentos con backoff sobre el mismo
 * RPC saturado), que convertía un 429 en ~30s de espera.
 *
 * Verificación automática de soporte:
 * - Por red: antes del primer uso (y cada `reprobeMs` para los descartados) se
 *   pide `eth_chainId` a cada endpoint. Si responde otra cadena o dice que la
 *   red no existe, queda excluido de esta red.
 * - Por método: si un endpoint responde "método no soportado" / "no disponible
 *   en tu plan" (p.ej. Alchemy free limita eth_getLogs a 10 bloques), ese
 *   método deja de enviársele durante `reprobeMs` y va a los demás.
 *
 * - Por tamaño de batch: ethers agrupa las llamadas concurrentes en un batch.
 *   Si un endpoint los limita (dRPC free: 3), se recuerda su límite y se le
 *   trocean los batches. No es un método no soportado: vetar `eth_call` por
 *   esto dejaba la red entera sin RPC.
 *
 * Los errores JSON-RPC de negocio (revert, nonce, etc.) se devuelven tal cual:
 * no son culpa del endpoint y reintentarlos en otro daría el mismo resultado.
 */

const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const DEFAULT_COOLDOWN_MS = 30_000;
const MAX_COOLDOWN_MS = 10 * 60_000;
const DEFAULT_REPROBE_MS = 30 * 60_000;

const RATE_LIMIT_RE = /rate.?limit|too many requests|capacity|exceeded|throughput|quota|compute units|limit reached/i;

const UNSUPPORTED_METHOD_RE = /method not (found|supported|available)|not supported|free plan|unsupported method|not available on|free tier|upgrade (your|to)|block range|range (is )?(too large|limit)|query returned more than|archive/i;

function isEndpointFailurePayloadError(err) {
  if (!err || typeof err !== 'object') return false;
  const code = Number(err.code);
  if (code === 429 || code === -32005 || code === -32090) return true;
  return RATE_LIMIT_RE.test(String(err.message || ''));
}

/** El endpoint no sirve ESTE método (pero sí otros): mandarlo a otro. */
function isUnsupportedMethodError(err) {
  if (!err || typeof err !== 'object') return false;
  if (Number(err.code) === -32601) return true;
  return UNSUPPORTED_METHOD_RE.test(String(err.message || ''));
}

const BATCH_LIMIT_RE = /batch (?:of|with|size|request|limit|too)|batch(?:es)? (?:is |are )?not (?:allowed|supported)|too many (?:requests|calls) in (?:a |the )?batch/i;
const BATCH_CHUNK_CONCURRENCY = 4;

/** Máximo de peticiones por batch que declara el error, o null si el error no
 *  va de batches. Si no da la cifra, la mitad de lo enviado. */
function batchLimitFromError(err, sentCount) {
  if (sentCount <= 1 || !err || typeof err !== 'object') return null;
  const message = String(err.message || '');
  if (!BATCH_LIMIT_RE.test(message)) return null;
  const declared = Number(message.match(/(?:more than|max(?:imum)?(?: of| is)?|limit(?: of| is)?:?|up to)\s+(\d+)/i)?.[1]);
  const limit = declared >= 1 && declared < sentCount ? declared : Math.floor(sentCount / 2);
  return Math.max(1, limit);
}

function payloadMethods(payload) {
  const items = Array.isArray(payload) ? payload : [payload];
  return [...new Set(items.map((p) => p?.method).filter(Boolean))];
}

/** Quita API keys de mensajes de error (ethers incluye la URL completa). */
function redactSecrets(text) {
  return String(text || '')
    .replace(/([?&](?:dkey|apikey|api_key|key)=)[^&"'\s]+/gi, '$1***')
    .replace(/(\/v[23]\/)[A-Za-z0-9_-]{12,}/g, '$1***')
    .replace(/(drpc\.(?:org|live)\/[a-z0-9-]+\/)[A-Za-z0-9_-]{12,}/gi, '$1***');
}

function redactUrl(url) {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}`;
  } catch {
    return 'rpc';
  }
}

class BalancedJsonRpcProvider extends ethers.JsonRpcProvider {
  /**
   * @param {Array<{url: string, tier?: number}>} endpoints
   * @param {number} chainId
   * @param {{ requestTimeoutMs?: number, cooldownMs?: number, logger?: object, now?: () => number, fetchImpl?: Function }} [opts]
   */
  constructor(endpoints, chainId, opts = {}) {
    const list = (endpoints || []).filter((e) => e && e.url);
    if (list.length === 0) throw new Error('BalancedJsonRpcProvider requiere al menos un endpoint');
    super(list[0].url, chainId, { staticNetwork: true });
    this._endpoints = list.map((e) => ({
      url: e.url,
      label: redactUrl(e.url),
      tier: Number.isFinite(e.tier) ? e.tier : 1,
      cooldownUntil: 0,
      consecutiveFailures: 0,
      // null = sin verificar, true = sirve esta red, false = no la sirve.
      supported: null,
      checkedAt: 0,
      unsupportedMethods: new Map(), // method -> until (ms)
      maxBatch: Infinity, // se aprende del primer rechazo
    }));
    this._chainId = Number(chainId);
    this._reprobeMs = opts.reprobeMs ?? DEFAULT_REPROBE_MS;
    this._probePromise = null;
    this._rr = 0;
    this._requestTimeoutMs = opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this._cooldownMs = opts.cooldownMs ?? DEFAULT_COOLDOWN_MS;
    this._logger = opts.logger || null;
    this._now = opts.now || Date.now;
    this._fetchImpl = opts.fetchImpl || null;
    // 1 = sin reintentos (failover inmediato). Con un solo endpoint (p.ej. el
    // nodo público para getLogs) conviene dejar que ethers reintente los 429.
    this._maxAttempts = opts.maxAttempts ?? 1;
  }

  get endpointCount() {
    return this._endpoints.length;
  }

  /** Estado de cada endpoint (sin la key en la URL), para diagnóstico. */
  getEndpointStatus() {
    const now = this._now();
    return this._endpoints.map((ep) => ({
      endpoint: ep.label,
      tier: ep.tier,
      supported: ep.supported,
      checkedAt: ep.checkedAt || null,
      coolingDownMs: Math.max(0, ep.cooldownUntil - now),
      consecutiveFailures: ep.consecutiveFailures,
      unsupportedMethods: [...ep.unsupportedMethods.entries()]
        .filter(([, until]) => until > now)
        .map(([method]) => method),
    }));
  }

  async _probeEndpoint(ep) {
    try {
      const resp = await this._sendTo(ep, { jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] });
      const item = Array.isArray(resp) ? resp[0] : resp;
      if (item?.error) {
        // Rate limit al sondear no prueba que la red falte: queda sin verificar.
        ep.supported = isEndpointFailurePayloadError(item.error) ? null : false;
        ep.probeError = redactSecrets(item.error.message).slice(0, 160);
      } else {
        const remote = Number(BigInt(item?.result));
        ep.supported = remote === this._chainId;
        ep.probeError = ep.supported ? null : `chainId ${remote} != ${this._chainId}`;
      }
    } catch (err) {
      const status = err?.response?.statusCode ?? err?.info?.responseStatus;
      // 4xx que no sea 429 (404 "network not found", 400 "unsupported") =
      // red no soportada. Errores de red/429/5xx = sin verificar.
      const is4xx = /^4\d\d/.test(String(status || '')) && !/^429/.test(String(status));
      ep.supported = is4xx ? false : null;
      ep.probeError = redactSecrets(err?.shortMessage || err?.message).slice(0, 160);
    }
    ep.checkedAt = this._now();
    return ep;
  }

  /** Sondea los endpoints sin verificar o descartados hace más de reprobeMs. */
  async verifyEndpoints({ force = false } = {}) {
    const now = this._now();
    const due = this._endpoints.filter((ep) => force
      || ep.supported === null
      || (ep.supported === false && now - ep.checkedAt >= this._reprobeMs));
    if (due.length === 0) return this.getEndpointStatus();
    await Promise.all(due.map((ep) => this._probeEndpoint(ep)));
    for (const ep of due) {
      if (ep.supported === false) {
        this._logger?.warn?.('rpc_endpoint_network_unsupported', {
          endpoint: ep.label, chainId: this._chainId, reason: ep.probeError,
        });
      }
    }
    return this.getEndpointStatus();
  }

  async _ensureVerified() {
    const now = this._now();
    const due = this._endpoints.some((ep) => (ep.supported === null && now - ep.checkedAt >= 60_000)
      || (ep.supported === false && now - ep.checkedAt >= this._reprobeMs));
    if (!due) return;
    if (!this._probePromise) {
      this._probePromise = this.verifyEndpoints()
        .catch(() => {})
        .finally(() => { this._probePromise = null; });
    }
    await this._probePromise;
  }

  /** Orden de intento: niveles ascendentes, round-robin dentro del nivel, los
   *  que están en cooldown al final (último recurso, nunca se descartan).
   *  Excluye los que no sirven la red o alguno de los métodos pedidos (salvo
   *  que no quede ninguno: entonces se prueban todos igual). */
  _attemptOrder(methods = []) {
    const now = this._now();
    const servesAll = (ep) => ep.supported !== false
      && methods.every((m) => !((ep.unsupportedMethods.get(m) || 0) > now));
    const eligible = this._endpoints.filter(servesAll);
    const pool = eligible.length > 0 ? eligible : this._endpoints;
    const tiers = [...new Set(pool.map((e) => e.tier))].sort((a, b) => a - b);
    const start = this._rr++;
    const healthy = [];
    const cooling = [];
    for (const tier of tiers) {
      const inTier = pool.filter((e) => e.tier === tier);
      const offset = start % inTier.length;
      const rotated = inTier.slice(offset).concat(inTier.slice(0, offset));
      for (const ep of rotated) (ep.cooldownUntil > now ? cooling : healthy).push(ep);
    }
    cooling.sort((a, b) => a.cooldownUntil - b.cooldownUntil);
    return healthy.concat(cooling);
  }

  _markFailure(ep, reason) {
    ep.consecutiveFailures += 1;
    const cooldown = Math.min(this._cooldownMs * 2 ** (ep.consecutiveFailures - 1), MAX_COOLDOWN_MS);
    ep.cooldownUntil = this._now() + cooldown;
    this._logger?.warn?.('rpc_endpoint_cooldown', {
      endpoint: ep.label,
      tier: ep.tier,
      cooldownMs: cooldown,
      consecutiveFailures: ep.consecutiveFailures,
      reason: redactSecrets(reason).slice(0, 200),
    });
  }

  _markSuccess(ep) {
    ep.consecutiveFailures = 0;
    ep.cooldownUntil = 0;
  }

  async _sendTo(ep, payload) {
    rpcUsage.record({ endpoint: ep.label, chainId: this._chainId, payload });
    if (this._fetchImpl) return this._fetchImpl(ep.url, payload);
    const request = new ethers.FetchRequest(ep.url);
    request.body = JSON.stringify(payload);
    request.setHeader('content-type', 'application/json');
    request.timeout = this._requestTimeoutMs;
    // Sin reintentos sobre el mismo RPC: el failover lo hacemos nosotros.
    request.setThrottleParams({ maxAttempts: this._maxAttempts });
    const response = await request.send();
    if (response.statusCode === 429 || response.statusCode >= 500) {
      const err = new Error(`HTTP ${response.statusCode}`);
      err.endpointFailure = true;
      throw err;
    }
    if (!response.ok()) {
      // Algunos proveedores (dRPC) responden 4xx con un error JSON-RPC
      // válido ("ranges over 100 blocks are not supported on free plan").
      // Se devuelve como respuesta para que se clasifique por método.
      let body = null;
      try { body = response.bodyJson; } catch { /* no es JSON */ }
      const items = Array.isArray(body) ? body : [body];
      if (body && items.every((it) => it && typeof it === 'object' && ('error' in it || 'result' in it))) {
        return body;
      }
    }
    response.assertOk();
    return response.bodyJson;
  }

  /** Envía respetando el límite de batch del endpoint; si lo descubre ahora,
   *  reintenta troceado en el mismo endpoint. Devuelve siempre un array. */
  async _sendChunked(ep, payload) {
    if (!Array.isArray(payload) || payload.length <= ep.maxBatch) {
      const raw = await this._sendTo(ep, payload);
      const resp = Array.isArray(raw) ? raw : [raw];
      const sentCount = Array.isArray(payload) ? payload.length : 1;
      const limits = resp.map((item) => batchLimitFromError(item?.error, sentCount)).filter(Boolean);
      if (limits.length === 0) return resp;
      const limit = Math.min(...limits);
      if (limit < ep.maxBatch) {
        ep.maxBatch = limit;
        this._logger?.info?.('rpc_endpoint_batch_limit', {
          endpoint: ep.label, chainId: this._chainId, maxBatch: limit,
        });
      }
    }
    const size = ep.maxBatch;
    const chunks = [];
    for (let i = 0; i < payload.length; i += size) chunks.push(payload.slice(i, i + size));
    const out = [];
    for (let i = 0; i < chunks.length; i += BATCH_CHUNK_CONCURRENCY) {
      const group = chunks.slice(i, i + BATCH_CHUNK_CONCURRENCY);
      const responses = await Promise.all(group.map((chunk) => this._sendChunked(ep, chunk)));
      out.push(...responses.flat());
    }
    return out;
  }

  async _send(payload) {
    await this._ensureVerified();
    const methods = payloadMethods(payload);
    const requests = Array.isArray(payload) ? payload : [payload];
    const order = this._attemptOrder(methods);
    let lastError = null;
    let lastResponse = null;
    for (let i = 0; i < order.length; i += 1) {
      const ep = order[i];
      let resp;
      try {
        resp = await this._sendChunked(ep, payload);
        const limited = resp.find((item) => item && isEndpointFailurePayloadError(item.error));
        if (limited) {
          const err = new Error(limited.error.message || 'rate limited');
          err.endpointFailure = true;
          throw err;
        }
      } catch (err) {
        lastError = err;
        this._markFailure(ep, err?.shortMessage || err?.message);
        continue;
      }
      this._markSuccess(ep);
      // Método no soportado por ESTE endpoint: se marca y se prueba el
      // siguiente. Si es el último, se devuelve la respuesta tal cual.
      const unsupported = resp.filter((item) => item && isUnsupportedMethodError(item.error));
      if (unsupported.length > 0 && i < order.length - 1) {
        for (const item of unsupported) {
          const req = requests.find((r) => r?.id === item.id) || requests[0];
          if (req?.method) {
            ep.unsupportedMethods.set(req.method, this._now() + this._reprobeMs);
            this._logger?.warn?.('rpc_endpoint_method_unsupported', {
              endpoint: ep.label, chainId: this._chainId, method: req.method,
              reason: redactSecrets(item.error.message).slice(0, 160),
            });
          }
        }
        lastResponse = resp;
        continue;
      }
      return resp;
    }
    if (lastResponse) return lastResponse;
    throw lastError || new Error('Sin endpoints RPC disponibles');
  }
}

module.exports = {
  BalancedJsonRpcProvider,
  isEndpointFailurePayloadError,
  isUnsupportedMethodError,
  redactSecrets,
};

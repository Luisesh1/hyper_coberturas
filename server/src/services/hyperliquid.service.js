/**
 * hyperliquid.service.js
 *
 * Capa base de comunicacion con la API oficial de Hyperliquid.
 * Documentacion: https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api
 *
 * La API de Hyperliquid tiene dos endpoints principales:
 *   - /info  -> consultas de datos (precios, posiciones, ordenes)
 *   - /exchange -> acciones de trading (abrir/cerrar ordenes)
 *
 * Las acciones de trading requieren firma EIP-712 con la clave privada de la wallet.
 */

const httpClient = require('../shared/platform/http/http-client');
const { ethers } = require('ethers');
const { encode: msgpackEncode } = require('@msgpack/msgpack');
const config = require('../config');
const { numericEqual } = require('../utils/format');
const logger = require('./logger.service');
const hlWeightBudget = require('./hl-weight-budget.service');
const metrics = require('./metrics.service');
const walletPurpose = require('./wallet-purpose/wallet-purpose.service');
const {
  computeBackoffMs,
  isHyperliquidRetryableError,
} = require('./external-service-helpers');

const INFO_URL = `${config.hyperliquid.apiUrl}/info`;
const EXCHANGE_URL = `${config.hyperliquid.apiUrl}/exchange`;

// Circuit breaker compartido para el endpoint de EXCHANGE. Tras varios fallos
// consecutivos (rate-limit, 5xx o timeouts) pausamos las órdenes durante un
// período corto para evitar empeorar la saturación y dejar órdenes colgadas.
// No aplicamos a INFO porque ya maneja retry/backoff a nivel del _post().
const EXCHANGE_BREAKER = {
  threshold: 3,
  cooldownMs: 60_000,
  consecutiveFailures: 0,
  openUntil: 0,
};

/**
 * Marca `exchangeRejected` cuando HL dijo que no y la orden seguro que no entró.
 * Tras un reintento no hay certeza: el primer envío pudo ejecutarse y la
 * respuesta ser solo el choque de nonce o cloid del segundo.
 */
function markRejection(err, retried) {
  if (!retried && !/nonce|cloid/i.test(err.message)) err.exchangeRejected = true;
  return err;
}

function _exchangeBreakerCheck() {
  const now = Date.now();
  if (EXCHANGE_BREAKER.openUntil > now) {
    const waitMs = EXCHANGE_BREAKER.openUntil - now;
    const err = new Error(`[HL API] circuit breaker abierto; espere ${Math.ceil(waitMs / 1000)}s antes de reintentar órdenes`);
    err.circuitBreakerOpen = true;
    err.orderNotSent = true;
    err.retryInMs = waitMs;
    throw err;
  }
}

function _exchangeBreakerOnSuccess() {
  EXCHANGE_BREAKER.consecutiveFailures = 0;
  EXCHANGE_BREAKER.openUntil = 0;
}

function getExchangeBreakerState() {
  const now = Date.now();
  return {
    open: EXCHANGE_BREAKER.openUntil > now,
    consecutiveFailures: EXCHANGE_BREAKER.consecutiveFailures,
    msUntilClose: Math.max(0, EXCHANGE_BREAKER.openUntil - now),
  };
}

/**
 * Determina si una acción del endpoint EXCHANGE se puede reintentar en caso
 * de timeout sin riesgo de ejecutarse dos veces:
 *  - 'order'   → seguro SI trae cloid (HL deduplica por cloid)
 *  - 'cancel', 'updateLeverage', 'updateIsolatedMargin', 'modify' → idempotentes
 * El resto (withdraw, scheduleCancel, etc.) se marca no idempotente por defecto.
 */
function _isIdempotentExchangeAction(payloadOrAction) {
  if (!payloadOrAction) return false;
  // El payload al POST es `{ action, nonce, signature, ... }`, y _post recibe el
  // payload completo. La action está en payload.action.
  const action = payloadOrAction.action || payloadOrAction;
  const type = action?.type;
  if (!type) return false;
  if (type === 'cancel' || type === 'cancelByCloid' || type === 'modify'
      || type === 'updateLeverage' || type === 'updateIsolatedMargin') {
    return true;
  }
  if (type === 'order') {
    const orders = Array.isArray(action.orders) ? action.orders : [];
    if (orders.length === 0) return false;
    // Todas las órdenes deben traer cloid para garantizar dedupe.
    return orders.every((o) => o && typeof o.c === 'string' && o.c.length > 0);
  }
  return false;
}

function _exchangeBreakerOnFailure(err) {
  // Solo contamos fallos "temporales" (red/servidor), no rechazos aplicativos
  // que ya vienen como HTTP 200 status:err desde HL (esos son errores de usuario).
  const status = Number(err?.response?.status || 0);
  const transient = status === 429
    || status >= 500
    || /econnreset|socket hang up|timeout|network/i.test(String(err?.message || ''));
  if (!transient) return;
  EXCHANGE_BREAKER.consecutiveFailures += 1;
  if (EXCHANGE_BREAKER.consecutiveFailures >= EXCHANGE_BREAKER.threshold) {
    EXCHANGE_BREAKER.openUntil = Date.now() + EXCHANGE_BREAKER.cooldownMs;
    logger.error('hl_exchange_breaker_open', {
      failures: EXCHANGE_BREAKER.consecutiveFailures,
      cooldownMs: EXCHANGE_BREAKER.cooldownMs,
    });
  }
}

// Dominio EIP-712 que usa Hyperliquid para firmar acciones
const EIP712_DOMAIN = {
  name: 'Exchange',
  version: '1',
  chainId: 1337,
  verifyingContract: '0x0000000000000000000000000000000000000000',
};

// Tipos EIP-712 para el agente phantom que envuelve cada accion
const AGENT_TYPES = {
  Agent: [
    { name: 'source', type: 'string' },
    { name: 'connectionId', type: 'bytes32' },
  ],
};

/**
 * Convierte un número a la representación de cadena que usa Hyperliquid para
 * el cálculo del hash de acción (equivalente a float_to_wire del SDK Python).
 * Elimina ceros finales y el punto decimal innecesario.
 *   68968.201080 → "68968.20108"
 *   68136.000000 → "68136"
 *   0.00215      → "0.00215"
 */
function floatToWire(x) {
  const n = parseFloat(x);
  const rounded = Math.round(n * 1e8) / 1e8;
  if (rounded === Math.floor(rounded)) return String(Math.floor(rounded));
  return rounded.toFixed(8).replace(/0+$/, '');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Último nonce de cada clave que firma. Hyperliquid los cuenta por firmante, no
 * por cuenta: dos cuentas con la misma clave, o dos orígenes de una, lo comparten.
 */
const lastNonces = new Map();

/** Solo cancela órdenes o reduce posiciones. */
function isReducingAction(action) {
  if (action.type === 'cancel' || action.type === 'cancelByCloid') return true;
  return action.type === 'order' && action.orders.length > 0 && action.orders.every((order) => order.r === true);
}

class HyperliquidService {
  /**
   * @param {{ privateKey: string, address: string }} walletConfig
   */
  constructor({ privateKey, address } = {}) {
    this.wallet = null;
    this.signerAddress = null;
    this.origin = null;
    this.accountAddress = address ? ethers.getAddress(address) : null;
    this.address = this.accountAddress;
    if (privateKey) {
      try {
        this.wallet = new ethers.Wallet(privateKey);
        this.signerAddress = this.wallet.address;
        // `address` es la cuenta a consultar en HL. La firma siempre sale de la
        // private key guardada en DB; si no hay cuenta explícita, usar la misma.
        if (!this.address) this.address = this.signerAddress;
      } catch (err) {
        logger.error('hl_wallet_init_failed', { error: err.message });
      }
    }
  }

  /**
   * El mismo cliente, capaz de firmar en nombre de 'hedge', 'bot' o 'manual'.
   * Sin origen solo sirve para consultar.
   */
  withOrigin(origin) {
    if (!walletPurpose.ORIGINS.includes(origin)) throw new Error(`Origen de orden desconocido: ${origin}`);
    const view = Object.create(this);
    view.origin = origin;
    return view;
  }

  // ------------------------------------------------------------------
  // Helpers internos
  // ------------------------------------------------------------------

  /**
   * POST a HL con:
   *  - Registro de weight global (observabilidad, ver hl-weight-budget)
   *  - Manejo de 429 + Retry-After con exponential backoff (max 3 intentos)
   * Los errores de aplicacion (status "err") NO se reintentan.
   */
  async _post(url, body, { endpoint = null, maxRetries, trace = null } = {}) {
    // Registra weight antes del envio; si 429, cuenta igual (es el costo real).
    if (endpoint) hlWeightBudget.record(endpoint);

    const isInfoRequest = url === INFO_URL;
    const isExchangeRequest = url === EXCHANGE_URL;
    if (isExchangeRequest) _exchangeBreakerCheck();

    const scope = isInfoRequest ? 'info' : isExchangeRequest ? 'exchange' : 'other';
    const endPostTimer = metrics
      .histogram('hl_request_duration_seconds', { scope, endpoint: endpoint || 'unknown' })
      .startTimer();
    metrics.counter('hl_requests_total', { scope, endpoint: endpoint || 'unknown' }).inc();

    // Retry automático en EXCHANGE sólo cuando es seguro: el request debe ser
    // idempotente. Las acciones 'order' traen cloid (HL deduplica por él); las
    // acciones 'cancel' / 'updateLeverage' / 'updateIsolatedMargin' son
    // idempotentes por naturaleza. Para otras (scheduleCancel, withdraw) NO
    // reintentamos: un timeout podría ejecutarse dos veces.
    const exchangeRetryable = isExchangeRequest && _isIdempotentExchangeAction(body?.action || body);

    let safeMaxRetries;
    if (Number.isFinite(maxRetries)) {
      safeMaxRetries = maxRetries;
    } else if (isInfoRequest) {
      safeMaxRetries = Math.max(1, Number(config.hyperliquid?.infoRetryMaxAttempts) || 3);
    } else if (exchangeRetryable) {
      safeMaxRetries = 2;
    } else {
      safeMaxRetries = 0;
    }

    let attempt = 0;
    let lastErr = null;

    while (attempt <= safeMaxRetries) {
      try {
        const response = await httpClient.post(url, body, {
          headers: { 'Content-Type': 'application/json' },
          timeout: 10_000,
        });
        const data = response.data;

        // Hyperliquid devuelve errores de aplicacion con HTTP 200 y status "err".
        // Se MARCA el error en vez de confiar en su texto: el mensaje es el que
        // manda HL, en ingles y sin contrato estable, asi que clasificarlo por
        // patrones deja pasar todo lo que no se anticipo (ver el comentario de
        // `exchangeShouldRetry`).
        if (data?.status === 'err') {
          const appErr = new Error(data.response || 'Error en Hyperliquid API');
          appErr.hlApplicationError = true;
          if (isExchangeRequest) markRejection(appErr, attempt > 0);
          throw appErr;
        }
        if (isExchangeRequest) _exchangeBreakerOnSuccess();
        endPostTimer();
        return data;
      } catch (err) {
        lastErr = err;
        const infoRetryable = isInfoRequest && isHyperliquidRetryableError(err);
        // En EXCHANGE solo reintentamos fallas de red/timeout/5xx, NUNCA un
        // rechazo aplicativo (status:err viene como error con err.response === undefined
        // pero con err.message setmanual arriba). Detectamos el caso "no response"
        // o status de servidor como señal de "desconocemos el resultado".
        const httpStatus = Number(err?.response?.status || 0);
        // Un rechazo aplicativo NUNCA es transitorio: HL ya proceso el request y
        // dijo que no. Se mira la bandera, no el mensaje.
        const looksTransient = !err.hlApplicationError
          && (!err.response
            || httpStatus === 429
            || httpStatus >= 500
            || /econnreset|socket hang up|timeout|etimedout|network/i.test(String(err?.message || '')));
        // Antes esto se decidia con un regex sobre el mensaje, y la lista era de
        // textos EN ESPANOL que arma este servicio ("Orden rechazada", etc.).
        // Pero el throw de `status === 'err'` propaga el texto CRUDO de HL, en
        // ingles: "Position does not have sufficient margin for reduction." no
        // matcheaba nada, y como es un throw propio `err.response` es undefined,
        // asi que `looksTransient` daba true y se reintentaba.
        //
        // El reintento repite el MISMO payload y por lo tanto el mismo nonce, asi
        // que HL siempre contestaba "Invalid nonce: duplicate nonce". No podia
        // funcionar nunca, y ademas PISABA la causa real: el 31 ago quedaron
        // >1300 filas de `protection_decision_log` culpando al nonce cuando el
        // problema era margen.
        const exchangeShouldRetry = exchangeRetryable && looksTransient;

        if ((infoRetryable || exchangeShouldRetry) && attempt < safeMaxRetries) {
          const retryAfterHeader = err.response?.headers?.['retry-after'];
          const retryAfterMs = Number(retryAfterHeader) > 0
            ? Number(retryAfterHeader) * 1000
            : computeBackoffMs(attempt, {
              baseMs: Number(config.hyperliquid?.infoRetryBaseMs) || 350,
              capMs: 10_000,
              jitterMs: 250,
            });
          logger.warn('hl_retry_scheduled', {
            endpoint,
            requestType: body?.type || body?.action?.type || null,
            attempt: attempt + 1,
            retryAfterMs,
            scope: isInfoRequest ? 'info' : 'exchange',
            budget: hlWeightBudget.getSnapshot(),
            error: err.message,
          });
          await sleep(retryAfterMs);
          attempt += 1;
          if (trace) trace.retried = true;
          continue;
        }

        if (isExchangeRequest) _exchangeBreakerOnFailure(err);

        const httpStatusLabel = Number(err?.response?.status || 0) || (err?.circuitBreakerOpen ? 'breaker_open' : 'network');
        metrics.counter('hl_request_errors_total', {
          scope,
          endpoint: endpoint || 'unknown',
          status: String(httpStatusLabel),
        }).inc();
        endPostTimer();

        // Errores propios (no-response) o error aplicativo: NO reintentar.
        if (err.message && !err.response) throw err;

        // Otros errores HTTP: devolver mensaje enriquecido del servidor.
        const message = err.response?.data?.error || err.response?.data || err.message;
        throw Object.assign(new Error(`[HL API] ${message}`), {
          hlStatus: httpStatus, hlRetryAfter: err.response?.headers?.['retry-after'],
        });
      }
    }

    // Se agotaron los reintentos.
    if (isExchangeRequest) _exchangeBreakerOnFailure(lastErr);
    const message = lastErr?.response?.data?.error
      || lastErr?.response?.data
      || lastErr?.message
      || 'rate_limited';
    const finalErr = new Error(`[HL API] ${message}`);
    finalErr.rateLimited = true;
    throw finalErr;
  }

  /**
   * Firma una accion de trading usando EIP-712.
   * Hyperliquid requiere:
   *   1. Hash de la accion usando msgpack + nonce (8 bytes big-endian) + vault flag
   *   2. Firma del "phantom agent" con ese connectionId via EIP-712
   *
   * Referencia: Hyperliquid TypeScript/Python SDK oficial
   */
  async _signAction(action, nonce, vaultAddress = null) {
    if (!this.wallet) {
      throw new Error(
        'Wallet no configurada. Verifica PRIVATE_KEY en el archivo .env'
      );
    }

    // 1. Codificar la accion con msgpack (protocolo requerido por Hyperliquid)
    const msgPackBytes = msgpackEncode(action);

    // 2. Construir el buffer: msgpack(action) + nonce(8 bytes BE) + vault_flag
    const vaultBytes = vaultAddress
      ? (() => {
          const b = new Uint8Array(21);
          b[0] = 1;
          const addrBytes = ethers.getBytes(vaultAddress);
          b.set(addrBytes, 1);
          return b;
        })()
      : new Uint8Array([0]);

    const data = new Uint8Array(msgPackBytes.length + 8 + vaultBytes.length);
    data.set(msgPackBytes);
    const view = new DataView(data.buffer);
    view.setBigUint64(msgPackBytes.length, BigInt(nonce), false); // big-endian
    data.set(vaultBytes, msgPackBytes.length + 8);

    const actionHash = ethers.keccak256(data);

    const phantomAgent = {
      source: config.hyperliquid.isTestnet ? 'b' : 'a', // 'a' = mainnet, 'b' = testnet
      connectionId: actionHash,
    };

    const signature = await this.wallet.signTypedData(
      EIP712_DOMAIN,
      AGENT_TYPES,
      phantomAgent
    );

    const sig = ethers.Signature.from(signature);

    return {
      r: sig.r,
      s: sig.s,
      v: sig.v,
    };
  }

  // ------------------------------------------------------------------
  // Info (lectura de datos)
  // ------------------------------------------------------------------

  /** Obtiene todos los precios mid de todos los activos */
  async getAllMids() {
    return this._post(INFO_URL, { type: 'allMids' }, { endpoint: 'allMids' });
  }

  /** Obtiene metadatos del exchange: lista de activos, sus indices, etc. `dex`: otro mercado de perpetuos (HIP-3). */
  async getMeta({ dex, maxRetries } = {}) {
    return this._post(INFO_URL, { type: 'meta', ...(dex && { dex }) }, { endpoint: 'meta', maxRetries });
  }

  /** Obtiene el estado completo de la cuenta (balances, posiciones) */
  async getClearinghouseState(address) {
    const userAddress = address || this.address;
    if (!userAddress) throw new Error('Direccion de wallet no configurada');
    return this._post(INFO_URL, { type: 'clearinghouseState', user: userAddress }, { endpoint: 'clearinghouseState' });
  }

  /** Obtiene las ordenes abiertas del usuario */
  async getOpenOrders(address) {
    const userAddress = address || this.address;
    if (!userAddress) throw new Error('Direccion de wallet no configurada');
    return this._post(INFO_URL, { type: 'openOrders', user: userAddress }, { endpoint: 'openOrders' });
  }

  /**
   * Ordenes abiertas con los datos de trigger (`isTrigger`, `orderType`,
   * `triggerPx`, `isPositionTpsl`), que `openOrders` no trae.
   */
  async getFrontendOpenOrders(address) {
    const userAddress = address || this.address;
    if (!userAddress) throw new Error('Direccion de wallet no configurada');
    return this._post(INFO_URL, { type: 'frontendOpenOrders', user: userAddress }, { endpoint: 'frontendOpenOrders' });
  }

  /** Obtiene el precio mark y el funding rate de un activo */
  async getMetaAndAssetCtxs() {
    return this._post(INFO_URL, { type: 'metaAndAssetCtxs' }, { endpoint: 'metaAndAssetCtxs' });
  }

  /** Obtiene velas OHLCV de Hyperliquid. `maxRetries`: los de _post si no se indica. */
  async getCandleSnapshot({ asset, interval, startTime, endTime, maxRetries }) {
    return this._post(INFO_URL, {
      type: 'candleSnapshot',
      req: {
        coin: asset,
        interval,
        startTime,
        endTime,
      },
    }, { endpoint: 'candleSnapshot', maxRetries });
  }

  /**
   * Tasas de funding entre dos instantes (ms, inclusive): una por hora, { time,
   * fundingRate }. Como mucho 500 por respuesta, desde `startTime`.
   */
  async getFundingHistory({ asset, startTime, endTime, maxRetries }) {
    return this._post(INFO_URL, {
      type: 'fundingHistory', coin: asset, startTime, endTime,
    }, { endpoint: 'fundingHistory', maxRetries });
  }

  /** Historial de trades de un usuario */
  async getUserFills(address) {
    const userAddress = address || this.address;
    if (!userAddress) throw new Error('Direccion de wallet no configurada');
    return this._post(INFO_URL, { type: 'userFills', user: userAddress }, { endpoint: 'userFills' });
  }

  /**
   * Trades desde `startTime` (inclusive, ms): hasta 2000 por respuesta. Sin
   * reintentos: quien lo usa vuelve más tarde. Su peso crece con lo que devuelve.
   */
  async getUserFillsByTime({ startTime }) {
    if (!this.address) throw new Error('Direccion de wallet no configurada');
    const fills = await this._post(INFO_URL, { type: 'userFillsByTime', user: this.address, startTime }, {
      endpoint: 'userFillsByTime', maxRetries: 0,
    });
    const extraWeight = Array.isArray(fills) ? Math.floor(fills.length / 20) : 0;
    if (extraWeight) hlWeightBudget.record('userFillsByTime', { weightOverride: extraWeight });
    return fills;
  }

  /** Estado de una orden por su `oid` o su `cloid`. */
  async getOrderStatus(oid) {
    if (!this.address) throw new Error('Direccion de wallet no configurada');
    return this._post(INFO_URL, { type: 'orderStatus', user: this.address, oid }, { endpoint: 'orderStatus', maxRetries: 0 });
  }

  // ------------------------------------------------------------------
  // Exchange (acciones de trading)
  // ------------------------------------------------------------------

  /**
   * Envia una accion firmada al endpoint de exchange. Antes comprueba que el
   * origen puede operar en esta wallet (ver wallet-purpose.service.js).
   * @param {object} action - La accion a ejecutar
   * @param {string|null} vaultAddress - Opcional, para operar con vault
   */
  async _sendAction(action, vaultAddress = null, trace = null) {
    if (!this.wallet) {
      const err = new Error('Wallet no configurada. Configura la clave privada en Settings.');
      err.orderNotSent = true;
      throw err;
    }
    await this._assertAllowed(action);
    const now = Date.now();
    // El nonce se fija UNA vez por accion y `_post` reintenta el mismo payload
    // a proposito: si el primer intento si llego a HL, el reintento choca con
    // "duplicate nonce" y NO se ejecuta dos veces. O sea, reusar el nonce es el
    // mecanismo de deduplicacion para fallos de red, no un descuido.
    //
    // Por eso el arreglo del bug de reintentos fue dejar de clasificar los
    // rechazos aplicativos como transitorios, y NO refirmar con nonce nuevo:
    // refirmar convertiria un timeout en una posible doble ejecucion.
    const nonce = Math.max(now, (lastNonces.get(this.signerAddress) || 0) + 1);
    lastNonces.set(this.signerAddress, nonce);
    const signature = await this._signAction(action, nonce, vaultAddress);

    const payload = {
      action,
      nonce,
      signature,
      ...(vaultAddress && { vaultAddress }),
    };

    return this._post(EXCHANGE_URL, payload, { trace });
  }

  async _assertAllowed(action) {
    try {
      if (!this.origin) throw new Error('Orden sin origen: no se envía');
      await walletPurpose.assertOrderAllowed({
        address: this.address,
        origin: this.origin,
        reducing: isReducingAction(action),
        signer: this.signerAddress,
      });
    } catch (err) {
      err.orderNotSent = true;
      throw err;
    }
  }

  _buildLimitOrder({ assetIndex, isBuy, price, size, reduceOnly = false, tif = 'Gtc', cloid = null }) {
    // Orden de campos del Python SDK: a, b, p, s, r, t (s antes de r)
    const order = {
      a: assetIndex,
      b: isBuy,
      p: floatToWire(price),
      s: floatToWire(size),
      r: reduceOnly,
      t: { limit: { tif } },
    };
    if (cloid) order.c = cloid;
    return order;
  }

  /**
   * Genera un clientOrderId (cloid) aleatorio en formato hex de 128 bits.
   * Hyperliquid deduplica órdenes que comparten cloid → reenviar la misma
   * orden tras un timeout no crea duplicados; HL devuelve el resultado original.
   */
  _newCloid() {
    const bytes = new Uint8Array(16);
    // ethers.randomBytes asegura CSPRNG; cae en Math.random solo en entornos que no lo soporten
    try {
      const rand = ethers.randomBytes(16);
      bytes.set(rand);
    } catch (_err) {
      for (let i = 0; i < 16; i += 1) bytes[i] = Math.floor(Math.random() * 256);
    }
    let hex = '0x';
    for (let i = 0; i < bytes.length; i += 1) hex += bytes[i].toString(16).padStart(2, '0');
    return hex;
  }

  _buildTriggerOrder({
    assetIndex,
    isBuy,
    price,
    size,
    reduceOnly = true,
    isMarket = true,
    triggerPx,
    tpsl,
    cloid = null,
  }) {
    // Orden de campos EXACTO del Python SDK oficial de HL: a,b,p,s,r,t
    // (s antes que r — distinto al buildLimitOrder que usa r,s)
    const order = {
      a: assetIndex,
      b: isBuy,
      p: floatToWire(price),
      s: floatToWire(size),
      r: reduceOnly,
      t: {
        trigger: {
          isMarket,
          triggerPx: floatToWire(triggerPx),
          tpsl,
        },
      },
    };
    if (cloid) order.c = cloid;
    return order;
  }

  /**
   * Coloca una orden en el mercado de futuros.
   *
   * @param {object} params
   * @param {number} params.assetIndex - Indice del activo (obtenido de getMeta)
   * @param {boolean} params.isBuy - true = long, false = short
   * @param {string} params.size - Tamano de la posicion (en unidades del activo)
   * @param {string} params.price - Precio limite (para market usar precio muy alto/bajo)
   * @param {boolean} params.reduceOnly - Solo reduce la posicion existente
   * @param {'Gtc'|'Ioc'|'Alo'} params.tif - Time in force
   * @returns {{ oid: number|null, result: object }} oid del resting order (null si se ejecuto inmediatamente)
   */
  async placeOrder({ assetIndex, isBuy, size, price, reduceOnly = false, tif = 'Gtc', cloid = null }) {
    // Siempre adjuntamos cloid: si un reintento llega tras timeout, HL devuelve
    // el mismo status y no crea una segunda orden. Permite al caller pasar su
    // propio cloid para idempotencia end-to-end; si no, generamos uno fresco.
    const effectiveCloid = cloid || this._newCloid();
    const action = {
      type: 'order',
      orders: [
        this._buildLimitOrder({ assetIndex, isBuy, price, size, reduceOnly, tif, cloid: effectiveCloid }),
      ],
      grouping: 'na',
    };

    const trace = {};
    const result = await this._sendAction(action, null, trace);

    // Verificar que la orden realmente se ejecuto (no solo fue aceptada)
    const statuses = result?.response?.data?.statuses || [];
    for (const s of statuses) {
      if (s.error) {
        throw markRejection(new Error(`Orden rechazada: ${s.error}`), trace.retried);
      }
      if (s.canceled !== undefined) {
        throw markRejection(new Error('La orden no pudo ejecutarse (cancelada por IOC sin contrapartida)'), trace.retried);
      }
    }

    // Extraer oid y datos de fill del resting order (GTC/ALO) o del fill inmediato
    const status = statuses[0] || {};
    const oid = status.resting?.oid ?? status.filled?.oid ?? null;
    const filledSz = status.filled?.totalSz != null ? parseFloat(status.filled.totalSz) : null;
    const avgPx = status.filled?.avgPx != null ? parseFloat(status.filled.avgPx) : null;

    return { oid, filledSz, avgPx, cloid: effectiveCloid, result };
  }

  /**
   * Coloca una orden límite GTC para abrir/cerrar posicion.
   * Devuelve directamente el oid para tracking.
   */
  async placeLimit({ assetIndex, isBuy, size, price, reduceOnly = false, tif = 'Gtc' }) {
    const { oid } = await this.placeOrder({ assetIndex, isBuy, size, price, reduceOnly, tif });
    if (!oid) throw new Error('GTC/ALO order no generó oid (puede haberse ejecutado como fill inmediato)');
    return oid;
  }

  /**
   * Coloca una orden trigger (STOP) para ABRIR una posición nueva (no reduce-only).
   * Para LONG entry: isBuy=true, activa cuando precio SUBE a triggerPx.
   * Para SHORT entry alternativo: isBuy=false, activa cuando precio BAJA a triggerPx.
   *
   * @param {number}  assetIndex
   * @param {boolean} isBuy      - true = BUY STOP (LONG), false = SELL STOP
   * @param {string}  size       - tamaño a abrir
   * @param {string}  triggerPx  - precio al que se dispara
   * @returns {number} oid de la orden resting
   */
  async placeTriggerEntry({ assetIndex, isBuy, size, triggerPx }) {
    // p = triggerPx: con isMarket:true HL ejecuta a mercado al dispararse.
    // Calcular un execPrice con slippage genera decimales que violan el tick size
    // del activo → "Order has invalid price". Usar triggerPx directamente evita esto.
    const action = {
      type: 'order',
      orders: [
        this._buildTriggerOrder({
          assetIndex,
          isBuy,
          price: triggerPx,
          size,
          reduceOnly: false,
          isMarket: true,
          triggerPx,
          tpsl: 'sl',
          cloid: this._newCloid(),
        }),
      ],
      grouping: 'na',
    };

    const result = await this._sendAction(action);
    const statuses = result?.response?.data?.statuses || [];
    const status = statuses[0] || {};
    if (status.error) {
      const err = new Error(`Trigger entry rechazada: ${status.error}`);
      // `BadTriggerPx`: el precio ya está al otro lado del disparo.
      if (/^Invalid TP\/SL price\b/.test(status.error)) err.code = 'INVALID_TRIGGER_PRICE';
      throw err;
    }
    const oid = status.resting?.oid ?? null;
    if (!oid) throw new Error('Trigger entry no generó oid resting');
    return oid;
  }

  /**
   * Coloca un Stop Loss nativo sobre una posicion abierta.
   * Para una posicion SHORT que quiere cerrar cuando precio SUBE a triggerPx:
   *   isBuy = true, tpsl = 'sl'
   *
   * @param {number}  assetIndex
   * @param {boolean} isBuy       - true para cerrar SHORT (comprar de vuelta)
   * @param {string}  size        - tamano a cerrar
   * @param {string}  triggerPx   - precio al que se dispara
   * @param {boolean} isMarket    - true = ejecutar como market al disparar
   * @returns {number} oid del SL
   */
  async placeSL({ assetIndex, isBuy, size, triggerPx, isMarket = true, cloid = null }) {
    const action = {
      type: 'order',
      orders: [
        this._buildTriggerOrder({
          assetIndex,
          isBuy,
          price: triggerPx,
          size,
          reduceOnly: true,
          isMarket,
          triggerPx,
          tpsl: 'sl',
          cloid: cloid || this._newCloid(),
        }),
      ],
      grouping: 'na',
    };

    const trace = {};
    const result = await this._sendAction(action, null, trace);

    const statuses = result?.response?.data?.statuses || [];
    const status = statuses[0] || {};
    if (status.error) throw markRejection(new Error(`SL rechazado: ${status.error}`), trace.retried);

    const oid =
      status.resting?.oid ??
      status.filled?.oid ??
      status.triggered?.oid ??
      await this._findOpenTriggerOidWithRetry({ assetIndex, isBuy, size, triggerPx });
    if (!oid) throw new Error('SL no generó oid');
    return oid;
  }

  async placeTP({ assetIndex, isBuy, size, triggerPx, cloid = null }) {
    const action = {
      type: 'order',
      orders: [
        this._buildTriggerOrder({
          assetIndex,
          isBuy,
          price: triggerPx,
          size,
          reduceOnly: true,
          isMarket: true,
          triggerPx,
          tpsl: 'tp',
          cloid: cloid || this._newCloid(),
        }),
      ],
      grouping: 'na',
    };

    const trace = {};
    const result = await this._sendAction(action, null, trace);
    const statuses = result?.response?.data?.statuses || [];
    const status = statuses[0] || {};
    if (status.error) throw markRejection(new Error(`TP rechazado: ${status.error}`), trace.retried);
    const oid =
      status.resting?.oid ??
      status.filled?.oid ??
      status.triggered?.oid ??
      await this._findOpenTriggerOidWithRetry({ assetIndex, isBuy, size, triggerPx });
    if (!oid) throw new Error('TP no generó oid');
    return oid;
  }

  /**
   * Coloca entrada STOP-MARKET + SL encadenado en una sola llamada API.
   * Usa grouping 'normalTpsl': el SL se vincula a la entrada y se activa
   * automáticamente cuando la entrada se llena. Si la entrada se cancela, el SL
   * también se cancela automáticamente.
   *
   * Funciona para ambas direcciones:
   *   SHORT (isBuy=false): SELL STOP dispara cuando precio BAJA a entryTriggerPx
   *                        SL BUY STOP dispara cuando precio SUBE a exitTriggerPx
   *   LONG  (isBuy=true):  BUY STOP dispara cuando precio SUBE a entryTriggerPx
   *                        SL SELL STOP dispara cuando precio BAJA a exitTriggerPx
   *
   * Las órdenes se ejecutan siempre en margen AISLADO (isCross=false en updateLeverage).
   *
   * @param {number}  assetIndex
   * @param {boolean} isBuy          - false = SHORT, true = LONG
   * @param {string}  size           - tamaño formateado
   * @param {string}  entryTriggerPx - precio de disparo de la entrada
   * @param {string}  exitTriggerPx  - precio de disparo del stop-loss
   * @returns {{ entryOid: number, slOid: number }}
   */
  async placeStopEntryWithSL({ assetIndex, isBuy, size, entryTriggerPx, exitTriggerPx }) {
    const slip = 0.002;
    // Precio de ejecución con slippage para garantizar fill en stop-market
    const entryExecPx = isBuy
      ? parseFloat(entryTriggerPx) * (1 + slip)  // BUY STOP: ejecutar levemente por encima
      : parseFloat(entryTriggerPx) * (1 - slip); // SELL STOP: ejecutar levemente por debajo
    const slExecPx = isBuy
      ? parseFloat(exitTriggerPx) * (1 - slip)   // LONG cierra SELL: por debajo
      : parseFloat(exitTriggerPx) * (1 + slip);  // SHORT cierra BUY: por encima

    const action = {
      grouping: 'normalTpsl',
      orders: [
        // 1) Entrada: stop-market para abrir posición (no reduce-only)
        this._buildTriggerOrder({
          assetIndex,
          isBuy,
          price: entryExecPx,
          size,
          reduceOnly: false,
          isMarket: true,
          triggerPx: entryTriggerPx,
          tpsl: 'sl',
          cloid: this._newCloid(),
        }),
        // 2) SL encadenado: se activa automáticamente cuando la entrada se llena
        this._buildTriggerOrder({
          assetIndex,
          isBuy: !isBuy,
          price: slExecPx,
          size,
          reduceOnly: true,
          isMarket: true,
          triggerPx: exitTriggerPx,
          tpsl: 'sl',
          cloid: this._newCloid(),
        }),
      ],
      type: 'order',
    };

    const result = await this._sendAction(action);
    const statuses = result?.response?.data?.statuses || [];

    // statuses[0] = entrada, statuses[1] = SL
    const entrySt = statuses[0] || {};
    const slSt    = statuses[1] || {};

    if (entrySt.error) throw new Error(`Stop entry rechazada: ${entrySt.error}`);
    if (slSt.error)   throw new Error(`Stop SL rechazado: ${slSt.error}`);

    const entryOid = entrySt.resting?.oid ?? entrySt.filled?.oid ?? null;
    const slOid    = slSt.resting?.oid    ?? slSt.filled?.oid    ?? null;

    if (!entryOid) throw new Error('Stop bracket: entry no generó oid');
    if (!slOid)    throw new Error('Stop bracket: SL no generó oid');

    return { entryOid, slOid };
  }

  /**
   * Cancela una orden abierta por su ID.
   * @param {number} assetIndex - Indice del activo
   * @param {number} orderId - ID de la orden (oid)
   */
  async cancelOrder(assetIndex, orderId) {
    const action = {
      type: 'cancel',
      cancels: [{ a: assetIndex, o: orderId }],
    };

    return this._sendAction(action);
  }

  /**
   * Obtiene la posicion abierta de un activo para el usuario configurado.
   * @param {string} assetName - Simbolo (ej: "BTC")
   * @returns {object|null} posicion o null si no hay posicion abierta
   */
  async getPosition(assetName) {
    const state = await this.getClearinghouseState(this.address);
    // Un 200 sin la lista de posiciones no dice que no haya posicion: tomarlo
    // como "plano" deja un short abierto por cerrado. Se lanza como cualquier
    // lectura fallida y quien llama aplica su regla de posicion desconocida.
    if (!Array.isArray(state?.assetPositions)) {
      const err = new Error('Respuesta de Hyperliquid sin assetPositions: posicion ilegible');
      err.code = 'POSITION_STATE_MALFORMED';
      throw err;
    }
    const positions = state.assetPositions;
    const entry = positions.find(
      (p) => p.position?.coin?.toUpperCase() === assetName.toUpperCase()
    );
    if (!entry) return null;
    const pos = entry.position;
    if (!pos || parseFloat(pos.szi) === 0) return null;
    return pos;
  }

  /**
   * Modifica el apalancamiento para un activo.
   * @param {number} assetIndex
   * @param {boolean} isCross - true = cross margin, false = isolated
   * @param {number} leverage - Valor de apalancamiento (1-100)
   */
  async updateLeverage(assetIndex, isCross, leverage) {
    const action = {
      type: 'updateLeverage',
      asset: assetIndex,
      isCross,
      leverage,
    };

    return this._sendAction(action);
  }

  /**
   * Transfiere USDC al slot de margen isolated de un activo.
   *
   * En isolated margin, cada activo tiene su propio pool de garantías separado.
   * Cuando se cambia a isolated mode (updateLeverage isCross=false), el pool comienza
   * vacío. Hay que fondear el slot ANTES de colocar órdenes, de lo contrario HL
   * responde "Insufficient margin to place order".
   *
   * @param {number}  assetIndex - Índice del activo (ej: 0 = BTC)
   * @param {boolean} isBuy      - true = slot LONG, false = slot SHORT
   * @param {number}  usdAmount  - Monto en USD a depositar (entero, redondeado arriba)
   */
  async updateIsolatedMargin(assetIndex, isBuy, usdAmount) {
    const action = {
      type: 'updateIsolatedMargin',
      asset: assetIndex,
      isBuy,
      ntli: Math.round(usdAmount * 1_000_000),  // HL espera micro-USD (6 decimales)
    };

    const result = await this._sendAction(action);
    const status = result?.response?.data?.status;
    // HL devuelve { status: 'ok' } si fue exitoso
    if (status && status !== 'ok') {
      throw new Error(`updateIsolatedMargin rechazado: ${JSON.stringify(status)}`);
    }
    return result;
  }

  /**
   * Retorna los metadatos completos de un activo: indice, szDecimals, maxLeverage.
   * Unico punto de consulta de metadata — reutilizable en toda la app.
   * @param {string} assetName - Simbolo del activo (ej: "BTC")
   * @returns {{ index: number, szDecimals: number, maxLeverage: number, name: string }}
   */
  async getAssetMeta(assetName) {
    const meta = await this.getMeta();
    const universe = meta.universe || [];
    const idx = universe.findIndex(
      (a) => a.name.toUpperCase() === assetName.toUpperCase()
    );
    if (idx === -1) throw new Error(`Activo no encontrado: ${assetName}`);
    const asset = universe[idx];
    return {
      index: idx,
      szDecimals: asset.szDecimals ?? 4,
      maxLeverage: asset.maxLeverage,
      name: asset.name,
    };
  }

  /**
   * Conveniencia: retorna solo el indice del activo.
   * @param {string} assetName
   */
  async getAssetIndex(assetName) {
    const { index } = await this.getAssetMeta(assetName);
    return index;
  }

  async _findOpenTriggerOid({ assetIndex, isBuy, size, triggerPx }) {
    try {
      const [meta, orders] = await Promise.all([
        this.getMeta(),
        this.getOpenOrders(),
      ]);

      const assetName = meta?.universe?.[assetIndex]?.name;
      if (!assetName || !Array.isArray(orders)) return null;

      const wireSize = floatToWire(size);
      const wirePx = floatToWire(triggerPx);
      const expectedSide = isBuy ? 'B' : 'A';

      const candidates = orders.filter((order) => {
        if (String(order.coin || '').toUpperCase() !== String(assetName).toUpperCase()) return false;
        if (order.side && order.side !== expectedSide) return false;
        if (order.sz && !numericEqual(order.sz, wireSize, 1e-6)) return false;
        if (order.limitPx && !numericEqual(order.limitPx, wirePx, 1e-6)) return false;
        return true;
      });

      candidates.sort((a, b) => Number(b.oid || 0) - Number(a.oid || 0));
      return candidates[0]?.oid ? Number(candidates[0].oid) : null;
    } catch (err) {
      logger.warn('hl_resolve_trigger_oid_failed', { error: err.message });
      return null;
    }
  }

  async _findOpenTriggerOidWithRetry(params) {
    for (let attempt = 0; attempt < 6; attempt++) {
      const oid = await this._findOpenTriggerOid(params);
      if (oid) return oid;
      if (attempt < 5) {
        await sleep(250);
      }
    }
    return null;
  }
}

module.exports = HyperliquidService;
module.exports.getExchangeBreakerState = getExchangeBreakerState;

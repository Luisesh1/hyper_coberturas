/**
 * Hyperliquid de mentira para el operador de bots: sustituye a HyperliquidService
 * debajo del TradingService real, que así formatea y comprueba como en producción.
 * Nunca hace peticiones ni usa claves.
 *
 * Lo que reproduce (de la documentación y de cómo responde hoy hyperliquid.service.js):
 * - El tamaño llega como texto y no puede tener más decimales que `szDecimals`.
 * - Orden mínima de 10 USD de valor. SIN VERIFICAR si exime a reduce-only:
 *   `minAppliesToReduceOnly` (por defecto sí, lo más estricto).
 * - reduce-only: rechazada si aumentaría la posición; si es mayor, se recorta.
 * - IOC: se llena lo que haya (`liquidity`, parte de lo pedido) y el resto se
 *   cancela; si no se llena nada, hyperliquid.service lanza con `exchangeRejected`.
 * - `cloid` repetido: rechazo que hyperliquid.service no marca como seguro.
 * - Fallos inyectados con `failNext(method, mode)`:
 *     'reject'          rechazo claro (`exchangeRejected`)
 *     'timeout-applied' la orden entra pero la respuesta se pierde
 *     'timeout-lost'    no llega
 *     'rate-limit'      429 sin entrar
 * - orderStatus por `cloid`: { status: 'unknownOid' } o { status: 'order', order }.
 *   `statusDown` hace que la consulta falle.
 */
const HL_MIN_ORDER_USD = 10;

function uncertain(message, extra = {}) {
  return Object.assign(new Error(message), extra);
}

function rejected(message) {
  return Object.assign(new Error(`Orden rechazada: ${message}`), { exchangeRejected: true });
}

function decimalsOf(text) {
  const [, fraction = ''] = String(text).split('.');
  return fraction.length;
}

function createFakeExchange({
  asset = 'ETH', szDecimals = 4, mid = 2000, liquidity = 1, impact = 0, minAppliesToReduceOnly = true,
  withdrawable = 1_000_000, position = null, exactPrices = false,
} = {}) {
  // Con `exactPrices`, como el simulador: el precio con `impact`, a 8 decimales, también
  // en los SL/TP (que se ejecutan a mercado). Sin él, a 5 cifras como Hyperliquid.
  const priceOf = (price, isBuy) => {
    const moved = isBuy ? price * (1 + state.impact) : price * (1 - state.impact);
    return exactPrices ? Number(moved.toFixed(8)) : Number(moved.toPrecision(5));
  };
  const state = {
    mid,
    mark: mid,
    liquidity,
    impact,
    statusDown: false,
    position: position ? { ...position } : null, // { side, qty, entryPx }
    triggers: [],
    orders: new Map(), // cloid -> { oid, origSz, sz, status }
    failures: [],
    calls: [],
    executed: [], // cloid de cada orden que se ejecutó
    // Cada ejecución: { kind: 'market' | 'sl' | 'tp', cloid, isBuy, qty, price, opening }.
    fills: [],
    // Resultado cerrado, sin comisiones, redondeado en cada ejecución como el simulador.
    realizedPnl: 0,
    nextOid: 100,
  };

  const failNext = (method, mode) => state.failures.push({ method, mode });
  const takeFailure = (method) => {
    const index = state.failures.findIndex((item) => item.method === method);
    return index === -1 ? null : state.failures.splice(index, 1)[0].mode;
  };
  const signed = () => (state.position ? (state.position.side === 'long' ? 1 : -1) * state.position.qty : 0);

  function applyFill(isBuy, qty, price, { kind = 'market', cloid = null } = {}) {
    const delta = isBuy ? qty : -qty;
    const before = signed();
    state.fills.push({
      kind, cloid, isBuy, qty, price, opening: before === 0,
    });
    if (before !== 0 && Math.sign(delta) !== Math.sign(before)) {
      const closed = Math.min(qty, Math.abs(before));
      const gross = (price - state.position.entryPx) * Math.sign(before) * closed;
      state.realizedPnl += Number(gross.toFixed(4));
    }
    const after = Number((before + delta).toFixed(10));
    if (after === 0) {
      state.position = null;
    } else if (Math.sign(after) === Math.sign(before) && Math.abs(after) > Math.abs(before)) {
      const entryPx = ((state.position.entryPx * Math.abs(before)) + (price * qty)) / Math.abs(after);
      state.position = { side: after > 0 ? 'long' : 'short', qty: Math.abs(after), entryPx };
    } else if (Math.sign(after) === Math.sign(before)) {
      state.position = { ...state.position, qty: Math.abs(after) };
    } else {
      state.position = { side: after > 0 ? 'long' : 'short', qty: Math.abs(after), entryPx: price };
    }
    // Un SL/TP reduce-only sin posición que reducir se cancela.
    if (!state.position) state.triggers = [];
  }

  /** La orden de verdad, una vez superados los fallos inyectados. */
  function execute({ isBuy, size, reduceOnly, cloid }) {
    if (state.orders.has(cloid)) throw uncertain('Orden rechazada: duplicate cloid');
    if (decimalsOf(size) > szDecimals) throw rejected('Order has invalid size.');
    let qty = Number(size);
    if (!(qty > 0)) throw rejected('Order has zero size.');
    const oid = state.nextOid += 1;
    if (reduceOnly) {
      const held = signed();
      if (held === 0 || (isBuy ? held > 0 : held < 0)) {
        state.orders.set(cloid, { oid, origSz: size, sz: size, status: 'reduceOnlyRejected' });
        throw rejected('Reduce only order would increase position.');
      }
      qty = Math.min(qty, Math.abs(held));
    }
    if ((!reduceOnly || minAppliesToReduceOnly) && qty * state.mid < HL_MIN_ORDER_USD) {
      state.orders.set(cloid, { oid, origSz: size, sz: size, status: 'minTradeNtlRejected' });
      throw rejected('Order must have minimum value of $10.');
    }
    const filled = Number((qty * state.liquidity).toFixed(szDecimals));
    if (filled <= 0) {
      state.orders.set(cloid, { oid, origSz: size, sz: size, status: 'canceled' });
      throw rejected('IOC sin contrapartida');
    }
    // Los precios de Hyperliquid tienen como mucho 5 cifras significativas.
    const price = priceOf(state.mid, isBuy);
    applyFill(isBuy, filled, price, { cloid });
    state.executed.push(cloid);
    const left = Number((Number(size) - filled).toFixed(szDecimals));
    state.orders.set(cloid, { oid, origSz: size, sz: String(left), status: left > 0 ? 'canceled' : 'filled' });
    return { oid, filledSz: filled, avgPx: price, cloid, result: {} };
  }

  function withFailures(method, run) {
    const mode = takeFailure(method);
    if (mode === 'reject') throw rejected('Insufficient margin to place order.');
    if (mode === 'rate-limit') throw uncertain('Request failed with status code 429', { response: { status: 429 } });
    if (mode === 'timeout-lost') throw uncertain('timeout of 10000ms exceeded');
    const result = run();
    if (mode === 'timeout-applied') throw uncertain('timeout of 10000ms exceeded');
    return result;
  }

  function placeTrigger(kind, { isBuy, size, triggerPx, cloid }) {
    return withFailures(kind === 'sl' ? 'placeSL' : 'placeTP', () => {
      if (state.orders.has(cloid)) throw uncertain('Orden rechazada: duplicate cloid');
      if (decimalsOf(size) > szDecimals) throw rejected('Order has invalid size.');
      const oid = state.nextOid += 1;
      state.orders.set(cloid, { oid, origSz: size, sz: size, status: 'open', trigger: true });
      state.triggers.push({
        oid, cloid, kind, isBuy, size: Number(size), triggerPx: Number(triggerPx), timestamp: Date.now(),
      });
      return oid;
    });
  }

  const hl = {
    async getAssetMeta(name) {
      if (name.toUpperCase() !== asset) throw new Error(`Activo no encontrado: ${name}`);
      return { index: 1, szDecimals, maxLeverage: 50, name: asset };
    },
    async getAssetIndex(name) { return (await hl.getAssetMeta(name)).index; },
    async getAllMids() { return { [asset]: String(state.mid) }; },
    async getMetaAndAssetCtxs() {
      return [{ universe: [{ name: 'BTC' }, { name: asset }] }, [{ markPx: '1' }, { markPx: String(state.mark) }]];
    },
    async getClearinghouseState() {
      const { position: held } = state;
      return {
        withdrawable: String(withdrawable),
        marginSummary: { accountValue: String(withdrawable) },
        assetPositions: held ? [{
          position: {
            coin: asset, szi: String(signed()), entryPx: String(held.entryPx), marginUsed: '0', leverage: { type: 'cross' },
          },
        }] : [],
      };
    },
    async getPosition(name) {
      if (!state.position || name.toUpperCase() !== asset) return null;
      return { coin: asset, szi: String(signed()), entryPx: String(state.position.entryPx) };
    },
    async updateLeverage() { return { status: 'ok' }; },
    async placeOrder(params) {
      state.calls.push({ method: 'placeOrder', ...params });
      return withFailures('placeOrder', () => execute(params));
    },
    async placeSL(params) {
      state.calls.push({ method: 'placeSL', ...params });
      return placeTrigger('sl', params);
    },
    async placeTP(params) {
      state.calls.push({ method: 'placeTP', ...params });
      // Como hyperliquid.service: devuelve el oid.
      return placeTrigger('tp', params);
    },
    async getFrontendOpenOrders() {
      return state.triggers.map((item) => ({
        coin: asset,
        side: item.isBuy ? 'B' : 'A',
        isTrigger: true,
        reduceOnly: true,
        sz: String(item.size),
        timestamp: item.timestamp,
        triggerPx: String(item.triggerPx),
        orderType: item.kind === 'sl' ? 'Stop Market' : 'Take Profit Market',
        oid: item.oid,
        isPositionTpsl: false,
      }));
    },
    async cancelOrder(_assetIndex, oid) {
      state.calls.push({ method: 'cancelOrder', oid });
      state.triggers = state.triggers.filter((item) => item.oid !== oid);
      return { status: 'ok' };
    },
    async getOrderStatus(cloid) {
      state.calls.push({ method: 'orderStatus', cloid });
      if (state.statusDown) throw uncertain('Request failed with status code 429', { response: { status: 429 } });
      const order = state.orders.get(cloid);
      if (!order) return { status: 'unknownOid' };
      return {
        status: 'order',
        order: { order: { oid: order.oid, origSz: order.origSz, sz: order.sz, cloid }, status: order.status, statusTimestamp: Date.now() },
      };
    },
  };

  return {
    hl,
    state,
    failNext,
    /** Las órdenes enviadas (no las consultas), en orden. */
    sent: () => state.calls.filter((call) => call.method !== 'orderStatus'),
    orders: () => state.calls.filter((call) => call.method === 'placeOrder'),
    /** La posición como la lee el operador. */
    position: () => (state.position ? { side: state.position.side, qty: state.position.qty, entryPrice: state.position.entryPx } : null),
    triggers: () => state.triggers.map(({ kind, size, triggerPx }) => ({ kind, size, triggerPx })),
    /**
     * Salta el SL/TP que cumpla `match`: reduce-only a mercado en su precio, como
     * mucho la posición. SIN VERIFICAR en testnet: el estado que queda (`filled`).
     * `price`: al que se ejecuta, si no es el de disparo (un hueco que lo pasó).
     */
    fire(match, { fraction = 1, status = null, price = null } = {}) {
      const item = state.triggers.find(match);
      if (!item) throw new Error('No hay ese SL/TP');
      state.triggers = state.triggers.filter((other) => other !== item);
      const held = Math.abs(signed());
      // `fraction` < 1: su orden a mercado se llena solo en parte (o nada), y queda
      // 'triggered' salvo que se diga otro estado. SIN VERIFICAR en testnet (item 12).
      const qty = Math.min(Number((item.size * fraction).toFixed(szDecimals)), held);
      const at = price ?? item.triggerPx;
      if (qty > 0) applyFill(item.isBuy, qty, exactPrices ? priceOf(at, item.isBuy) : at, { kind: item.kind, cloid: item.cloid });
      const entry = state.orders.get(item.cloid);
      const left = Number((item.size - qty).toFixed(szDecimals));
      state.orders.set(item.cloid, {
        ...entry, sz: String(left), status: status ?? (left > 0 ? 'triggered' : 'filled'), fired: item,
      });
      return item.cloid;
    },
    /** Lo que sigue de un SL/TP que saltó: `qty` más ejecutado y su estado final. */
    settleFired(cloid, { qty = 0, status = 'filled' } = {}) {
      const entry = state.orders.get(cloid);
      const held = Math.abs(signed());
      const fill = Math.min(qty, held);
      if (fill > 0) applyFill(entry.fired.isBuy, fill, entry.fired.triggerPx, { kind: entry.fired.kind, cloid });
      const left = Number((Number(entry.sz) - fill).toFixed(szDecimals));
      state.orders.set(cloid, { ...entry, sz: String(left), status });
    },
    /** Una persona (o Hyperliquid) quita un SL/TP: queda 'canceled'. */
    cancelTrigger(match) {
      const item = state.triggers.find(match);
      state.triggers = state.triggers.filter((other) => other !== item);
      state.orders.set(item.cloid, { ...state.orders.get(item.cloid), status: 'canceled' });
      return item.cloid;
    },
  };
}

module.exports = { HL_MIN_ORDER_USD, createFakeExchange };

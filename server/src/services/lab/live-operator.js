/**
 * live-operator.js
 *
 * Ejecuta en Hyperliquid las acciones de una vela, las mismas que aplica el
 * simulador (strategy-runner/simulator.js), con las reglas de reducer.js:
 *
 * - Antes de cada acción se comprueba la posición con checkAction. Las
 *   cantidades se calculan en el momento con resolveOpenSize y planReduction, que
 *   redondean al paso del activo y rechazan lo que no llega a la orden mínima.
 * - Los SL/TP salen del precio medio de ejecución (resolveLevel). Si ese precio
 *   ya pasó un nivel (findCrossedLevel), se cierra en el momento.
 * - Cada orden lleva un `cloid` que sale del bot, la vela, `intentIndex` y el tipo
 *   de la acción: reiniciar en la misma vela da los mismos y no repite nada. Antes
 *   de enviarla se guarda que se va a enviar (`state.orders`).
 * - Resultado incierto (sin respuesta, ni rechazo claro): se consulta la orden
 *   por su `cloid` antes de reintentar. Si Hyperliquid no la conoce se reenvía una
 *   vez con el mismo `cloid`; si no se puede saber, queda `sent` y el bot no abre
 *   nada hasta resolverla (settleOrders), aunque sí puede cerrar.
 * - Un SL o TP nuevo se pone antes de quitar el anterior: la posición nunca queda
 *   sin stop en la bolsa por cambiarlo.
 * - Invertir con la apertura rechazada deja el bot plano y registrado. Tras un
 *   cierre a medias no se abre: lo que queda conserva su protección y el cierre se
 *   reintenta en la vela siguiente (`pendingClose`).
 *
 * Estado (`state`, JSON en bot_instances.strategy_state_json.operator):
 *   candleTime, actions   la vela en curso y sus acciones; tras un reinicio se
 *     usan estas y no las que vuelva a dar la estrategia
 *   orders: { [clave]: { cloid, status: 'sent' | 'done' | 'failed', result } }
 *   protection: { side, entryPrice, stop, takeProfit, partial, orders } | null
 *     orders: { sl: [{ oid, cloid }], tp: [...] } las órdenes vivas de cada nivel;
 *     se quitan por su identidad, nunca por su precio
 *     partial: { price, qty, remaining, breakEven, filled, ref, attempt }; si no
 *     entra se reintenta con otro `cloid` (`partial#n`)
 *   resize: { id, reason, kinds, attempt, after } | null  SL/TP al tamaño nuevo,
 *     apuntado antes de la reducción que lo pide (`after`): tras un reinicio se acaba
 *   pendingClose: { side, reason, candleTime } | null
 *
 * `pendingOnly` (entre velas): solo lo pendiente. Detecta la parcial ejecutada
 * (consultando su orden) y pasa el SL/TP al resto, con el stop a la entrada si se
 * pidió, como el simulador; reintenta la parcial y termina un cambio de SL/TP.
 *
 * `hooks` (todos opcionales) conecta con el bot (bot-parity.mixin.js): guardar el
 * estado, el registro de la posición propia y la marca de SL/TP pendiente,
 * apuntar las órdenes para cruzarlas con sus ejecuciones y `checkLimits`, los
 * límites del bot antes de cada apertura (lab/risk-limits.js): solo pueden impedirla.
 */
const { MESSAGES } = require('../../strategy-runner/contract/intents');
const {
  checkAction, findCrossedLevel, planReduction, resolveLevel, resolveOpenSize,
} = require('../../strategy-runner/contract/reducer');
const { deriveCloid } = require('../../utils/cloid');

const STATE_VERSION = 1;
// Intentos rechazados de la orden parcial antes de dejarla: el motivo se repetiría.
const MAX_PARTIAL_ATTEMPTS = 5;
const DUST = 1e-9;
const KINDS = ['sl', 'tp'];
const LEVEL_OF = { sl: 'stop', tp: 'takeProfit' };
const ROLE = { open: 'entry', reduce: 'exit', close: 'exit', sl: 'stop', tp: 'take_profit' };
// El cierre de trading.service reintenta una IOC sin llenado con este sufijo.
const WIDER_SLIPPAGE = 'wider-slippage';

const clean = (qty) => Number(qty.toFixed(8));
/** Un oid de Hyperliquid (entero positivo), o null. */
const asOid = (value) => (Number.isSafeInteger(Number(value)) && Number(value) > 0 && typeof value !== 'object' ? Number(value) : null);
const toQty = (value) => (value == null || value === '' || !Number.isFinite(Number(value)) ? null : Number(value));
/** Lo ejecutado según la respuesta, la consulta o lo ya apuntado; null si no se sabe. */
const filledOf = (sent) => toQty(sent.response?.closedSize ?? sent.response?.filledQty ?? sent.status?.filledQty ?? sent.filledQty);

/** `cloid` de una orden: el mismo para la misma acción de la misma vela. */
function orderCloid(botId, candleTime, intentIndex, type, leg = 'order') {
  return deriveCloid(`bot:${botId}|candle:${candleTime}|intent:${intentIndex}|${type}`, leg);
}

function orderKeyOf(candleTime, action, leg) {
  return `${candleTime}:${action.intentIndex}:${action.type}:${leg}`;
}

function emptyState() {
  return {
    version: STATE_VERSION, candleTime: null, actions: [], orders: {}, protection: null, resize: null, seq: 0, pendingClose: null,
  };
}

/** Estado guardado, o uno vacío si no hay o no es de esta versión. */
function readState(raw) {
  if (!raw || typeof raw !== 'object' || raw.version !== STATE_VERSION) return emptyState();
  return {
    ...emptyState(),
    ...structuredClone(raw),
    orders: structuredClone(raw.orders || {}),
  };
}

/**
 * Empieza (o retoma) una vela: de las anteriores solo quedan las órdenes que no
 * se sabe si llegaron. En la misma vela, las acciones son las ya guardadas.
 */
function startCandle(state, candleTime, actions) {
  if (state.candleTime === candleTime) return state;
  // Quedan las que no se sabe si llegaron y la que espera el cambio de SL/TP pendiente.
  const unresolved = Object.fromEntries(Object.entries(state.orders)
    .filter(([key, order]) => order.status === 'sent' || key === state.resize?.after));
  return { ...state, candleTime, actions: structuredClone(actions), orders: unresolved };
}

/** SL, TP o parcial, con o sin número de intento (`sl#2`, `partial#1`). */
const isTriggerLeg = (leg) => [...KINDS, 'partial'].includes(String(leg).split('#')[0]);

const unresolvedOrders = (state) => Object.entries(state.orders).filter(([, order]) => order.status === 'sent');

/** Un error del que no se sabe si la orden entró. */
const isUncertain = (error) => !error.orderNotSent && !error.exchangeRejected;

async function queryOrder(trading, cloid) {
  try {
    return await trading.getOrderStatus({ cloid });
  } catch (error) {
    return { status: 'unreadable', error };
  }
}

/** Lo que dice la consulta: { outcome: 'done' | 'rejected' | 'unknown' | 'unconfirmed', status }. */
function readStatus(status, { isTrigger }) {
  if (status.status === 'unknown') return { outcome: 'unknown', status };
  if (status.status === 'filled') return { outcome: 'done', status };
  // Un SL/TP que espera su precio, o que ya saltó, está puesto. Una IOC no espera.
  if (isTrigger && ['open', 'triggered'].includes(status.status)) return { outcome: 'done', status };
  if (['canceled', 'rejected'].includes(status.status)) {
    return status.filledQty > DUST ? { outcome: 'done', status } : { outcome: 'rejected', status };
  }
  return { outcome: 'unconfirmed', status };
}

/**
 * Envía una orden con un `cloid` fijo. Si no se sabe qué pasó, la consulta; si
 * Hyperliquid no la conoce, la reenvía una vez con el mismo `cloid`.
 * Devuelve { outcome: 'done' | 'rejected' | 'unconfirmed', response?, status?, error? }.
 */
async function sendOnce(trading, cloid, send, { isTrigger = false, alsoQuery = null } = {}) {
  let lastError = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return { outcome: 'done', response: await send() };
    } catch (error) {
      lastError = error;
      if (!isUncertain(error)) return { outcome: 'rejected', error };
      let read = readStatus(await queryOrder(trading, cloid), { isTrigger });
      // La segunda orden de un cierre que no se llenó a la primera.
      if (alsoQuery && read.outcome === 'rejected') {
        const second = readStatus(await queryOrder(trading, alsoQuery), { isTrigger });
        if (second.outcome !== 'unknown') read = second;
      }
      if (read.outcome === 'unknown' && attempt === 0) continue;
      if (read.outcome === 'unknown') return { outcome: 'unconfirmed', error };
      return { ...read, error };
    }
  }
  return { outcome: 'unconfirmed', error: lastError };
}

/** Código de una orden que ya consta como fallida en esta vela. */
function failedCode(action, prior) {
  const code = prior.code ?? (action.type === 'open' ? 'open_rejected' : 'close_rejected');
  return { code, message: MESSAGES[code] };
}

function failure(action, code, extra = {}) {
  return {
    index: action.intentIndex, kind: action.type, status: 'failed', code, message: MESSAGES[code], ...extra,
  };
}

/**
 * Las órdenes que quedaron sin saber si llegaron (de esta vela o de otra). Las que
 * Hyperliquid no conoce pasan a reenviarse si son de la vela en curso y a darse por
 * no enviadas si son de una anterior. Devuelve { state, unresolved }.
 */
async function settleOrders({ state: rawState, trading, candleTime = null, hooks = {} }) {
  const state = readState(rawState);
  let changed = false;
  for (const [key, order] of unresolvedOrders(state)) {
    const read = readStatus(await queryOrder(trading, order.cloid), { isTrigger: isTriggerLeg(order.leg) });
    if (read.outcome === 'unconfirmed') continue;
    changed = true;
    if (read.outcome === 'unknown') {
      if (order.candleTime === candleTime) delete state.orders[key];
      else state.orders[key] = { ...order, status: 'failed', code: 'order_unconfirmed', settled: 'not_sent' };
      continue;
    }
    state.orders[key] = {
      ...order,
      status: read.outcome === 'done' ? 'done' : 'failed',
      settled: read.status.status,
      filledQty: read.status.filledQty ?? null,
      oid: read.status.oid ?? null,
    };
    if (read.status.oid) hooks.track?.(order.role, order.cloid, { oid: read.status.oid });
  }
  if (changed) await hooks.save?.(state);
  return { state, unresolved: unresolvedOrders(state).map(([key]) => key) };
}

/**
 * Lo que queda por hacer entre velas: 'act' (un cambio de SL/TP a medias, o la
 * parcial sin poner), 'watch' (la parcial puesta, por si se ejecuta) o 'none'.
 */
function pendingWork(rawState) {
  const state = readState(rawState);
  if (!state.protection) return 'none';
  const partial = state.protection.partial;
  const watching = partial && !partial.filled && !partial.abandoned;
  if (state.resize || (watching && !partial.ref)) return 'act';
  return watching ? 'watch' : 'none';
}

/**
 * Si la orden de la parcial ya no está simplemente esperando su precio: saltó,
 * se ejecutó, o se canceló o rechazó. Entonces hay que leer la posición. Sin poder
 * saberlo, false.
 */
async function partialChanged(rawState, trading) {
  const ref = readState(rawState).protection?.partial?.ref;
  if (!ref) return false;
  const status = await queryOrder(trading, ref.cloid);
  return ['filled', 'triggered', 'canceled', 'rejected'].includes(status.status);
}

/**
 * Aplica las acciones de la vela, en orden, sobre la posición real.
 *
 * - `position`: la posición propia leída justo antes, { side, qty, entryPrice } o null.
 * - `isConfirmed`: false si la lectura puede ir atrasada; entonces no abre.
 * - `market`: { szDecimals, minOrderUsd }. `equity`: el capital, para % del capital.
 * - `ownSize`: si la posición es mayor que la del bot, lo que es suyo.
 * - `managed`: el registro de la posición propia (bot-managed-position.js).
 *
 * Devuelve { results, failed, managedPosition, state, unconfirmed, missingProtection }.
 * `failed` tiene la forma de simulator.apply.
 */
async function executeActions({
  bot, actions, candle, trading, position = null, isConfirmed = true, market = {}, equity = null,
  ownSize = null, managed = null, state: rawState = null, hooks = {}, pendingOnly = false,
}) {
  const saved = readState(rawState);
  // Solo lo pendiente (entre velas): sigue la vela guardada y no repite sus acciones.
  const time = pendingOnly ? (saved.candleTime ?? candle.closeTime) : candle.closeTime;
  const isNewCandle = saved.candleTime !== time;
  const state = pendingOnly ? saved : startCandle(saved, time, actions);
  const results = [];
  const missingProtection = new Set();
  let current = position && position.qty > DUST ? { ...position } : null;
  let record = managed;
  let unconfirmed = !isConfirmed || unresolvedOrders(state).some(([, order]) => order.candleTime !== time);
  const asset = bot.asset;
  const save = async () => { await hooks.save?.(state); };
  const setManaged = async (next) => {
    record = next;
    await hooks.setManaged?.(next);
  };
  const orderKey = (action, leg) => orderKeyOf(time, action, leg);
  const heldQty = () => (ownSize != null ? Math.min(ownSize, current?.qty ?? ownSize) : current?.qty);

  async function priceNow() {
    try {
      const mid = await trading.getMidPrice({ asset });
      if (mid > 0) return mid;
    } catch { /* sin precio del momento, el del cierre de la vela */ }
    return Number(candle.close);
  }

  /**
   * Una orden de la acción: guarda que se envía, la envía y apunta el resultado.
   * Si en esta vela ya se hizo, devuelve lo apuntado sin enviar nada.
   */
  async function order(action, leg, send, options = {}) {
    // `options.time`: la de un paso que sigue de una vela a otra (cambio de SL/TP,
    // parcial), para que su `cloid` no cambie y no se mande dos veces.
    const at = options.time ?? time;
    const key = orderKeyOf(at, action, leg);
    const prior = state.orders[key];
    if (prior) {
      const outcome = { done: 'done', failed: 'rejected', sent: 'unconfirmed' }[prior.status];
      return { outcome, repeated: true, cloid: prior.cloid, oid: prior.oid ?? null, filledQty: prior.filledQty ?? null, price: prior.price ?? null };
    }
    const cloid = orderCloid(bot.id, at, action.intentIndex, action.type, leg);
    const role = options.role ?? ROLE[leg] ?? ROLE[action.type];
    state.orders[key] = { cloid, leg, role, candleTime: at, status: 'sent' };
    try {
      await save();
    } catch (error) {
      delete state.orders[key];
      return { outcome: 'unsaved', error };
    }
    hooks.track?.(role, cloid, { candleTime: at });
    const sent = await sendOnce(trading, cloid, () => send(cloid), {
      ...options, ...(options.isClose && { alsoQuery: deriveCloid(cloid, WIDER_SLIPPAGE) }),
    });
    if (sent.outcome === 'rejected') hooks.trackFailure?.(cloid, sent.error);
    const oid = asOid(sent.response?.result?.oid) ?? asOid(sent.response?.result?.[`${options.kind ?? leg}Oid`]) ?? asOid(sent.status?.oid);
    if (oid) hooks.track?.(role, cloid, { oid, candleTime: at });
    if (sent.outcome !== 'unconfirmed') {
      state.orders[key] = {
        ...state.orders[key],
        status: sent.outcome === 'done' ? 'done' : 'failed',
        oid,
        filledQty: filledOf(sent),
        price: Number(sent.response?.result?.avgPx ?? sent.response?.closePrice) || null,
        ...(sent.error && { error: sent.error.message }),
      };
      // La orden ya salió: si no se puede guardar, el `cloid` evita repetirla.
      await save().catch(() => {});
    }
    return { ...sent, cloid, oid };
  }

  /**
   * Pone un SL o TP. Devuelve { ref, outcome }: `ref` ({ oid, cloid }) si quedó
   * puesto, para quitarlo después por su identidad y no por su precio.
   */
  async function placeLevel(action, kind, price, size, leg = kind, at = undefined) {
    const placed = await order(action, leg, (cloid) => trading.setSLTP({
      asset, side: current.side, size, [`${kind}Price`]: price, [`${kind}Cloid`]: cloid, exactSteps: true,
    }), { isTrigger: true, kind, ...(at != null && { time: at }) });
    if (placed.outcome !== 'done') return { ref: null, outcome: placed.outcome, error: placed.error };
    const oid = asOid(placed.oid) ?? asOid(placed.response?.result?.[`${kind}Oid`]);
    return { ref: { oid, cloid: placed.cloid }, outcome: 'done' };
  }

  /** Las órdenes vivas de un nivel, guardadas en `state.protection.orders`. */
  function refsOf(kind) {
    const protection = state.protection;
    protection.orders = protection.orders ?? { sl: [], tp: [] };
    protection.orders[kind] = protection.orders[kind] ?? [];
    return protection.orders[kind];
  }

  function remember(kind, ref) {
    const refs = refsOf(kind);
    if (!refs.some((item) => item.cloid === ref.cloid)) refs.push(ref);
  }

  /** El `oid` de una orden propia; si no se apuntó, se pregunta por su `cloid`. */
  async function oidOf(ref) {
    if (ref.oid) return ref.oid;
    const status = await trading.getOrderStatus({ cloid: ref.cloid });
    return status.oid ?? null;
  }

  /**
   * Quita las órdenes `kind` anteriores, ya puesta `keep`. Solo las del bot, por su
   * identidad: nunca otra orden al mismo precio (la parcial, o una manual). No lanza.
   */
  async function cancelLevel(kind, keep) {
    const kept = [];
    for (const ref of refsOf(kind)) {
      if (ref.cloid === keep.cloid) {
        kept.push(ref);
        continue;
      }
      try {
        const oid = await oidOf(ref);
        if (oid) await trading.cancelOrder(asset, oid);
      } catch (error) {
        // Ya ejecutada o quitada: no queda nada que quitar.
        const status = await queryOrder(trading, ref.cloid);
        if (['open', 'unreadable'].includes(status.status)) {
          kept.push(ref);
          results.push({ index: null, kind: 'cancel', status: 'warning', message: `No se pudo quitar el ${kind.toUpperCase()} anterior: ${error.message}` });
        }
      }
    }
    state.protection.orders[kind] = kept;
  }

  /** Cierre total de lo que es del bot. Devuelve true si no queda nada suyo. */
  async function closeAll(action, reason, leg = 'order') {
    const size = heldQty();
    const sent = await order(action, leg, (cloid) => trading.closePosition({
      accountId: bot.accountId, asset, side: current.side, size, cloid, exactSteps: true,
    }), { isClose: true, role: 'exit' });
    if (sent.outcome === 'unsaved') {
      results.push(failure(action, 'order_unsaved', { error: sent.error.message }));
      return false;
    }
    if (sent.outcome === 'unconfirmed') {
      unconfirmed = true;
      results.push(failure(action, 'order_unconfirmed'));
      return false;
    }
    if (sent.outcome === 'rejected') {
      state.pendingClose = { side: current.side, reason, candleTime: time };
      results.push(failure(action, 'close_rejected', { error: sent.error?.message }));
      return false;
    }
    const closed = filledOf(sent) ?? size;
    const left = clean(Math.max(0, size - closed));
    const price = Number(sent.response?.closePrice) || sent.price || null;
    if (left > DUST) {
      current = { ...current, qty: clean(current.qty - closed) };
      if (record) await setManaged({ ...record, size: clean(Math.min(record.size, left)) });
      state.pendingClose = { side: current.side, reason, candleTime: time };
      results.push(failure(action, 'close_rejected', { qty: closed, price, remaining: left }));
      return false;
    }
    const side = current.side;
    const isWhole = ownSize == null;
    current = null;
    state.protection = null;
    state.resize = null;
    state.pendingClose = null;
    await setManaged(null);
    // Solo con la posición entera cerrada deja de hacer falta su SL/TP pendiente.
    if (isWhole) await hooks.setProtectionMarker?.(null);
    results.push({
      index: action.intentIndex, kind: action.type, status: 'done', side, qty: closed, price, reason, cloid: sent.cloid, repeated: sent.repeated === true,
    });
    return true;
  }

  /**
   * Pone la orden de la salida parcial. Cada intento lleva su `cloid` (`partial`,
   * `partial#1`...): uno rechazado no impide el siguiente. Devuelve true si quedó.
   */
  async function placePartial() {
    const partial = state.protection.partial;
    const leg = partial.attempt ? `partial#${partial.attempt}` : 'partial';
    const { ref, outcome, error } = await placeLevel(
      { type: 'partial', intentIndex: 'partial' }, 'tp', partial.price, partial.qty, leg, partial.time ?? time,
    );
    if (ref) {
      partial.ref = ref;
      return true;
    }
    // Sin saber si entró, se espera a la consulta; rechazada, el próximo intento es otro.
    if (outcome !== 'unconfirmed') nextPartialAttempt(error?.message);
    return false;
  }

  /** Un intento más de la parcial; tras MAX_PARTIAL_ATTEMPTS se deja y se avisa. */
  function nextPartialAttempt(reason) {
    const partial = state.protection.partial;
    partial.attempt = (partial.attempt ?? 0) + 1;
    if (partial.attempt < MAX_PARTIAL_ATTEMPTS) return;
    partial.abandoned = true;
    results.push({
      index: 'partial', kind: 'partial', status: 'failed', code: 'partial_abandoned', message: MESSAGES.partial_abandoned, error: reason ?? null,
    });
  }

  /** SL, TP y salida parcial de una posición recién abierta. Devuelve los que faltan. */
  async function protectEntry(action, entryPrice) {
    const levels = {
      stop: resolveLevel('stop', action.stop, current.side, entryPrice),
      takeProfit: resolveLevel('takeProfit', action.takeProfit, current.side, entryPrice),
    };
    state.protection = { side: current.side, entryPrice, ...levels, partial: null, orders: { sl: [], tp: [] } };
    const crossed = findCrossedLevel(levels, current.side, entryPrice);
    if (crossed) {
      // Ya alcanzado al ejecutarse: cuenta como tocado y se cierra en el momento.
      await closeAll(action, crossed === 'stop' ? 'stop_loss' : 'take_profit', 'crossed');
      return [];
    }
    const missing = [];
    // El stop primero: es lo que limita la pérdida.
    for (const kind of KINDS) {
      const price = levels[LEVEL_OF[kind]];
      if (price == null) continue;
      const { ref } = await placeLevel(action, kind, price, current.qty);
      if (ref) remember(kind, ref);
      else missing.push(kind);
    }
    if (action.partial) {
      const { price, percent, breakEven } = action.partial;
      const plan = planReduction(current.qty, percent / 100, { ...market, price });
      if (plan.type === 'skip') {
        results.push({ index: action.intentIndex, kind: 'partial', status: 'failed', code: plan.code, message: MESSAGES[plan.code] });
      } else {
        state.protection.partial = {
          price, qty: plan.qty, remaining: plan.remaining, breakEven: breakEven === true, filled: false, ref: null, attempt: 0, time,
        };
        // Se guarda antes de enviarla: si no entra, se reintenta (pendingPartial).
        if (!(await placePartial())) missing.push('partial');
      }
    }
    return missing;
  }

  /**
   * SL/TP al tamaño de ahora: es un paso propio (`state.resize`), guardado antes de
   * la reducción que lo provoca, así que tras un reinicio se termina. Primero el
   * nuevo y después se quita el anterior. Un stop que el precio ya pasó cierra.
   */
  async function runResize() {
    const resize = state.resize;
    if (!resize) return;
    if (resize.after) {
      const cause = state.orders[resize.after];
      // La reducción no salió: nada que cambiar. Sin saberlo aún, se espera.
      if (!cause || cause.status === 'failed') {
        state.resize = null;
        return;
      }
      if (cause.status === 'sent') return;
      resize.after = null;
    }
    if (!current || !state.protection || current.side !== state.protection.side) {
      state.resize = null;
      return;
    }
    const action = { type: 'resize', intentIndex: `resize:${resize.id}` };
    const stop = state.protection.stop;
    if (stop != null && resize.kinds.includes('sl')) {
      let mark;
      try {
        mark = await trading.getMarkPrice({ asset });
      } catch {
        mark = null;
      }
      if (mark > 0 && findCrossedLevel({ stop }, current.side, mark)) {
        await closeAll({ type: 'close', intentIndex: `resize:${resize.id}` }, 'stop_loss', 'crossed');
        return;
      }
    }
    // Del tamaño leído en Hyperliquid, nunca menor que lo calculado: uno de más es
    // reduce-only y Hyperliquid lo limita a la posición; uno de menos la deja sin stop.
    const size = await resizeQty();
    if (size == null) return;
    const left = [];
    let waiting = false;
    for (const kind of resize.kinds) {
      const level = state.protection[LEVEL_OF[kind]];
      if (level == null) continue;
      const { ref, outcome } = await placeLevel(action, kind, level, size, `${kind}#${resize.attempt}`, resize.time ?? time);
      if (!ref) {
        left.push(kind);
        missingProtection.add(kind);
        if (outcome === 'unconfirmed') waiting = true;
        continue;
      }
      remember(kind, ref);
      await save().catch(() => {});
      await cancelLevel(kind, ref);
    }
    if (!left.length) {
      state.resize = null;
      results.push({ index: action.intentIndex, kind: 'resize', status: 'done', reason: resize.reason, qty: size });
      return;
    }
    state.resize = { ...resize, kinds: left, attempt: waiting ? resize.attempt : resize.attempt + 1 };
  }

  /**
   * El tamaño al que poner el SL/TP: la posición leída ahora, nunca menos que la
   * calculada. null si no se puede leer o ya no es la misma: se reintenta después y
   * mientras tanto sigue el SL/TP anterior, mayor.
   */
  async function resizeQty() {
    let real = current.qty;
    if (hooks.readPosition) {
      let read;
      try {
        read = await hooks.readPosition();
      } catch {
        return null;
      }
      if (!read || read.side !== current.side || !(read.qty > DUST)) return null;
      real = Math.max(real, read.qty);
    }
    return ownSize != null ? Math.min(ownSize, real) : real;
  }

  function scheduleResize(reason, after = null) {
    const kinds = KINDS.filter((kind) => state.protection?.[LEVEL_OF[kind]] != null);
    if (!kinds.length) return;
    state.seq = (state.seq ?? 0) + 1;
    state.resize = { id: state.seq, reason, kinds, attempt: 0, after, time };
  }

  /**
   * La orden parcial acabó cancelada o rechazada (a mano, o por Hyperliquid): se
   * vuelve a poner por lo que le faltaba, contando como un intento más. Si lo que
   * falta no llega a la orden mínima, se da por hecha: devuelve true.
   */
  function replacePartial(status) {
    const partial = state.protection.partial;
    const done = Number(status.filledQty) || 0;
    partial.ref = null;
    partial.qty = clean(Math.max(0, partial.qty - done));
    results.push({
      index: 'partial', kind: 'partial', status: 'warning', message: `La salida parcial quedó ${status.status === 'canceled' ? 'cancelada' : 'rechazada'} en Hyperliquid: se vuelve a poner`,
    });
    const minQty = market.minOrderUsd && partial.price ? market.minOrderUsd / partial.price : 0;
    if (done > DUST && (partial.qty <= DUST || partial.qty < minQty)) return true;
    nextPartialAttempt(`orden ${status.status}`);
    return false;
  }

  async function cancelPartial(ref) {
    try {
      const oid = await oidOf(ref);
      if (oid) await trading.cancelOrder(asset, oid);
    } catch (error) {
      results.push({ index: 'partial', kind: 'cancel', status: 'warning', message: `No se pudo quitar la salida parcial: ${error.message}` });
    }
  }

  /**
   * La salida parcial, si ya se ejecutó: por su orden (consultada por su `cloid`) o
   * porque la posición ya es la que queda. Entonces el SL/TP pasa al resto y, si se
   * pidió, el stop a la entrada: como el simulador, sin esperar a la vela.
   */
  async function checkPartial() {
    const partial = state.protection?.partial;
    if (!partial || partial.filled || partial.abandoned || !current) return;
    const status = partial.ref ? await queryOrder(trading, partial.ref.cloid) : null;
    if (['canceled', 'rejected'].includes(status?.status)) {
      if (replacePartial(status)) finishPartial();
      return;
    }
    // Hecha solo si su orden está ejecutada o la posición leída ya es lo que queda.
    // 'triggered' no basta: su orden a mercado puede no llenarse, o solo en parte.
    const reached = current.qty <= partial.remaining * (1 + 1e-6);
    if (status?.status !== 'filled' && !reached) return;
    // La posición bajó por otra vía (a mano) con la parcial aún puesta: ya sobra.
    if (status?.status === 'open') await cancelPartial(partial.ref);
    finishPartial();
  }

  /** Parcial hecha: el SL/TP pasa a lo que quede y, si se pidió, el stop a la entrada. */
  function finishPartial() {
    const partial = state.protection.partial;
    partial.filled = true;
    const { entryPrice } = state.protection;
    if (partial.breakEven && entryPrice != null) state.protection.stop = entryPrice;
    scheduleResize(partial.breakEven ? 'break_even' : 'partial');
    results.push({ index: 'partial', kind: 'partial', status: 'done', price: partial.price, remaining: current.qty });
  }

  async function open(action) {
    const price = await priceNow();
    const { qty, code } = resolveOpenSize(action.size, { ...market, price, equity });
    if (code) return results.push(failure(action, code));
    if (hooks.isHalted?.()) return results.push(failure(action, 'bot_halted'));
    // Los límites del bot (lab/risk-limits.js) solo pueden impedir abrir.
    const step = Number.isInteger(market.szDecimals) ? 10 ** -market.szDecimals : 0;
    let verdict;
    try {
      verdict = hooks.checkLimits ? await hooks.checkLimits({ action, qty, price, step }) : null;
    } catch (error) {
      verdict = { allowed: false, code: 'daily_loss_unknown', reason: `No se pudieron comprobar los límites del bot: ${error.message}` };
    }
    if (verdict && !verdict.allowed) return results.push(failure(action, verdict.code, { message: verdict.reason, limit: true, ...(verdict.loss != null && { loss: verdict.loss }) }));
    const previous = record?.pending ? record.previous : record;
    const pending = {
      side: action.side,
      size: qty,
      openedAt: Date.now(),
      entryCandle: time,
      pending: true,
      requestedSize: qty,
      referencePrice: price,
      midPrice: price,
      entryId: orderCloid(bot.id, time, action.intentIndex, action.type, 'order'),
      previous: previous || null,
    };
    const levelSpec = { ...(action.stop && { stop: action.stop }), ...(action.takeProfit && { takeProfit: action.takeProfit }) };
    let begun;
    try {
      begun = await (hooks.beginEntry ? hooks.beginEntry({ record: pending, levelSpec, candleTime: time }) : true);
    } catch (error) {
      return results.push(failure(action, 'order_unsaved', { error: error.message }));
    }
    if (!begun) return results.push(failure(action, 'bot_halted'));
    record = pending;

    const sent = await order(action, 'order', (cloid) => trading.openPosition({
      accountId: bot.accountId, asset, side: action.side, size: qty, leverage: bot.leverage, marginMode: bot.marginMode, cloid, exactSteps: true,
    }));
    if (sent.outcome === 'unsaved' || sent.outcome === 'rejected') {
      // Seguro que no entró: vuelve el registro de antes (null tras cerrar al invertir).
      await setManaged(pending.previous);
      await hooks.endEntry?.({ outcome: 'rejected', previous: pending.previous });
      const codeOf = sent.outcome === 'unsaved' ? 'order_unsaved' : 'open_rejected';
      return results.push(failure(action, codeOf, { error: sent.error?.message }));
    }
    if (sent.outcome === 'unconfirmed') {
      // El registro sigue en duda: bot-managed-position decide de quién es lo que aparezca.
      unconfirmed = true;
      await hooks.endEntry?.({ outcome: 'unconfirmed' });
      return results.push(failure(action, 'order_unconfirmed'));
    }

    const filled = clean(filledOf(sent) ?? qty);
    let entryPrice = Number(sent.response?.result?.avgPx) || sent.price || null;
    if (!entryPrice) entryPrice = Number((await hooks.readPosition?.().catch(() => null))?.entryPrice) || price;
    current = { side: action.side, qty: filled, entryPrice };
    // `entryCandle`: la vela de la entrada, desde la que la estrategia cuenta como en el histórico.
    const opened = {
      side: action.side, size: filled, openedAt: Date.now(), entryCandle: time, entryPrice, entryId: pending.entryId, openedSize: filled,
    };
    await setManaged(opened);
    results.push({
      index: action.intentIndex, kind: 'open', status: 'done', side: action.side, qty: filled, requestedQty: qty, price: entryPrice, cloid: sent.cloid, repeated: sent.repeated === true,
    });
    const missing = await protectEntry(action, entryPrice);
    missing.forEach((kind) => missingProtection.add(kind));
    await hooks.endEntry?.({
      outcome: 'filled', record: current ? opened : null, protection: state.protection, missing, qty: filled, entryPrice,
    });
  }

  async function reduce(action) {
    const price = await priceNow();
    const held = heldQty();
    const plan = planReduction(held, action.fraction, { ...market, price });
    if (plan.type === 'skip') return results.push(failure(action, plan.code));
    if (plan.type === 'close') return closeAll(action, action.reason);
    const key = orderKey(action, 'order');
    // El cambio de SL/TP se apunta con la reducción, antes de enviarla.
    if (state.protection && state.resize?.after !== key) scheduleResize('reduce', key);
    const sent = await order(action, 'order', (cloid) => trading.closePosition({
      accountId: bot.accountId, asset, side: current.side, size: plan.qty, cloid, exactSteps: true,
    }), { isClose: true, role: 'exit' });
    if (sent.outcome === 'unsaved') {
      if (state.resize?.after === key) state.resize = null;
      return results.push(failure(action, 'order_unsaved', { error: sent.error.message }));
    }
    if (sent.outcome === 'unconfirmed') {
      unconfirmed = true;
      return results.push(failure(action, 'order_unconfirmed'));
    }
    if (sent.outcome === 'rejected') {
      if (state.resize?.after === key) state.resize = null;
      return results.push(failure(action, 'close_rejected', { error: sent.error?.message }));
    }
    const closed = clean(filledOf(sent) ?? plan.qty);
    current = { ...current, qty: clean(current.qty - closed) };
    if (record) await setManaged({ ...record, size: clean(Math.max(0, record.size - closed)) });
    // La parcial pendiente se mide sobre lo que queda.
    const partial = state.protection?.partial;
    if (partial && !partial.filled) partial.remaining = clean(Math.max(0, partial.remaining - closed));
    results.push({
      index: action.intentIndex, kind: 'reduce', status: 'done', side: current.side, qty: closed, requestedQty: plan.qty, remaining: current.qty, price: Number(sent.response?.closePrice) || null, cloid: sent.cloid, repeated: sent.repeated === true,
    });
    if (current.qty <= DUST) state.resize = null;
    else await runResize();
    return null;
  }

  async function protect(action) {
    let mark;
    try {
      mark = await trading.getMarkPrice({ asset });
    } catch {
      mark = Number(candle.close);
    }
    const levels = { stop: action.stop?.price ?? null, takeProfit: action.takeProfit?.price ?? null };
    const crossed = findCrossedLevel(levels, current.side, mark);
    if (crossed) {
      await closeAll(action, crossed === 'stop' ? 'stop_loss' : 'take_profit', 'crossed');
      return;
    }
    if (!state.protection) {
      state.protection = {
        side: current.side, entryPrice: current.entryPrice ?? null, stop: null, takeProfit: null, partial: null, orders: { sl: [], tp: [] },
      };
    }
    const protection = state.protection;
    const done = [];
    for (const kind of KINDS) {
      const level = levels[LEVEL_OF[kind]];
      if (level == null) continue;
      const { ref } = await placeLevel(action, kind, level, heldQty());
      if (!ref) {
        missingProtection.add(kind);
        results.push(failure(action, 'protection_failed', { level: kind }));
        continue;
      }
      // El anterior se quita solo con el nuevo ya puesto.
      remember(kind, ref);
      await save().catch(() => {});
      await cancelLevel(kind, ref);
      protection[LEVEL_OF[kind]] = level;
      done.push(kind);
    }
    if (done.length) results.push({ index: action.intentIndex, kind: 'set_protection', status: 'done', side: current.side, levels: done });
  }

  /** Lo que quedó a medias de antes: la parcial, su efecto y el cambio de SL/TP. */
  async function runPending() {
    if (state.protection && current?.side !== state.protection.side) {
      state.protection = null;
      state.resize = null;
    }
    if (!state.protection) return;
    await checkPartial();
    const partial = state.protection?.partial;
    if (partial && !partial.filled && !partial.abandoned && !partial.ref && !(await placePartial())) missingProtection.add('partial');
    await runResize();
  }

  if (!pendingOnly && isNewCandle) {
    // La vela empieza guardada (con el `state` de la estrategia, si lo lleva) antes
    // de enviar nada: una pausa a mitad no deja órdenes sin su estado.
    await save().catch(() => {});
  }
  await runPending();
  if (pendingOnly) {
    await save().catch(() => {});
    return {
      results, failed: [], managedPosition: record, position: current, state, unconfirmed, missingProtection: [...missingProtection],
    };
  }

  // Un cierre fallido se reintenta en la vela siguiente, no al repetir la misma.
  const retry = state.pendingClose && current?.side === state.pendingClose.side && state.pendingClose.candleTime < time
    ? [{ type: 'close', side: current.side, reason: state.pendingClose.reason, intentIndex: 'retry' }]
    : [];
  if (state.pendingClose && !current) state.pendingClose = null;

  for (const action of [...retry, ...state.actions]) {
    // Ya enviada en esta vela, antes de un reinicio: la posición leída ya la refleja.
    const prior = state.orders[orderKey(action, 'order')];
    if (prior && prior.status !== 'sent') {
      results.push({
        index: action.intentIndex, kind: action.type, status: prior.status, repeated: true, cloid: prior.cloid,
        ...(prior.status === 'failed' && failedCode(action, prior)),
      });
      continue;
    }
    const code = checkAction(action, { position: current, isConfirmed: !unconfirmed });
    if (code) {
      results.push(failure(action, code));
      continue;
    }
    if (action.type === 'open') await open(action);
    else if (action.type === 'reduce') await reduce(action);
    else if (action.type === 'set_protection') await protect(action);
    else await closeAll(action, action.reason);
  }
  await save().catch(() => {});

  const failed = results
    .filter((item) => item.status === 'failed' && item.index !== 'retry')
    .map(({ index, kind, code, message }) => ({ index, kind, code, message }));
  return {
    results,
    failed,
    managedPosition: record,
    position: current,
    state,
    unconfirmed,
    missingProtection: [...missingProtection],
  };
}

module.exports = {
  STATE_VERSION,
  executeActions,
  orderCloid,
  partialChanged,
  pendingWork,
  readState,
  settleOrders,
};

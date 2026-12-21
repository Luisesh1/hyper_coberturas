/**
 * Simulador de una posición, común al histórico y a la sombra: aplica las acciones
 * del reductor (contract/reducer.js) con costes y funding, y hace saltar el stop y el
 * take profit. No decide nada ni ejecuta código de usuario.
 *
 * En cada vela cerrada: `onCandle(vela, funding)`, la estrategia decide, y `apply`.
 *
 * - Las acciones se ejecutan al cierre, con deslizamiento. Los niveles se miran desde
 *   la vela siguiente.
 * - Huecos. Si la vela abre más allá de un nivel, se ejecuta a la apertura: peor que el
 *   stop, o mejor que el take profit y que la salida parcial.
 * - Dentro de una vela no se sabe qué se tocó antes: si se tocan el stop y un objetivo
 *   (take profit o parcial), cuenta el stop. Si el parcial lleva el stop a la entrada y
 *   la vela también la toca, se cierra ahí.
 * - Funding. `rates` son las horas hasta el cierre de la vela: { time, rate }. Con tasa
 *   positiva, el long paga y el short cobra. El precio es el de apertura de la vela: el
 *   histórico no trae el del oráculo. Quien sale a la apertura no paga las horas
 *   siguientes; quien sale dentro de la vela cuenta como abierto hasta el cierre.
 * - Una posición es UNA operación. Si sale en varias veces, `fills` lleva cada salida y
 *   los importes de la operación son la suma; `exitPrice` es la media por cantidad.
 *
 * `funding` tiene el signo del resultado: negativo es pagado. `pnl` es neto de
 * comisiones y funding.
 */
const { MESSAGES } = require('./contract/intents');
const {
  checkAction, findCrossedLevel, planReduction, reduceIntents, resolveLevel, resolveOpenSize, splitQuantity,
} = require('./contract/reducer');

// Tramos de SL/TP que se guardan por operación: los últimos.
const MAX_RISK_SEGMENTS = 1_000;
// Salidas que se guardan por operación. De ahí en adelante se suman en la más antigua.
const MAX_FILLS = 100;
const SNAPSHOT_VERSION = 1;
const MAX_SNAPSHOT_BYTES = 512 * 1024;

function round(value, digits = 8) {
  if (value == null || Number.isNaN(Number(value))) return null;
  return Number(Number(value).toFixed(digits));
}

const sum = (items, key, digits) => round(items.reduce((total, item) => total + item[key], 0), digits) || 0;

const INITIAL_STATE = {
  bar: -1,
  realizedPnl: 0,
  positionCount: 0,
  position: null,
  // De la posición abierta, pero fuera de ella: una estrategia legacy la ve entera.
  positionFunding: 0,
  fills: [],
  riskLog: [],
  lastFundingTime: null,
};

/** Dos salidas en una: cantidades e importes sumados, y el precio medio. */
function mergeFills(a, b) {
  const qty = a.qty + b.qty;
  const total = (key, digits) => round(a[key] + b[key], digits);
  return {
    ...b,
    qty: round(qty),
    price: round(((a.price * a.qty) + (b.price * b.qty)) / qty, 6),
    sizeUsd: total('sizeUsd', 4),
    marginUsed: total('marginUsed', 4),
    fees: total('fees', 6),
    slippage: total('slippage', 6),
    funding: total('funding', 6),
    pnl: total('pnl', 4),
  };
}

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Lo que guardó snapshot(): viene de una base de datos, no de un usuario. */
function assertSnapshot(snapshot) {
  if (!isObject(snapshot) || snapshot.version !== SNAPSHOT_VERSION) {
    throw new Error(`El estado guardado del simulador es de otra versión: se esperaba la ${SNAPSHOT_VERSION}`);
  }
  const { position } = snapshot;
  const numbers = [snapshot.bar, snapshot.realizedPnl, snapshot.positionCount, snapshot.positionFunding];
  if (position) numbers.push(position.entryPrice, position.qty, position.entryIndex, position.entryFee, position.entrySlippage);
  const isValid = numbers.every(Number.isFinite)
    && (snapshot.lastFundingTime === null || Number.isFinite(snapshot.lastFundingTime))
    && (position === null || (isObject(position) && ['long', 'short'].includes(position.side) && position.qty > 0 && isObject(position.risk)))
    && Array.isArray(snapshot.fills) && snapshot.fills.length <= MAX_FILLS
    && Array.isArray(snapshot.riskLog) && snapshot.riskLog.length <= MAX_RISK_SEGMENTS;
  if (!isValid) throw new Error('El estado guardado del simulador no es válido');
}

/**
 * `sizing`: el de normalizeSizing (contract/reducer.js), con el capital inicial en
 * `equity`; además `leverage` y `marginMode`, que solo se anotan.
 * `costs`: { feeRate, slippageRate }, en tanto por uno.
 * `firstIndex`: posición de la primera vela que recibirá onCandle en la serie que ve
 * la estrategia.
 */
function createSimulator({ sizing: { leverage = 1, marginMode = 'cross', ...sizing }, costs = {}, firstIndex = 0 }) {
  const { feeRate = 0, slippageRate = 0 } = costs;
  const isV2 = sizing.contract !== 'legacy';
  let state = { ...structuredClone(INITIAL_STATE), bar: firstIndex - 1 };
  let closedTrades = [];

  const directionOf = (side) => (side === 'long' ? 1 : -1);

  /** Con deslizamiento: siempre en contra. */
  function slip(rawPrice, side, action) {
    const price = Number(rawPrice);
    if (!Number.isFinite(price)) return null;
    if (!slippageRate) return price;
    const isBuy = (side === 'long') === (action === 'open');
    return round(price * (isBuy ? 1 + slippageRate : 1 - slippageRate));
  }

  // Un tramo nuevo solo cuando el stop o el take profit cambian de precio: el
  // historial crece con los cambios de nivel, no con las velas.
  function trackRisk(time) {
    const { riskLog, position: { risk: { stopPrice = null, takeProfitPrice = null } } } = state;
    const last = riskLog[riskLog.length - 1];
    if (last && last.stopPrice === stopPrice && last.takeProfitPrice === takeProfitPrice) return;
    if (last) last.to = time;
    if (stopPrice == null && takeProfitPrice == null) return;
    riskLog.push({ from: time, to: null, stopPrice, takeProfitPrice });
    if (riskLog.length > MAX_RISK_SEGMENTS) riskLog.shift();
  }

  /** Cierra `qty` y deja `remaining`. `fraction`: qué parte de los costes de entrada le toca. */
  function exit({ rawPrice, qty, remaining, fraction, reason, meta }, candle) {
    const { position } = state;
    const price = slip(rawPrice, position.side, 'close');
    const entryFee = position.entryFee * fraction;
    const entrySlippage = position.entrySlippage * fraction;
    const funding = state.positionFunding * fraction;
    const fees = entryFee + (qty * price * feeRate);
    const gross = (price - position.entryPrice) * directionOf(position.side) * qty;
    const pnl = round(gross - fees + funding, 4) || 0;
    const sizeUsd = remaining ? round(qty * position.entryPrice, 4) : position.sizeUsd;
    state.realizedPnl += pnl;
    state.fills.push({
      time: candle.closeTime,
      price: round(price, 6),
      qty: round(qty),
      sizeUsd,
      marginUsed: remaining ? round((qty * position.entryPrice) / leverage, 4) : position.marginUsed,
      reason,
      fees: round(fees, 6) || 0,
      slippage: round(entrySlippage + (Math.abs(price - Number(rawPrice)) * qty), 6) || 0,
      funding: round(funding, 6) || 0,
      pnl,
    });
    if (remaining) {
      if (state.fills.length >= MAX_FILLS) state.fills.splice(0, 2, mergeFills(state.fills[0], state.fills[1]));
      position.qty = round(remaining);
      position.sizeUsd = round(remaining * position.entryPrice, 4);
      position.marginUsed = round(position.sizeUsd / leverage, 4);
      position.entryFee = round(position.entryFee - entryFee, 6);
      position.entrySlippage = round(position.entrySlippage - entrySlippage, 6);
      state.positionFunding -= funding;
      return;
    }
    closedTrades.push(buildTrade(candle, reason, meta));
    Object.assign(state, { position: null, positionFunding: 0, fills: [], riskLog: [] });
  }

  function buildTrade(candle, reason, meta) {
    const { position, fills, riskLog } = state;
    const isWhole = fills.length === 1;
    const total = (key, digits) => (isWhole ? fills[0][key] : sum(fills, key, digits));
    const qty = total('qty');
    const equity = round(state.realizedPnl, 4) || 0;
    const [last] = riskLog.slice(-1);
    if (last) last.to ??= candle.closeTime;
    return {
      side: position.side,
      entryPrice: round(position.entryPrice, 6),
      exitPrice: isWhole ? fills[0].price : round(fills.reduce((value, fill) => value + (fill.price * fill.qty), 0) / qty, 6),
      entryTime: position.entryTime,
      exitTime: candle.closeTime,
      openedAt: position.entryTime,
      closedAt: candle.closeTime,
      qty,
      sizeUsd: total('sizeUsd', 4),
      marginUsed: total('marginUsed', 4),
      leverage,
      marginMode,
      reason,
      fees: total('fees', 6),
      slippage: total('slippage', 6),
      barsHeld: Math.max(1, state.bar - position.entryIndex + 1),
      pnl: total('pnl', 4),
      equity,
      equityAfter: equity,
      meta,
      positionId: `pos-${state.positionCount}`,
      riskHistory: riskLog,
      funding: total('funding', 6),
      // Solo si salió en varias veces.
      ...(!isWhole && { fills: fills.map(({ sizeUsd: _size, marginUsed: _margin, ...fill }) => fill) }),
    };
  }

  function closePosition(reason, rawPrice, candle, meta = {}) {
    exit({ rawPrice, qty: state.position.qty, remaining: 0, fraction: 1, reason, meta }, candle);
  }

  /** Devuelve el código del motivo si, al precio de ejecución, no se puede abrir. */
  function open(action, candle) {
    const referencePrice = Number(candle.close);
    const price = slip(referencePrice, action.side, 'open');
    const { qty, usd, code } = resolveOpenSize(action.size, { ...sizing, price, equity: sizing.equity + state.realizedPnl });
    if (code) return code;
    const { side, partial } = action;
    state.position = {
      side,
      entryPrice: price,
      entryTime: candle.closeTime,
      entryIndex: state.bar,
      qty: round(qty),
      sizeUsd: round(usd, 4),
      marginUsed: round(usd / leverage, 4),
      leverage,
      marginMode,
      entryFee: round(usd * feeRate, 6),
      entrySlippage: round(Math.abs(price - referencePrice) * qty, 6),
      risk: {
        stopPrice: resolveLevel('stop', action.stop, side, price),
        takeProfitPrice: resolveLevel('takeProfit', action.takeProfit, side, price),
      },
      partialPlan: partial ? {
        targetPrice: partial.price, qtyPercent: partial.percent, breakEvenAfterPartial: partial.breakEven, filled: false,
      } : null,
    };
    state.positionCount += 1;
    trackRisk(candle.closeTime);

    // La ejecución pudo pasar un nivel propio. En legacy salta en la vela siguiente.
    // Sale al cierre de la vela: el deslizamiento de la salida se aplica una sola vez.
    const crossed = isV2 && crossedAt(price);
    if (crossed) closeAtLevel(crossed, referencePrice, candle);
    return null;
  }

  /** Nivel de la posición que `price` ha pasado, o null. */
  function crossedAt(price, keys = ['stop', 'takeProfit']) {
    const { side, risk } = state.position;
    const levels = { stop: risk.stopPrice, takeProfit: risk.takeProfitPrice };
    return findCrossedLevel(Object.fromEntries(keys.map((key) => [key, levels[key]])), side, price);
  }

  function closeAtLevel(level, rawPrice, candle) {
    closePosition(level === 'stop' ? 'stop_loss' : 'take_profit', rawPrice, candle, { kind: 'risk' });
  }

  const hasPartialAt = (price) => {
    const { side, partialPlan: plan } = state.position;
    return Boolean(plan) && !plan.filled && findCrossedLevel({ takeProfit: plan.targetPrice }, side, price) !== null;
  };

  /** Salida parcial del contrato legacy: sin límites de mercado ni redondeo. */
  function takePartial(rawPrice, candle) {
    const { position } = state;
    const { qtyPercent, breakEvenAfterPartial } = position.partialPlan;
    const fraction = qtyPercent / 100;
    const { closed, remaining } = splitQuantity(position.qty, fraction);
    position.partialPlan.filled = true;
    if (!round(remaining)) {
      closePosition('partial_atr', rawPrice, candle, { kind: 'partial' });
      return;
    }
    exit({ rawPrice, qty: closed, remaining, fraction, reason: 'partial_atr' }, candle);
    if (!breakEvenAfterPartial) return;
    position.risk.stopPrice = round(position.entryPrice);
    trackRisk(candle.closeTime);
  }

  function chargeFunding(rates, price) {
    const { position } = state;
    for (const { rate } of rates) state.positionFunding -= directionOf(position.side) * position.qty * price * rate;
  }

  function fillAtOpen(price, candle) {
    const crossed = crossedAt(price);
    if (crossed) closeAtLevel(crossed, price, candle);
    else if (hasPartialAt(price)) takePartial(price, candle);
  }

  function fillInside(candle) {
    const [high, low] = [Number(candle.high), Number(candle.low)];
    if (!Number.isFinite(high) || !Number.isFinite(low)) return;
    const [worst, best] = state.position.side === 'long' ? [low, high] : [high, low];
    const stop = () => {
      const isHit = crossedAt(worst, ['stop']) !== null;
      if (isHit) closeAtLevel('stop', state.position.risk.stopPrice, candle);
      return isHit;
    };
    if (stop()) return;
    if (hasPartialAt(best)) {
      takePartial(state.position.partialPlan.targetPrice, candle);
      if (!state.position || stop()) return;
    }
    if (crossedAt(best, ['takeProfit'])) closeAtLevel('takeProfit', state.position.risk.takeProfitPrice, candle);
  }

  function takeTrades() {
    const trades = closedTrades;
    closedTrades = [];
    return trades;
  }

  /** Parte de una posición, según los límites del mercado. Devuelve el código si se omite. */
  function reduce({ fraction, reason }, candle, meta) {
    const { position } = state;
    const plan = planReduction(position.qty, fraction, { ...sizing, price: candle.close });
    if (plan.type === 'skip') return plan.code;
    if (plan.type === 'close') closePosition(reason, candle.close, candle, meta);
    else exit({ rawPrice: candle.close, qty: plan.qty, remaining: plan.remaining, fraction: plan.qty / position.qty, reason }, candle);
    return null;
  }

  function protect({ stop, takeProfit }, candle) {
    const { risk } = state.position;
    if (stop) risk.stopPrice = round(stop.price);
    if (takeProfit) risk.takeProfitPrice = round(takeProfit.price);
    trackRisk(candle.closeTime);
    return null;
  }

  return {
    /** La posición abierta o null. No se debe modificar. */
    get position() { return state.position; },
    get realizedPnl() { return state.realizedPnl; },

    /** Vela nueva, ya cerrada: funding y niveles. Devuelve las operaciones que cierra. */
    onCandle(candle, rates = []) {
      state.bar += 1;
      // Una hora ya cobrada no se repite, aunque vuelva a llegar tras un reinicio.
      const pending = rates.filter(({ time }) => state.lastFundingTime === null || time > state.lastFundingTime);
      const atOpen = pending.filter(({ time }) => time <= candle.time);
      const openPrice = Number(candle.open ?? Number.NaN);
      const fundingPrice = Number.isFinite(openPrice) ? openPrice : Number(candle.close);
      if (state.position) {
        chargeFunding(atOpen, fundingPrice);
        if (Number.isFinite(openPrice)) fillAtOpen(openPrice, candle);
      }
      if (state.position) {
        chargeFunding(pending.slice(atOpen.length), fundingPrice);
        fillInside(candle);
      }
      if (pending.length) state.lastFundingTime = pending[pending.length - 1].time;
      return takeTrades();
    },

    /** Lo que decide el reductor con la posición y el capital de ahora. */
    reduce(intents, candle) {
      return reduceIntents(state.position && { side: state.position.side }, intents, {
        ...sizing, price: Number(candle.close), equity: sizing.equity + state.realizedPnl,
      });
    },

    /**
     * Aplica las acciones al cierre, en orden, con las reglas de reducer.js. Devuelve
     * las que no se pudieron aplicar y las operaciones que cierra. `meta`: lo que se
     * anota en ellas; por defecto, de qué intención salen.
     */
    apply(actions, candle, meta) {
      const failed = [];
      for (const action of actions) {
        const { type, reason, intentIndex } = action;
        const ownMeta = meta ?? { kind: 'intent', intentIndex };
        let code = checkAction(action, { position: state.position, isConfirmed: true });
        if (code === null) {
          if (type === 'open') code = open(action, candle);
          else if (type === 'reduce') code = reduce(action, candle, ownMeta);
          else if (type === 'set_protection') code = protect(action, candle);
          else closePosition(reason, candle.close, candle, ownMeta);
        }
        if (code) failed.push({ index: intentIndex, kind: type, code, message: MESSAGES[code] });
      }
      return { failed, trades: takeTrades() };
    },

    /** Cierra lo que quede, al precio de cierre. Devuelve la operación, en una lista. */
    closeAll(reason, candle, meta) {
      if (state.position) closePosition(reason, candle.close, candle, meta);
      return takeTrades();
    },

    /** Ganancia acumulada si se cerrase todo a `price`. */
    estimatePnl(price) {
      const { position, realizedPnl, positionFunding } = state;
      if (!position) return round(realizedPnl, 4) || 0;
      const exitPrice = slip(price, position.side, 'close');
      const gross = (exitPrice - position.entryPrice) * directionOf(position.side) * position.qty;
      return round(realizedPnl + gross - position.entryFee - (position.qty * exitPrice * feeRate) + positionFunding, 4) || 0;
    },

    /** Estado como JSON, de MAX_SNAPSHOT_BYTES como máximo. No incluye `sizing` ni `costs`. */
    snapshot() {
      const text = JSON.stringify({ version: SNAPSHOT_VERSION, ...state });
      if (Buffer.byteLength(text) > MAX_SNAPSHOT_BYTES) throw new Error('El estado del simulador supera el tamaño máximo');
      return JSON.parse(text);
    },

    /** Sigue desde lo que devolvió snapshot(). Si no es válido, lanza y no cambia nada. */
    restore(snapshot) {
      const text = JSON.stringify(snapshot) ?? 'null';
      if (Buffer.byteLength(text) > MAX_SNAPSHOT_BYTES) throw new Error('El estado guardado del simulador supera el tamaño máximo');
      const copy = JSON.parse(text);
      assertSnapshot(copy);
      const { version: _version, ...rest } = copy;
      state = rest;
      closedTrades = [];
    },
  };
}

module.exports = {
  MAX_FILLS, MAX_RISK_SEGMENTS, MAX_SNAPSHOT_BYTES, SNAPSHOT_VERSION, createSimulator, round,
};

/**
 * Convierte las intenciones de una vela en acciones. Es el único intérprete: el
 * histórico, la sombra y Hyperliquid aplican las mismas acciones, en orden.
 *
 *   { type: 'open', side, size, stop, takeProfit, partial?, reason, intentIndex }
 *   { type: 'reduce', side, fraction, reason, intentIndex }
 *   { type: 'close', side, reason, intentIndex }
 *   { type: 'set_protection', side, stop?, takeProfit?, reason, intentIndex }
 *
 * Reglas para quien ejecuta (simulador, sombra u operador):
 *
 * - Cantidades. Lo que depende del precio de ejecución, o del capital tras un
 *   cierre, se calcula en el momento con las ayudas de este archivo y no se
 *   redondea aparte: `size` con resolveOpenSize y `fraction`, que es de lo que
 *   quede abierto, con planReduction. Las dos reciben los límites del mercado.
 * - Fallos. La lista supone que cada acción se cumplió. Antes de cada una se
 *   comprueba la posición real con checkAction; si no pasa, se registra y se sigue
 *   con la siguiente. Tras un cierre parcial, la apertura de un `reverse` no pasa:
 *   lo que quede conserva su protección. Una salida posterior solo vale para su
 *   `side`: con [reverse short, close] sobre un long, si falla el primer cierre el
 *   último tampoco pasa y el long sigue abierto. Por eso quien opera reintenta el
 *   cierre fallido.
 * - Cierre rechazado. Un cierre total se manda siempre, pero la bolsa puede no
 *   aceptarlo: si el precio baja, lo que hay abierto puede no llegar a la orden
 *   mínima. Se registra con el código `close_rejected`, la posición sigue abierta
 *   con su protección y se reintenta. SIN VERIFICAR: si Hyperliquid exime del
 *   mínimo a las órdenes reduce-only. Su documentación no lo dice.
 * - Niveles. Se resuelven con resolveLevel desde el precio medio de entrada. Si al
 *   ponerlos el precio ya los pasó (findCrossedLevel), cuentan como tocados y se
 *   cierra en el momento.
 * - Identidad. `intentIndex` + `type` es único en la vela y no cambia al reiniciar
 *   a mitad. La posición en la lista sí cambia: no sirve para el id de la orden.
 */
const { MESSAGES, isDroppableLevel, isPositive, isSide, readIntents } = require('./intents');

// Un resto menor que esta parte de la posición es error de redondeo.
const DUST_SHARE = 1e-9;
const MAX_DECIMALS = 8;
const DECIMAL = /^[+-]?\d+(\.\d+)?(e[+-]?\d+)?$/i;

const round = (value) => Number(value.toFixed(8));

/** Un valor de configuración: número o texto numérico. `undefined` si no hay; NaN si no vale. */
function toNumber(value) {
  if (value == null) return undefined;
  if (typeof value === 'string' && DECIMAL.test(value.trim())) return Number(value);
  return typeof value === 'number' ? value : Number.NaN;
}

/** Límites del mercado como números, o null si alguno no vale. Los que falten, undefined. */
function readLimits(limits) {
  const szDecimals = toNumber(limits.szDecimals);
  const minOrderUsd = toNumber(limits.minOrderUsd);
  const isStep = szDecimals === undefined || (Number.isInteger(szDecimals) && szDecimals >= 0 && szDecimals <= MAX_DECIMALS);
  const isMinimum = minOrderUsd === undefined || (Number.isFinite(minOrderUsd) && minOrderUsd >= 0);
  return isStep && isMinimum ? { szDecimals, minOrderUsd } : null;
}

/** Pasos enteros que caben en `qty`, sin perder uno por el error de coma flotante. */
function toSteps(qty, szDecimals) {
  const scaled = qty * (10 ** szDecimals);
  const nearest = Math.round(scaled);
  return Math.abs(scaled - nearest) <= Math.max(1e-6, scaled * 1e-12) ? nearest : Math.floor(scaled);
}

const fromSteps = (steps, szDecimals) => Number((steps / (10 ** szDecimals)).toFixed(szDecimals));
const isBelowMinimum = (usd, minOrderUsd) => minOrderUsd != null && usd < minOrderUsd * (1 - 1e-9);

/**
 * Apertura al precio y con el capital del momento: { qty, usd } o { code }.
 * Con `szDecimals`, `qty` se trunca al paso del activo. Con `minOrderUsd` se
 * rechaza la que no llegue. Sin ellos (contrato legacy) no se redondea.
 */
function resolveOpenSize(size, { price, equity, ...market }) {
  if (!isPositive(price)) return { code: 'invalid_price' };
  const limits = readLimits(market);
  if (!limits) return { code: 'invalid_market_limits' };
  const { szDecimals, minOrderUsd } = limits;
  let qty;
  if (size.qty !== undefined) {
    qty = size.qty;
  } else if (size.usd !== undefined) {
    qty = size.usd / price;
  } else {
    if (!Number.isFinite(equity) || (size.minUsd === undefined && equity <= 0)) return { code: 'no_equity' };
    const { equityPct, multiplier = 1, minUsd = 0 } = size;
    qty = (Math.max(minUsd, equity * (equityPct / 100)) * multiplier) / price;
  }
  if (!isPositive(qty) || !isPositive(qty * price)) return { code: 'invalid_size' };
  if (szDecimals !== undefined) qty = fromSteps(toSteps(qty, szDecimals), szDecimals);
  // Sin decimales de mercado, los que se guardan: si no llega, abriría una posición de 0.
  else if (round(qty) === 0) return { code: 'invalid_size' };
  const usd = qty * price;
  return qty === 0 || isBelowMinimum(usd, minOrderUsd) ? { code: 'size_below_minimum' } : { qty, usd };
}

/** Parte la cantidad sin límites ni redondeo. */
function splitQuantity(qty, fraction) {
  const closed = Math.min(qty, qty * fraction);
  return { closed, remaining: Math.max(0, qty - closed) };
}

/** Como splitQuantity, en pasos del activo. */
function splitInSteps(qty, fraction, szDecimals) {
  const held = toSteps(qty, szDecimals);
  const closed = Math.min(held, toSteps(qty * fraction, szDecimals));
  return { closed: fromSteps(closed, szDecimals), remaining: fromSteps(held - closed, szDecimals) };
}

/**
 * Qué orden sale de cerrar `fraction` de `qty`, lo que hay abierto de verdad:
 *   { type: 'reduce', qty, remaining }  cantidades exactas, en pasos del activo
 *   { type: 'close', qty, remaining: 0 }  no quedaría nada, o no llegaría a la orden mínima
 *   { type: 'skip', qty: 0, remaining, code }  la orden no llegaría al mínimo o no se puede calcular
 * Cerrar todo nunca se omite. Sin `szDecimals` no se redondea.
 */
function planReduction(qty, fraction, { price: rawPrice, ...market } = {}) {
  const skip = (code) => ({ type: 'skip', qty: 0, remaining: isPositive(qty) ? qty : 0, code });
  const closeAll = { type: 'close', qty, remaining: 0 };
  if (!isPositive(qty)) return skip('no_position');
  if (fraction >= 1) return closeAll;
  if (!isPositive(fraction)) return skip('invalid_fraction');
  const limits = readLimits(market);
  if (!limits) return skip('invalid_market_limits');
  const { szDecimals, minOrderUsd } = limits;
  const price = toNumber(rawPrice);
  if (minOrderUsd && !isPositive(price)) return skip('invalid_price');

  const { closed, remaining } = szDecimals === undefined ? splitQuantity(qty, fraction) : splitInSteps(qty, fraction, szDecimals);
  const isTooSmall = (amount) => Boolean(minOrderUsd) && isBelowMinimum(amount * price, minOrderUsd);
  // La parte no llega a un paso, y lo que queda se podrá cerrar después.
  if (closed === 0 && !isTooSmall(remaining)) return skip('size_below_minimum');
  if (remaining === 0 || isTooSmall(remaining)) return closeAll;
  return isTooSmall(closed) ? skip('size_below_minimum') : { type: 'reduce', qty: closed, remaining };
}

/**
 * Si una acción se puede aplicar a la posición real: null, o el código del
 * motivo. `position`: { side, qty? } o null, leída justo antes. `isConfirmed`:
 * false si la lectura puede estar atrasada o incompleta.
 */
function checkAction(action, { position, isConfirmed }) {
  const isOpen = position != null && position.qty !== 0;
  if (action.type === 'open') {
    if (isOpen) return 'not_flat';
    return isConfirmed === true ? null : 'position_unconfirmed';
  }
  return isOpen && position.side === action.side ? null : 'position_mismatch';
}

/** Precio de un nivel `{ price }` o `{ pct }` desde la entrada; null si no hay. */
function resolveLevel(kind, level, side, entryPrice) {
  if (!level) return null;
  if (level.price !== undefined) return level.price;
  const direction = (side === 'long') === (kind === 'takeProfit') ? 1 : -1;
  return round(entryPrice * (1 + (direction * (level.pct / 100))));
}

/** Nivel que `price` ya pasó: 'stop', 'takeProfit' o null. Si son los dos, el stop. */
function findCrossedLevel({ stop, takeProfit }, side, price) {
  const isLong = side === 'long';
  if (stop != null && (isLong ? price <= stop : price >= stop)) return 'stop';
  if (takeProfit != null && (isLong ? price >= takeProfit : price <= takeProfit)) return 'takeProfit';
  return null;
}

/**
 * Configuración con números, venga de una base de datos, de JSON o del código.
 * Solo null y undefined significan «no hay». Lo que no vale queda en NaN, y con
 * eso reduceIntents rechaza abrir: nunca abre sin el stop que se configuró. No
 * rellena ni recorta tamaños: un valor inicial lo pone quien llama.
 */
function normalizeSizing(sizing) {
  const raw = sizing ?? {};
  const numbers = ['price', 'equity', 'sizeUsd', 'tradeSize', 'pctEquity', 'stopLossPct', 'takeProfitPct', 'szDecimals', 'minOrderUsd'];
  return {
    contract: raw.contract === 'legacy' ? 'legacy' : 'v2',
    sizingMode: raw.sizingMode ?? 'usd',
    ...Object.fromEntries(numbers.map((name) => [name, toNumber(raw[name])])),
  };
}

/** Tamaño de la apertura: el de la intención o el de la configuración. */
function planSize(size = {}, sizing) {
  if (size.usd !== undefined || size.equityPct !== undefined) return size;
  const { multiplier = 1 } = size;
  if (sizing.sizingMode === 'qty') return { qty: sizing.tradeSize * multiplier };
  if (sizing.sizingMode === 'usd') return { usd: sizing.sizeUsd * multiplier };
  const { pctEquity } = sizing;
  if (sizing.sizingMode !== 'pct_equity' || !isPositive(pctEquity) || pctEquity > 100) return null;
  // El motor histórico abre con 1 USD como mínimo aunque no quede capital.
  return sizing.contract === 'legacy' ? { equityPct: pctEquity, multiplier, minUsd: 1 } : { equityPct: pctEquity };
}

/** En USD, el tamaño configurado del bot o de la prueba; undefined si no se puede saber. */
function configuredUsd(sizing) {
  if (sizing.sizingMode === 'usd') return sizing.sizeUsd;
  if (sizing.sizingMode === 'qty') return sizing.tradeSize * sizing.price;
  if (sizing.sizingMode === 'pct_equity') return (sizing.equity * sizing.pctEquity) / 100;
  return undefined;
}

/**
 * El tamaño que elige la estrategia (`{ usd }` o `{ equityPct }`) tiene como tope el
 * configurado: lo que la persona ve al activar el bot. Si pide más, se abre con el
 * configurado y queda anotado (`size_above_bot_limit`). Igual en la prueba y en real.
 *
 * Si el tope no se puede calcular (en % del capital, sin capital: el saldo no llegó o
 * no es un número), no se abre: `reject` (no_equity, o invalid_size si el tamaño
 * configurado no vale). Nunca se deja pasar un tamaño sin tope.
 * { size, code?, reject? }.
 */
function capSize(chosen = {}, size, sizing) {
  // Solo el que elige la estrategia; el multiplicador de legacy parte del configurado.
  if (!size || (chosen.usd === undefined && chosen.equityPct === undefined)) return { size };
  const cap = configuredUsd(sizing);
  if (!isPositive(cap) || !Number.isFinite(cap)) {
    return { reject: sizing.sizingMode === 'pct_equity' && !isPositive(sizing.equity) ? 'no_equity' : 'invalid_size' };
  }
  const wanted = size.usd ?? (sizing.equity * size.equityPct) / 100;
  if (!Number.isFinite(wanted) || wanted <= cap * (1 + 1e-9)) return { size };
  return { size: planSize({}, sizing), code: 'size_above_bot_limit' };
}

/**
 * Niveles del lado correcto del precio: { levels, dropped }, con los códigos de
 * los descartados; o { code } si el malo impide aplicar la intención.
 */
function checkLevels(side, intent, price) {
  const isBelow = { stop: side === 'long', takeProfit: side === 'short' };
  const codes = { stop: 'stop_wrong_side', takeProfit: 'take_profit_wrong_side' };
  const levels = {};
  const dropped = [];
  for (const key of ['stop', 'takeProfit']) {
    if (intent[key] === undefined) continue;
    if (isBelow[key] ? intent[key] < price : intent[key] > price) levels[key] = { price: intent[key] };
    else if (isDroppableLevel(intent.kind, key)) dropped.push(codes[key]);
    else return { code: codes[key] };
  }
  return { levels, dropped };
}

/**
 * Nivel por defecto: { level }, { dropped } o { code } si impide abrir. En legacy
 * se admite el que da un precio negativo, como en el motor: nunca salta.
 */
function planDefaultLevel(key, side, sizing) {
  const isStop = key === 'stop';
  const pct = isStop ? sizing.stopLossPct : sizing.takeProfitPct;
  if (pct === undefined) return { level: null };
  if (!isPositive(pct)) return { code: isStop ? 'invalid_stop_config' : 'invalid_take_profit_config' };
  const level = { pct };
  if (sizing.contract !== 'legacy' && resolveLevel(key, level, side, sizing.price) <= 0) {
    return isStop ? { code: 'stop_unreachable' } : { level: null, dropped: 'take_profit_unreachable' };
  }
  return { level };
}

/** { action, dropped } o { code } con el motivo por el que no se puede abrir. */
function planOpen(intent, sizing) {
  const { price } = sizing;
  if (!isPositive(price)) return { code: 'invalid_price' };
  if (!readLimits(sizing)) return { code: 'invalid_market_limits' };
  const capped = capSize(intent.size, planSize(intent.size, sizing), sizing);
  if (capped.reject) return { code: capped.reject };
  const { size } = capped;
  if (!size) return { code: 'invalid_size' };
  const { code: sizeCode } = resolveOpenSize(size, sizing);
  if (sizeCode) return { code: sizeCode };
  const { levels, dropped, code } = checkLevels(intent.side, intent, price);
  if (code) return { code };

  const planned = {};
  for (const key of ['stop', 'takeProfit']) {
    const byDefault = levels[key] ? { level: levels[key] } : planDefaultLevel(key, intent.side, sizing);
    if (byDefault.code) return { code: byDefault.code };
    if (byDefault.dropped) dropped.push(byDefault.dropped);
    planned[key] = byDefault.level;
  }
  if (capped.code) dropped.push(capped.code);
  return {
    dropped,
    action: {
      type: 'open',
      side: intent.side,
      size,
      ...planned,
      ...(intent.partial && { partial: intent.partial }),
      reason: intent.reason,
    },
  };
}

function readPosition(position) {
  if (position == null || position.qty === 0) return null;
  if (!isSide(position.side) || (position.qty != null && !isPositive(position.qty))) {
    throw new TypeError('La posición debe tener side long o short y, si lleva qty, 0 o más');
  }
  // `share`: qué parte de la posición sigue abierta tras las acciones de la vela.
  return { side: position.side, share: 1 };
}

/**
 * Función pura. `intents` es lo que devolvió la estrategia, sin validar.
 *
 * - `position`: { side, qty? } o null. Con qty 0 es como null. La escribe la app:
 *   si está mal, lanza.
 * - `sizing`: { contract: 'v2' | 'legacy', price, equity, sizingMode, sizeUsd,
 *   tradeSize, pctEquity, stopLossPct, takeProfitPct, szDecimals, minOrderUsd }.
 *   Pasa por normalizeSizing. `price` es el cierre de la vela. Si algo no vale se
 *   rechaza abrir, pero siempre se puede cerrar.
 *
 * Cada intención parte de lo que dejó la anterior; una rechazada no cambia nada.
 * Una aplicada puede salir también en `rejected`, por un nivel descartado.
 */
function reduceIntents(position, intents, sizing) {
  const settings = normalizeSizing(sizing);
  const actions = [];
  const rejected = [];
  let current = readPosition(position);

  for (const { index, kind, intent, code: readCode, levelCodes } of readIntents(intents, settings)) {
    const reject = (code) => rejected.push({ index, kind, code, message: MESSAGES[code] });
    const act = (action) => actions.push({ ...action, intentIndex: index });
    const closeAll = () => {
      act({ type: 'close', side: current.side, reason: intent.reason });
      current = null;
    };

    if (!intent) {
      reject(readCode);
    } else if (kind === 'open' || kind === 'reverse') {
      if (current?.side === intent.side) {
        reject('same_side');
      } else if (current && kind === 'open') {
        reject('opposite_side');
      } else {
        // Invertir es cerrar y abrir: si no se puede abrir, queda sin posición.
        if (current) closeAll();
        const { action, dropped, code } = readCode ? { code: readCode } : planOpen(intent, settings);
        if (code) {
          reject(code);
        } else {
          act(action);
          [...levelCodes, ...dropped].forEach(reject);
          current = { side: intent.side, share: 1 };
        }
      }
    } else if (!current) {
      reject('no_position');
    } else if (kind === 'close') {
      const share = current.share * (1 - (intent.fraction ?? 1));
      if (share < DUST_SHARE) {
        closeAll();
      } else {
        act({ type: 'reduce', side: current.side, fraction: intent.fraction, reason: intent.reason });
        current.share = share;
      }
    } else {
      const { levels = {}, dropped, code } = isPositive(settings.price)
        ? checkLevels(current.side, intent, settings.price)
        : { code: 'invalid_price' };
      if (Object.keys(levels).length) act({ type: 'set_protection', side: current.side, ...levels, reason: intent.reason });
      [...levelCodes, ...(code ? [code] : dropped)].forEach(reject);
    }
  }
  return { actions, rejected };
}

module.exports = {
  checkAction,
  findCrossedLevel,
  normalizeSizing,
  planReduction,
  reduceIntents,
  resolveLevel,
  resolveOpenSize,
  splitQuantity,
};

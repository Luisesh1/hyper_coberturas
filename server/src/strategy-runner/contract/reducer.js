/**
 * Convierte las intenciones de una vela en acciones. Es el único intérprete: el
 * histórico, la sombra y Hyperliquid aplican las mismas acciones, en orden.
 *
 *   { type: 'open', side, size, stop, takeProfit, partial?, reason, intentIndex }
 *   { type: 'reduce', side, fraction, reason, intentIndex }
 *   { type: 'close', side, reason, intentIndex }
 *   { type: 'set_protection', side, stop?, takeProfit?, reason, intentIndex }
 *
 * Lo que depende del precio de ejecución o del capital tras un cierre se deja
 * para quien ejecuta, con las ayudas de este archivo: `size` con resolveOpenSize,
 * los niveles con resolveLevel y `fraction`, que es de lo que quede abierto en
 * ese momento, con splitQuantity.
 */
const { MESSAGES, isDroppableLevel, isPositive, isSide, readIntents } = require('./intents');

// Un resto menor que esta parte de la posición es error de redondeo.
const DUST_SHARE = 1e-9;

const round = (value) => Number(value.toFixed(8));

/** { qty, usd } de una apertura al precio y con el capital del momento, o null. */
function resolveOpenSize(size, { price, equity }) {
  if (!isPositive(price)) return null;
  let qty;
  if (size.qty !== undefined) {
    qty = size.qty;
  } else if (size.usd !== undefined) {
    qty = size.usd / price;
  } else {
    if (!Number.isFinite(equity)) return null;
    const { equityPct, multiplier = 1, minUsd = -Infinity } = size;
    qty = (Math.max(minUsd, equity * (equityPct / 100)) * multiplier) / price;
  }
  const usd = qty * price;
  return isPositive(qty) && isPositive(usd) ? { qty, usd } : null;
}

/** Precio de un nivel `{ price }` o `{ pct }` desde la entrada; null si no hay. */
function resolveLevel(kind, level, side, entryPrice) {
  if (!level) return null;
  if (level.price !== undefined) return level.price;
  const direction = (side === 'long') === (kind === 'takeProfit') ? 1 : -1;
  return round(entryPrice * (1 + (direction * (level.pct / 100))));
}

/** Parte la cantidad abierta. Ninguna de las dos es negativa ni pasa de `qty`. */
function splitQuantity(qty, fraction) {
  const closed = Math.min(qty, qty * fraction);
  return { closed, remaining: Math.max(0, qty - closed) };
}

/** Tamaño de la apertura: el de la intención o el de la configuración. */
function planSize(size = {}, sizing) {
  if (size.usd !== undefined || size.equityPct !== undefined) return size;
  const { multiplier = 1 } = size;
  if (sizing.sizingMode === 'qty') return { qty: sizing.tradeSize * multiplier };
  if (sizing.sizingMode !== 'pct_equity') return { usd: sizing.sizeUsd * multiplier };
  const { pctEquity } = sizing;
  if (!isPositive(pctEquity) || pctEquity > 100) return null;
  // El motor histórico abre con 1 USD como mínimo aunque no quede capital.
  return sizing.contract === 'legacy' ? { equityPct: pctEquity, multiplier, minUsd: 1 } : { equityPct: pctEquity };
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

/** { action, dropped } o { code } con el motivo por el que no se puede abrir. */
function planOpen(intent, sizing) {
  const { price, equity } = sizing;
  if (!isPositive(price)) return { code: 'invalid_price' };
  const size = planSize(intent.size, sizing);
  if (!size) return { code: 'invalid_size' };
  if (size.equityPct !== undefined && (!Number.isFinite(equity) || (size.minUsd === undefined && equity <= 0))) {
    return { code: 'no_equity' };
  }
  if (!resolveOpenSize(size, { price, equity })) return { code: 'invalid_size' };
  const { levels, dropped, code } = checkLevels(intent.side, intent, price);
  if (code) return { code };

  const byDefault = (pct) => (isPositive(pct) ? { pct } : null);
  return {
    dropped,
    action: {
      type: 'open',
      side: intent.side,
      size,
      stop: levels.stop ?? byDefault(sizing.stopLossPct),
      takeProfit: levels.takeProfit ?? byDefault(sizing.takeProfitPct),
      ...(intent.partial && { partial: intent.partial }),
      reason: intent.reason,
    },
  };
}

function readPosition(position) {
  if (position == null) return null;
  if (!isSide(position.side) || (position.qty != null && !isPositive(position.qty))) {
    throw new TypeError('La posición debe tener side long o short y, si lleva qty, mayor que 0');
  }
  // `share`: qué parte de la posición sigue abierta tras las acciones de la vela.
  return { side: position.side, share: 1 };
}

/**
 * Función pura. `intents` es lo que devolvió la estrategia, sin validar.
 *
 * - `position`: { side, qty? } o null. La escribe la app: si está mal, lanza.
 * - `sizing`: { contract: 'v2' | 'legacy', price, equity, sizingMode, sizeUsd,
 *   tradeSize, pctEquity, stopLossPct, takeProfitPct }. `price` es el cierre de
 *   la vela. Si falta algo se rechaza abrir, pero siempre se puede cerrar.
 *
 * Cada intención parte de lo que dejó la anterior; una rechazada no cambia nada.
 * Una aplicada puede salir también en `rejected`, por un nivel descartado.
 */
function reduceIntents(position, intents, sizing) {
  const settings = sizing ?? {};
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
  reduceIntents, resolveLevel, resolveOpenSize, splitQuantity,
};

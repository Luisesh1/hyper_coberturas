/**
 * Límites propios de la app para un bot real (fase 5, tarea 4). Los fija la persona
 * al aprobar el paso a real (live-requests.service.js): tamaño máximo, apalancamiento
 * máximo y pérdida diaria máxima. Un bot sin límites (los de antes) no tiene ninguno.
 *
 * Solo frenan: impiden abrir. Reducir, cerrar y proteger (SL/TP) siempre se permite,
 * y nada de aquí envía una orden.
 *
 * Pérdida del día: lo realizado y lo abierto del bot desde las 00:00 UTC. Se mide
 * con el valor del bot, `equity` = todo lo realizado (bot_fills, neto de comisiones)
 * + lo abierto de su posición ahora; `dayStartEquity` es ese valor a las 00:00 (con
 * la posición que tenía, al precio de las 00:00). Pérdida = dayStartEquity − equity.
 * Al llegar a la máxima deja de abrir hasta el día siguiente, cuando se vuelve a
 * medir desde el valor de esas 00:00.
 *
 * Cuenta las comisiones, lo realizado y lo abierto; el funding NO (bot_fills no lo
 * trae). En una posición larga con apalancamiento en un activo de funding alto, la
 * pérdida real del día puede ser algo mayor que la medida.
 */

const DAY = 86_400_000;
const EPSILON = 1e-9;

const MESSAGES = {
  leverage_limit: (bot) => `El apalancamiento del bot (x${bot.leverage}) supera el máximo aprobado (x${bot.maxLeverage}): no abre`,
  size_limit: (bot, { usd }) => `La entrada de ${round(usd)} USD supera el tamaño máximo aprobado (${bot.maxSizeUsd} USD): no abre`,
  daily_loss_limit: (bot, { loss }) => `Pérdida del día ${round(loss)} USD: llega a la máxima (${bot.maxDailyLossUsd} USD). No abre hasta mañana (00:00 UTC); puede cerrar y mantiene el SL/TP`,
  daily_loss_unknown: () => 'No se pudo calcular la pérdida del día: no abre hasta poder hacerlo; puede cerrar y mantiene el SL/TP',
};

const round = (value) => Math.round(value * 100) / 100;
const isSet = (value) => value != null && Number.isFinite(Number(value));

/** Las 00:00 UTC del día de `now`. */
const dayStartOf = (now) => Math.floor(now / DAY) * DAY;

/** Si el bot tiene algún límite. */
const hasLimits = (bot) => [bot.maxSizeUsd, bot.maxLeverage, bot.maxDailyLossUsd].some(isSet);

/** Lo abierto de una posición { side, qty, entryPrice } a `price`; 0 sin posición. */
function unrealizedPnl(position, price) {
  if (!position || !(Number(position.qty) > 0)) return 0;
  const entry = Number(position.entryPrice);
  if (!(entry > 0) || !(price > 0)) return null;
  const direction = position.side === 'short' ? -1 : 1;
  return (price - entry) * Number(position.qty) * direction;
}

/** La pérdida del día (positiva si pierde) o null si no se puede saber. */
function dailyLoss(bot, equity, now) {
  if (!isSet(equity) || !isSet(bot.dayStartEquity) || !isSet(bot.dayStartAt)) return null;
  // Lo medido es de otro día: aún no hay valor de las 00:00 de hoy.
  if (Number(bot.dayStartAt) < dayStartOf(now) || Number(bot.dayStartAt) > now) return null;
  return Number(bot.dayStartEquity) - Number(equity);
}

/**
 * ¿Puede hacer `action`? `action`: { type, qty, price, step } (`step`: el paso de
 * tamaño del activo, para no frenar por el redondeo). `equity`: el valor del bot
 * ahora (ver arriba). Devuelve { allowed, code?, reason? }.
 */
function checkLimits({ bot, action, equity = null, now = Date.now() }) {
  if (action?.type !== 'open' || !hasLimits(bot)) return { allowed: true };
  const block = (code, extra = {}) => ({ allowed: false, code, reason: MESSAGES[code](bot, extra), ...extra });
  if (isSet(bot.maxLeverage) && Number(bot.leverage) > Number(bot.maxLeverage)) return block('leverage_limit');
  if (isSet(bot.maxSizeUsd)) {
    const price = Number(action.price);
    const usd = Number(action.qty) * price;
    const slack = (Number(action.step) || 0) * price;
    if (!(usd >= 0) || usd > Number(bot.maxSizeUsd) + slack + EPSILON) return block('size_limit', { usd });
  }
  if (isSet(bot.maxDailyLossUsd)) {
    const loss = dailyLoss(bot, equity, now);
    if (loss == null) return block('daily_loss_unknown');
    if (loss >= Number(bot.maxDailyLossUsd) - EPSILON) return block('daily_loss_limit', { loss });
  }
  return { allowed: true };
}

module.exports = { DAY, checkLimits, dailyLoss, dayStartOf, hasLimits, unrealizedPnl };

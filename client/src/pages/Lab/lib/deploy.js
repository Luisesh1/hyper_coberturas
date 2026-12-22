/**
 * Lo que la vista Despliegue necesita saber de los requisitos para operar en real,
 * de las sombras y de una aprobación, en palabras para la persona. Sin red.
 */

export const MIN_WAIVER = 20;
// Lo que no cuenta como escrito, como en el servidor (lab/live-gates.js).
const UNSEEN = /[\s\p{Cc}\p{Cf}\p{Co}\p{Z}\p{M}\p{Default_Ignorable_Code_Point}⠀]/gu;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
export const TIMEFRAME_MS = {
  '1m': MINUTE, '3m': 3 * MINUTE, '5m': 5 * MINUTE, '15m': 15 * MINUTE, '30m': 30 * MINUTE,
  '1h': HOUR, '2h': 2 * HOUR, '4h': 4 * HOUR, '8h': 8 * HOUR, '12h': 12 * HOUR, '1d': DAY, '3d': 3 * DAY, '1w': 7 * DAY,
};

/** Los caracteres que se ven. */
export const visibleLength = (text) => [...String(text ?? '').replace(UNSEEN, '')].length;

/** Lo que falta para que el motivo valga, o null si vale. */
export function waiverProblem(text) {
  const missing = MIN_WAIVER - visibleLength(text);
  if (missing <= 0) return null;
  return missing === MIN_WAIVER
    ? `Explica por qué, en ${MIN_WAIVER} caracteres como mínimo`
    : `Faltan ${missing} ${missing === 1 ? 'carácter' : 'caracteres'} (mínimo ${MIN_WAIVER})`;
}

/** «3 d y 4 h», «5 h», «12 min». */
export function describeDuration(ms) {
  const value = Math.max(0, Number(ms) || 0);
  const days = Math.floor(value / DAY);
  const hours = Math.floor((value % DAY) / HOUR);
  if (days) return hours ? `${days} d y ${hours} h` : `${days} d`;
  if (hours) return `${hours} h`;
  return `${Math.max(1, Math.round(value / MINUTE))} min`;
}

export const GATE_TITLES = {
  backtest: 'Prueba con precios pasados',
  shadow: 'En sombra, con precios en vivo',
  account: 'Cuenta para bots',
};

/** Los requisitos que fallan y admiten excepción (backtest y sombra). */
export const waivableMissing = (gates = []) => gates.filter((gate) => !gate.passed && gate.waivable);
/** El de cuenta, si falla: nunca admite excepción. */
export const failedAccount = (gates = []) => gates.find((gate) => gate.id === 'account' && !gate.passed) || null;

/** La cuenta no está marcada para bots: se arregla en Cuentas. */
export const needsBotsPurpose = (gate) => Boolean(gate && !gate.passed && gate.id === 'account' && gate.current?.purpose !== 'bots');

/**
 * Las líneas de lo conseguido frente a lo pedido: [{ label, value, max, ok }].
 * `value`/`max` para la barra; sin `max`, sin barra.
 */
export function gateProgress(gate) {
  // Lo que devuelve un 400 solo trae el texto: sin cifras, sin barras.
  if (!gate.required) return [];
  const { current = {}, required } = gate;
  if (gate.id === 'backtest') {
    const lines = [{ label: `${current.trades ?? 0} operaciones (mínimo ${required.trades})`, value: current.trades ?? 0, max: required.trades, ok: (current.trades ?? 0) >= required.trades }];
    if (current.runId != null) {
      lines.push({ label: `Dura ${current.periodDays} días (mínimo ${required.minPeriodDays})`, value: current.periodDays, max: required.minPeriodDays, ok: current.periodDays >= required.minPeriodDays });
      lines.push({ label: `Acabó hace ${current.ageDays} días (máximo ${required.maxAgeDays})`, ok: current.ageDays <= required.maxAgeDays });
      lines.push({ label: `Último ${required.reservedPct} % reservado: ${signed(current.reservedNetPnl)} (tiene que ser positivo)`, ok: current.reservedNetPnl > 0 });
    }
    return lines;
  }
  if (gate.id === 'shadow') {
    return [
      { label: `${current.days ?? 0} ${(current.days ?? 0) === 1 ? 'día' : 'días'} (mínimo ${required.days})`, value: current.days ?? 0, max: required.days, ok: (current.days ?? 0) >= required.days },
      { label: `${current.closedOperations ?? 0} ${(current.closedOperations ?? 0) === 1 ? 'cerrada' : 'cerradas'} (mínimo ${required.closedOperations})`, value: current.closedOperations ?? 0, max: required.closedOperations, ok: (current.closedOperations ?? 0) >= required.closedOperations },
    ];
  }
  return [];
}

/** Para quien aprueba: si la prueba se ha repetido hasta que salió bien. */
export function rerunNote(gate) {
  const { validRuns = 0, validRunsLast7Days = 0 } = gate?.current || {};
  if (gate?.id !== 'backtest' || validRuns < 2) return null;
  return `Hay ${validRuns} pruebas válidas de esta versión con este activo y temporalidad (${validRunsLast7Days} en los últimos 7 días). Cuenta solo la última: si se han repetido muchas, puede que se haya buscado la que sale bien.`;
}

function signed(value) {
  if (value == null) return '—';
  const number = Number(value);
  return `${number > 0 ? '+' : number < 0 ? '−' : ''}${Math.abs(number).toFixed(2)} USD`;
}

/** Las que cuentan para el máximo de sombras a la vez: como en el servidor, solo las activas. */
export const activeShadowCount = (shadows = []) => (shadows || []).filter(({ status }) => status === 'active').length;

/**
 * En qué está una sombra, en palabras: { label, tone, text }.
 * - detenida, o parada por un fallo de la estrategia (error);
 * - reintentando tras un fallo que no es de la estrategia;
 * - esperando velas (atrasada): la última contada es de hace más de dos velas;
 * - al día.
 */
export function shadowStatus(shadow, now = Date.now()) {
  if (shadow.status === 'stopped') return { label: 'Detenida', tone: null, text: 'No sigue los precios. Lo que hizo se conserva.' };
  if (shadow.status === 'error') {
    return { label: 'Parada por un fallo', tone: 'bad', text: shadow.lastError || 'La estrategia falló varias veces en la misma vela.' };
  }
  const retryAt = shadow.runtime?.nextRetryAt;
  if (shadow.lastError && retryAt && retryAt > now) {
    return { label: 'Reintentando', tone: 'warn', text: `${shadow.lastError} Vuelve a intentarlo en ${describeDuration(retryAt - now)}.` };
  }
  const interval = TIMEFRAME_MS[shadow.timeframe] || HOUR;
  const last = shadow.lastCandleAt ?? null;
  const since = now - (last ?? shadow.shadow?.startedAt ?? shadow.createdAt);
  if (since > 2 * interval + 5 * MINUTE) {
    return {
      label: last ? 'Esperando velas' : 'Empezando',
      tone: 'warn',
      text: last
        ? `La última vela que contó cerró hace ${describeDuration(since)}. Espera a que Hyperliquid las publique; mientras, no suma días.`
        : `Aún no ha contado ninguna vela (empezó hace ${describeDuration(since)}).`,
    };
  }
  return { label: 'Al día', tone: 'ok', text: last ? `Última vela contada hace ${describeDuration(Math.max(0, now - last))}.` : 'Espera la primera vela.' };
}

const GAP_REASONS = {
  missing_candles: 'velas que Hyperliquid ya no tiene',
  market_silent: 'mercado sin velas',
  filled_mismatch: 'velas sin operaciones que luego no lo eran',
  filled_unverified: 'velas sin operaciones que no se pudieron comprobar',
};

/** Los huecos de una sombra: { count, totalMs, reasons: ['…'] } o null. */
export function gapsSummary(gaps = []) {
  if (!gaps.length) return null;
  const totalMs = gaps.reduce((total, { from, to }) => total + Math.max(0, Number(to) - Number(from)), 0);
  const reasons = [...new Set(gaps.map(({ reason }) => GAP_REASONS[reason] || 'periodos sin datos'))];
  return { count: gaps.length, totalMs, reasons };
}

/** Un porcentaje opcional del formulario: '' es «sin», si no un número. */
export const optionalPct = (text) => (String(text ?? '').trim() === '' ? null : Number(String(text).replace(',', '.')));

/**
 * Lo que pide quien aprueba, o un objeto { field: motivo } con lo que está mal. El stop
 * loss y el take profit son opcionales ('' es «sin»); sin stop loss hace falta marcarlo.
 */
export function approvalProblems({ accountId, sizeUsd, leverage, maxDailyLossUsd, stopLossPct = '5', takeProfitPct = '', acceptNoStopLoss = false }) {
  const problems = {};
  const size = Number(sizeUsd);
  const lev = Number(leverage);
  const loss = Number(maxDailyLossUsd);
  if (!accountId) problems.accountId = 'Elige una cuenta para bots';
  if (!(size > 0)) problems.sizeUsd = 'Tiene que ser mayor que 0';
  if (!(Number.isInteger(lev) && lev >= 1)) problems.leverage = 'Un número entero, 1 o más';
  if (!(loss > 0)) problems.maxDailyLossUsd = 'Tiene que ser mayor que 0';
  else if (size > 0 && loss > size) problems.maxDailyLossUsd = 'No puede ser mayor que el tamaño';
  const stop = optionalPct(stopLossPct);
  const take = optionalPct(takeProfitPct);
  if (stop !== null && !(stop > 0 && stop <= 100)) problems.stopLossPct = 'Entre 0 y 100, o vacío para no poner';
  if (take !== null && !(take > 0 && take <= 10_000)) problems.takeProfitPct = 'Mayor que 0, o vacío para no poner';
  if (stop === null && !acceptNoStopLoss) problems.acceptNoStopLoss = 'Marca que lo entiendes o pon un stop loss';
  return problems;
}

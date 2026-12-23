import { formatNumber } from '../../../utils/formatters';
import { formatSpan, plural, signedUsd } from './labFormat';
import { candlesIn, checkRunForm, cleanAsset, periodOf } from './runConfig';
import { METRICS, describeReason, readMetric } from './runView';

/**
 * Una cartera: la misma estrategia en varios activos con una sola cuenta. Lo que se
 * escribe, lo que se envía y cómo se cuenta lo que salió. El servidor lo vuelve a
 * comprobar todo (server/src/services/lab/portfolio-plan.js); aquí se cuenta igual para
 * avisar antes.
 */

export const PORTFOLIO_ASSETS = { min: 2, max: 12 };
// LAB_MAX_CANDLES del servidor: las velas de todos los activos juntos.
export const MAX_PORTFOLIO_CANDLES = 20_000;

/** Lo propio de una cartera. El periodo, la temporalidad y los costes son los de una prueba. */
export const blankPortfolio = () => ({
  assets: [], sizingMode: 'pct_equity', pctEquity: '25', entryUsd: '250', capitalUsd: '10000', leverage: '3',
  maxOpenTrades: '', maxRiskTrades: '',
});

/** Como en una prueba suelta («btc» es BTC), salvo el mercado de un `dex:ACTIVO`, que va en minúsculas. */
export function cleanPortfolioAsset(value) {
  const text = String(value).trim();
  const at = text.indexOf(':');
  if (at <= 0) return cleanAsset(text);
  return `${text.slice(0, at).toLowerCase()}:${cleanAsset(text.slice(at + 1))}`;
}

const number = (value) => (String(value ?? '').trim() === '' ? NaN : Number(value));
const limit = (value) => (String(value ?? '').trim() === '' ? undefined : Number(value));
/** «$10,000»: sin céntimos, para frases. */
export const wholeUsd = (value) => `${value < 0 ? '−' : ''}$${formatNumber(Math.round(Math.abs(value)), 0)}`;

/** El ejemplo de hoy: cuánto sería una entrada y cuánto margen apartaría. null si faltan datos. */
export function entryExample({ sizingMode, pctEquity, entryUsd, capitalUsd, leverage }) {
  const [capital, lev] = [number(capitalUsd), number(leverage)];
  const entry = sizingMode === 'usd' ? number(entryUsd) : (capital * number(pctEquity)) / 100;
  if (!(capital > 0) || !(lev >= 1) || !(entry > 0)) return null;
  return { entryUsd: entry, marginUsd: entry / lev, marginPct: (entry / lev / capital) * 100 };
}

/** El margen con todas las que caben a la vez abiertas (una por activo, y no más que el límite). */
export function marginLoad(portfolio) {
  const example = entryExample(portfolio);
  if (!example) return null;
  const open = Math.min(portfolio.assets.length, limit(portfolio.maxOpenTrades) ?? Infinity);
  const pct = open * example.marginPct;
  return { open, pct, fits: pct <= 100 + 1e-9 };
}

/** Las velas que se van a calcular: las del periodo en cada activo. */
export function candleLoad(form, portfolio, now = Date.now()) {
  const period = periodOf(form, now);
  const perAsset = period && period.to > period.from ? candlesIn(period, form.timeframe) : 0;
  return { candles: perAsset * portfolio.assets.length, max: MAX_PORTFOLIO_CANDLES, perAsset };
}

/** La cartera en una frase, con lo que se ha escrito. Lo que aún no vale se dice «…», nunca NaN. */
export function plainSentence(portfolio) {
  const count = portfolio.assets.length;
  if (count < PORTFOLIO_ASSETS.min) return 'Elige al menos 2 activos para armar la cartera.';
  const shown = (value, format) => (Number.isFinite(value) && value > 0 ? format(value) : '…');
  const capital = shown(number(portfolio.capitalUsd), wholeUsd);
  const entry = portfolio.sizingMode === 'usd'
    ? `Cada entrada es de ${shown(number(portfolio.entryUsd), wholeUsd)}`
    : `Cada entrada usa el ${shown(number(portfolio.pctEquity), (value) => `${formatNumber(value, 2)}%`)} de lo ya realizado`;
  const [open, risk] = [limit(portfolio.maxOpenTrades), limit(portfolio.maxRiskTrades)];
  const limits = open && risk ? `Nunca habrá más de ${plural(open, 'operación abierta', 'operaciones abiertas')} ni más de ${formatNumber(risk, 0)} en riesgo.`
    : open ? `Nunca habrá más de ${plural(open, 'operación abierta', 'operaciones abiertas')}.`
      : risk ? `Nunca habrá más de ${plural(risk, 'operación', 'operaciones')} en riesgo.`
        : 'Sin más límite que el margen y una posición por activo.';
  return `La estrategia operará ${count} activos con una sola cuenta de ${capital}. ${entry}, con ${shown(number(portfolio.leverage), (value) => `${formatNumber(value, 2)}x`)}. ${limits}`;
}

const INTEGER_LIMIT = 'Un número entero de 1 a 12, o vacío';
const isLimit = (value) => value === undefined || (Number.isInteger(value) && value >= 1 && value <= PORTFOLIO_ASSETS.max);

/** Motivos por campo; `range` si las velas no caben. */
export function checkPortfolio(form, portfolio, now = Date.now()) {
  const own = checkRunForm({
    ...form, asset: '-', sizingMode: portfolio.sizingMode, sizeUsd: portfolio.entryUsd, pctEquity: portfolio.pctEquity, leverage: portfolio.leverage,
  }, now);
  const { sizeUsd, ...errors } = own;
  if (sizeUsd) errors.entryUsd = sizeUsd;
  const count = portfolio.assets.length;
  if (count < PORTFOLIO_ASSETS.min) errors.assets = 'Elige al menos 2 activos';
  else if (count > PORTFOLIO_ASSETS.max) errors.assets = 'Como mucho 12 activos';
  if (!(number(portfolio.capitalUsd) >= 1)) errors.capitalUsd = 'Escribe un importe de 1 dólar o más';
  const [open, risk] = [limit(portfolio.maxOpenTrades), limit(portfolio.maxRiskTrades)];
  if (!isLimit(open)) errors.maxOpenTrades = INTEGER_LIMIT;
  if (!isLimit(risk)) errors.maxRiskTrades = INTEGER_LIMIT;
  else if (open !== undefined && risk !== undefined && isLimit(open) && risk > open) errors.maxRiskTrades = 'No puede ser mayor que las abiertas';
  const { candles, max, perAsset } = candleLoad(form, portfolio, now);
  if (!errors.from && !errors.to && count && candles > max) {
    const fits = Math.floor(max / perAsset);
    errors.range = `La cartera suma ${formatNumber(candles, 0)} velas (${count} activos × ${formatNumber(perAsset, 0)}) y el máximo es ${formatNumber(max, 0)}: elige un periodo más corto o menos activos.${fits >= PORTFOLIO_ASSETS.min ? ` Con este periodo caben ${fits} activos.` : ''}`;
  }
  return errors;
}

const optional = (value) => (String(value ?? '').trim() === '' ? undefined : Number(value));
const defined = (object) => Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined));

/** `config` de una cartera. En % el capital va en sizeUsd, como en una prueba suelta; con valor fijo, en accountUsd. */
export function toPortfolioConfig(form, portfolio, now = Date.now()) {
  const isUsd = portfolio.sizingMode === 'usd';
  return defined({
    assets: portfolio.assets, timeframe: form.timeframe, ...periodOf(form, now),
    sizingMode: portfolio.sizingMode,
    ...(isUsd
      ? { sizeUsd: Number(portfolio.entryUsd), accountUsd: Number(portfolio.capitalUsd) }
      : { pctEquity: Number(portfolio.pctEquity), sizeUsd: Number(portfolio.capitalUsd) }),
    leverage: Number(portfolio.leverage), marginMode: 'cross',
    feeBps: Number(form.feeBps), slippageBps: Number(form.slippageBps),
    stopLossPct: optional(form.stopLossPct), takeProfitPct: optional(form.takeProfitPct),
    maxOpenTrades: limit(portfolio.maxOpenTrades), maxRiskTrades: limit(portfolio.maxRiskTrades),
  });
}

/** Lo que va bajo el título de una cartera. */
export function describePortfolioConfig(config = {}) {
  const [open, risk] = [config.maxOpenTrades, config.maxRiskTrades];
  return [
    `${(config.assets || []).join(', ')} · ${config.timeframe}`,
    config.sizingMode === 'pct_equity'
      ? `${formatNumber(config.pctEquity, 2)}% del valor realizado por operación`
      : config.sizeUsd != null && `${wholeUsd(config.sizeUsd)} por operación${config.accountUsd != null ? ` sobre ${wholeUsd(config.accountUsd)}` : ''}`,
    config.leverage != null && `${formatNumber(config.leverage, 2)}x cruzado`,
    (open || risk) && `hasta ${[open && `${open} abiertas`, risk && `${risk} en riesgo`].filter(Boolean).join(' y ')}`,
  ].filter(Boolean).join(' · ');
}

/**
 * Cuántos activos han terminado su prueba, de los que tiene. `progress` lo trae el servidor;
 * los avisos por WebSocket ponen al día el estado de cada ejecución antes de volver a pedirlo,
 * así que vale el mayor de los dos.
 */
export function portfolioProgress(experiment) {
  const runs = experiment.runs || [];
  const { progress } = experiment;
  const total = progress?.total || runs.length || experiment.config?.assets?.length || 0;
  const done = Math.min(total, Math.max(Number(progress?.done) || 0, runs.filter(({ status }) => status === 'completed').length));
  const failedRun = runs.find(({ status }) => status === 'failed');
  return { done, total, failedAsset: progress?.failedAsset || failedRun?.asset || null, failedRun: failedRun || null };
}

/** Qué hay: un resultado (`metrics`), un fallo al combinar (`error`) o nada todavía. */
export const portfolioResult = (experiment) => (experiment?.portfolio?.metrics ? experiment.portfolio : null);
export const combineError = (experiment) => experiment?.portfolio?.error || null;

// Las marcas de la cuenta son velas en UTC, y los avisos del servidor dicen los días en UTC:
// aquí también, para que «desde el 15 mar» no se lea «14 mar» en otro huso.
export const utcDay = (ms) => (ms ? new Date(Number(ms)).toLocaleDateString('es-MX', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }) : '—');
const utcPeriod = (from, to) => `${utcDay(from)} a ${utcDay(to)}`;
const MONTH = 30.44 * 86_400_000;
const spanOf = (ms) => (ms >= 2 * MONTH ? `${Math.round(ms / MONTH)} meses` : formatSpan(ms));
const isNumber = (value) => value !== null && value !== undefined && Number.isFinite(Number(value));

/** El resultado en pocas palabras. Liquidada, lo dice antes que nada. */
export function resultSentence({ account = {}, metrics, period }) {
  const liquidation = account.liquidation ? `La cuenta se habría liquidado el ${utcDay(account.liquidation.time)}. ` : '';
  const span = period?.to > period?.from ? `En ${spanOf(period.to - period.from)}` : 'En el periodo probado';
  const change = isNumber(account.initialUsd) && isNumber(account.finalUsd)
    ? `la cuenta habría pasado de ${wholeUsd(account.initialUsd)} a ${wholeUsd(account.finalUsd)}.`
    : 'no está en el resultado cuánto habría valido la cuenta al final.';
  const drawdown = Math.abs(Number(metrics?.maxDrawdown) || 0);
  const worst = !isNumber(metrics?.maxDrawdown) ? '' : Math.round(drawdown) > 0 ? ` El peor momento fue una caída de ${wholeUsd(drawdown)}.` : ' No tuvo ninguna caída.';
  return `${liquidation}${span} ${change}${worst}`;
}

/** Qué pasó con las señales: las que se abrieron y las que no, por motivo, con los límites de verdad. */
export function signalParts(account = {}, config = {}) {
  const { rejected = {} } = account;
  const skipped = Number(account.skippedAfterLiquidation) || 0;
  const refused = Number(account.rejectedEntries) || 0;
  const opened = Math.max(0, (Number(account.signals) || 0) - refused - skipped);
  return [
    { key: 'opened', count: opened, label: 'se abrieron' },
    { key: 'maxRisk', count: rejected.maxRisk || 0, label: config.maxRiskTrades ? `no: ya había ${config.maxRiskTrades} en riesgo` : 'no: ya había el máximo en riesgo' },
    { key: 'maxOpen', count: rejected.maxOpen || 0, label: config.maxOpenTrades ? `no: ya había ${config.maxOpenTrades} abiertas` : 'no: ya había el máximo de abiertas' },
    { key: 'margin', count: rejected.margin || 0, label: 'no: faltaba margen' },
    { key: 'liquidated', count: skipped, label: 'no: la cuenta ya estaba liquidada' },
  ].filter(({ key, count }) => key === 'opened' || count > 0);
}

/** «De 9 señales, 8 se abrieron y 1 no», para quien no ve la barra. */
export function describeSignals(account = {}, config = {}) {
  const parts = signalParts(account, config);
  const total = parts.reduce((sum, { count }) => sum + count, 0);
  if (!total) return 'La estrategia no dio ninguna señal en el periodo común.';
  const [opened, ...rest] = parts;
  return `De ${plural(total, 'señal', 'señales')}, ${formatNumber(opened.count, 0)} se ${opened.count === 1 ? 'abrió' : 'abrieron'}${rest.length ? ` y ${formatNumber(total - opened.count, 0)} no` : ''}.`;
}

/** «1 d 14 h», «5 h», «40 min». */
export function formatHold(ms) {
  const minutes = Math.round(ms / 60_000);
  const [days, hours] = [Math.floor(minutes / 1440), Math.floor((minutes % 1440) / 60)];
  if (days) return hours ? `${days} d ${hours} h` : `${days} d`;
  if (hours) return `${hours} h`;
  return `${minutes} min`;
}
const tone = (value) => (Math.round(Number(value) * 100) ? (value > 0 ? 'up' : 'down') : null);
const missing = (label, reason) => ({ label, text: '—', tone: null, note: describeReason(reason) });
const said = (label, note) => ({ label, text: '—', tone: null, note });
const money = (label, value, note) => (isNumber(value) ? { label, text: signedUsd(value), tone: tone(value), note } : missing(label));

/** «Extremos y rachas»: `[{ label, text, tone, note }]`. Lo que no se puede calcular dice por qué. */
export function extremeCells(extremes, { wins, losses }) {
  if (!extremes) return [];
  const why = (key) => extremes.undefinedMetrics?.[key] || 'not_finite';
  const { bestTrade: best, worstTrade: worst, longestRecovery: recovery } = extremes;
  const streak = (label, key, one, many, none) => {
    const count = extremes[key];
    if (count == null) return missing(label, why(key));
    if (count === 0) return { label, text: 'Ninguna', tone: null, note: none };
    return { label, text: plural(count, one, many), tone: null, note: count === 1 ? `nunca dos ${many} seguidas` : 'seguidas' };
  };
  return [
    !best ? missing('Mayor ganancia', why('bestTrade')) : best.pnl < 0 ? said('Mayor ganancia', 'No hubo ganancias') : money('Mayor ganancia', best.pnl, `${best.asset} · ${utcDay(best.time)}`),
    !worst ? missing('Mayor pérdida', why('worstTrade')) : worst.pnl >= 0 ? said('Mayor pérdida', 'No hubo pérdidas') : money('Mayor pérdida', worst.pnl, `${worst.asset} · ${utcDay(worst.time)}`),
    extremes.avgWin == null || !wins ? missing('Ganancia media', extremes.undefinedMetrics?.avgWin || 'no_wins')
      : money('Ganancia media', Math.abs(extremes.avgWin), wins === 1 ? 'en la única ganada' : `en las ${formatNumber(wins, 0)} ganadas`),
    extremes.avgLoss == null || !losses ? missing('Pérdida media', extremes.undefinedMetrics?.avgLoss || 'no_losses')
      : money('Pérdida media', -Math.abs(extremes.avgLoss), losses === 1 ? 'en la única perdida' : `en las ${formatNumber(losses, 0)} perdidas`),
    streak('Mejor racha', 'maxWinStreak', 'ganada', 'ganadas', 'no hubo ganadas'),
    streak('Peor racha', 'maxLossStreak', 'perdida', 'perdidas', 'no hubo perdidas'),
    extremes.bestDay ? money('Mejor día', extremes.bestDay.pnl, utcDay(extremes.bestDay.day)) : missing('Mejor día', why('bestDay')),
    extremes.worstDay ? money('Peor día', extremes.worstDay.pnl, utcDay(extremes.worstDay.day)) : missing('Peor día', why('worstDay')),
    !recovery ? missing('Recuperación más larga', why('longestRecovery'))
      : !recovery.recovered ? { label: 'Recuperación más larga', text: 'Sin recuperar', tone: 'down', note: `${formatSpan(recovery.ms)} por debajo del máximo, hasta el final` }
        : !recovery.ms ? { label: 'Recuperación más larga', text: 'Ninguna', tone: null, note: 'nunca estuvo por debajo de su máximo' }
          : { label: 'Recuperación más larga', text: formatSpan(recovery.ms), tone: null, note: 'para volver al máximo' },
    extremes.avgTimeOpenMs == null ? missing('Tiempo medio abierta', why('avgTimeOpenMs')) : { label: 'Tiempo medio abierta', text: formatHold(extremes.avgTimeOpenMs), tone: null, note: 'por operación' },
    isNumber(extremes.feesPaid) ? money('Comisiones', -Math.abs(extremes.feesPaid), 'ya descontadas') : missing('Comisiones', why('feesPaid')),
    isNumber(extremes.funding) ? money('Funding', extremes.funding, 'ya descontado') : missing('Funding', why('funding')),
  ];
}

/** Ganadas y perdidas de la cuenta: las de cada activo sumadas. */
export function winsOf(summary) {
  const trades = Number(summary?.metrics?.trades) || 0;
  const assets = summary?.assets || [];
  const wins = assets.length ? assets.reduce((sum, { wins: count }) => sum + (Number(count) || 0), 0) : Math.round((trades * (Number(summary?.metrics?.winRate) || 0)) / 100);
  return { wins, losses: Math.max(0, trades - wins), trades };
}

const cell = (label, metric, metrics, note) => {
  const { text, tone: shade, reason } = readMetric(metrics, metric);
  return { label, text, tone: shade, note: reason || note || null };
};
const byKey = (key) => METRICS.find((metric) => metric.key === key);
const pctText = (value, digits = 1) => `${formatNumber(value, digits)}%`;

/** La franja de cifras de la cuenta, con la nota de cada una como en la maqueta. */
export function accountCells(summary) {
  const { metrics, account = {} } = summary;
  const { wins, trades } = winsOf(summary);
  const at = account.maxDrawdownAt ? ` · ${utcDay(account.maxDrawdownAt)}` : '';
  return [
    cell('Resultado neto', byKey('netPnl'), metrics, isNumber(account.returnPct) && isNumber(account.initialUsd)
      ? `${account.returnPct > 0 ? '+' : account.returnPct < 0 ? '−' : ''}${pctText(Math.abs(account.returnPct))} sobre ${wholeUsd(account.initialUsd)}` : null),
    cell('Peor caída', byKey('maxDrawdown'), metrics, isNumber(account.maxDrawdownPct) && account.maxDrawdownPct > 0 ? `−${pctText(account.maxDrawdownPct)}${at}` : 'nunca bajó de su máximo'),
    cell('Ganadas', byKey('winRate'), metrics, trades ? `${formatNumber(wins, 0)} de ${formatNumber(trades, 0)}` : null),
    cell('Operaciones', byKey('trades'), metrics, isNumber(account.signals) ? `de ${plural(account.signals, 'señal', 'señales')}` : null),
    cell('Ganado por dólar perdido', byKey('profitFactor'), metrics, 'sobre la cuenta'),
    cell('Media por operación', byKey('expectancy'), metrics, 'con comisiones'),
  ];
}

/** «La cuenta compartida»: `[{ label, text, tone }]`. */
export function sharedAccountRows(summary, config = {}) {
  const { account = {}, metrics, simpleSum } = summary;
  const of = (value, max) => (!isNumber(value) ? '—' : max ? `${formatNumber(value, 0)} de ${formatNumber(max, 0)}` : `${formatNumber(value, 0)} (sin límite)`);
  const count = summary.assets?.length || config.assets?.length || 0;
  const difference = isNumber(metrics?.netPnl) && isNumber(simpleSum?.netPnl) ? metrics.netPnl - simpleSum.netPnl : null;
  return [
    { label: 'Pico de uso de margen', text: isNumber(account.peakMarginPct) ? `${pctText(account.peakMarginPct)} del patrimonio` : 'No está en el resultado' },
    { label: 'Máximo de abiertas a la vez', text: of(account.maxOpenPositions, config.maxOpenTrades) },
    { label: 'Máximo en riesgo a la vez', text: of(account.maxRiskPositions, config.maxRiskTrades) },
    { label: 'Liquidación', text: account.liquidation ? `Sí, el ${utcDay(account.liquidation.time)}` : 'No', tone: account.liquidation ? 'down' : null },
    { label: `Suma simple de ${plural(count, 'prueba suelta', 'pruebas sueltas')}`, text: isNumber(simpleSum?.netPnl) ? signedUsd(simpleSum.netPnl) : 'No está en el resultado', tone: isNumber(simpleSum?.netPnl) ? tone(simpleSum.netPnl) : null },
    { label: 'Diferencia por compartir la cuenta', text: difference === null ? 'No se puede calcular' : signedUsd(difference), tone: difference === null ? null : tone(difference) },
  ];
}

// La liquidación ya se dice arriba, y los rechazos, en «Qué pasó con las señales».
const SAID_ELSEWHERE = new Set(['liquidation', 'margin_rejections']);
/** Los avisos del combinado que hay que leer: `[{ id, tone, text }]`. El periodo común, primero. */
export function portfolioNotices(summary) {
  const notices = [];
  const { period, coverage = [] } = summary;
  const later = coverage.some(({ from, to }) => (period?.from && from < period.from) || (period?.to && to > period.to));
  const own = (summary.notices || []).filter(({ code }) => !SAID_ELSEWHERE.has(code));
  const isPeriod = ({ code }) => code === 'common_period' || code === 'common_period_end';
  if (period?.from && (later || own.some(isPeriod))) {
    notices.push({ id: 'period', tone: 'warn', text: `Periodo común: del ${utcPeriod(period.from, period.to)}. ${own.filter(isPeriod).map(({ message }) => message).join(' ')}`.trim() });
  }
  own.filter((notice) => !isPeriod(notice)).forEach(({ code, message }, index) => {
    notices.push({ id: `${code}-${index}`, tone: code === 'approximate' || code === 'leverage_capped' ? 'warn' : 'info', text: message });
  });
  return notices;
}

/** Los activos que no admiten el apalancamiento elegido: allí se usa su máximo. `known`: Map símbolo → { maxLeverage }. */
export function cappedLeverage(assets, leverage, known) {
  const wanted = Number(leverage);
  if (!Number.isFinite(wanted)) return [];
  return assets.map((asset) => ({ asset, maxLeverage: Number(known.get(asset)?.maxLeverage) }))
    .filter(({ maxLeverage }) => Number.isFinite(maxLeverage) && maxLeverage > 0 && wanted > maxLeverage);
}

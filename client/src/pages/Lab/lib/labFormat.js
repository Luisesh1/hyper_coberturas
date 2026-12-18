import { formatNumber } from '../../../utils/formatters';

const LOCALE = 'es-MX';
const DAY_MS = 86_400_000;
const isNumber = (value) => value !== null && value !== undefined && Number.isFinite(Number(value));
const money = (value) => new Intl.NumberFormat(LOCALE, { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(Math.abs(Number(value)));

export const usd = (value) => (isNumber(value) ? `${Number(value) < 0 ? '−' : ''}$${money(value)}` : '—');
/** Con signo siempre: ganar o perder no se dice solo con el color. */
export function signedUsd(value) {
  if (!isNumber(value)) return '—';
  const rounded = Math.round(Number(value) * 100);
  if (rounded === 0) return '$0.00';
  return `${rounded > 0 ? '+' : '−'}$${money(value)}`;
}
export const toneOf = (value) => (!isNumber(value) || Math.round(Number(value) * 100) === 0 ? null : Number(value) > 0 ? 'up' : 'down');

const date = (options) => (ms) => (ms ? new Date(Number(ms)).toLocaleString(LOCALE, options) : '—');
export const formatDay = date({ day: 'numeric', month: 'short', year: 'numeric' });
export const formatShortDay = date({ day: 'numeric', month: 'short' });
export const formatMoment = date({ day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

/** «2 jun 2026 a 15 dic 2026»; en menos de dos días, con la hora. */
export function formatPeriod(from, to) {
  if (!from || !to) return '—';
  const format = to - from < 2 * DAY_MS ? formatMoment : formatDay;
  return `${format(from)} a ${format(to)}`;
}
export function formatSpan(ms) {
  if (!(ms > 0)) return '—';
  const hours = ms / 3_600_000;
  if (hours < 48) return `${formatNumber(hours, hours < 10 ? 1 : 0)} horas`;
  return `${formatNumber(ms / DAY_MS, 0)} días`;
}
export const plural = (count, one, many) => `${formatNumber(count, 0)} ${Number(count) === 1 ? one : many}`;

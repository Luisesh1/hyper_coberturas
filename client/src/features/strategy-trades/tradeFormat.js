import { formatNumber } from '../../utils/formatters';

// Number(null) y Number('') valen 0: un dato que falta no puede acabar dibujado en cero.
export const toFinite = (value) => {
  const number = value == null || value === '' ? NaN : Number(value);
  return Number.isFinite(number) ? number : null;
};

const sign = (value) => (value > 0 ? '+' : value < 0 ? '−' : '');

// Crear un NumberFormat es caro y en replay se rotulan miles de salidas por paso.
const amountFormat = (digits) => new Intl.NumberFormat('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: digits });
const CENTS = amountFormat(2);
const SMALL = amountFormat(6);

// Los importes muy pequeños llevan más decimales para no leerse como «+$0.00».
export const formatSignedUsd = (value) =>
  `${sign(value)}$${(value !== 0 && Math.abs(value) < 0.1 ? SMALL : CENTS).format(Math.abs(value))}`;

export const formatSignedPct = (value) => `${sign(value)}${formatNumber(Math.abs(value), 2)}%`;

export function formatTradePrice(value) {
  const price = toFinite(value);
  if (price == null) return '—';
  const abs = Math.abs(price);
  return formatNumber(price, abs >= 1000 ? 2 : abs >= 1 ? 4 : 8);
}

export function formatTradeTime(ms) {
  const time = toFinite(ms);
  if (time == null) return 'Hora no disponible';
  return new Date(time).toLocaleString('es-MX', {
    day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
  });
}

export function formatTradeDuration(ms) {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return 'Menos de 1 min';
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const [big, small] = hours < 24
    ? [`${hours} h`, minutes % 60 && `${minutes % 60} min`]
    : [`${Math.floor(hours / 24)} d`, hours % 24 && `${hours % 24} h`];
  return small ? `${big} ${small}` : big;
}

/** 'win' | 'loss' | 'flat', o null si no consta. */
export function outcomeOf(pnl) {
  const value = toFinite(pnl);
  if (value == null) return null;
  if (value === 0) return 'flat';
  return value > 0 ? 'win' : 'loss';
}

const OUTCOME_VERB = { win: 'Ganó', loss: 'Perdió', flat: 'Sin cambio' };

/** «Ganó +$12.00», o null si no consta el resultado. */
export function resultText(pnl) {
  const outcome = outcomeOf(pnl);
  return outcome && `${OUTCOME_VERB[outcome]} ${formatSignedUsd(Number(pnl))}`;
}

export const sideText = (side) => (side === 'short' ? 'Corto' : 'Largo');

const REASONS = {
  signal_close: 'La estrategia pidió cerrar',
  signal_reverse: 'Señal en sentido contrario',
  stop_loss: 'Tocó el stop',
  take_profit: 'Tocó el objetivo',
  partial_atr: 'Tocó el primer objetivo',
  end_of_range: 'Fin del periodo probado',
  manual: 'Cierre manual',
};

// Una estrategia puede escribir su propio motivo: se muestra tal cual.
export const reasonText = (reason) => (Object.hasOwn(REASONS, reason) ? REASONS[reason] : reason || 'No consta');

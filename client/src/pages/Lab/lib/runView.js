import { formatNumber } from '../../../utils/formatters';
import { formatPeriod, formatSpan, plural, signedUsd, toneOf, usd } from './labFormat';

/** Cómo se cuenta una prueba: estado, cifras que faltan y avisos. */

export const STATUS = {
  pending: { label: 'En cola', tone: 'idle' },
  running: { label: 'En marcha', tone: 'info' },
  completed: { label: 'Terminada', tone: 'ok' },
  failed: { label: 'Falló', tone: 'bad' },
  cancelled: { label: 'Cancelada', tone: 'idle' },
};
export const statusOf = (status) => STATUS[status] || { label: status, tone: 'idle' };

const REASONS = {
  no_trades: 'No hubo operaciones',
  no_losses: 'No hubo pérdidas con las que comparar',
  no_wins: 'No hubo ganancias con las que comparar',
  no_long_trades: 'No hubo operaciones en largo',
  no_short_trades: 'No hubo operaciones en corto',
  not_finite: 'No se puede calcular con estos datos',
};

const percent = (value) => `${formatNumber(value, 1)}%`;
/** `better`: hacia dónde es mejor. Sin él, la cifra no se compara. */
export const METRICS = [
  { key: 'netPnl', label: 'Resultado neto', format: signedUsd, tone: toneOf, better: 'high' },
  { key: 'maxDrawdown', label: 'Peor caída', format: (value) => usd(Number(value) ? -Math.abs(value) : 0), better: 'low' },
  { key: 'winRate', label: 'Ganadas', format: percent, better: 'high' },
  { key: 'trades', label: 'Operaciones', format: (value) => formatNumber(value, 0) },
  { key: 'profitFactor', label: 'Ganado por dólar perdido', format: (value) => usd(value), better: 'high' },
  { key: 'expectancy', label: 'Media por operación', format: signedUsd, tone: toneOf, better: 'high' },
  { key: 'feePaid', label: 'Comisiones', format: usd },
  { key: 'slippagePaid', label: 'Deslizamiento', format: usd },
];

/** `{ text, tone, reason }`: si una cifra no existe, `reason` dice por qué. */
export function readMetric(metrics, { key, format, tone }) {
  const value = metrics?.[key];
  if (value === null || value === undefined) {
    return { text: '—', tone: null, reason: REASONS[metrics?.undefinedMetrics?.[key]] || 'No está en el resultado' };
  }
  return { text: format(value), tone: tone?.(value) || null, reason: null };
}

/** Lo ganado en el último 30 % del tiempo probado, o null. */
export function lastStretch(series, share = 0.3) {
  if (!Array.isArray(series) || series.length < 2) return null;
  const end = series.at(-1);
  const from = end.time - (end.time - series[0].time) * share;
  const start = series.findLast(({ time }) => time <= from);
  return start && end.time > start.time ? { from, value: end.value - start.value } : null;
}

const HOURS = 3_600_000;
/** Lo que hay que saber antes de fiarse de las cifras: `[{ id, tone, title, text }]`. */
export function runNotices(run, config = {}) {
  const notices = [];
  const { actualFrom, actualTo, from, to, coverage, metrics } = run;
  if (run.partial && actualFrom && actualTo) {
    const warmup = coverage?.warmupBars ? ` Las primeras ${formatNumber(coverage.warmupBars, 0)} velas solo preparan los indicadores.` : '';
    notices.push({
      id: 'partial', tone: 'warn', title: 'El resultado no cubre todo el periodo.',
      text: `Pediste ${formatPeriod(from, to)} y cubre ${formatPeriod(actualFrom, actualTo)}: ${formatSpan(actualTo - actualFrom)} de ${formatSpan(to - from)}.${warmup}`,
    });
  }
  if (coverage?.missingCandles > 0) {
    const many = coverage.missingCandles !== 1;
    notices.push({
      id: 'missing', tone: 'warn', title: `Faltan ${plural(coverage.missingCandles, 'vela', 'velas')}.`,
      text: `Hyperliquid no ${many ? 'las' : 'la'} tiene, y en ${many ? 'esos huecos' : 'ese hueco'} la estrategia no pudo operar.`,
    });
  }
  if (metrics && metrics.trades > 0 && metrics.trades < 30) {
    notices.push({ id: 'few', tone: 'info', title: 'Son pocas operaciones.', text: `Con ${formatNumber(metrics.trades, 0)} el resultado depende mucho de la suerte.` });
  }
  if (metrics && !Number(config.feeBps) && !Number(config.slippageBps)) {
    notices.push({ id: 'costs', tone: 'warn', title: 'Sin costes.', text: 'Se calculó sin comisiones ni deslizamiento: en real saldría peor.' });
  }
  return notices;
}
export const hasRecentEnd = (run, now = Date.now()) => now - (run.actualTo || run.to) < 48 * HOURS;

export const NO_FUNDING = 'Cálculo con precios pasados: no incluye el funding y no dice lo que pasará.';

export const FILTERS = [
  { id: 'all', label: 'Todas', match: () => true },
  { id: 'long', label: 'Largos', match: ({ side }) => side === 'long' },
  { id: 'short', label: 'Cortos', match: ({ side }) => side === 'short' },
  { id: 'win', label: 'Ganadas', match: ({ pnl }) => pnl > 0 },
  { id: 'loss', label: 'Perdidas', match: ({ pnl }) => pnl < 0 },
];
export const sideLabel = (side) => ({ long: 'Largo', short: 'Corto' }[side] || side);
export const outcome = (pnl) => (toneOf(pnl) === 'up' ? 'Ganó' : toneOf(pnl) === 'down' ? 'Perdió' : 'Quedó igual');

const EXIT_REASONS = {
  signal_close: 'la estrategia pidió cerrar', signal_reverse: 'señal en sentido contrario', stop_loss: 'tocó el stop', take_profit: 'tocó el objetivo',
  partial_atr: 'tocó el primer objetivo', end_of_range: 'fin del periodo probado', manual: 'cierre manual',
};
/** Por qué se cerró. Una estrategia puede escribir su propio motivo: se muestra tal cual. */
export const describeReason = (reason) => (Object.hasOwn(EXIT_REASONS, reason || '') ? EXIT_REASONS[reason] : reason);

/** Una fila por cierre, como las cuenta «Operaciones»; una abierta aparece con `exitTime` null. */
export function operationRows(operations = []) {
  return operations.flatMap((operation) => {
    const base = { operationId: operation.id, side: operation.side, entryTime: operation.entry.time, entryPrice: operation.entry.price };
    const exits = operation.exits || [];
    const rows = exits.map((exit, index) => ({
      ...base, id: `${operation.id}-${index}`, exitTime: exit.time, exitPrice: exit.price, qty: exit.qty, reason: exit.reason, pnl: exit.pnl,
      isPart: exits.length > 1 || operation.status === 'open',
    }));
    if (operation.status !== 'open') return rows;
    return [...rows, { ...base, id: `${operation.id}-open`, exitTime: null, exitPrice: null, qty: operation.qty, reason: operation.entry.reason, pnl: null, isPart: exits.length > 0 }];
  });
}

/** Lo que pinta la gráfica de precio: velas del mercado y lo que guardó la prueba. */
export function chartResult(run, candles) {
  const trades = operationRows(run.operations || []).filter(({ exitTime }) => exitTime !== null).map((row) => ({
    ...row, sizeUsd: row.qty * row.entryPrice, reason: row.reason || 'cierre',
  }));
  let peak = -Infinity;
  const equitySeries = run.equitySeries || [];
  return {
    candles, trades, operations: run.operations || [], overlays: [], equitySeries,
    positionSegments: trades,
    drawdownSeries: equitySeries.map(({ time, value }) => { peak = Math.max(peak, value); return { time, value: peak - value }; }),
  };
}

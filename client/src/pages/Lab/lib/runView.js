import { formatNumber } from '../../../utils/formatters';
import { formatPeriod, formatSpan, plural, signedUsd, toneOf, usd } from './labFormat';
import { SOURCE_LABELS } from './runConfig';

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
  not_tracked: 'En una cartera va dentro del resultado de cada operación',
};
/** Por qué falta una cifra, dicho en una frase. */
export const describeReason = (code) => REASONS[code] || 'No está en el resultado';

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
    return { text: '—', tone: null, reason: describeReason(metrics?.undefinedMetrics?.[key]) };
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

/**
 * El aviso de una prueba legacy que, con las velas que tendrá un bot en vivo (menos que
 * en el histórico), decidió otra cosa en alguna de las velas repetidas. null si no lo hay.
 */
export function historyWarning(run) {
  const warnings = run?.metrics?.warnings;
  return (Array.isArray(warnings) && warnings.find(({ code }) => code === 'LIVE_WINDOW_HISTORY')) || null;
}

/** El texto del aviso de historial, para la prueba y antes de cargar en una cuenta. */
export function describeHistoryWarning({ checked, differing, window }) {
  return `Usa más velas del pasado de las que tendrá un bot (${formatNumber(window, 0)} velas): repetida con esas, decidió otra cosa en ${formatNumber(differing, 0)} de ${formatNumber(checked, 0)} velas. El resultado en vivo puede no parecerse a este.`;
}

/**
 * De dónde salieron las velas de una prueba: { datasource, asset, label, replaced }. Si a la
 * fuente pedida le faltaba historia, el servidor usa el mismo par en otra y lo deja en
 * `coverage.source`; sin él, son las de su configuración.
 */
export function usedSource(run, config = {}) {
  const source = run?.coverage?.source;
  const own = run?.config || config;
  const datasource = source?.datasource || own.datasource || 'hyperliquid';
  return { datasource, asset: source?.asset || own.asset, label: SOURCE_LABELS[datasource] || datasource, replaced: Boolean(source) };
}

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
  const used = usedSource(run, config);
  if (used.replaced) {
    const { requested, requestedMissing } = coverage.source;
    const why = requestedMissing == null
      ? `${SOURCE_LABELS[requested.datasource] || requested.datasource} no tiene velas de ${requested.asset} en ese periodo`
      : `a ${SOURCE_LABELS[requested.datasource] || requested.datasource} le faltaban ${plural(requestedMissing, 'vela', 'velas')} de ${requested.asset} en ese periodo`;
    notices.push({
      id: 'source', tone: 'warn', title: `Velas de ${used.label}, no de ${SOURCE_LABELS[requested.datasource] || requested.datasource}.`,
      text: `Como ${why}, se usaron las de ${used.asset} en ${used.label}: es el mismo par (sus precios recientes coinciden), con más historia.${used.datasource === 'hyperliquid' ? '' : ' No vale para pasar a sombra o a real: eso pide velas de Hyperliquid.'}`,
    });
  }
  if (coverage?.missingCandles > 0) {
    const many = coverage.missingCandles !== 1;
    notices.push({
      id: 'missing', tone: 'warn', title: `Faltan ${plural(coverage.missingCandles, 'vela', 'velas')}.`,
      text: `${used.label} no ${many ? 'las' : 'la'} tiene, y en ${many ? 'esos huecos' : 'ese hueco'} la estrategia no pudo operar.`,
    });
  }
  if (metrics && metrics.trades > 0 && metrics.trades < 30) {
    notices.push({ id: 'few', tone: 'info', title: 'Son pocas operaciones.', text: `Con ${formatNumber(metrics.trades, 0)} el resultado depende mucho de la suerte.` });
  }
  if (metrics && !Number(config.feeBps) && !Number(config.slippageBps)) {
    notices.push({ id: 'costs', tone: 'warn', title: 'Sin costes.', text: 'Se calculó sin comisiones ni deslizamiento: en real saldría peor.' });
  }
  const history = historyWarning(run);
  if (history) notices.unshift({ id: 'history', tone: 'warn', title: 'En vivo puede operar distinto.', text: describeHistoryWarning(history) });
  return notices;
}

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

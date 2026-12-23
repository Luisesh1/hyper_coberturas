import { reasonText } from '../../../features/strategy-trades/tradeFormat';
import { formatNumber } from '../../../utils/formatters';
import { describeRunError } from './labErrors';
import { plural, signedUsd, toneOf, usd } from './labFormat';
import { describeSignals, portfolioProgress, signalParts, utcDay, wholeUsd } from './portfolio';
import { FILTERS } from './runView';

/**
 * Lo que enseña el resultado combinado de una cartera, a partir del resumen
 * (`experiment.portfolio`) y del detalle (`GET /lab/experiments/:id/portfolio`).
 * Las cuentas de la cartera en sí están en `portfolio.js`; aquí, lo que necesita la pantalla.
 */

const isNumber = (value) => value !== null && value !== undefined && Number.isFinite(Number(value));
/** «15 mar», en UTC como las marcas de la cuenta. */
export const utcShortDay = (ms) => (ms ? new Date(Number(ms)).toLocaleDateString('es-MX', { day: 'numeric', month: 'short', timeZone: 'UTC' }) : '—');
/**
 * «18 mar 2026, 00:00», en UTC. En esta pantalla todas las fechas van en UTC: el servidor
 * define los días así (mejor y peor día, avisos), y con velas diarias la hora local caería
 * en el día anterior.
 */
export function utcMoment(ms) {
  if (!ms) return '—';
  const date = new Date(Number(ms));
  const day = date.toLocaleDateString('es-MX', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
  return `${day}, ${String(date.getUTCHours()).padStart(2, '0')}:${String(date.getUTCMinutes()).padStart(2, '0')}`;
}

/** Un precio legible a cualquier escala: de 2 a 4 decimales desde 1, y 6 cifras significativas por debajo. */
export function formatPrice(value) {
  if (!isNumber(value)) return '—';
  const number = Number(value);
  if (Math.abs(number) >= 1) return new Intl.NumberFormat('es-MX', { maximumFractionDigits: Math.abs(number) >= 1000 ? 2 : 4 }).format(number);
  return new Intl.NumberFormat('es-MX', { maximumSignificantDigits: 6 }).format(number);
}

/** De las marcas del eje (en orden), las que no se pisan: a menos de `gap` píxeles de una ya puesta, se salta. */
export function spreadTicks(values, y, gap = 12) {
  return values.reduce((kept, value) => (kept.some((other) => Math.abs(y(other) - y(value)) < gap) ? kept : [...kept, value]), []);
}

/** Las marcas del eje de dinero: el $0 (el capital inicial) primero, para que nunca sea el que se salta. */
export const axisTicks = (high, low, y, gap = 12) => spreadTicks([0, high, low], y, gap);

/**
 * Como mucho `max` puntos, en orden. Por tramo se quedan el más alto y el más bajo, para que
 * una caída o un pico no desaparezcan al recortar. El primero y el último, siempre.
 */
export function downsample(points, max = 500) {
  if (!Array.isArray(points)) return [];
  if (points.length <= max || max < 4) return points.slice();
  const inner = points.slice(1, -1);
  const buckets = Math.floor((max - 2) / 2);
  const size = inner.length / buckets;
  const kept = [points[0]];
  for (let bucket = 0; bucket < buckets; bucket += 1) {
    const [start, end] = [Math.floor(bucket * size), Math.min(inner.length, Math.floor((bucket + 1) * size))];
    if (end <= start) continue;
    let [low, high] = [start, start];
    for (let i = start + 1; i < end; i += 1) {
      if (inner[i].value < inner[low].value) low = i;
      if (inner[i].value > inner[high].value) high = i;
    }
    if (low === high) kept.push(inner[low]);
    else kept.push(inner[Math.min(low, high)], inner[Math.max(low, high)]);
  }
  kept.push(points.at(-1));
  return kept;
}

/** La barra de señales: cada parte con su porcentaje del total. Sin señales, sin partes. */
export function signalBar(account = {}, config = {}) {
  const parts = signalParts(account, config);
  const total = parts.reduce((sum, { count }) => sum + count, 0);
  const bar = {
    total,
    parts: total ? parts.map((part) => ({ ...part, share: (part.count / total) * 100 })) : [],
    text: describeSignals(account, config),
  };
  // En la barra solo lo que tiene alguna: «0 se abrieron» no pinta una franja verde.
  bar.drawn = bar.parts.filter(({ count }) => count > 0);
  return bar;
}

/**
 * «Desempeño: valor de la cuenta». Todo en la misma escala: lo ganado o perdido desde el
 * inicio. La cuenta vale `base` (el capital inicial) más eso; cada activo, lo que lleva aportado.
 */
export function valueChart(detail, summary, max = 500) {
  const base = Number(summary?.account?.initialUsd) || 0;
  const equity = detail?.equitySeries || [];
  if (equity.length < 2) return { base, series: [], summary: 'No hay curva que dibujar.' };
  const account = { label: 'Cuenta', isAccount: true, points: downsample(equity.map(({ time, value }) => ({ time, value: value - base })), max) };
  const assets = (detail.assetSeries || []).map(({ asset, points = [] }) => (points.length > 1
    ? { label: asset, isAccount: false, points: downsample(points, max), end: signedUsd(points.at(-1).value), tone: toneOf(points.at(-1).value) }
    : { label: asset, isAccount: false, points: [], end: 'sin curva', tone: null, noCurve: true }));
  // Las cifras, del resumen (las mismas que «En pocas palabras»); la curva solo si faltan.
  const { initialUsd, finalUsd } = summary?.account || {};
  const [start, end] = [isNumber(initialUsd) ? Number(initialUsd) : equity[0].value, isNumber(finalUsd) ? Number(finalUsd) : equity.at(-1).value];
  const change = isNumber(summary?.metrics?.netPnl) ? Number(summary.metrics.netPnl) : end - start;
  const text = `Del ${utcDay(equity[0].time)} al ${utcDay(equity.at(-1).time)} la cuenta pasó de ${wholeUsd(start)} a ${wholeUsd(end)} (${signedUsd(change)}).`;
  const parts = assets.length ? ` Lo que aportó cada activo al final: ${assets.map(({ label, end }) => `${label} ${end}`).join(', ')}.` : '';
  return { base, series: [account, ...assets], summary: `${text}${parts}` };
}

/** «Caídas desde el máximo»: la profundidad hacia abajo (negativa) en dólares. */
export function drawdownChart(detail, max = 500) {
  const points = downsample((detail?.drawdownSeries || []).map(({ time, value, pct }) => ({ time, value: -Math.abs(Number(value) || 0), pct })), max);
  const deepest = points.reduce((low, point) => (!low || point.value < low.value ? point : low), null);
  return { points, deepest };
}

/** El texto bajo «Caídas desde el máximo». La más honda sale del resumen, no del dibujo recortado. */
export function drawdownCaption({ metrics, account = {} }) {
  const depth = Math.abs(Number(metrics?.maxDrawdown) || 0);
  if (!(Math.round(depth * 100) > 0)) return 'La cuenta nunca estuvo por debajo de su mejor momento.';
  const pct = isNumber(account.maxDrawdownPct) && account.maxDrawdownPct > 0 ? ` (−${formatNumber(account.maxDrawdownPct, 1)}%)` : '';
  const at = account.maxDrawdownAt ? ` el ${utcDay(account.maxDrawdownAt)}` : '';
  return `Cuánto estuvo la cuenta por debajo de su mejor momento. La más honda: ${usd(-depth)}${pct}${at}.`;
}

/** «Aporte de cada activo»: lo que cada uno dejó en la cuenta compartida. */
export function assetRows(summary) {
  return (summary?.assets || []).map((item) => {
    const trades = Number(item.trades) || 0;
    const refused = Number(item.rejectedEntries) || 0;
    const alone = item.independent;
    return {
      asset: item.asset,
      runId: item.runId ?? null,
      result: signedUsd(item.netPnl),
      tone: toneOf(item.netPnl),
      tradeCount: formatNumber(trades, 0),
      winPct: trades && isNumber(item.winRate) ? `${formatNumber(item.winRate, 0)}%` : '—',
      trades: trades ? plural(trades, 'operación', 'operaciones') : 'Sin operaciones',
      wins: trades && isNumber(item.winRate) ? `${formatNumber(item.winRate, 0)}% ganadas` : null,
      rejected: refused ? `${plural(refused, 'entrada', 'entradas')} no se ${refused === 1 ? 'abrió' : 'abrieron'}` : null,
      alone: !alone ? null : `Sola, con el mismo monto y sin límites ni margen compartido: ${Number(alone.trades) ? `${signedUsd(alone.netPnl)} en ${plural(alone.trades, 'operación', 'operaciones')}` : 'sin operaciones'}.`,
    };
  });
}

/** El tamaño fijo con el que corrió la prueba de cada activo por separado. */
export function referenceSize(config = {}) {
  const size = Number(config.sizeUsd);
  if (!(size > 0)) return null;
  if (config.sizingMode === 'pct_equity') return Number(config.pctEquity) > 0 ? wholeUsd((size * Number(config.pctEquity)) / 100) : null;
  return wholeUsd(size);
}

const STEP_TEXT = { completed: 'Terminado', running: 'Calculando', pending: 'En espera', failed: 'Falló', cancelled: 'Cancelado' };

/** En cola o calculando: cuántos activos van y en qué está cada uno. */
export function runningView(experiment) {
  const { done, total, failedAsset } = portfolioProgress(experiment);
  const runs = experiment.runs || [];
  const assets = experiment.config?.assets?.length ? experiment.config.assets : runs.map(({ asset }) => asset);
  const steps = assets.map((asset) => {
    const state = runs.find((item) => item.asset === asset)?.status || 'pending';
    return { asset, state, text: STEP_TEXT[state] || state };
  });
  return {
    done, total, failedAsset, steps,
    label: `${formatNumber(done, 0)} de ${plural(total, 'activo', 'activos')}`,
    isCombining: experiment.status === 'running' && total > 0 && done >= total,
  };
}

/** Por qué falló: al unir la cuenta, en un activo, o no se sabe. */
export function failureView(experiment) {
  const combine = experiment.portfolio?.error;
  if (combine) return { title: 'No se pudo unir el resultado en una cuenta.', text: combine.message || 'No se sabe por qué falló.' };
  const { failedAsset, failedRun } = portfolioProgress(experiment);
  if (failedAsset) {
    const why = describeRunError(failedRun?.error) || 'No se sabe por qué falló.';
    return { title: `Falló la prueba de ${failedAsset}.`, text: `${why} Los activos que faltaban se cancelaron, así que la cartera no tiene resultado.` };
  }
  return { title: 'La prueba de cartera falló.', text: 'No se sabe por qué falló.' };
}

const EXIT_REASONS = { signal: 'Señal de la estrategia', end_of_period: 'Fin del periodo común', liquidation: 'Liquidación de la cuenta' };
export const exitReasonText = (reason) => EXIT_REASONS[reason] || reasonText(reason);

/** Una fila por operación de la cuenta, de la más reciente a la más antigua. */
export function operationRows(operations = []) {
  return operations.map((operation) => {
    const exits = operation.exits || [];
    const last = exits.at(-1);
    return {
      id: operation.id, asset: operation.asset, side: operation.side,
      entryTime: operation.entry?.time, entryPrice: operation.entry?.price,
      exitTime: last?.time ?? null, exitPrice: last?.price ?? null, reason: last?.reason ?? null, parts: exits.length,
      pnl: operation.pnl, sizeUsd: operation.sizeUsd, fees: operation.fees, funding: operation.funding,
    };
  }).sort((a, b) => b.entryTime - a.entryTime);
}

// Como las cifras de la cuenta (contrato): gana con resultado ≥ 0. Los filtros de una prueba suelta usan > 0.
const isWin = ({ pnl }) => Number(pnl) >= 0;
const isLoss = ({ pnl }) => Number(pnl) < 0;
export const OUTCOMES = FILTERS.map((filter) => ({ ...filter, match: { win: isWin, loss: isLoss }[filter.id] || filter.match }));
export const outcomeCounts = (rows) => ({ win: rows.filter(isWin).length, loss: rows.filter(isLoss).length });

/** `asset`: 'all' o el símbolo. `outcome`: un id de OUTCOMES (todas, largos, cortos, ganadas, perdidas). */
export function filterOperations(rows, { asset = 'all', outcome = 'all' } = {}) {
  const match = (OUTCOMES.find(({ id }) => id === outcome) || OUTCOMES[0]).match;
  return rows.filter((row) => (asset === 'all' || row.asset === asset) && match(row));
}

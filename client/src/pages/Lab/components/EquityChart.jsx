import { useId } from 'react';
import { useMediaQuery } from '../../../hooks/useMediaQuery';
import { formatShortDay, signedUsd } from '../lib/labFormat';
import styles from './EquityChart.module.css';

const COLORS = ['var(--uni-cyan)', 'var(--uni-amber)', 'var(--uni-violet)', 'var(--text-secondary)'];
const DASHES = [undefined, '7 4', '2 4', '10 3 2 3'];
export const lineStyle = (index) => ({ stroke: COLORS[index % COLORS.length], strokeDasharray: DASHES[index % DASHES.length] });

/** La muestra de línea de una leyenda: se distingue también por el trazo. */
export function LineSample({ index }) {
  return <svg width="26" height="8" aria-hidden="true"><path d="M0,4H26" strokeWidth="2.5" fill="none" style={lineStyle(index)} /></svg>;
}

/** Reparte los textos del final para que no se pisen. */
function spreadLabels(labels, gap, top, bottom) {
  const sorted = [...labels].sort((a, b) => a.y - b.y);
  sorted.forEach((label, i) => { label.y = Math.max(label.y, i ? sorted[i - 1].y + gap : top); });
  for (let i = sorted.length - 1; i >= 0; i -= 1) sorted[i].y = Math.min(sorted[i].y, i === sorted.length - 1 ? bottom : sorted[i + 1].y - gap);
  return sorted;
}

/** Resultado acumulado en dólares. `series`: `[{ label, points: [{ time, value }] }]`. `shadeFrom`: sombrea desde ahí. */
export function EquityChart({ series, shadeFrom = null, shadeLabel = '' }) {
  const titleId = useId();
  const isNarrow = useMediaQuery('(max-width: 768px)');
  const [width, height] = isNarrow ? [340, 170] : [780, 200];
  const drawn = series.map((item, index) => ({ ...item, index })).filter(({ points }) => points?.length > 1);
  if (!drawn.length) return <p className={styles.empty}>No hay curva que dibujar.</p>;

  const all = drawn.flatMap(({ points }) => points);
  const [from, to] = [Math.min(...drawn.map(({ points }) => points[0].time)), Math.max(...drawn.map(({ points }) => points.at(-1).time))];
  const [low, high] = all.reduce(([a, b], { value }) => [Math.min(a, value), Math.max(b, value)], [0, 0]);
  const [right, top, bottom] = [width - 78, 20, height - 22];
  const x = (time) => 4 + ((time - from) / (to - from || 1)) * (right - 4);
  const y = (value) => bottom - ((value - low) / (high - low || 1)) * (bottom - top);
  const labels = spreadLabels(drawn.map(({ points, index }) => ({ index, value: points.at(-1).value, y: y(points.at(-1).value) + 4 })), 14, top, bottom);

  return (
    <svg className={styles.chart} viewBox={`0 0 ${width} ${height}`} role="img" aria-labelledby={titleId}>
      <title id={titleId}>
        {`Resultado acumulado del ${formatShortDay(from)} al ${formatShortDay(to)}. ${drawn.map(({ label, points }) => `${label}: termina en ${signedUsd(points.at(-1).value)}`).join('. ')}.`}
      </title>
      {shadeFrom && (
        <>
          <rect x={x(shadeFrom)} y={top} width={right - x(shadeFrom)} height={bottom - top} className={styles.shade} />
          <text x={x(shadeFrom) + 4} y={top - 6}>{shadeLabel}</text>
        </>
      )}
      <path d={`M4,${y(0)}H${right}`} className={styles.zero} />
      {drawn.map(({ label, points, index }) => (
        <path key={`${index}-${label}`} d={points.map(({ time, value }, i) => `${i ? 'L' : 'M'}${x(time).toFixed(1)},${y(value).toFixed(1)}`).join('')} className={styles.line} style={lineStyle(index)} />
      ))}
      {labels.map(({ index, value, y: at }) => <text key={index} x={right + 6} y={at} className={styles.end}>{signedUsd(value).replace(/\.\d\d$/, '')}</text>)}
      <text x="4" y={height - 6}>{formatShortDay(from)}</text>
      <text x={right} y={height - 6} textAnchor="end">{formatShortDay(to)}</text>
    </svg>
  );
}

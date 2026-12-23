import { useId, useState } from 'react';
import { useMediaQuery } from '../../../hooks/useMediaQuery';
import { usd } from '../lib/labFormat';
import { wholeUsd } from '../lib/portfolio';
import { spreadTicks, utcShortDay } from '../lib/portfolioResult';
import ui from '../Lab.module.css';
import styles from './PortfolioResult.module.css';

// Hasta 12 activos: seis colores, y los seis siguientes con trazo discontinuo. La cuenta, gruesa y clara.
const COLORS = ['var(--uni-cyan)', 'var(--uni-amber)', 'var(--uni-violet)', 'var(--blue-light)', 'var(--uni-orange)', 'var(--green-light)'];
const ACCOUNT = { stroke: 'var(--text-bright)', strokeWidth: 3 };
const assetLine = (index) => ({ stroke: COLORS[index % COLORS.length], strokeDasharray: index >= COLORS.length ? '6 4' : undefined, strokeWidth: 1.5 });
const styleOf = (item, index) => (item.isAccount ? ACCOUNT : assetLine(index - 1));

function Sample({ style }) {
  return <svg width="26" height="8" aria-hidden="true" className={styles.sample}><path d="M0,4H26" fill="none" style={style} /></svg>;
}

const pathOf = (points, x, y) => points.map(({ time, value }, i) => `${i ? 'L' : 'M'}${x(time).toFixed(1)},${y(value).toFixed(1)}`).join('');

/**
 * «Desempeño: valor de la cuenta». `chart`: lo de `valueChart`. Todo va en la misma escala
 * (lo ganado desde el inicio); el eje dice cuánto valía la cuenta en esa altura.
 */
export function ValueChart({ chart }) {
  const captionId = useId();
  const isNarrow = useMediaQuery('(max-width: 768px)');
  const [focused, setFocused] = useState(null);
  const { series, base } = chart;
  if (!series.length) return <p className={ui.muted}>No hay curva que dibujar.</p>;
  const [width, height] = isNarrow ? [340, 190] : [780, 230];
  const [left, right, top, bottom] = [isNarrow ? 52 : 62, width - 6, 10, height - 22];
  const all = series.flatMap(({ points }) => points);
  if (!all.length) return <p className={ui.muted}>No hay curva que dibujar.</p>;
  const [from, to] = [Math.min(...all.map(({ time }) => time)), Math.max(...all.map(({ time }) => time))];
  const [low, high] = all.reduce(([a, b], { value }) => [Math.min(a, value), Math.max(b, value)], [0, 0]);
  const x = (time) => left + ((time - from) / (to - from || 1)) * (right - left);
  const y = (value) => bottom - ((value - low) / (high - low || 1)) * (bottom - top);
  const account = series.find(({ isAccount }) => isAccount);
  // Las finas debajo; la resaltada, encima de ellas; la de la cuenta, siempre arriba del todo.
  const rank = ({ item }) => (item.isAccount ? 2 : item.label === focused ? 1 : 0);
  const drawn = series.map((item, index) => ({ item, index })).filter(({ item }) => item.points.length > 1).sort((a, b) => rank(a) - rank(b));
  const lineOf = (item, index) => {
    const style = styleOf(item, index);
    if (item.isAccount || !focused) return { style, opacity: item.isAccount ? 1 : 0.85 };
    return item.label === focused ? { style: { ...style, strokeWidth: 3 }, opacity: 1 } : { style, opacity: 0.18 };
  };
  const ticks = spreadTicks([high, 0, low], y, 12);

  return (
    <div className={ui.stack}>
      <ul className={styles.legend} aria-label="Leyenda">
        {series.map((item, index) => (
          <li key={item.label}>
            {item.isAccount || item.noCurve ? (
              <span className={styles.legendItem}>
                <Sample style={item.noCurve ? { stroke: 'transparent' } : styleOf(item, index)} />
                <span>{item.label}</span>
                <strong className={item.noCurve ? styles.noCurve : undefined}>{item.isAccount ? wholeUsd(base + item.points.at(-1).value) : item.end}</strong>
              </span>
            ) : (
              <button type="button" className={styles.legendItem} aria-pressed={focused === item.label} onClick={() => setFocused(focused === item.label ? null : item.label)}>
                <Sample style={styleOf(item, index)} />
                <span>{item.label}</span>
                <strong className={ui[item.tone]}>{item.end}</strong>
              </button>
            )}
          </li>
        ))}
      </ul>
      <div className={styles.chartBox}>
        <svg className={styles.chart} viewBox={`0 0 ${width} ${height}`} role="img" aria-label={chart.summary} aria-describedby={captionId}>
          {ticks.map((value) => (
            <g key={value}>
              <path d={`M${left},${y(value)}H${right}`} className={value === 0 ? styles.zero : styles.grid} />
              <text x={left - 6} y={y(value) + 4} textAnchor="end">{wholeUsd(base + value)}</text>
            </g>
          ))}
          {drawn.map(({ item, index }) => (
            <path key={item.label} d={pathOf(item.points, x, y)} className={styles.line} {...lineOf(item, index)} />
          ))}
          {account && <circle cx={x(account.points.at(-1).time)} cy={y(account.points.at(-1).value)} r="3.5" className={styles.end} />}
          <text x={left} y={height - 5}>{utcShortDay(from)}</text>
          <text x={right} y={height - 5} textAnchor="end">{utcShortDay(to)}</text>
        </svg>
      </div>
      <p id={captionId} className={ui.muted}>
        La línea gruesa es la cuenta, que empezó con {wholeUsd(base)}. Las finas, lo que lleva aportado cada activo (lo cerrado y lo abierto), en la misma escala. Toca un activo de la leyenda para resaltar su línea. Fechas en UTC.
      </p>
    </div>
  );
}

/** «Caídas desde el máximo». `chart`: lo de `drawdownChart`; `caption`: la frase con la más honda. */
export function DrawdownChart({ chart, caption }) {
  const captionId = useId();
  const isNarrow = useMediaQuery('(max-width: 768px)');
  const { points, deepest } = chart;
  if (points.length < 2) return <p className={ui.muted}>{caption} No hay curva que dibujar.</p>;
  const [width, height] = isNarrow ? [340, 110] : [780, 120];
  const [left, right, top, bottom] = [isNarrow ? 52 : 62, width - 6, 8, height - 22];
  const [from, to] = [points[0].time, points.at(-1).time];
  const low = Math.min(deepest?.value ?? 0, -1);
  const x = (time) => left + ((time - from) / (to - from || 1)) * (right - left);
  const y = (value) => top + (value / low) * (bottom - top);
  const area = `M${x(from).toFixed(1)},${y(0)}${points.map(({ time, value }) => `L${x(time).toFixed(1)},${y(value).toFixed(1)}`).join('')}L${x(to).toFixed(1)},${y(0)}Z`;

  return (
    <>
      <p id={captionId} className={ui.muted}>{caption}</p>
      <div className={styles.chartBox}>
        <svg className={styles.chart} viewBox={`0 0 ${width} ${height}`} role="img" aria-label="Gráfica de caídas desde el máximo" aria-describedby={captionId}>
          <path d={`M${left},${y(0)}H${right}`} className={styles.zero} />
          <text x={left - 6} y={y(0) + 4} textAnchor="end">$0</text>
          <path d={`M${left},${y(low)}H${right}`} className={styles.grid} />
          <text x={left - 6} y={y(low) + 4} textAnchor="end">{usd(low).replace(/\.\d\d$/, '')}</text>
          <path d={area} className={styles.drawdown} />
          <text x={left} y={height - 5}>{utcShortDay(from)}</text>
          <text x={right} y={height - 5} textAnchor="end">{utcShortDay(to)}</text>
        </svg>
      </div>
    </>
  );
}

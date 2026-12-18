import { METRICS, readMetric } from '../lib/runView';
import ui from '../Lab.module.css';
import styles from './MetricStrip.module.css';

const DEFAULT = ['netPnl', 'maxDrawdown', 'winRate', 'trades', 'profitFactor', 'expectancy'];

/** Cifras de un resultado. La que no existe dice por qué. `extra`: `[{ label, text, tone, note }]`. */
export function MetricStrip({ metrics, keys = DEFAULT, extra = [] }) {
  const cells = keys.map((key) => {
    const metric = METRICS.find((item) => item.key === key);
    const { text, tone, reason } = readMetric(metrics, metric);
    return { label: metric.label, text, tone, note: reason };
  });
  return (
    <dl className={styles.strip}>
      {[...cells, ...extra].map(({ label, text, tone, note }) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd className={tone ? ui[tone] : undefined}>{text}</dd>
          {note && <dd className={styles.note}>{note}</dd>}
        </div>
      ))}
    </dl>
  );
}

import { Notice } from '../../../components/shared/Notice';
import { formatPeriod } from '../lib/labFormat';
import { configLabel } from '../lib/runConfig';
import { METRICS, NO_FUNDING, readMetric } from '../lib/runView';
import ui from '../Lab.module.css';
import { EquityChart, LineSample } from './EquityChart';
import styles from './RunResult.module.css';

const WARNINGS = [
  ['period', 'No cubren el mismo periodo.'],
  ['data', 'No usan los mismos precios.'],
  ['engine', 'Se calcularon con versiones distintas del programa.'],
];

/** Qué cambia entre los resultados. `differences.params`: null si no se sabe. `isFair`: si tiene sentido decir cuál salió mejor. */
export function readDifferences(differences) {
  const warnings = WARNINGS.filter(([key]) => differences[key]).map(([, text]) => text);
  const changes = [
    differences.version && 'la versión', differences.code && 'el código', differences.params && 'los parámetros',
    ...(differences.config || []).filter((key) => !['from', 'to'].includes(key)).map(configLabel),
  ].filter(Boolean);
  const isUnsure = differences.params === null;
  const text = changes.length ? `Cambia ${changes.join(', ')}.` : `Tienen el mismo código${isUnsure ? ' y' : ', parámetros y'} ajustes.`;
  return { warnings, text: isUnsure ? `${text} No se sabe si cambian los parámetros: no se guardaron.` : text, isFair: warnings.length === 0 };
}

function bestIndex(runs, { key, better }) {
  if (!better) return -1;
  const values = runs.map(({ metrics }) => metrics?.[key]);
  if (values.some((value) => value == null)) return -1;
  const best = better === 'high' ? Math.max(...values) : Math.min(...values);
  return values.filter((value) => value === best).length === 1 ? values.indexOf(best) : -1;
}

/** `runs`: `[{ id, name, title, metrics, from, to, points }]`; `title` es `name` con más detalle, para la tabla. */
export function ComparisonTable({ runs, differences }) {
  const { warnings, text, isFair } = readDifferences(differences);
  return (
    <div className={ui.stack}>
      {warnings.length > 0 && <Notice tone="warn"><strong>{warnings.join(' ')}</strong> Por eso no se señala cuál salió mejor: la diferencia puede venir de ahí y no de la estrategia.</Notice>}
      <p>{text}</p>
      <EquityChart series={runs.map(({ name, points }) => ({ label: name, points }))} />
      <table className={styles.table}>
        <thead>
          <tr><th>Cifra</th>{runs.map(({ id, title }, index) => <th key={id} scope="col"><LineSample index={index} /><br />{title}</th>)}</tr>
        </thead>
        <tbody>
          <tr><th scope="row">Periodo real</th>{runs.map(({ id, from, to }) => <td key={id}>{formatPeriod(from, to)}</td>)}</tr>
          {METRICS.map((metric) => {
            const best = isFair ? bestIndex(runs, metric) : -1;
            return (
              <tr key={metric.key}>
                <th scope="row">{metric.label}</th>
                {runs.map(({ id, metrics }, index) => {
                  const { text, tone, reason } = readMetric(metrics, metric);
                  return (
                    <td key={id}>
                      <span className={tone ? ui[tone] : undefined}>{text}</span>
                      {reason && <small className={ui.muted}><br />{reason}</small>}
                      {index === best && <span className={styles.best}>Mejor</span>}
                    </td>
                  );
                })}
              </tr>
            );
          })}
        </tbody>
      </table>
      <p className={ui.muted}>{NO_FUNDING}</p>
    </div>
  );
}

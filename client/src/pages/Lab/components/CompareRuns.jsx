import { Notice } from '../../../components/shared/Notice';
import { Skeleton } from '../../../components/shared/Skeleton';
import { useComparison } from '../hooks/useRun';
import { formatPeriod } from '../lib/labFormat';
import { configLabel } from '../lib/runConfig';
import { METRICS, NO_FUNDING, readMetric } from '../lib/runView';
import ui from '../Lab.module.css';
import { EquityChart, LineSample } from './EquityChart';
import { LoadError } from './LoadError';
import styles from './RunResult.module.css';

const WARNINGS = [
  ['period', 'No cubren el mismo periodo.'],
  ['data', 'No usan los mismos precios.'],
  ['engine', 'Se calcularon con versiones distintas del programa.'],
];

/** Qué cambia entre las pruebas. `isFair`: si tiene sentido decir cuál salió mejor. */
export function readDifferences(differences) {
  const warnings = WARNINGS.filter(([key]) => differences[key]).map(([, text]) => text);
  const changes = [
    differences.version && 'la versión', differences.params && 'los parámetros', ...(differences.config || []).filter((key) => !['from', 'to'].includes(key)).map(configLabel),
  ].filter(Boolean);
  return { warnings, changes, isFair: warnings.length === 0 };
}

function bestIndex(runs, { key, better }) {
  if (!better) return -1;
  const values = runs.map(({ metrics }) => metrics?.[key]);
  if (values.some((value) => value == null)) return -1;
  const best = better === 'high' ? Math.max(...values) : Math.min(...values);
  return values.filter((value) => value === best).length === 1 ? values.indexOf(best) : -1;
}

/** `ids`: «30,31». */
export function CompareRuns({ ids, versionName, onClose }) {
  const { data, error, isLoading, isBusy, retry } = useComparison(ids);
  return (
    <section className={ui.card} aria-label="Comparación">
      <div className={ui.cardHead}>
        <h2 className={ui.cardTitle}>Comparar pruebas</h2>
        <button type="button" className="btn btn-secondary" onClick={onClose}>Cerrar comparación</button>
      </div>
      {isLoading && (
        <div role="status"><p className={ui.muted}>{isBusy ? 'El servidor está ocupado. Se vuelve a intentar solo en unos segundos.' : 'Comparando…'}</p><Skeleton variant="card" height={240} /></div>
      )}
      {error && <LoadError what="No se han podido comparar" error={error} onRetry={retry} />}
      {data && <Table runs={data.runs} differences={data.differences} versionName={versionName} />}
    </section>
  );
}

function Table({ runs, differences, versionName }) {
  const { warnings, changes, isFair } = readDifferences(differences);
  const name = (run) => `Prueba ${run.experimentId}`;
  return (
    <div className={ui.stack}>
      {warnings.length > 0 && <Notice tone="warn"><strong>{warnings.join(' ')}</strong> Por eso no se señala cuál salió mejor: la diferencia puede venir de ahí y no de la estrategia.</Notice>}
      <p>{changes.length ? `Cambia ${changes.join(', ')}.` : 'Tienen la misma versión, parámetros y ajustes.'}</p>
      <EquityChart series={runs.map((run) => ({ label: name(run), points: run.equityPreview || [] }))} />
      <table className={styles.table}>
        <thead>
          <tr><th>Cifra</th>{runs.map((run, index) => <th key={run.id} scope="col"><LineSample index={index} /><br />{name(run)} · {versionName(run.versionId)}</th>)}</tr>
        </thead>
        <tbody>
          <tr><th scope="row">Periodo real</th>{runs.map((run) => <td key={run.id}>{formatPeriod(run.actualFrom || run.from, run.actualTo || run.to)}</td>)}</tr>
          {METRICS.map((metric) => {
            const best = isFair ? bestIndex(runs, metric) : -1;
            return (
              <tr key={metric.key}>
                <th scope="row">{metric.label}</th>
                {runs.map((run, index) => {
                  const { text, tone, reason } = readMetric(run.metrics, metric);
                  return (
                    <td key={run.id}>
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

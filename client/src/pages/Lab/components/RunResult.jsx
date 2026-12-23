import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { Notice } from '../../../components/shared/Notice';
import { Skeleton } from '../../../components/shared/Skeleton';
import { chartLink } from '../../../features/strategy-trades/chartLinks';
import { useRun } from '../hooks/useRun';
import { formatPeriod, signedUsd, toneOf } from '../lib/labFormat';
import { METRICS, NO_FUNDING, lastStretch, operationRows, readMetric, runNotices } from '../lib/runView';
import ui from '../Lab.module.css';
import { EquityChart, LineSample } from './EquityChart';
import { LoadError } from './LoadError';
import { MetricStrip } from './MetricStrip';
import { OperationList } from './OperationList';
import { RunPrice } from './RunPrice';
import styles from './RunResult.module.css';

const BENCHMARKS = [['buyHold', 'Comprar y esperar'], ['noCosts', 'Sin costes']];

/**
 * `run`: el resumen, que ya se tiene. Las operaciones y la curva llegan después. Si el
 * resumen aún no trae las cifras (el aviso de «terminada» solo dice el estado y su
 * refresco pudo fallar), valen las del detail, que también las lleva.
 */
export function RunResult({ run: summary, experiment }) {
  const detail = useRun(summary.id);
  const full = detail.data;
  const run = summary.metrics || !full?.metrics ? summary : { ...summary, ...full };
  const [showPrice, setShowPrice] = useState(false);
  const [focused, setFocused] = useState(null);
  const rows = useMemo(() => operationRows(full?.operations || []), [full]);
  const stretch = lastStretch(full?.equitySeries);
  const benchmarks = BENCHMARKS.filter(([key]) => run.benchmarks?.[key]?.metrics);
  const series = full?.equitySeries?.length ? [
    { label: 'Esta prueba', points: full.equitySeries },
    ...benchmarks.map(([key, label]) => ({ label, points: full.benchmarks?.[key]?.equitySeries || [] })),
  ] : [];
  const select = (row) => { setFocused(row); if (row) setShowPrice(true); };

  return (
    <div className={ui.stack}>
      {runNotices(run, experiment.config).map(({ id, tone, title, text }) => <Notice key={id} tone={tone}><strong>{title}</strong> {text}</Notice>)}
      {run.reusedFromRunId && (
        <Notice tone="info"><strong>Resultado reutilizado.</strong> Ya se había calculado una prueba idéntica: mismo código, precios y ajustes. Con «Calcular de nuevo» se repite.</Notice>
      )}
      <MetricStrip
        metrics={run.metrics}
        extra={full ? [{
          label: 'Último 30% del periodo', text: stretch ? signedUsd(stretch.value) : '—', tone: stretch && toneOf(stretch.value), note: stretch ? null : 'Falta la curva para calcularlo',
        }] : []}
      />
      {detail.isLoading && (
        <div role="status">
          <p className={ui.muted}>{detail.isBusy ? 'El servidor está ocupado. Se vuelve a intentar solo en unos segundos.' : 'Cargando la curva y las operaciones…'}</p>
          <Skeleton variant="card" height={180} />
        </div>
      )}
      {detail.error && <LoadError what="No se han podido cargar la curva y las operaciones" error={detail.error} onRetry={detail.retry} />}
      {series.length > 0 && (
        <div>
          <EquityChart series={series} shadeFrom={stretch?.from} shadeLabel="Último 30%" />
          {series.length > 1 && <ul className={styles.legend}>{series.map(({ label }, index) => <li key={label}><LineSample index={index} /> {label}</li>)}</ul>}
        </div>
      )}
      <p className={ui.muted}>{formatPeriod(run.actualFrom || run.from, run.actualTo || run.to)} · comisiones {readMetric(run.metrics, METRICS[6]).text} · deslizamiento {readMetric(run.metrics, METRICS[7]).text}. {NO_FUNDING}</p>
      {benchmarks.length > 0 && <Benchmarks run={run} benchmarks={benchmarks} />}
      {run.benchmarks?.error && <p className={ui.muted}>No se han podido calcular todas las referencias.</p>}
      {full && full.operations === null && <Notice tone="info">El detalle de las operaciones ya no se guarda; las cifras sí. Con «Calcular de nuevo» vuelve a tenerlas.</Notice>}
      {full?.operations && (
        <>
          {rows.length > 0 && (
            <div className={ui.actions}>
              <button type="button" className="btn btn-secondary" aria-expanded={showPrice} onClick={() => { setShowPrice(!showPrice); setFocused(null); }}>
                {showPrice ? 'Ocultar el precio' : 'Ver en el precio'}
              </button>
              <Link className="btn btn-secondary" to={chartLink({ origin: 'experiment', runId: run.id })}>Ver en gráfica</Link>
            </div>
          )}
          {showPrice && <RunPrice run={full} focused={focused} />}
          <OperationList rows={rows} selectedId={focused?.id} onSelect={select} />
          <p className={ui.muted}>Los indicadores en la gráfica, el registro de señales y los supuestos del cálculo solo están en «Ensayo rápido», en la pestaña Código.</p>
        </>
      )}
    </div>
  );
}

function Benchmarks({ run, benchmarks }) {
  const columns = [['Esta prueba', run.metrics], ...benchmarks.map(([key, label]) => [label, run.benchmarks[key].metrics])];
  return (
    <details className={ui.details}>
      <summary>Comparar con no hacer nada especial</summary>
      <div className={ui.detailsBody}>
        <table className={styles.table}>
          <thead><tr><th>Cifra</th>{columns.map(([label]) => <th key={label}>{label}</th>)}</tr></thead>
          <tbody>
            {METRICS.slice(0, 4).map((metric) => (
              <tr key={metric.key}><th scope="row">{metric.label}</th>{columns.map(([label, metrics]) => <td key={label}>{readMetric(metrics, metric).text}</td>)}</tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}

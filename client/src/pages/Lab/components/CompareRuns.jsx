import { Skeleton } from '../../../components/shared/Skeleton';
import { useComparison } from '../hooks/useRun';
import ui from '../Lab.module.css';
import { ComparisonTable } from './ComparisonTable';
import { LoadError } from './LoadError';

/** `ids`: «30,31». */
export function CompareRuns({ ids, versionName, onClose }) {
  const { data, error, isLoading, isBusy, retry } = useComparison(ids);
  const toColumn = (run) => {
    const name = `Prueba ${run.experimentId}`;
    return { id: run.id, name, title: `${name} · ${versionName(run.versionId)}`, metrics: run.metrics, from: run.actualFrom || run.from, to: run.actualTo || run.to, points: run.equityPreview || [] };
  };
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
      {data && <ComparisonTable runs={data.runs.map(toColumn)} differences={data.differences} />}
    </section>
  );
}

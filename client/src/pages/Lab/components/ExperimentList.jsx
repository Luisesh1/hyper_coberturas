import { ByApp } from './ByApp';
import { LoadError } from './LoadError';
import { Tag } from './Tag';
import ui from '../Lab.module.css';
import { formatShortDay, plural, signedUsd, toneOf } from '../lib/labFormat';
import { statusOf } from '../lib/runView';
import { isActive } from '../hooks/useExperiments';
import { KIND_LABELS, isMultiRun, sweepSummary } from '../lib/sweep';
import styles from './ExperimentList.module.css';

export const MAX_COMPARED = 3;

/** La cola y los resultados. `picked`: ejecuciones marcadas para comparar. */
export function ExperimentList({ experiments, versionName, selectedId, picked, onSelect, onPick, waiting }) {
  const queue = experiments.items.filter(isActive).reverse();
  const results = experiments.items.filter((item) => !isActive(item));
  const canCompare = results.filter((item) => item.status === 'completed' && !isMultiRun(item)).length > 1;
  const card = (experiment) => (
    <ExperimentCard
      key={experiment.id} experiment={experiment} versionName={versionName} isSelected={experiment.id === selectedId} onSelect={onSelect}
      pick={canCompare && !isMultiRun(experiment) && experiment.status === 'completed' && experiment.runs?.[0] ? {
        isOn: picked.includes(experiment.runs[0].id), isFull: picked.length >= MAX_COMPARED, onToggle: () => onPick(experiment.runs[0].id),
      } : null}
    />
  );
  return (
    <div className={ui.stack}>
      {queue.length > 0 && (
        <section className={ui.card} aria-label="Cola">
          <div className={ui.cardHead}><h2 className={ui.cardTitle}>Cola</h2><span className={ui.muted}>{queue.length} de 20 como máximo</span></div>
          {waiting && <p className={styles.waiting} role="status">{waiting}</p>}
          <ul className={styles.list}>{queue.map(card)}</ul>
        </section>
      )}
      <section className={ui.card} aria-label="Resultados">
        <div className={ui.cardHead}><h2 className={ui.cardTitle}>Resultados</h2>{canCompare && <span className={ui.muted}>Marca 2 o 3 para comparar</span>}</div>
        {!results.length && <p className={ui.muted}>Aparecerán aquí al terminar.</p>}
        <ul className={styles.list}>{results.map(card)}</ul>
        {experiments.moreError && <LoadError what="No se han podido cargar más pruebas" error={experiments.moreError} onRetry={experiments.loadMore} />}
        {experiments.nextCursor && !experiments.moreError && (
          <button type="button" className={`btn btn-ghost ${styles.more}`} disabled={experiments.isLoadingMore} onClick={experiments.loadMore}>
            {experiments.isLoadingMore ? 'Cargando…' : 'Ver pruebas anteriores'}
          </button>
        )}
      </section>
    </div>
  );
}

function ExperimentCard({ experiment, versionName, isSelected, onSelect, pick }) {
  const { id, status, hypothesis, config, createdAt, runs } = experiment;
  const summary = isMultiRun(experiment) ? sweepSummary(experiment) : null;
  const run = summary ? null : runs?.[0];
  const status_ = statusOf(status);
  const pnl = summary ? summary.value : run?.metrics?.netPnl;
  const name = `${KIND_LABELS[experiment.kind] || 'Prueba'} ${id} · ${versionName(experiment.versionId)}`;
  return (
    <li className={`${styles.card} ${isSelected ? styles.selected : ''}`}>
      {pick && (
        <label className={styles.pick}>
          <input type="checkbox" aria-label={`Comparar la prueba ${id}`} checked={pick.isOn} disabled={!pick.isOn && pick.isFull} onChange={pick.onToggle} />
        </label>
      )}
      <button type="button" className={styles.body} aria-current={isSelected || undefined} onClick={() => onSelect(id)}>
        <span className={styles.top}>
          <strong>{name}</strong>
          {status === 'completed' && pnl != null ? <strong className={ui[toneOf(pnl)]}>{summary && `${summary.valueLabel} `}{signedUsd(pnl)}</strong> : <Tag tone={status_.tone}>{status_.label}</Tag>}
        </span>
        {hypothesis && <span className={styles.hypothesis}>{hypothesis}</span>}
        {experiment.createdByApp && (
          <span className={ui.muted}><ByApp verb="Lanzada" name={experiment.createdByApp} />{status === 'pending' && '. Si tienes pruebas tuyas esperando, van antes.'}</span>
        )}
        {experiment.cancelledByApp && <span className={ui.muted}><ByApp verb="Cancelada" name={experiment.cancelledByApp} /></span>}
        <span className={ui.muted}>{config?.asset} · {config?.timeframe} · {formatShortDay(createdAt)}{run?.metrics && ` · ${plural(run.metrics.trades, 'operación', 'operaciones')}`}{summary && ` · ${plural(summary.count, ...summary.unit)}`}</span>
        {(run?.partial || run?.coverage?.missingCandles > 0 || run?.reusedFromRunId) && (
          <span className={ui.row}>
            {run.partial && <Tag tone="warn">Periodo incompleto</Tag>}
            {run.coverage?.missingCandles > 0 && <Tag tone="warn">Faltan velas</Tag>}
            {run.reusedFromRunId && <Tag>Resultado reutilizado</Tag>}
          </span>
        )}
      </button>
    </li>
  );
}

import { ByApp } from './ByApp';
import { LoadError } from './LoadError';
import { Tag } from './Tag';
import ui from '../Lab.module.css';
import { formatShortDay, plural, signedUsd, toneOf } from '../lib/labFormat';
import { statusOf } from '../lib/runView';
import { isActive } from '../hooks/useExperiments';
import { KIND_LABELS, isMultiRun, sweepSummary } from '../lib/sweep';
import { combineError, portfolioProgress, portfolioResult } from '../lib/portfolio';
import { describeRunError } from '../lib/labErrors';
import styles from './ExperimentList.module.css';
import portfolioStyles from './Portfolio.module.css';

export const MAX_COMPARED = 3;
// Una cartera no se compara con pruebas sueltas: su primera ejecución es solo uno de sus activos.
const isComparable = (experiment) => !isMultiRun(experiment) && experiment.kind !== 'portfolio';

/** La cola y los resultados. `picked`: ejecuciones marcadas para comparar. */
export function ExperimentList({ experiments, versionName, selectedId, picked, onSelect, onPick, waiting }) {
  const queue = experiments.items.filter(isActive).reverse();
  const results = experiments.items.filter((item) => !isActive(item));
  const canCompare = results.filter((item) => item.status === 'completed' && isComparable(item)).length > 1;
  const card = (experiment) => (
    <ExperimentCard
      key={experiment.id} experiment={experiment} versionName={versionName} isSelected={experiment.id === selectedId} onSelect={onSelect}
      pick={canCompare && isComparable(experiment) && experiment.status === 'completed' && experiment.runs?.[0] ? {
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
  if (experiment.kind === 'portfolio') return <PortfolioCard experiment={experiment} versionName={versionName} isSelected={isSelected} onSelect={onSelect} />;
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

/** Una cartera: sus activos y el resultado de la cuenta; mientras se calcula, cuántos activos van; si falló, dónde y por qué. */
function PortfolioCard({ experiment, versionName, isSelected, onSelect }) {
  const { id, status, hypothesis, config, createdAt } = experiment;
  const result = portfolioResult(experiment);
  const pnl = result?.metrics.netPnl;
  const { done, total, failedAsset, failedRun } = portfolioProgress(experiment);
  const isRunning = isActive(experiment);
  const tag = status === 'running' ? { label: 'Calculando', tone: 'info' } : statusOf(status);
  const failure = status === 'failed' && (failedAsset
    ? `Falló en ${failedAsset}.${failedRun?.error ? ` ${describeRunError(failedRun.error)}` : ''}`
    : combineError(experiment) ? `No se pudo combinar: ${combineError(experiment).message}` : 'Falló antes de combinar los activos.');
  return (
    <li className={`${styles.card} ${isSelected ? styles.selected : ''}`}>
      <button type="button" className={styles.body} aria-current={isSelected || undefined} onClick={() => onSelect(id)}>
        <span className={styles.top}>
          <strong>{KIND_LABELS.portfolio} {id} · {versionName(experiment.versionId)}</strong>
          {status === 'completed' && pnl != null ? <strong className={ui[toneOf(pnl)]}>{signedUsd(pnl)}</strong> : <Tag tone={tag.tone}>{tag.label}</Tag>}
        </span>
        {hypothesis && <span className={styles.hypothesis}>{hypothesis}</span>}
        {experiment.createdByApp && <span className={ui.muted}><ByApp verb="Lanzada" name={experiment.createdByApp} /></span>}
        {experiment.cancelledByApp && <span className={ui.muted}><ByApp verb="Cancelada" name={experiment.cancelledByApp} /></span>}
        <span className={ui.muted}>
          {(config?.assets || []).join(', ')} · {config?.timeframe} · {formatShortDay(createdAt)}
          {result ? ` · ${plural(result.metrics.trades, 'operación', 'operaciones')}` : isRunning && ` · ${done} de ${total} activos`}
          {status === 'cancelled' && total > 0 && ` · cancelada con ${done} de ${total} activos`}
        </span>
        {isRunning && (
          // Dentro de un botón el papel de barra se pierde: el avance ya va en el texto («2 de 4 activos»).
          <span className={portfolioStyles.progress} aria-hidden="true" data-done={done} data-total={total}>
            <span style={{ width: `${total ? (done / total) * 100 : 0}%` }} />
          </span>
        )}
        {isRunning && total > 0 && done >= total && <span className={ui.muted}>Combinando los activos en una sola cuenta…</span>}
        {failure && <span className={ui.down}>{failure}</span>}
      </button>
    </li>
  );
}

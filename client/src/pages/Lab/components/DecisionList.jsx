import { Link } from 'react-router-dom';
import { SkeletonCardList } from '../../../components/shared/Skeleton';
import { strategyPath } from '../labRoutes';
import { formatMoment } from '../lib/labFormat';
import ui from '../Lab.module.css';
import { ByApp } from './ByApp';
import { LoadError } from './LoadError';
import { Tag } from './Tag';

/** Decisiones sobre una versión. `decisions` viene de `useDecisions`. */
export function DecisionList({ decisions, strategyId, version, onDecide }) {
  const own = decisions.items.filter(({ versionId }) => versionId === version.id);
  return (
    <div className={ui.stack}>
      {decisions.error && <LoadError what="No se han podido cargar las decisiones" error={decisions.error} onRetry={decisions.retry} />}
      {decisions.isLoading && <SkeletonCardList count={2} height={60} />}
      {decisions.isLoaded && !own.length && (
        <p className={ui.muted}>{decisions.nextCursor ? `Ninguna entre las últimas ${decisions.items.length} de la estrategia.` : `Aún no has decidido nada sobre la v${version.number}.`}</p>
      )}
      {own.map(({ id, decision, reason, createdAt, createdByApp, experimentIds = [] }) => (
        <article key={id} className={ui.stack} style={{ gap: 4, paddingBottom: 12, borderBottom: '1px solid var(--border-subtle)' }}>
          <div className={ui.row}>
            <Tag tone={decision === 'descartar' ? 'bad' : 'ok'}>{decision === 'descartar' ? 'Descartada' : 'Seguir'}</Tag>
            <span className={ui.muted}>{formatMoment(createdAt)}</span>
          </div>
          {createdByApp && <p className={ui.muted}><ByApp verb="Anotada" name={createdByApp} /></p>}
          <p style={{ overflowWrap: 'anywhere' }}>{reason}</p>
          {experimentIds.length > 0 && (
            <p className={ui.muted}>Según {experimentIds.map((experimentId, i) => <span key={experimentId}>{i > 0 && ', '}<Link to={strategyPath(strategyId, 'experimentos', { prueba: experimentId })}>la prueba {experimentId}</Link></span>)}</p>
          )}
        </article>
      ))}
      {decisions.moreError && <LoadError what="No se han podido cargar más decisiones" error={decisions.moreError} onRetry={decisions.loadMore} />}
      <div className={ui.actions}>
        <button type="button" className="btn btn-secondary" onClick={() => onDecide({ versionId: version.id })}>Anotar decisión</button>
        {decisions.nextCursor && !decisions.moreError && <button type="button" className="btn btn-ghost" disabled={decisions.isLoadingMore} onClick={decisions.loadMore}>Buscar en las anteriores</button>}
      </div>
    </div>
  );
}

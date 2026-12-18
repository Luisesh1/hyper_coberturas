import { useState } from 'react';
import { Link } from 'react-router-dom';
import { EmptyState } from '../../../components/shared/EmptyState';
import { SkeletonCardList } from '../../../components/shared/Skeleton';
import { useTradingContext } from '../../../context/TradingContext';
import { useDetailParam } from '../../../hooks/useDetailParam';
import { chartLink } from '../../../features/strategy-trades/chartLinks';
import { strategyPath } from '../labRoutes';
import { botsOf, isReal, usedBy } from '../lib/botUse';
import { formatMoment, formatPeriod, plural, signedUsd, toneOf } from '../lib/labFormat';
import { statusOf } from '../lib/runView';
import ui from '../Lab.module.css';
import { DecisionDialog } from '../components/DecisionDialog';
import { DecisionList } from '../components/DecisionList';
import { LoadError } from '../components/LoadError';
import { ByApp } from '../components/ByApp';
import { Segment } from '../components/Segment';
import { Tag } from '../components/Tag';
import { VersionChanges, VersionCode } from '../components/VersionContent';
import { VersionTree } from '../components/VersionTree';
import styles from './VersionsView.module.css';

const PANELS = [['diff', 'Cambios'], ['code', 'Código'], ['results', 'Pruebas'], ['decisions', 'Decisiones']].map(([id, label]) => ({ id, label }));

export function VersionsView({ strategy, versions, bots, experiments, decisions, onNewExperiment, onSaveVersion, onEdit }) {
  const { addNotification } = useTradingContext();
  const route = useDetailParam('version', { push: false });
  const [panel, setPanel] = useState('diff');
  const [deciding, setDeciding] = useState(null);
  if (versions.isLoading) return <SkeletonCardList count={3} height={72} />;
  if (versions.error && !versions.data) return <LoadError what="No se han podido cargar las versiones" error={versions.error} onRetry={versions.retry} />;
  const list = versions.data;
  if (!list.length) {
    return (
      <EmptyState
        icon="v1" title="Aún no hay versiones" action="Guardar versión" onAction={onSaveVersion}
        description="Una versión guarda el código, los parámetros y los indicadores tal como están ahora. Ya no cambia, y es lo que se prueba y lo que usan los bots."
      />
    );
  }

  const tagsOf = (version) => {
    const using = botsOf(version.id, bots).some(isReal);
    const last = decisions.items.find(({ versionId }) => versionId === version.id); // vienen de la más reciente
    return [
      ...(using ? [{ tone: 'real', text: 'Real' }] : []),
      ...(last?.decision === 'descartar' ? [last.createdByApp ? { tone: 'warn', text: 'Descartada por una aplicación' } : { tone: 'bad', text: 'Descartada' }] : []),
      ...(version.createdByApp ? [{ tone: 'info', text: 'Aplicación' }] : []),
    ];
  };
  const version = list.find(({ id }) => String(id) === route.value) || list[0];
  const parent = list.find(({ id }) => id === version.parentVersionId);
  const users = usedBy(version.id, bots);
  const decide = async (decision) => {
    await decisions.record(decision);
    addNotification('success', 'Decisión guardada');
    setDeciding(null);
  };

  return (
    <>
      <div className={styles.grid}>
        <div className={ui.stack}>
          <VersionTree versions={list} selectedId={version.id} tagsOf={tagsOf} onSelect={route.open} />
          <button type="button" className="btn btn-secondary" onClick={onSaveVersion}>Guardar el código actual como versión</button>
        </div>
        <section key={version.id} className={`${ui.card} ${ui.stack}`} aria-label={`Versión ${version.number}`}>
          <div className={ui.row}>
            <h2>Versión {version.number}</h2>
            {tagsOf(version).map(({ tone, text }) => <Tag key={text} tone={tone}>{text}</Tag>)}
          </div>
          <div>
            <p style={{ overflowWrap: 'anywhere' }}>{version.changeNote || 'Sin nota'}</p>
            <p className={ui.muted}>{formatMoment(version.createdAt)}{parent && ` · parte de la v${parent.number}`}{users && ` · ${users}`}</p>
            {version.createdByApp && <p className={ui.muted}><ByApp verb="Guardada" name={version.createdByApp} /></p>}
          </div>
          <div className={ui.actions}>
            <button type="button" className="btn btn-primary" onClick={() => onNewExperiment(version.id)}>Probar</button>
            <button type="button" className="btn btn-secondary" onClick={() => onEdit(version)}>Editar a partir de esta</button>
            <Link className="btn btn-secondary" to={strategyPath(strategy.id, 'despliegue', { version: version.id })}>Poner a operar</Link>
            <Link className="btn btn-secondary" to={chartLink({ origin: 'simulation', versionId: version.id }, { symbol: strategy.assetUniverse?.find((asset) => asset !== '*'), datasource: 'hyperliquid', timeframe: strategy.timeframe })}>Ver en gráfica</Link>
          </div>
          <Segment label={`Qué ver de la v${version.number}`} options={PANELS} value={panel} onChange={setPanel} />
          {panel === 'diff' && <VersionChanges version={version} versions={list} />}
          {panel === 'code' && <VersionCode versionId={version.id} />}
          {panel === 'results' && <Results strategyId={strategy.id} version={version} experiments={experiments} />}
          {panel === 'decisions' && <DecisionList decisions={decisions} strategyId={strategy.id} version={version} onDecide={setDeciding} />}
        </section>
      </div>
      {deciding && <DecisionDialog versions={list} experiments={experiments.items} initial={deciding} onSubmit={decide} onClose={() => setDeciding(null)} />}
    </>
  );
}

function Results({ strategyId, version, experiments }) {
  const own = experiments.items.filter(({ versionId }) => versionId === version.id);
  return (
    <div className={ui.stack}>
      {experiments.error && <LoadError what="No se han podido cargar las pruebas" error={experiments.error} onRetry={experiments.reload} />}
      {experiments.isLoading && <SkeletonCardList count={2} height={60} />}
      {experiments.isLoaded && !own.length && (
        <p className={ui.muted}>{experiments.nextCursor ? `Ninguna entre las últimas ${experiments.items.length} de la estrategia.` : `La v${version.number} no se ha probado todavía.`}</p>
      )}
      {own.map(({ id, status, hypothesis, runs }) => {
        const run = runs?.[0];
        const pnl = run?.metrics?.netPnl;
        const { label, tone } = statusOf(status);
        return (
          <Link key={id} className={styles.result} to={strategyPath(strategyId, 'experimentos', { prueba: id })}>
            <strong>Prueba {id}</strong>
            {pnl == null ? <Tag tone={tone}>{label}</Tag> : <strong className={ui[toneOf(pnl)]}>{signedUsd(pnl)}</strong>}
            <span className={ui.muted}>{hypothesis || (run?.actualFrom && formatPeriod(run.actualFrom, run.actualTo))}</span>
            {run?.metrics && <span className={ui.muted}>{plural(run.metrics.trades, 'operación', 'operaciones')}</span>}
          </Link>
        );
      })}
      {experiments.moreError && <LoadError what="No se han podido cargar más pruebas" error={experiments.moreError} onRetry={experiments.loadMore} />}
      {experiments.nextCursor && !experiments.moreError && <button type="button" className="btn btn-ghost" disabled={experiments.isLoadingMore} onClick={experiments.loadMore}>Buscar en las anteriores</button>}
    </div>
  );
}

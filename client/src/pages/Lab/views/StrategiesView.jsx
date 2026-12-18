import { useCallback, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { EmptyState } from '../../../components/shared/EmptyState';
import { Notice } from '../../../components/shared/Notice';
import { SkeletonCardList } from '../../../components/shared/Skeleton';
import { useTradingContext } from '../../../context/TradingContext';
import { useRequest } from '../../../hooks/useRequest';
import { botsApi, strategiesApi } from '../../../services/api';
import { LabHome } from '../components/LabHome';
import { LegacyRuns } from '../components/LegacyRuns';
import { LoadError } from '../components/LoadError';
import { NewStrategyDialog } from '../components/NewStrategyDialog';
import { StrategyCard } from '../components/StrategyCard';
import { useExperiments } from '../hooks/useExperiments';
import { describeWaiting } from '../lib/labErrors';
import { strategyPath } from '../labRoutes';
import ui from '../Lab.module.css';
import styles from './StrategiesView.module.css';

const loadStrategies = () => strategiesApi.list();
const loadBots = () => botsApi.list();
const same = (a, b) => Number(a) === Number(b);

export default function StrategiesView() {
  const navigate = useNavigate();
  const { addNotification } = useTradingContext();
  const strategies = useRequest(loadStrategies);
  const bots = useRequest(loadBots);
  const experiments = useExperiments(null);
  const [search, setSearch] = useState('');
  const [isCreating, setIsCreating] = useState(false);

  const create = useCallback(async (payload) => {
    const strategy = await strategiesApi.create(payload);
    addNotification('success', `Estrategia creada: ${strategy.name}`);
    navigate(strategyPath(strategy.id));
  }, [addNotification, navigate]);

  const list = strategies.data || [];
  const query = search.trim().toLowerCase();
  const visible = list.filter(({ name, assetUniverse = [] }) => !query || name.toLowerCase().includes(query) || assetUniverse.some((asset) => asset.toLowerCase().includes(query)));
  const stats = [
    ...(strategies.data ? [{ label: 'Estrategias', value: list.length }] : []),
    ...(bots.data ? [{ label: 'Bots activos', value: bots.data.filter(({ status }) => status === 'active').length }] : []),
  ];
  const waiting = describeWaiting(experiments.waiting);

  return (
    <LabHome stats={stats} action={<button type="button" className="btn btn-primary" onClick={() => setIsCreating(true)}>+ Nueva estrategia</button>}>
      {strategies.error && <LoadError what="No se han podido cargar las estrategias" error={strategies.error} onRetry={strategies.retry} />}
      {bots.error && <LoadError what="No se han podido cargar los bots, así que no se ve qué estrategias los usan" error={bots.error} onRetry={bots.retry} />}
      {experiments.error && <LoadError what="No se han podido cargar las pruebas" error={experiments.error} onRetry={experiments.reload} />}
      {waiting && <Notice tone="warn">{waiting}</Notice>}
      {list.length > 0 && (
        <input className={`${ui.input} ${styles.search}`} type="search" aria-label="Buscar estrategias" placeholder="Buscar por nombre o activo" value={search} onChange={(event) => setSearch(event.target.value)} />
      )}
      {strategies.isLoading && <SkeletonCardList count={3} height={140} />}
      {strategies.data && !list.length && (
        <EmptyState icon="{ }" title="Aún no tienes estrategias" description="Empieza con una plantilla que ya funciona y cámbiala a tu gusto." action="Nueva estrategia" onAction={() => setIsCreating(true)} />
      )}
      {list.length > 0 && !visible.length && <p className={ui.muted}>Ninguna coincide con «{search}».</p>}
      <div className={styles.list}>
        {visible.map((strategy) => (
          <StrategyCard
            key={strategy.id} strategy={strategy}
            experiments={experiments.isLoaded ? experiments.items.filter(({ strategyId }) => same(strategyId, strategy.id)) : experiments.error ? null : undefined}
            isPartialList={Boolean(experiments.nextCursor)}
            bots={bots.data?.filter(({ strategyId }) => same(strategyId, strategy.id))}
          />
        ))}
      </div>
      {strategies.data && <LegacyRuns strategies={list} />}
      {isCreating && <NewStrategyDialog onCreate={create} onClose={() => setIsCreating(false)} />}
    </LabHome>
  );
}

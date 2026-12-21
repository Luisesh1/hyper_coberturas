import { Link } from 'react-router-dom';
import { formatDay, plural } from '../lib/labFormat';
import { METRICS, readMetric } from '../lib/runView';
import { isActive } from '../hooks/useExperiments';
import { isReal } from '../lib/botUse';
import { strategyPath } from '../labRoutes';
import { statusLabel, versionLabel } from '../../Bots/botView';
import ui from '../Lab.module.css';
import { ByApp } from './ByApp';
import { Tag } from './Tag';
import styles from './StrategyCard.module.css';

const metric = (key) => METRICS.find((item) => item.key === key);

/** Última prueba terminada de la estrategia, y qué hacer si no está entre las recientes. */
function LastExperiment({ experiments, isPartialList }) {
  const last = experiments.find(({ status, runs }) => status === 'completed' && runs?.[0]?.metrics);
  if (!last) {
    if (isPartialList) return <p className={ui.muted}>Sin pruebas entre las más recientes. Ábrela para ver las suyas.</p>;
    return <p className={ui.muted}>{experiments.length ? 'Ninguna prueba ha terminado bien todavía' : 'Todavía sin pruebas'}</p>;
  }
  const { metrics } = last.runs[0];
  const cell = (label, key) => {
    const { text, tone } = readMetric(metrics, metric(key));
    return <div><dt>{label}</dt><dd className={tone ? ui[tone] : undefined}>{text}</dd></div>;
  };
  return (
    <dl className={styles.figures}>
      {cell(`Prueba ${last.id}, ${formatDay(last.finishedAt || last.createdAt)}`, 'netPnl')}
      {cell('Peor caída', 'maxDrawdown')}
      {cell('Operaciones', 'trades')}
    </dl>
  );
}

/** `experiments`: las suyas entre las recientes, null si no se han podido cargar y
 * undefined mientras se cargan. */
export function StrategyCard({ strategy, experiments, isPartialList, bots }) {
  const queued = experiments?.filter(isActive).length || 0;
  return (
    <Link className={styles.card} to={strategyPath(strategy.id)}>
      <span className={ui.spread}>
        <h2>{strategy.name}</h2>
        <span className={ui.muted}>{(strategy.assetUniverse || []).join(', ')} · {strategy.timeframe}</span>
      </span>
      {strategy.description && <p className={ui.muted}>{strategy.description}</p>}
      {strategy.createdByApp && <span className={ui.muted}><ByApp verb="Creada" name={strategy.createdByApp} /></span>}
      {experiments
        ? <LastExperiment experiments={experiments} isPartialList={isPartialList} />
        : <p className={ui.muted}>{experiments === null ? 'No se han podido cargar sus pruebas.' : 'Cargando sus pruebas…'}</p>}
      <span className={ui.row}>
        {(bots || []).map((bot) => (
          <span key={bot.id} className={ui.row}>
            {isReal(bot) ? <Tag tone="real">Real</Tag> : <Tag>Bot</Tag>}
            <span className={ui.muted}>#{bot.id}, {versionLabel(bot)} · {statusLabel(bot.status).toLowerCase()}</span>
          </span>
        ))}
        {queued > 0 && <Tag tone="info">{plural(queued, 'prueba en la cola', 'pruebas en la cola')}</Tag>}
      </span>
    </Link>
  );
}

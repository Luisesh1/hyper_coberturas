import { useCallback } from 'react';
import { Link } from 'react-router-dom';
import { useRequest } from '../../../hooks/useRequest';
import { labApi } from '../../../services/api';
import { formatNumber } from '../../../utils/formatters';
import { plural, signedUsd } from '../../Lab/lib/labFormat';
import { strategyPath } from '../../Lab/labRoutes';
import styles from '../BotsPage.module.css';

/** La última prueba terminada de la estrategia elegida. Solo orienta: si no se puede leer, no estorba. */
export function LastExperimentHint({ strategyId }) {
  const { data } = useRequest(useCallback(() => labApi.listExperiments({ strategyId, status: 'completed' }), [strategyId]));
  const last = data?.items[0];
  const metrics = last?.runs?.[0]?.metrics;
  if (!data) return null;
  if (!metrics) return <small className={styles.hint}>Sin pruebas terminadas. <Link to={strategyPath(strategyId, 'experimentos')}>Probarla</Link></small>;
  return (
    <small className={styles.hint}>
      <Link to={strategyPath(strategyId, 'experimentos', { prueba: last.id })}>Prueba {last.id}</Link>: {signedUsd(metrics.netPnl)}, {plural(metrics.trades, 'operación', 'operaciones')}
      {metrics.winRate != null && `, ${formatNumber(metrics.winRate, 1)}% ganadas`}. Puede ser de otra versión.
    </small>
  );
}

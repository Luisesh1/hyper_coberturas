import { Notice } from '../../../components/shared/Notice';
import styles from './BacktestStatus.module.css';

function describeWait(ms) {
  const minutes = Math.floor(ms / 60_000);
  return minutes < 1 ? 'Llevas menos de un minuto esperando.' : `Llevas ${minutes} min esperando.`;
}

/** Espera de un backtest largo, o por qué falló el último. */
export function BacktestStatus({ job = null, error = '', onStopWaiting, onDismiss }) {
  if (job) {
    const isRunning = job.status === 'running';
    return (
      <div className={styles.wrapper}>
        <Notice tone="info" actions={<button type="button" className="btn btn-secondary" onClick={onStopWaiting}>Dejar de esperar</button>}>
          <strong role="status">{isRunning ? 'Calculando' : 'En cola'}: {job.strategyName && `${job.strategyName} · `}{job.asset} {job.timeframe}</strong>
          <p className={styles.text}>
            {isRunning ? 'El resultado aparecerá aquí al terminar.' : 'Empezará cuando el servidor tenga sitio y memoria libre.'}{' '}
            {describeWait(job.waitedMs)}
          </p>
          {job.isOffline && <p className={styles.text}>No se puede consultar el servidor ahora mismo. Se sigue intentando.</p>}
          <p className={styles.small}>
            Si dejas de esperar, el resultado no aparecerá aquí. El cálculo sigue en el servidor y cuenta para el máximo de 3 a la vez.
          </p>
        </Notice>
      </div>
    );
  }
  if (!error) return null;
  return (
    <div className={styles.wrapper}>
      <Notice tone="error" role="alert" actions={<button type="button" className="btn btn-secondary" onClick={onDismiss}>Entendido</button>}>{error}</Notice>
    </div>
  );
}

import { useEffect, useState } from 'react';
import { uniswapApi } from '../../../services/api';
import ui from '../../../styles/modal-controls.module.css';
import styles from './PendingRedeploysBanner.module.css';

/**
 * Redespliegues v3 que quedaron entre fases: el LP viejo se retiró y el nuevo
 * falta. La fila vive en el servidor (lp_redeploys), así que sobrevive a
 * cerrar la pestaña o recargar. `refreshKey` fuerza otra consulta (p. ej. al
 * cerrar el modal de la acción). En otras páginas (orquestador) `actionLabel`
 * y `onContinue` llevan a Pools de Uniswap, donde se continúa.
 */
export default function PendingRedeploysBanner({ onContinue, refreshKey = 0, actionLabel = 'Continuar' }) {
  const [rows, setRows] = useState([]);

  useEffect(() => {
    let alive = true;
    // Dentro de la promesa: un fallo síncrono tampoco rompe la página que lo aloja.
    Promise.resolve()
      .then(() => uniswapApi.listRedeploys())
      .then((data) => { if (alive) setRows(Array.isArray(data) ? data : []); })
      // Sin la lista no hay nada que mostrar; el modal y Telegram siguen avisando.
      .catch(() => { if (alive) setRows([]); });
    return () => { alive = false; };
  }, [refreshKey]);

  if (!rows.length) return null;
  return (
    <div className={styles.list}>
      {rows.map((row) => (
        <div key={row.id} className={styles.banner} role="status">
          <div className={styles.text}>
            <strong>Falta crear la posición nueva.</strong>
            <span>
              Tu LP #{row.positionIdentifier} está retirado ({row.network}). Los fondos están en tu wallet, sin posición.
            </span>
            {/* Sin plazo: nada se cierra solo (decisión de la persona). */}
            {row.abandonEffect && row.abandonEffect !== 'none' && (
              <span>El hedge sigue abierto (paga funding y no se reajusta) hasta que continúes o dejes los fondos en la wallet.</span>
            )}
          </div>
          <button type="button" className={`${ui.btnPrimary} ${styles.action}`} onClick={() => onContinue?.(row)}>
            {actionLabel}
          </button>
        </div>
      ))}
    </div>
  );
}

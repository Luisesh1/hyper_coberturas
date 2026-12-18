import { useCallback } from 'react';
import { useRequest } from '../../../hooks/useRequest';
import { strategiesApi } from '../../../services/api';
import styles from '../BotsPage.module.css';

/** Con qué código quedará el bot al guardarlo. `versionId`: la que se eligió en el Laboratorio, o null. */
export function BotVersionHint({ versionId }) {
  const { data, error, retry } = useRequest(useCallback(() => (versionId ? strategiesApi.getVersion(versionId) : Promise.resolve(null)), [versionId]));
  if (!versionId) return <small className={styles.hint}>Usará el código que tenga guardado la estrategia al crearlo, y quedará fijo en una versión.</small>;
  if (error) {
    return (
      <small className={styles.fieldError} role="alert">
        No se ha podido leer la versión elegida: {error.message} <button type="button" className="btn btn-secondary" onClick={retry}>Reintentar</button>
      </small>
    );
  }
  return <small className={styles.hint} role="status">{data ? <><strong>Usará la v{data.number}</strong>, aunque el borrador cambie. Si escribes parámetros propios, se guardará una versión con ellos y el mismo código.</> : 'Leyendo la versión elegida…'}</small>;
}

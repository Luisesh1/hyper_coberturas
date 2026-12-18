import { useCallback } from 'react';
import { useRequest } from '../../../hooks/useRequest';
import { strategiesApi } from '../../../services/api';
import { Notice } from '../../../components/shared/Notice';
import { ByApp } from '../../Lab/components/ByApp';
import styles from '../BotsPage.module.css';

/**
 * Con qué código quedará el bot al guardarlo. `versionId`: la que se eligió en el Laboratorio, o null.
 * `strategyByApp`: la aplicación que creó la estrategia, si fue una; sin versión, el bot usará su código.
 */
export function BotVersionHint({ versionId, strategyByApp = null }) {
  const { data, error, retry } = useRequest(useCallback(() => (versionId ? strategiesApi.getVersion(versionId) : Promise.resolve(null)), [versionId]));
  if (!versionId) {
    return (
      <>
        {strategyByApp && (
          <Notice tone="warn">
            <ByApp verb="Creada" name={strategyByApp} />, no por ti. Revisa su código y sus pruebas en el Laboratorio antes de activarlo.
          </Notice>
        )}
        <small className={styles.hint}>Usará el código que tenga guardado la estrategia al crearlo, y quedará fijo en una versión.</small>
      </>
    );
  }
  if (error) {
    return (
      <small className={styles.fieldError} role="alert">
        No se ha podido leer la versión elegida: {error.message} <button type="button" className="btn btn-secondary" onClick={retry}>Reintentar</button>
      </small>
    );
  }
  return (
    <>
      {data?.createdByApp && (
        <Notice tone="warn">
          <ByApp verb="Guardada" name={data.createdByApp} />, no por ti. Revisa su código y sus pruebas en el Laboratorio antes de activarlo.
        </Notice>
      )}
      <small className={styles.hint} role="status">
        {data ? <><strong>Usará la v{data.number}</strong>, aunque el borrador cambie. Si escribes parámetros propios, se guardará una versión con ellos y el mismo código.</> : 'Leyendo la versión elegida…'}
      </small>
    </>
  );
}

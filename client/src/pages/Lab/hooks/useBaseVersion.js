import { useCallback, useState } from 'react';
import { useRequest } from '../../../hooks/useRequest';
import { strategiesApi } from '../../../services/api';
import { matchesVersion } from '../lib/draft';

const keyOf = (strategyId) => `hl_lab_base:${strategyId}`;
const read = (strategyId) => { try { return Number(localStorage.getItem(keyOf(strategyId))) || null; } catch { return null; } };

/**
 * La versión de la que parte el borrador: la última que se guardó o se abrió para
 * editar en este navegador; si no consta, la más reciente. `state`: none, same, changed
 * o unknown (aún no se sabe).
 */
export function useBaseVersion({ strategyId, versions, form, indicators }) {
  const [storedId, setStoredId] = useState(() => read(strategyId));
  const version = versions?.find(({ id }) => id === storedId) || versions?.[0] || null;
  const versionId = version?.id ?? null;
  const load = useCallback(() => strategiesApi.getVersion(versionId), [versionId]);
  const { data: content } = useRequest(versionId ? load : null);
  const setBase = useCallback((id) => {
    setStoredId(id);
    try { localStorage.setItem(keyOf(strategyId), String(id)); } catch { /* al volver será la más reciente */ }
  }, [strategyId]);

  let state = 'unknown';
  if (versions && !version) state = 'none';
  else if (content && indicators) state = matchesVersion(form, content, indicators) ? 'same' : 'changed';
  return { version, content, state, setBase };
}

import { useCallback, useEffect, useState } from 'react';

/**
 * Pide `load({ signal })` al montar y cuando cambia. Solo cuenta la última
 * petición; las demás se abortan. `setData` corrige lo cargado sin volver a pedirlo.
 * Con `load` null no pide nada. Puede haber `data` y `error` a la vez: falló una recarga.
 */
export function useRequest(load) {
  const [state, setState] = useState({ load: undefined });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!load) return undefined;
    const controller = new AbortController();
    const settle = (next) => { if (!controller.signal.aborted) setState((prev) => ({ load, ...next(prev) })); };
    setState((prev) => (prev.load === load && prev.data !== undefined ? prev : { load: undefined }));
    load({ signal: controller.signal }).then(
      (data) => settle(() => ({ data })),
      // Si falla una recarga, se conserva lo que ya se veía.
      (error) => settle((prev) => ({ error, data: prev.load === load ? prev.data : undefined })),
    );
    return () => controller.abort();
  }, [load, attempt]);

  const isCurrent = Boolean(load) && state.load === load;
  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  const setData = useCallback((change) => setState((prev) => (
    prev.data === undefined ? prev : { ...prev, data: typeof change === 'function' ? change(prev.data) : change }
  )), []);
  return {
    isLoading: Boolean(load) && !isCurrent,
    data: isCurrent ? state.data ?? null : null,
    error: isCurrent ? state.error ?? null : null,
    retry,
    setData,
  };
}

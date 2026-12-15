import { useCallback, useEffect, useRef, useState } from 'react';
import { isPageActive, subscribePageActivity } from '../../../../lib/pageActivity';

/**
 * Llama a `fetcher` al montar y cada `intervalMs`. Se pausa si nadie mira la
 * página (pestaña oculta o sin interacción) y refresca al volver. `key` reinicia el sondeo (y limpia los datos)
 * cuando cambian los parámetros; `enabled: false` lo detiene.
 */
export function usePolling(fetcher, { intervalMs, enabled = true, key = '' } = {}) {
  const [state, setState] = useState({ data: null, error: null, loading: enabled, key });
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;
  const seq = useRef(0);

  // Al cambiar la clave, los datos anteriores ya no valen.
  if (state.key !== key) {
    setState({ data: null, error: null, loading: enabled, key });
  }

  const run = useCallback(async () => {
    const id = ++seq.current;
    try {
      const data = await fetcherRef.current();
      if (id !== seq.current) return;
      setState((s) => ({ ...s, data, error: null, loading: false }));
    } catch (error) {
      if (id !== seq.current) return;
      setState((s) => ({ ...s, error, loading: false }));
    }
  }, []);

  useEffect(() => {
    if (!enabled) return undefined;
    let timer = null;
    const stop = () => { if (timer) { clearInterval(timer); timer = null; } };
    const start = () => {
      stop();
      if (!isPageActive()) return;
      run();
      timer = setInterval(() => { if (isPageActive()) run(); }, intervalMs);
    };
    start();
    const unsubscribe = subscribePageActivity((active) => { if (active) start(); else stop(); });
    return () => {
      stop();
      seq.current += 1; // descarta respuestas en vuelo
      unsubscribe();
    };
  }, [enabled, intervalMs, key, run]);

  return { data: state.data, error: state.error, loading: enabled && state.loading, refresh: run };
}

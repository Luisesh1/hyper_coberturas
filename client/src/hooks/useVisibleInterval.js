import { useEffect, useRef } from 'react';
import { isPageActive, subscribePageActivity } from '../lib/pageActivity';

// Llama a `callback` cada `ms` mientras `enabled` y alguien esté mirando la
// página (pestaña visible y con interacción reciente: ver `pageActivity`).
// Al volver refresca enseguida.
export function useVisibleInterval(callback, ms, enabled = true) {
  const saved = useRef(callback);
  useEffect(() => { saved.current = callback; }, [callback]);

  useEffect(() => {
    if (!enabled || !ms) return undefined;
    const id = setInterval(() => {
      if (isPageActive()) saved.current?.();
    }, ms);
    const unsubscribe = subscribePageActivity((active) => {
      if (active) saved.current?.();
    });
    return () => {
      clearInterval(id);
      unsubscribe();
    };
  }, [ms, enabled]);
}

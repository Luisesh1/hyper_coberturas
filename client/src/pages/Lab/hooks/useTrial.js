import { useCallback, useEffect, useRef, useState } from 'react';
import { backtestingApi } from '../../../services/api';
import { draftToApi, runKey } from '../lib/draft';
import { retryWhileBusy } from '../lib/labErrors';
import { toTrial } from '../lib/runConfig';

/**
 * Ensayo rápido del código que hay en pantalla, sin guardar nada. El último
 * resultado se queda a la vista; `isStale` dice si ya es de otro código.
 * `onResult(payload, result)`: al terminar uno que no se ha cancelado.
 */
export function useTrial(form, onResult) {
  const [state, setState] = useState({ isRunning: false, isBusy: false, result: null, error: null, key: null });
  const current = useRef(null);
  const latest = useRef(onResult);
  latest.current = onResult;
  const stop = useCallback(() => {
    current.current?.abort();
    current.current = null;
    setState((prev) => ({ ...prev, isRunning: false, isBusy: false }));
  }, []);
  useEffect(() => () => current.current?.abort(), []);

  const run = useCallback(async (runForm) => {
    current.current?.abort();
    const controller = new AbortController();
    const { signal } = controller;
    current.current = controller;
    const key = runKey(form);
    setState((prev) => ({ ...prev, isRunning: true, isBusy: false, error: null }));
    const settle = (next) => {
      if (signal.aborted) return;
      current.current = null;
      setState((prev) => ({ ...prev, ...next, isRunning: false, isBusy: false }));
    };
    try {
      const payload = toTrial(runForm, draftToApi(form));
      const result = await retryWhileBusy(() => backtestingApi.simulate(payload, { signal }), {
        signal, onBusy: () => setState((prev) => ({ ...prev, isBusy: true })),
      });
      settle({ result, key, error: null });
      if (!signal.aborted) latest.current?.(payload, result);
    } catch (error) {
      settle({ error });
    }
  }, [form]);

  return { ...state, isStale: Boolean(state.result) && state.key !== runKey(form), run, stop };
}

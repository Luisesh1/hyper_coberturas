import { useCallback, useState } from 'react';
import { useRequest } from '../../../hooks/useRequest';
import { labApi } from '../../../services/api';
import { retryWhileBusy } from '../lib/labErrors';

/** Pide con esperas crecientes mientras el servidor esté ocupado. `isBusy`: se está esperando por eso. */
function useBusyRequest(load) {
  const [busyLoad, setBusyLoad] = useState(null);
  const call = useCallback(({ signal }) => retryWhileBusy(() => load({ signal }), {
    signal, onBusy: () => setBusyLoad(() => load),
  }), [load]);
  const request = useRequest(load ? call : null);
  return { ...request, isBusy: request.isLoading && busyLoad === load };
}

/** Una ejecución terminada con sus operaciones y su curva. Con `id` null no pide nada. */
export function useRun(id) {
  const load = useCallback(({ signal }) => labApi.getRun(id, { signal }), [id]);
  return useBusyRequest(id ? load : null);
}

/** La cuenta de una cartera terminada: curva, caídas, aporte de cada activo y operaciones. */
export function usePortfolio(id) {
  const load = useCallback(({ signal }) => labApi.getPortfolio(id, { signal }), [id]);
  return useBusyRequest(id ? load : null);
}

/** `ids`: texto «30,31» de 2 a 3 ejecuciones. */
export function useComparison(ids) {
  const load = useCallback(() => labApi.compareRuns(ids.split(',').map(Number)), [ids]);
  return useBusyRequest(ids ? load : null);
}

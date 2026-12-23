import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTradingContext } from '../../../context/TradingContext';
import { useVisibleInterval } from '../../../hooks/useVisibleInterval';
import { subscribePageActivity } from '../../../lib/pageActivity';
import { labApi } from '../../../services/api';

const POLL_MS = 15_000; // solo sin WebSocket
const RELOAD_GAP_MS = 2_000;
// Si falla el resumen de una que acaba de terminar, se vuelve a pedir: sin él no hay cifras.
const REFRESH_RETRY_MS = [2_000, 5_000, 15_000, 30_000];
const FINAL = new Set(['completed', 'failed', 'cancelled']);
export const isActive = ({ status }) => status === 'pending' || status === 'running';

const upsert = (items, experiment) => (
  items.some(({ id }) => id === experiment.id)
    ? items.map((item) => (item.id === experiment.id ? { ...item, ...experiment, runs: experiment.runs || item.runs } : item))
    : [experiment, ...items].sort((a, b) => b.id - a.id)
);

/** La primera página recién leída, más lo que ya se había cargado de las siguientes. */
function mergeFirstPage(page, prev) {
  if (!page.nextCursor) return { items: page.items, nextCursor: null };
  const oldest = Math.min(...page.items.map(({ id }) => id));
  const rest = prev.items.filter(({ id }) => id < oldest);
  return { items: [...page.items, ...rest], nextCursor: rest.length ? prev.nextCursor : page.nextCursor };
}

/**
 * Pruebas de una estrategia, o de todas con null, al día por WebSocket. Se monta
 * una vez por estrategia (con `key`): así nada de una aparece en otra.
 */
export function useExperiments(strategyId = null) {
  const { addWsListener, wsReady } = useTradingContext();
  const [state, setState] = useState({ items: [], nextCursor: null, waiting: null, isLoaded: false });
  const [error, setError] = useState(null);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState(null);
  const isMounted = useRef(true);
  const known = useRef(state.items);
  known.current = state.items;
  const pending = useRef({ timer: null, at: 0, request: 0 });
  const retries = useRef(new Set());

  const load = useCallback(async () => {
    pending.current.at = Date.now();
    pending.current.request += 1;
    const { request } = pending.current;
    try {
      const page = await labApi.listExperiments({ strategyId });
      if (!isMounted.current || request !== pending.current.request) return;
      setState((prev) => ({ ...mergeFirstPage(page, prev), waiting: page.queue?.waiting || null, isLoaded: true }));
      setError(null);
    } catch (err) {
      if (isMounted.current && request === pending.current.request) setError(err);
    }
  }, [strategyId]);

  /** Varias peticiones seguidas se juntan en una. */
  const reload = useCallback(() => {
    const { current } = pending;
    if (current.timer) return;
    const wait = Math.max(0, current.at + RELOAD_GAP_MS - Date.now());
    current.timer = setTimeout(() => { current.timer = null; load(); }, wait);
  }, [load]);

  useEffect(() => {
    isMounted.current = true;
    const { current } = pending;
    load();
    return () => {
      isMounted.current = false;
      clearTimeout(current.timer);
      current.timer = null;
    };
  }, [load]);

  useEffect(() => {
    const timers = retries.current;
    return () => { timers.forEach(clearTimeout); timers.clear(); };
  }, []);

  const put = useCallback((experiment) => {
    setState((prev) => ({ ...prev, items: upsert(prev.items, experiment) }));
  }, []);

  const refresh = useCallback(async (id, attempt = 0) => {
    try {
      const experiment = await labApi.getExperiment(id);
      if (isMounted.current) put(experiment);
    } catch {
      if (!isMounted.current) return;
      reload();
      const wait = REFRESH_RETRY_MS[attempt];
      if (wait !== undefined) {
        const timer = setTimeout(() => { retries.current.delete(timer); if (isMounted.current) refresh(id, attempt + 1); }, wait);
        retries.current.add(timer);
      }
    }
  }, [put, reload]);

  useEffect(() => addWsListener?.((message) => {
    if (message.type !== 'lab_event' || !message.experiment) return;
    const { experiment, run } = message;
    if (strategyId !== null && Number(experiment.strategyId) !== Number(strategyId)) return;
    if (!known.current.some(({ id }) => id === experiment.id)) { reload(); return; }
    setState((prev) => ({
      ...prev,
      waiting: run?.waiting ? { code: run.waiting, ...(run.reason && { reason: run.reason }), until: null } : run?.status === 'running' ? null : prev.waiting,
      items: prev.items.map((item) => (item.id !== experiment.id ? item : {
        ...item, ...experiment,
        runs: (item.runs || []).map((old) => (run && old.id === run.id ? { ...old, status: run.status } : old)),
      })),
    }));
    // Una cartera trae su avance («2 de 4 activos») en el detalle: se pide con cada aviso.
    const isPortfolio = experiment.kind === 'portfolio' || known.current.find(({ id }) => id === experiment.id)?.kind === 'portfolio';
    if (FINAL.has(experiment.status) || isPortfolio) refresh(experiment.id);
  }), [addWsListener, strategyId, reload, refresh]);

  // Mientras no hubo conexión, o nadie miraba, se pudo perder algún aviso.
  const wasReady = useRef(wsReady);
  useEffect(() => {
    if (wsReady && !wasReady.current) reload();
    wasReady.current = wsReady;
  }, [wsReady, reload]);
  useEffect(() => subscribePageActivity((active) => { if (active) reload(); }), [reload]);
  useVisibleInterval(reload, POLL_MS, !wsReady && state.items.some(isActive));

  const loadMore = useCallback(async () => {
    if (!state.nextCursor) return;
    setIsLoadingMore(true);
    setMoreError(null);
    try {
      const page = await labApi.listExperiments({ strategyId, cursor: state.nextCursor });
      if (!isMounted.current) return;
      setState((prev) => {
        const seen = new Set(prev.items.map(({ id }) => id));
        return { ...prev, nextCursor: page.nextCursor, items: [...prev.items, ...page.items.filter(({ id }) => !seen.has(id))] };
      });
    } catch (err) {
      if (isMounted.current) setMoreError(err);
    } finally {
      if (isMounted.current) setIsLoadingMore(false);
    }
  }, [strategyId, state.nextCursor]);

  return useMemo(() => ({
    ...state, error, isLoading: !state.isLoaded && !error, isLoadingMore, moreError, reload: load, loadMore, put, refresh,
  }), [state, error, isLoadingMore, moreError, load, loadMore, put, refresh]);
}

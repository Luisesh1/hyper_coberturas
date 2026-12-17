import { useCallback, useState } from 'react';
import { useRequest } from '../../../hooks/useRequest';
import { labApi } from '../../../services/api';

/** Decisiones de una estrategia, de la más reciente a la más antigua. No se pueden cambiar. */
export function useDecisions(strategyId) {
  const request = useRequest(useCallback(() => labApi.listDecisions(strategyId), [strategyId]));
  const { data, error, isLoading, retry, setData } = request;
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const loadMore = useCallback(async () => {
    setIsLoadingMore(true);
    try {
      const page = await labApi.listDecisions(strategyId, { cursor: data.nextCursor });
      setData((prev) => ({ items: [...prev.items, ...page.items.filter(({ id }) => !prev.items.some((item) => item.id === id))], nextCursor: page.nextCursor }));
    } finally {
      setIsLoadingMore(false);
    }
  }, [strategyId, data, setData]);
  const record = useCallback(async (decision) => {
    const saved = await labApi.recordDecision(strategyId, decision);
    if (data) setData((prev) => ({ ...prev, items: [saved, ...prev.items] }));
    else retry();
    return saved;
  }, [strategyId, data, setData, retry]);
  return { items: data?.items || [], nextCursor: data?.nextCursor ?? null, isLoaded: Boolean(data), error, isLoading, retry, isLoadingMore, loadMore, record };
}

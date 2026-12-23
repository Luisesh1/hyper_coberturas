import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __resetPageActivityForTests } from '../../../lib/pageActivity';
import { useExperiments } from './useExperiments';

const { labApi, trading, listeners } = vi.hoisted(() => {
  const set = new Set();
  return {
    listeners: set,
    labApi: { listExperiments: vi.fn(), getExperiment: vi.fn() },
    trading: { wsReady: true, addWsListener: (fn) => { set.add(fn); return () => set.delete(fn); } },
  };
});
vi.mock('../../../services/api', () => ({ labApi }));
vi.mock('../../../context/TradingContext', () => ({ useTradingContext: () => trading }));

const experiment = (id, extra = {}) => ({ id, strategyId: 7, versionId: 1, status: 'completed', runs: [{ id: id * 10, status: 'completed' }], ...extra });
const page = (items, extra = {}) => ({ items, nextCursor: null, queue: { waiting: null }, ...extra });
const send = (message) => act(async () => listeners.forEach((fn) => fn({ type: 'lab_event', event: 'updated', ...message })));
const start = async (id = 7) => {
  const hook = renderHook(() => useExperiments(id));
  await waitFor(() => expect(hook.result.current.isLoading).toBe(false));
  return hook;
};
const ids = (hook) => hook.result.current.items.map(({ id }) => id);

beforeEach(() => { vi.clearAllMocks(); trading.wsReady = true; });
afterEach(() => { vi.useRealTimers(); __resetPageActivityForTests(); });

describe('useExperiments', () => {
  it('un fallo al cargar no es «no hay ninguna»', async () => {
    labApi.listExperiments.mockRejectedValueOnce(new Error('sin red'));
    const hook = await start();
    expect(hook.result.current.error.message).toBe('sin red');
    expect(hook.result.current.isLoaded).toBe(false);
    labApi.listExperiments.mockResolvedValue(page([experiment(1)]));
    await act(() => hook.result.current.reload());
    expect(hook.result.current.error).toBeNull();
    expect(ids(hook)).toEqual([1]);
  });

  it('sigue la cola con los avisos y solo pide el resultado al terminar', async () => {
    labApi.listExperiments.mockResolvedValue(page([experiment(1, { status: 'pending', runs: [{ id: 10, status: 'pending' }] })]));
    labApi.getExperiment.mockResolvedValue(experiment(1, { runs: [{ id: 10, status: 'completed', metrics: { netPnl: 5 } }] }));
    const hook = await start();
    await send({ experiment: { id: 1, strategyId: 7, status: 'running' }, run: { id: 10, status: 'running' } });
    expect(hook.result.current.items[0]).toMatchObject({ status: 'running', runs: [{ status: 'running' }] });
    expect(labApi.getExperiment).not.toHaveBeenCalled();
    await send({ experiment: { id: 1, strategyId: 7, status: 'completed' }, run: { id: 10, status: 'completed' } });
    expect(hook.result.current.items[0].runs[0].metrics.netPnl).toBe(5);
    expect(labApi.listExperiments).toHaveBeenCalledOnce();
  });

  it('una cartera vuelve a pedirse con cada aviso de un activo: así su avance está al día', async () => {
    const runs = [{ id: 10, status: 'running', asset: 'BTC' }, { id: 11, status: 'pending', asset: 'ETH' }];
    labApi.listExperiments.mockResolvedValue(page([experiment(1, { kind: 'portfolio', status: 'running', runs, progress: { done: 0, total: 2, failedAsset: null } })]));
    labApi.getExperiment.mockResolvedValue(experiment(1, { kind: 'portfolio', status: 'running', runs: [{ ...runs[0], status: 'completed' }, runs[1]], progress: { done: 1, total: 2, failedAsset: null } }));
    const hook = await start();
    await send({ experiment: { id: 1, strategyId: 7, kind: 'portfolio', status: 'running' }, run: { id: 10, status: 'completed' } });
    await waitFor(() => expect(hook.result.current.items[0].progress.done).toBe(1));
    expect(labApi.getExperiment).toHaveBeenCalledWith(1);
  });

  describe('una cartera con muchos avisos seguidos', () => {
    const deferred = () => { let resolve; let reject; const promise = new Promise((ok, ko) => { resolve = ok; reject = ko; }); return { promise, resolve, reject }; };
    const running = (extra = {}) => experiment(1, { kind: 'portfolio', status: 'running', portfolio: null, runs: [{ id: 10, status: 'completed' }], progress: { done: 1, total: 1, failedAsset: null }, ...extra });
    const done = () => experiment(1, { kind: 'portfolio', status: 'completed', portfolio: { metrics: { netPnl: 5 } }, runs: [{ id: 10, status: 'completed' }] });

    it('una sola petición a la vez; los avisos de entretanto se juntan en una más', async () => {
      labApi.listExperiments.mockResolvedValue(page([running()]));
      const first = deferred();
      labApi.getExperiment.mockReturnValueOnce(first.promise).mockResolvedValue(running());
      await start();
      for (let i = 0; i < 5; i += 1) await send({ experiment: { id: 1, strategyId: 7, kind: 'portfolio', status: 'running' }, run: { id: 10, status: 'running', waiting: i % 2 ? 'MACHINE_BUSY' : null } });
      expect(labApi.getExperiment).toHaveBeenCalledTimes(1);
      await act(async () => { first.resolve(running()); });
      await waitFor(() => expect(labApi.getExperiment).toHaveBeenCalledTimes(2));
      await act(async () => {});
      expect(labApi.getExperiment).toHaveBeenCalledTimes(2);
    });

    it('una respuesta vieja que llega tarde no devuelve a «Calculando» una cartera terminada', async () => {
      labApi.listExperiments.mockResolvedValue(page([running()]));
      const stale = deferred();
      labApi.getExperiment.mockReturnValueOnce(stale.promise).mockResolvedValue(done());
      const hook = await start();
      await send({ experiment: { id: 1, strategyId: 7, kind: 'portfolio', status: 'running' }, run: { id: 10, status: 'completed' } });
      await send({ experiment: { id: 1, strategyId: 7, kind: 'portfolio', status: 'completed' } });
      expect(hook.result.current.items[0].status).toBe('completed');
      await act(async () => { stale.resolve(running()); });
      await waitFor(() => expect(hook.result.current.items[0].portfolio).toEqual({ metrics: { netPnl: 5 } }));
      expect(hook.result.current.items[0].status).toBe('completed');
      // Y aunque la vieja llegara la última, una terminada no retrocede.
      labApi.getExperiment.mockResolvedValue(running());
      await act(() => hook.result.current.refresh(1));
      expect(hook.result.current.items[0]).toMatchObject({ status: 'completed', portfolio: { metrics: { netPnl: 5 } } });
    });

    it('si falla, una sola cadena de reintentos aunque lleguen más avisos', async () => {
      labApi.listExperiments.mockResolvedValue(page([running()]));
      const hook = await start();
      vi.useFakeTimers();
      labApi.getExperiment.mockRejectedValue(new Error('ocupado'));
      for (let i = 0; i < 4; i += 1) await send({ experiment: { id: 1, strategyId: 7, kind: 'portfolio', status: 'running' }, run: { id: 10, status: 'running' } });
      await act(() => vi.advanceTimersByTimeAsync(10));
      expect(labApi.getExperiment).toHaveBeenCalledTimes(1);
      labApi.getExperiment.mockResolvedValue(done());
      await act(() => vi.advanceTimersByTimeAsync(2_100));
      expect(labApi.getExperiment).toHaveBeenCalledTimes(2);
      expect(hook.result.current.items[0].status).toBe('completed');
      await act(() => vi.advanceTimersByTimeAsync(60_000));
      expect(labApi.getExperiment).toHaveBeenCalledTimes(2);
    });

    it('el aviso de «terminada» no espera al reintento en curso', async () => {
      labApi.listExperiments.mockResolvedValue(page([running()]));
      const hook = await start();
      vi.useFakeTimers();
      labApi.getExperiment.mockRejectedValueOnce(new Error('ocupado')).mockResolvedValue(done());
      await send({ experiment: { id: 1, strategyId: 7, kind: 'portfolio', status: 'running' }, run: { id: 10, status: 'running' } });
      await act(() => vi.advanceTimersByTimeAsync(10));
      expect(labApi.getExperiment).toHaveBeenCalledTimes(1);
      await send({ experiment: { id: 1, strategyId: 7, kind: 'portfolio', status: 'completed' } });
      await act(() => vi.advanceTimersByTimeAsync(10));
      expect(labApi.getExperiment).toHaveBeenCalledTimes(2);
      expect(hook.result.current.items[0].portfolio).toEqual({ metrics: { netPnl: 5 } });
    });

    it('un aviso que llega durante el último intento no se pierde', async () => {
      labApi.listExperiments.mockResolvedValue(page([running()]));
      const hook = await start();
      vi.useFakeTimers();
      let last;
      labApi.getExperiment.mockRejectedValue(new Error('ocupado'));
      await send({ experiment: { id: 1, strategyId: 7, kind: 'portfolio', status: 'running' }, run: { id: 10, status: 'running' } });
      for (const pause of [2_000, 5_000, 15_000]) await act(() => vi.advanceTimersByTimeAsync(pause + 10));
      // El quinto intento (tras 30 s) se queda colgado; entretanto llega otro aviso.
      labApi.getExperiment.mockImplementationOnce(() => new Promise((_, reject) => { last = reject; }));
      await act(() => vi.advanceTimersByTimeAsync(30_010));
      expect(labApi.getExperiment).toHaveBeenCalledTimes(5);
      await send({ experiment: { id: 1, strategyId: 7, kind: 'portfolio', status: 'running' }, run: { id: 10, status: 'running' } });
      labApi.getExperiment.mockResolvedValue(done());
      await act(async () => { last(new Error('ocupado')); });
      await act(() => vi.advanceTimersByTimeAsync(10));
      expect(labApi.getExperiment).toHaveBeenCalledTimes(6);
      expect(hook.result.current.items[0].status).toBe('completed');
    });

    it('sin nadie mirando no pide el avance; al terminar sí, y al volver se recarga', async () => {
      labApi.listExperiments.mockResolvedValue(page([running()]));
      await start();
      __resetPageActivityForTests({ lastActivity: Date.now() - 11 * 60_000 });
      await send({ experiment: { id: 1, strategyId: 7, kind: 'portfolio', status: 'running' }, run: { id: 10, status: 'running' } });
      expect(labApi.getExperiment).not.toHaveBeenCalled();
      labApi.getExperiment.mockResolvedValue(done());
      await send({ experiment: { id: 1, strategyId: 7, kind: 'portfolio', status: 'completed' } });
      expect(labApi.getExperiment).toHaveBeenCalledTimes(1);
    });
  });

  it('una prueba congelada dice por qué espera, y al seguir deja de decirlo', async () => {
    labApi.listExperiments.mockResolvedValue(page([experiment(1, { status: 'running', runs: [{ id: 10, status: 'running' }] })]));
    const hook = await start();
    const reason = 'CPU ocupada: presión del 80 %';
    await send({ experiment: { id: 1, strategyId: 7, status: 'running' }, run: { id: 10, status: 'running', waiting: 'MACHINE_BUSY', reason } });
    expect(hook.result.current.waiting).toEqual({ code: 'MACHINE_BUSY', reason, until: null });
    await send({ experiment: { id: 1, strategyId: 7, status: 'running' }, run: { id: 10, status: 'running', waiting: null, reason: null } });
    expect(hook.result.current.waiting).toBeNull();
  });

  it('ignora los avisos de otra estrategia', async () => {
    labApi.listExperiments.mockResolvedValue(page([experiment(1)]));
    const hook = await start();
    await send({ event: 'created', experiment: { id: 2, strategyId: 8, status: 'pending' } });
    expect(ids(hook)).toEqual([1]);
    expect(labApi.listExperiments).toHaveBeenCalledOnce();
  });

  it('varias pruebas nuevas provocan una sola recarga', async () => {
    labApi.listExperiments.mockResolvedValue(page([experiment(1)]));
    const hook = await start();
    vi.useFakeTimers();
    labApi.listExperiments.mockResolvedValue(page([experiment(3), experiment(2), experiment(1)]));
    for (const id of [2, 3]) await send({ event: 'created', experiment: { id, strategyId: 7, status: 'pending' } });
    await act(() => vi.advanceTimersByTimeAsync(2_100));
    expect(labApi.listExperiments).toHaveBeenCalledTimes(2);
    expect(ids(hook)).toEqual([3, 2, 1]);
  });

  it('cargar más conserva las anteriores, también al recargar', async () => {
    labApi.listExperiments.mockResolvedValueOnce(page([experiment(4), experiment(3)], { nextCursor: 3 }));
    const hook = await start();
    labApi.listExperiments.mockResolvedValueOnce(page([experiment(2), experiment(1)]));
    await act(() => hook.result.current.loadMore());
    expect(ids(hook)).toEqual([4, 3, 2, 1]);
    labApi.listExperiments.mockResolvedValueOnce(page([experiment(5), experiment(4)], { nextCursor: 4 }));
    await act(() => hook.result.current.reload());
    expect(ids(hook)).toEqual([5, 4, 3, 2, 1]);
  });

  it('sin WebSocket pregunta cada 15 s mientras haya algo en la cola', async () => {
    trading.wsReady = false;
    labApi.listExperiments.mockResolvedValue(page([experiment(1, { status: 'running' })]));
    vi.useFakeTimers();
    renderHook(() => useExperiments(7));
    await act(() => vi.advanceTimersByTimeAsync(10));
    await act(() => vi.advanceTimersByTimeAsync(15_100));
    expect(labApi.listExperiments).toHaveBeenCalledTimes(2);
  });
});

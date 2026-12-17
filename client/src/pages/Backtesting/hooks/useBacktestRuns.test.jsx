import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import useBacktestRuns from './useBacktestRuns';

const { backtestingApi } = vi.hoisted(() => ({
  backtestingApi: {
    run: vi.fn(),
    getJob: vi.fn(),
  },
}));

vi.mock('../../../services/api', () => ({ backtestingApi }));

describe('useBacktestRuns polling', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    localStorage.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('detiene el polling y limpia pendingJob si el servidor perdió el job tras reiniciar', async () => {
    const missing = Object.assign(new Error('Job no encontrado'), { status: 404 });
    backtestingApi.run.mockResolvedValue({ id: 'bt-lost', status: 'running' });
    backtestingApi.getJob.mockRejectedValue(missing);
    const addNotification = vi.fn();
    const { result } = renderHook(() => useBacktestRuns({
      getPayload: () => ({ strategyId: 11, asset: 'BTC', timeframe: '15m' }),
      selectedStrategy: { id: 11, name: 'Trend Rider' },
      addNotification,
    }));

    await act(async () => {
      await result.current.execute({ strategyId: 11 });
    });
    expect(result.current.pendingJob?.jobId).toBe('bt-lost');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });

    expect(result.current.pendingJob).toBeNull();
    expect(addNotification).toHaveBeenCalledWith(
      'error',
      expect.stringMatching(/reinici|ya no existe/i),
      8000,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(9_000);
    });
    expect(backtestingApi.getJob).toHaveBeenCalledTimes(1);
  });

  const tick = (ms = 3_000) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const start = async (job = { id: 'bt-1', status: 'pending' }) => {
    backtestingApi.run.mockResolvedValue(job);
    const addNotification = vi.fn();
    const { result } = renderHook(() => useBacktestRuns({
      getPayload: () => ({ strategyId: 11, asset: 'BTC', timeframe: '15m' }),
      selectedStrategy: { id: 11, name: 'Trend Rider' },
      addNotification,
    }));
    await act(async () => { await result.current.execute({ strategyId: 11 }); });
    return { result, addNotification };
  };
  const completed = { status: 'completed', result: { metrics: { trades: 4 } } };

  it('cuenta si está en cola o calculando, cuánto lleva y si falla la conexión', async () => {
    const { result } = await start();
    expect(result.current.pendingJob).toMatchObject({ status: 'pending', waitedMs: 0, isOffline: false });
    backtestingApi.getJob.mockResolvedValueOnce({ status: 'running' }).mockRejectedValueOnce(new Error('sin red'));
    await tick();
    expect(result.current.pendingJob).toMatchObject({ status: 'running', waitedMs: 3_000, isOffline: false });
    await tick();
    expect(result.current.pendingJob).toMatchObject({ status: 'running', isOffline: true });
  });

  it('dejar de esperar suelta la pantalla y una respuesta tardía no añade nada', async () => {
    const { result, addNotification } = await start();
    let late;
    backtestingApi.getJob.mockReturnValue(new Promise((resolve) => { late = resolve; }));
    await tick();
    addNotification.mockClear();
    act(() => result.current.stopWaiting());
    expect(result.current.pendingJob).toBeNull();
    await act(async () => { late(completed); });
    await tick(9_000);
    expect(result.current.runs).toHaveLength(0);
    expect(addNotification).not.toHaveBeenCalled();
    expect(backtestingApi.getJob).toHaveBeenCalledTimes(1);
  });

  it('dos respuestas lentas del mismo trabajo añaden un solo resultado', async () => {
    const { result } = await start();
    const answers = [];
    backtestingApi.getJob.mockImplementation(() => new Promise((resolve) => { answers.push(resolve); }));
    await tick(6_000);
    await act(async () => { answers.forEach((resolve) => resolve(completed)); });
    expect(result.current.runs).toHaveLength(1);
  });

  it('un fallo por memoria se explica y se queda en pantalla', async () => {
    const { result } = await start();
    backtestingApi.getJob.mockResolvedValue({ status: 'failed', error: 'El resultado se descartó para liberar memoria. Vuelve a ejecutar el backtest.' });
    await tick();
    expect(result.current.pendingJob).toBeNull();
    expect(result.current.runError).toMatch(/necesitaba memoria/);
    act(() => result.current.clearError());
    expect(result.current.runError).toBe('');
  });

  describe('al cambiar de estrategia mientras se calcula', () => {
    const A = { id: 11, name: 'Trend Rider' };
    const B = { id: 12, name: 'Otra' };
    const setup = () => {
      const addNotification = vi.fn();
      const hook = renderHook(({ strategy }) => useBacktestRuns({
        getPayload: () => ({ strategyId: strategy.id, asset: 'BTC', timeframe: '15m' }), selectedStrategy: strategy, addNotification,
      }), { initialProps: { strategy: A } });
      return { ...hook, addNotification };
    };
    const expectOwned = ({ result, rerender, addNotification }) => {
      expect(result.current.runs).toHaveLength(0);
      expect(addNotification).toHaveBeenCalledWith('success', expect.stringContaining('«Trend Rider»'), expect.anything());
      rerender({ strategy: A });
      expect(result.current.runs).toHaveLength(1);
      expect(result.current.runs[0].strategyName).toBe('Trend Rider');
      expect(result.current.activeResult).toEqual(completed.result);
    };

    it('el resultado en cola va al historial de la suya', async () => {
      const hook = setup();
      backtestingApi.run.mockResolvedValue({ id: 'bt-1', status: 'pending' });
      await act(async () => { await hook.result.current.execute({ strategyId: 11 }); });
      expect(hook.result.current.pendingJob.strategyName).toBe('Trend Rider');
      hook.rerender({ strategy: B });
      backtestingApi.getJob.mockResolvedValue(completed);
      await tick();
      expectOwned(hook);
    });

    it('el resultado directo también', async () => {
      const hook = setup();
      let finish;
      backtestingApi.run.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
      let done;
      await act(async () => { done = hook.result.current.execute({ strategyId: 11 }); });
      hook.rerender({ strategy: B });
      let returned;
      await act(async () => { finish(completed); returned = await done; });
      expect(returned).toBeNull();
      expectOwned(hook);
    });
  });
});

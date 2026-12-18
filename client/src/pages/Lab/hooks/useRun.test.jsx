import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useRun } from './useRun';

const { labApi } = vi.hoisted(() => ({ labApi: { getRun: vi.fn() } }));
vi.mock('../../../services/api', () => ({ labApi }));
beforeEach(() => { vi.clearAllMocks(); vi.useFakeTimers(); });
afterEach(() => vi.useRealTimers());

it('con el servidor ocupado lo dice y vuelve a intentarlo solo', async () => {
  labApi.getRun.mockRejectedValueOnce(Object.assign(new Error('x'), { status: 429, code: 'BACKTEST_BUSY' })).mockResolvedValue({ id: 30 });
  const hook = renderHook(() => useRun(30));
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(hook.result.current).toMatchObject({ isLoading: true, isBusy: true, error: null });
  await act(() => vi.advanceTimersByTimeAsync(2_000));
  expect(hook.result.current).toMatchObject({ isLoading: false, isBusy: false, data: { id: 30 } });
});

it('al pasar a otra ejecución, la anterior se aborta y no aparece', async () => {
  const finish = {};
  labApi.getRun.mockImplementation((id) => new Promise((resolve) => { finish[id] = () => resolve({ id }); }));
  const hook = renderHook(({ id }) => useRun(id), { initialProps: { id: 30 } });
  hook.rerender({ id: 31 });
  await act(async () => { finish[31](); finish[30](); });
  expect(hook.result.current.data.id).toBe(31);
  expect(labApi.getRun.mock.calls[0][1].signal.aborted).toBe(true);
});

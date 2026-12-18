import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { useRequest } from './useRequest';

describe('useRequest', () => {
  it('una respuesta tardía no aparece con otra petición', async () => {
    let finishFirst;
    const first = vi.fn(() => new Promise((resolve) => { finishFirst = resolve; }));
    const second = vi.fn().mockResolvedValue('segunda');
    const hook = renderHook(({ load }) => useRequest(load), { initialProps: { load: first } });
    hook.rerender({ load: second });
    await waitFor(() => expect(hook.result.current.data).toBe('segunda'));
    expect(first.mock.calls[0][0].signal.aborted).toBe(true);
    await act(async () => finishFirst('primera'));
    expect(hook.result.current.data).toBe('segunda');
  });
  it('si falla una recarga conserva lo que se veía y dice que falló', async () => {
    const load = vi.fn().mockResolvedValueOnce('datos').mockRejectedValueOnce(new Error('sin red')).mockResolvedValue('nuevos');
    const hook = renderHook(() => useRequest(load));
    await waitFor(() => expect(hook.result.current.data).toBe('datos'));
    act(() => hook.result.current.retry());
    await waitFor(() => expect(hook.result.current.error?.message).toBe('sin red'));
    expect(hook.result.current.data).toBe('datos');
    act(() => hook.result.current.retry());
    await waitFor(() => expect(hook.result.current.data).toBe('nuevos'));
    expect(hook.result.current.error).toBeNull();
  });
});

import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GUIDE, describeSource } from '../test/guide';
import { DESCRIBE_DELAY_MS, useStrategyDefinition } from './useStrategyDefinition';

const api = vi.hoisted(() => ({ strategyGuideApi: { get: vi.fn(), describe: vi.fn() } }));
vi.mock('../../../services/api', () => api);

const { describe: describeApi } = api.strategyGuideApi;
const [CROSS, BREAKOUT] = GUIDE.templates.map(({ scriptSource }) => scriptSource);

beforeEach(() => {
  describeApi.mockReset();
  describeApi.mockImplementation(async (source) => describeSource(source));
});
afterEach(() => vi.useRealTimers());

describe('useStrategyDefinition', () => {
  it('una estrategia legacy no pregunta al servidor', () => {
    const { result } = renderHook(() => useStrategyDefinition('module.exports.evaluate = async () => signal.hold();'));
    expect(result.current).toEqual({ definition: null, error: null, isLoading: false });
    expect(describeApi).not.toHaveBeenCalled();
  });

  it('una v2 se describe al abrirla y, al escribir, cuando se deja de escribir', async () => {
    const { result, rerender } = renderHook(({ source }) => useStrategyDefinition(source), { initialProps: { source: CROSS } });
    await waitFor(() => expect(result.current.definition?.params.mediaRapida.default).toBe(9));
    expect(describeApi).toHaveBeenCalledTimes(1);

    vi.useFakeTimers();
    rerender({ source: `${CROSS}\n// a` });
    rerender({ source: `${CROSS}\n// ab` });
    rerender({ source: BREAKOUT });
    // Mientras tanto se sigue viendo el formulario de antes.
    expect(result.current.definition.params.mediaRapida).toBeTruthy();
    expect(result.current.isLoading).toBe(true);
    await act(async () => { vi.advanceTimersByTime(DESCRIBE_DELAY_MS); });
    vi.useRealTimers();
    await waitFor(() => expect(result.current.definition.params.canal).toBeTruthy());
    expect(describeApi).toHaveBeenCalledTimes(2);
    expect(describeApi.mock.calls[1][0]).toBe(BREAKOUT);
    expect(result.current.isLoading).toBe(false);
  });

  it('un código que no declara bien da el motivo y conserva el último formulario', async () => {
    const { result, rerender } = renderHook(({ source }) => useStrategyDefinition(source), { initialProps: { source: CROSS } });
    await waitFor(() => expect(result.current.definition).toBeTruthy());
    describeApi.mockRejectedValueOnce(Object.assign(new Error('params.n.type debe ser number, integer, boolean o choice'), { code: 'VALIDATION_ERROR' }));
    rerender({ source: 'module.exports.onBar = () => []; // roto' });
    await waitFor(() => expect(result.current.error?.message).toMatch(/params\.n\.type/));
    expect(result.current.definition.params.mediaRapida).toBeTruthy();
  });
});

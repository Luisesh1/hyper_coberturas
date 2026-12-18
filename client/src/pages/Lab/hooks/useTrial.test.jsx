import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { draftFromApi } from '../lib/draft';
import { initialRunForm } from '../lib/runConfig';
import { useTrial } from './useTrial';

const { backtestingApi } = vi.hoisted(() => ({ backtestingApi: { simulate: vi.fn() } }));
vi.mock('../../../services/api', () => ({ backtestingApi }));

const draft = draftFromApi({ id: 7, name: 'Cruce', assetUniverse: ['BTC'], timeframe: '1h', scriptSource: 'a' });
const runForm = initialRunForm({});
const start = () => renderHook(({ form }) => useTrial(form), { initialProps: { form: draft } });

beforeEach(() => vi.clearAllMocks());

describe('useTrial', () => {
  it('el resultado se queda, y si cambia el código lo dice', async () => {
    backtestingApi.simulate.mockResolvedValue({ metrics: { trades: 2 } });
    const hook = start();
    await act(() => hook.result.current.run(runForm));
    expect(hook.result.current).toMatchObject({ isStale: false, isRunning: false, result: { metrics: { trades: 2 } } });
    hook.rerender({ form: { ...draft, name: 'Otro' } });
    expect(hook.result.current.isStale).toBe(false);
    hook.rerender({ form: { ...draft, scriptSource: 'b' } });
    expect(hook.result.current.isStale).toBe(true);
  });

  it('con dos seguidos solo cuenta el último, aunque el primero llegue después', async () => {
    const finish = [];
    backtestingApi.simulate.mockImplementation(() => new Promise((resolve) => { finish.push(resolve); }));
    const hook = start();
    await act(async () => { hook.result.current.run(runForm); });
    await act(async () => { hook.result.current.run(runForm); });
    await act(async () => finish[1]({ id: 2 }));
    await act(async () => finish[0]({ id: 1 }));
    expect(hook.result.current.result.id).toBe(2);
  });

  it('cancelar suelta la pantalla y una respuesta tardía no aparece', async () => {
    let finish;
    backtestingApi.simulate.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const hook = start();
    await act(async () => { hook.result.current.run(runForm); });
    expect(hook.result.current.isRunning).toBe(true);
    act(() => hook.result.current.stop());
    await act(async () => finish({ id: 1 }));
    expect(hook.result.current).toMatchObject({ isRunning: false, result: null });
  });

  it('un fallo se cuenta y conserva el resultado anterior', async () => {
    backtestingApi.simulate.mockResolvedValueOnce({ id: 1 }).mockRejectedValueOnce(new Error('no compila'));
    const hook = start();
    await act(() => hook.result.current.run(runForm));
    await act(() => hook.result.current.run(runForm));
    expect(hook.result.current.error.message).toBe('no compila');
    expect(hook.result.current.result.id).toBe(1);
  });
});

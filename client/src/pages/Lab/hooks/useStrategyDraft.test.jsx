import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useStrategyDraft } from './useStrategyDraft';

const { strategiesApi } = vi.hoisted(() => ({ strategiesApi: { update: vi.fn(), validateDraft: vi.fn() } }));
vi.mock('../../../services/api', () => ({ strategiesApi }));

const strategy = { id: 7, name: 'Cruce', assetUniverse: ['BTC'], timeframe: '1h', defaultParams: { fast: 9 }, scriptSource: 'module.exports = 1', isActiveDraft: true };
const props = { strategy, onSaved: vi.fn(), addNotification: vi.fn() };
const start = () => renderHook(() => useStrategyDraft(props)).result;
const deferred = () => { let settle; const promise = new Promise((resolve, reject) => { settle = { resolve, reject }; }); return { promise, ...settle }; };

beforeEach(() => vi.clearAllMocks());

describe('useStrategyDraft', () => {
  it('guarda y deja de haber cambios', async () => {
    const hook = start();
    expect(hook.current.isDirty).toBe(false);
    act(() => hook.current.update('name', 'Otro'));
    expect(hook.current.isDirty).toBe(true);
    strategiesApi.update.mockImplementation(async (id, payload) => ({ ...strategy, ...payload }));
    await act(() => hook.current.save());
    expect(strategiesApi.update).toHaveBeenCalledWith(7, expect.objectContaining({ name: 'Otro', defaultParams: { fast: 9 } }));
    expect(hook.current.isDirty).toBe(false);
  });

  it('conserva lo escrito mientras se guardaba', async () => {
    const hook = start();
    const reply = deferred();
    strategiesApi.update.mockReturnValue(reply.promise);
    act(() => hook.current.update('name', 'A'));
    let done;
    act(() => { done = hook.current.save(); });
    act(() => hook.current.update('name', 'AB'));
    await act(async () => { reply.resolve({ ...strategy, name: 'A' }); await done; });
    expect(hook.current.form.name).toBe('AB');
    expect(hook.current.isDirty).toBe(true);
  });

  it('si falla conserva el texto y deja el motivo', async () => {
    const hook = start();
    strategiesApi.update.mockRejectedValue(new Error('el código no compila'));
    act(() => hook.current.update('scriptSource', 'module.exports = ('));
    await act(() => hook.current.save());
    expect(hook.current.saveError.message).toBe('el código no compila');
    expect(hook.current.form.scriptSource).toBe('module.exports = (');
    expect(hook.current.isDirty).toBe(true);
  });

  it('no envía un borrador que no se puede guardar', async () => {
    const hook = start();
    act(() => { hook.current.update('name', ' '); hook.current.update('defaultParams', '{'); });
    await act(() => hook.current.save());
    expect(strategiesApi.update).not.toHaveBeenCalled();
    expect(Object.keys(hook.current.errors)).toEqual(['name', 'defaultParams']);
  });

  it('la comprobación de otro código no se enseña', async () => {
    const hook = start();
    const reply = deferred();
    strategiesApi.validateDraft.mockReturnValue(reply.promise);
    let done;
    act(() => { done = hook.current.runValidation(); });
    act(() => hook.current.update('scriptSource', 'module.exports = 2'));
    await act(async () => { reply.resolve({ signal: { type: 'long' } }); await done; });
    expect(hook.current.validation).toBeNull();
    expect(hook.current.isValidating).toBe(false);
  });

  it('cambiar el nombre no invalida la comprobación, y un fallo se cuenta', async () => {
    const hook = start();
    strategiesApi.validateDraft.mockRejectedValue(new Error('signal no está definido'));
    await act(() => hook.current.runValidation());
    act(() => hook.current.update('name', 'Otro'));
    expect(hook.current.validation.error.message).toBe('signal no está definido');
  });

  it('cargar una versión cambia el código y los parámetros, no el nombre', () => {
    const hook = start();
    act(() => hook.current.loadVersion({ scriptSource: 'module.exports = 3', params: { fast: 12 } }));
    expect(hook.current.form).toMatchObject({ name: 'Cruce', scriptSource: 'module.exports = 3' });
    expect(JSON.parse(hook.current.form.defaultParams)).toEqual({ fast: 12 });
    expect(hook.current.isDirty).toBe(true);
  });
});

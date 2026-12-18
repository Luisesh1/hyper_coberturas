import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readCopies, removeCopy, writeCopy } from '../lib/unsavedCopies';
import { useUnsavedCopy } from './useUnsavedCopy';

const SCOPE = 'bot:7';
const form = (text) => ({ text });
const setup = (extra = {}) => renderHook((props) => useUnsavedCopy(props), { initialProps: { scope: SCOPE, form: form('a'), saved: form('a'), isDirty: false, base: 1, onRecover: vi.fn(), ...extra } });
const dirty = (text, extra = {}) => ({ scope: SCOPE, form: form(text), saved: form('a'), isDirty: true, base: 1, onRecover: vi.fn(), ...extra });
const settle = () => act(() => vi.advanceTimersByTime(500));
const otherTab = (key) => act(() => window.dispatchEvent(new StorageEvent('storage', { key })));
const KEY = `hl_unsaved:1:${SCOPE}`;

describe('copia de lo no guardado', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    localStorage.setItem('hl_token', 't');
    localStorage.setItem('hl_user', JSON.stringify({ id: 1 }));
  });
  afterEach(() => vi.useRealTimers());

  it('dice si se guardó algo después de hacerla', () => {
    writeCopy(1, SCOPE, { id: 'x', at: 1, base: 1, form: form('b') });
    expect(setup({ base: 1 }).result.current).toMatchObject({ offer: { id: 'x' }, isOlder: false });
    expect(setup({ base: 2 }).result.current).toMatchObject({ offer: { id: 'x' }, isOlder: true });
  });

  it('la recuperada conserva de dónde partía hasta que se guarda', () => {
    writeCopy(1, SCOPE, { id: 'x', at: 1, base: 1, form: form('vieja') });
    const hook = setup({ base: 2 });
    act(() => hook.result.current.recover());
    hook.rerender(dirty('vieja', { base: 2 }));
    settle();
    expect(readCopies(1, SCOPE)).toMatchObject([{ base: 1, form: form('vieja') }]);
    hook.rerender(dirty('vieja y más', { base: 2 }));
    settle();
    hook.unmount();
    const again = setup({ base: 2 });
    expect(again.result.current).toMatchObject({ isOlder: true });

    act(() => again.result.current.recover());
    again.rerender(dirty('vieja y más', { base: 2 }));
    again.rerender(dirty('y esto, escrito mientras se guardaba', { base: 3 }));
    settle();
    expect(readCopies(1, SCOPE)).toMatchObject([{ base: 3 }]);
  });

  it('si otra pestaña la borra mientras se escribe, vuelve; si ya se guardó, no', () => {
    const hook = setup();
    hook.rerender(dirty('b'));
    settle();
    const [{ id }] = readCopies(1, SCOPE);
    removeCopy(1, SCOPE, id);
    otherTab('otra cosa');
    expect(readCopies(1, SCOPE)).toEqual([]);
    otherTab(KEY);
    expect(readCopies(1, SCOPE)).toMatchObject([{ id, form: form('b') }]);
    localStorage.removeItem(KEY);
    otherTab(null); // se vació todo
    expect(readCopies(1, SCOPE)).toHaveLength(1);

    hook.rerender({ scope: SCOPE, form: form('b'), saved: form('b'), isDirty: false, base: 2, onRecover: vi.fn() });
    otherTab(KEY);
    expect(readCopies(1, SCOPE)).toEqual([]);
  });

  it('si no está porque ya no caben más, no se pelea con las otras pestañas', () => {
    const hook = setup();
    hook.rerender(dirty('b'));
    settle();
    ['x', 'y', 'z'].forEach((id) => writeCopy(1, SCOPE, { id, at: 1, base: 1, form: form(id) }));
    const before = localStorage.getItem(KEY);
    otherTab(KEY);
    expect(localStorage.getItem(KEY)).toBe(before);
  });

  it('distingue lo que parece una clave de un navegador que no puede guardar', () => {
    const hook = setup();
    hook.rerender(dirty('const clave = "zzz"'));
    settle();
    expect(hook.result.current.failure).toBe('secret');
    hook.rerender(dirty('normal'));
    settle();
    expect(hook.result.current.failure).toBe(null);
    const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('lleno', 'QuotaExceededError'); });
    hook.rerender(dirty('normal 2'));
    settle();
    full.mockRestore();
    expect(hook.result.current.failure).toBe('full');
  });
});

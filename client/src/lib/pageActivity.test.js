import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  IDLE_AFTER_MS, isPageActive, subscribePageActivity, __resetPageActivityForTests,
} from './pageActivity';

describe('pageActivity', () => {
  afterEach(() => {
    vi.useRealTimers();
    __resetPageActivityForTests();
  });

  it('pasa a inactiva sin interacción y vuelve con la siguiente', () => {
    vi.useFakeTimers();
    __resetPageActivityForTests();
    const changes = [];
    const unsubscribe = subscribePageActivity((active) => changes.push(active));
    expect(isPageActive()).toBe(true);

    vi.advanceTimersByTime(IDLE_AFTER_MS + 31_000);
    expect(isPageActive()).toBe(false);
    expect(changes).toEqual([false]);

    window.dispatchEvent(new KeyboardEvent('keydown'));
    expect(isPageActive()).toBe(true);
    expect(changes).toEqual([false, true]);
    unsubscribe();
  });

  it('una pestaña oculta no cuenta como activa', () => {
    __resetPageActivityForTests();
    const spy = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    expect(isPageActive()).toBe(false);
    spy.mockRestore();
  });
});

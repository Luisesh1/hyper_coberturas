import { afterEach, expect, it, vi } from 'vitest';
import { backtestingApi } from './api';

const originalFetch = global.fetch;
afterEach(() => {
  global.fetch = originalFetch;
  vi.useRealTimers();
});

it('simulate espera a otros backtests en pantalla y, al cortar, no manda a refrescar', async () => {
  vi.useFakeTimers();
  global.fetch = vi.fn((_url, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason));
  }));
  const outcome = vi.fn();
  backtestingApi.simulate({}).catch(outcome);
  await vi.advanceTimersByTimeAsync(119_000);
  expect(outcome).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1_000);
  const [error] = outcome.mock.calls[0];
  expect(error.code).toBe('REQUEST_TIMEOUT');
  expect(error.message).toMatch(/2 minutos.*vuelve a ejecutarlo/i);
  expect(error.message).not.toMatch(/refresc/i);
});

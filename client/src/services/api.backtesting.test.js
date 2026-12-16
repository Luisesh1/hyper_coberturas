import { afterEach, expect, it, vi } from 'vitest';
import { backtestingApi } from './api';

const originalFetch = global.fetch;
afterEach(() => {
  global.fetch = originalFetch;
  vi.useRealTimers();
});

it('simulate espera su turno tras otro backtest, pero corta antes que nginx', async () => {
  vi.useFakeTimers();
  global.fetch = vi.fn((_url, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason));
  }));
  const outcome = vi.fn();
  backtestingApi.simulate({}).catch(outcome);
  await vi.advanceTimersByTimeAsync(280_000);
  expect(outcome).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(19_000);
  expect(outcome).toHaveBeenCalledWith(expect.objectContaining({ code: 'REQUEST_TIMEOUT' }));
});

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { strategyGuideApi } from './api';

const originalFetch = global.fetch;
beforeEach(() => {
  global.fetch = vi.fn(async () => new Response(JSON.stringify({ success: true, data: 'ok' })));
});
afterEach(() => { global.fetch = originalFetch; });

it.each([
  [() => strategyGuideApi.get(), 'GET', '/strategy-guide'],
  [() => strategyGuideApi.describe('module.exports.onBar = () => [];'), 'POST', '/strategy-guide/describe', { scriptSource: 'module.exports.onBar = () => [];' }],
])('%s', async (call, method, path, body) => {
  expect(await call()).toBe('ok');
  const [url, options] = global.fetch.mock.calls[0];
  expect([options.method, url]).toEqual([method, `/api${path}`]);
  expect(options.body && JSON.parse(options.body)).toEqual(body);
});

it('describir se puede abortar: el editor solo quiere la última respuesta', async () => {
  global.fetch = vi.fn((_url, { signal }) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason))));
  const controller = new AbortController();
  const pending = strategyGuideApi.describe('x', { signal: controller.signal });
  controller.abort();
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
});

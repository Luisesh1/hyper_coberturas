import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { botsApi, labApi } from './api';

const originalFetch = global.fetch;
beforeEach(() => {
  global.fetch = vi.fn(async () => new Response(JSON.stringify({ success: true, data: 'ok' })));
});
afterEach(() => { global.fetch = originalFetch; });

const CONFIG = { asset: 'BTC' };

it.each([
  [() => labApi.createExperiment({ versionId: 1, config: CONFIG }), 'POST', '/lab/experiments', { versionId: 1, config: CONFIG }],
  [() => labApi.listExperiments(), 'GET', '/lab/experiments'],
  [() => labApi.listExperiments({ strategyId: 3, status: 'pending', cursor: 9 }), 'GET', '/lab/experiments?strategyId=3&status=pending&cursor=9'],
  [() => labApi.getExperiment(4), 'GET', '/lab/experiments/4'],
  [() => labApi.cancelExperiment(4), 'POST', '/lab/experiments/4/cancel', {}],
  [() => labApi.recombineExperiment(4), 'POST', '/lab/experiments/4/recombine', {}],
  [() => labApi.getRun(5), 'GET', '/lab/runs/5'],
  [() => labApi.compareRuns([5, 6]), 'POST', '/lab/runs/compare', { runIds: [5, 6] }],
  [() => labApi.listDecisions(3, { cursor: 8 }), 'GET', '/lab/strategies/3/decisions?cursor=8'],
  [() => labApi.recordDecision(3, { versionId: 1, decision: 'continuar', reason: 'bien' }), 'POST', '/lab/strategies/3/decisions', { versionId: 1, decision: 'continuar', reason: 'bien' }],
  [() => labApi.simulate({ versionId: 1, config: CONFIG }), 'POST', '/lab/simulate', { versionId: 1, config: CONFIG }],
  [() => labApi.approveLive(7, { accountId: 1, sizeUsd: 100, leverage: 2, maxDailyLossUsd: 20, marginMode: 'cross', stopLossPct: null, takeProfitPct: 12, acceptNoStopLoss: true, extra: 1 }), 'POST', '/lab/live-requests/7/approve',
    { accountId: 1, sizeUsd: 100, leverage: 2, maxDailyLossUsd: 20, marginMode: 'cross', stopLossPct: null, takeProfitPct: 12, acceptNoStopLoss: true, confirm: true }],
  [() => labApi.approveLive(7, { accountId: 1, sizeUsd: 100, leverage: 2, maxDailyLossUsd: 20, marginMode: 'isolated', stopLossPct: 5, takeProfitPct: null, waiverReason: 'motivo', password: 'pw' }), 'POST', '/lab/live-requests/7/approve',
    { accountId: 1, sizeUsd: 100, leverage: 2, maxDailyLossUsd: 20, marginMode: 'isolated', stopLossPct: 5, takeProfitPct: null, waiverReason: 'motivo', password: 'pw', confirm: true }],
  [() => labApi.proposeRaise(3, { sizeUsd: 250, leverage: 5, maxDailyLossUsd: 40, extra: 1 }), 'POST', '/lab/bots/3/raise-requests', { sizeUsd: 250, leverage: 5, maxDailyLossUsd: 40 }],
  [() => labApi.approveRaise(8, 'pw'), 'POST', '/lab/live-requests/8/approve-raise', { confirm: true, password: 'pw' }],
  [() => botsApi.activate(3, 99, { password: 'pw' }), 'POST', '/bots/3/activate', { updatedAt: 99, password: 'pw' }],
  [() => botsApi.activate(3, 99, { waiverReason: 'motivo', password: 'pw' }), 'POST', '/bots/3/activate', { updatedAt: 99, waiverReason: 'motivo', password: 'pw' }],
])('%s', async (call, method, path, body) => {
  expect(await call()).toBe('ok');
  const [url, options] = global.fetch.mock.calls[0];
  expect([options.method, url]).toEqual([method, `/api${path}`]);
  expect(options.body && JSON.parse(options.body)).toEqual(body);
});

it('abortar una simulación corta la petición; abortar después no afecta a nada', async () => {
  const done = new AbortController();
  await labApi.simulate({}, { signal: done.signal });
  expect(() => done.abort()).not.toThrow();

  let seen;
  global.fetch = vi.fn((_url, { signal }) => new Promise((_resolve, reject) => {
    seen = signal;
    const fail = () => reject(signal.reason);
    if (signal.aborted) fail();
    signal.addEventListener('abort', fail);
  }));
  const controller = new AbortController();
  const request = labApi.simulate({}, { signal: controller.signal });
  controller.abort();
  await expect(request).rejects.toMatchObject({ name: 'AbortError' });
  expect(seen.aborted).toBe(true);
  await expect(labApi.simulate({}, { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
});

it('una sesión caducada lleva código y estado, como los demás errores', async () => {
  global.fetch = vi.fn(async () => new Response(JSON.stringify({ success: false, error: 'x', code: 'AUTH_ERROR' }), { status: 401 }));
  await expect(labApi.getRun(5)).rejects.toMatchObject({ message: 'Sesión expirada', code: 'AUTH_ERROR', status: 401 });
});

import { configure, render } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { vi } from 'vitest';
import LabPage from '../LabPage';
import { GUIDE, describeSource } from './guide';

// Cada vista se descarga aparte, y con la máquina cargada tarda más del segundo por omisión.
configure({ asyncUtilTimeout: 10_000 });
vi.setConfig({ testTimeout: 30_000 });

const T = 1_780_000_000_000;
const HOUR = 3_600_000;

export const strategy = (extra = {}) => ({
  id: 7, name: 'Cruce de medias', description: 'Cruza dos medias', assetUniverse: ['BTC'], timeframe: '1h',
  defaultParams: { fast: 9 }, scriptSource: 'module.exports.evaluate = () => 1;', isActiveDraft: true, updatedAt: T, ...extra,
});
export const version = (number, parentNumber = number - 1, extra = {}) => ({
  id: 40 + number, strategyId: 7, number, parentVersionId: parentNumber ? 40 + parentNumber : null, changeNote: `Nota ${number}`, createdAt: T + number * HOUR, ...extra,
});
export const metrics = (extra = {}) => ({
  netPnl: 943.2, maxDrawdown: 490, winRate: 37, trades: 94, profitFactor: 1.4, expectancy: 10, feePaid: 42, slippagePaid: 11, undefinedMetrics: {}, ...extra,
});
export const run = (id, extra = {}) => ({
  id, experimentId: id - 300, ordinal: 0, params: {}, status: 'completed', attempts: 1, from: T, to: T + 1000 * HOUR, actualFrom: T, actualTo: T + 1000 * HOUR,
  partial: false, coverage: { warmupBars: 300, missingCandles: 0 }, metrics: metrics(), benchmarks: null, reusedFromRunId: null, error: null, ...extra,
});
export const experiment = (id, extra = {}) => ({
  id, strategyId: 7, versionId: 42, hypothesis: `Idea ${id}`, kind: 'single', status: 'completed', createdAt: T, startedAt: T, finishedAt: T,
  config: { asset: 'BTC', timeframe: '1h', datasource: 'hyperliquid', from: T, to: T + 1000 * HOUR, sizingMode: 'usd', sizeUsd: 100, leverage: 10, marginMode: 'cross', feeBps: 4.5, slippageBps: 2 },
  runs: [run(id + 300)], ...extra,
});
export const operation = (id, pnl, extra = {}) => ({
  id, side: 'long', status: 'closed', qty: 1, entry: { time: T, price: 100, reason: 'cruce' }, exits: [{ time: T + HOUR, price: 100 + pnl, qty: 1, reason: 'inversión', pnl }], stop: [], takeProfit: [], fees: 0, funding: 0, pnl, ...extra,
});
export const fullRun = (id, extra = {}) => ({
  ...run(id), strategyId: 7, versionId: 42, kind: 'single', config: experiment(id - 300).config,
  operations: [operation('a', 20), operation('b', -5)], equitySeries: [{ time: T, value: 0 }, { time: T + 700 * HOUR, value: 600 }, { time: T + 1000 * HOUR, value: 943.2 }], ...extra,
});
export const page = (items, extra = {}) => ({ items, nextCursor: null, queue: { waiting: null }, ...extra });
export const failure = (message, extra = {}) => Object.assign(new Error(message), extra);

export function renderLab(entry) {
  const router = createMemoryRouter([
    { path: '/laboratorio/*', element: <LabPage selectedAsset="BTC" /> }, { path: '*', element: <p>otra pantalla</p> },
  ], { initialEntries: ['/trade', entry], initialIndex: 1 });
  render(<RouterProvider router={router} />);
  return router;
}
/** Lo que pide cualquier estrategia al abrirse. */
export function answerDefaults({ strategiesApi, botsApi, indicatorsApi, labApi, strategyGuideApi }) {
  strategyGuideApi?.get.mockResolvedValue(GUIDE);
  strategyGuideApi?.describe.mockImplementation(async (source) => describeSource(source));
  strategiesApi.list.mockResolvedValue([strategy()]);
  strategiesApi.getById.mockImplementation(async (id) => strategy({ id }));
  strategiesApi.listVersions.mockResolvedValue([version(2), version(1, null)]);
  strategiesApi.getVersion.mockImplementation(async (id) => ({ id, number: id - 40, scriptSource: strategy().scriptSource, params: { fast: 9 }, indicators: [] }));
  strategiesApi.diffVersions.mockResolvedValue({ source: [], params: [], indicators: [] });
  strategiesApi.update.mockImplementation(async (id, payload) => strategy({ id, ...payload }));
  botsApi.list.mockResolvedValue([]);
  botsApi.getConfig?.mockResolvedValue({ parityEnabled: true });
  indicatorsApi.list.mockResolvedValue([]);
  labApi.listExperiments.mockResolvedValue(page([]));
  labApi.getExperiment.mockImplementation(async (id) => experiment(id));
  labApi.getRun.mockImplementation(async (id) => fullRun(id));
  labApi.listDecisions.mockResolvedValue(page([]));
  labApi.getGates?.mockResolvedValue({ ready: false, gates: [] });
  labApi.listShadows?.mockResolvedValue({ items: [], nextCursor: null, activeCount: 0 });
  labApi.getPolicy?.mockResolvedValue({ maxActiveShadows: 5 });
  labApi.listLiveRequests?.mockResolvedValue(page([]));
}

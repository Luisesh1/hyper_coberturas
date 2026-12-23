import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import detailFixture from '../test/fixtures/portfolio-detail.json';
import experimentFixture from '../test/fixtures/portfolio-experiment.json';
import { ExperimentDetail } from './ExperimentDetail';

const api = vi.hoisted(() => ({ labApi: { getPortfolio: vi.fn(), getRun: vi.fn() } }));
vi.mock('../../../services/api', () => api);
const { labApi } = api;

const clone = (value) => JSON.parse(JSON.stringify(value));
const T = 1_780_000_000_000;
const singleRun = { id: 360, experimentId: 60, ordinal: 0, params: {}, status: 'completed', from: T, to: T + 3_600_000_000, actualFrom: T, actualTo: T + 3_600_000_000, partial: false, coverage: {}, metrics: { netPnl: 20, maxDrawdown: 5, winRate: 50, trades: 2, profitFactor: 4, expectancy: 10, feePaid: 1, slippagePaid: 1, undefinedMetrics: {} }, benchmarks: null, reusedFromRunId: null, error: null };
const single = {
  id: 60, strategyId: 7, versionId: 42, hypothesis: null, kind: 'single', status: 'completed', createdAt: T,
  config: { asset: 'BTC', timeframe: '1h', datasource: 'hyperliquid', from: T, to: T + 3_600_000_000, sizingMode: 'usd', sizeUsd: 100, leverage: 10, marginMode: 'cross', feeBps: 4.5, slippageBps: 2 },
  runs: [singleRun],
};
const operation = (id, pnl) => ({ id, side: 'long', status: 'closed', qty: 1, entry: { time: T, price: 100, reason: 'cruce' }, exits: [{ time: T + 3_600_000, price: 100 + pnl, qty: 1, reason: 'inversión', pnl }], stop: [], takeProfit: [], fees: 0, funding: 0, pnl });
const show = (experiment) => render(
  <MemoryRouter>
    <ExperimentDetail experiment={experiment} versionName={() => 'v1'} versionExists decisions={[]} onRelaunch={vi.fn()} onCancel={vi.fn()} onDecide={vi.fn()} onCreateVersion={vi.fn()} />
  </MemoryRouter>,
);

beforeEach(() => {
  labApi.getPortfolio.mockReset().mockResolvedValue(clone(detailFixture));
  labApi.getRun.mockReset().mockResolvedValue({ ...singleRun, config: single.config, operations: [operation('a', 25), operation('b', -5)], equitySeries: [{ time: T, value: 0 }, { time: T + 3_600_000_000, value: 20 }] });
});

describe('ExperimentDetail con una cartera', () => {
  it('enseña el resultado combinado y no la prueba de un activo', async () => {
    show(clone(experimentFixture));
    expect(screen.getByRole('heading', { name: 'Cartera 412 · v1' })).toBeTruthy();
    expect(screen.getByText('BTC, ETH, SOL · 4h · 25% del valor realizado por operación · 3x cruzado · hasta 2 abiertas y 2 en riesgo')).toBeTruthy();
    expect(screen.getByText(/^En 9 días la cuenta habría pasado de \$10,000 a \$9,886/)).toBeTruthy();
    await screen.findByRole('img', { name: /^Del 15 mar 2026/ });
    expect(labApi.getPortfolio).toHaveBeenCalledWith(412, expect.anything());
    expect(labApi.getRun).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Anotar decisión' })).toBeTruthy();
  });

  it('fallida: el motivo de la cartera, no el «La prueba falló» de un activo', () => {
    const failed = { ...clone(experimentFixture), status: 'failed', portfolio: { error: { code: 'VALIDATION_ERROR', message: 'SOL no tiene datos en el periodo común' } } };
    show(failed);
    const alerts = screen.getAllByRole('alert');
    expect(alerts).toHaveLength(1);
    expect(alerts[0].textContent).toMatch(/No se pudo unir el resultado en una cuenta\. SOL no tiene datos en el periodo común/);
  });

  it('una prueba de un activo sigue igual', async () => {
    show(clone(single));
    expect(screen.getByText(/^BTC · 1h/)).toBeTruthy();
    await screen.findByRole('button', { name: 'Ver en el precio' });
    expect(labApi.getRun).toHaveBeenCalledWith(360, expect.anything());
    expect(labApi.getPortfolio).not.toHaveBeenCalled();
  });
});

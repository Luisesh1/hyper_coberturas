import { act, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { answerDefaults, experiment, failure, page, renderLab, run } from './test/mocks';

const api = vi.hoisted(() => {
  const fns = (...names) => Object.fromEntries(names.map((name) => [name, vi.fn()]));
  return {
    strategiesApi: fns('list', 'getById', 'create', 'update', 'remove', 'validateDraft', 'listVersions', 'saveVersion', 'getVersion', 'diffVersions'),
    indicatorsApi: fns('list', 'create', 'update', 'remove'),
    botsApi: fns('list', 'getById', 'getRuns', 'getConfig', 'updateVersion'),
    labApi: fns('listExperiments', 'getExperiment', 'createExperiment', 'cancelExperiment', 'getRun', 'compareRuns', 'listDecisions', 'recordDecision', 'getGates', 'getPolicy', 'listShadows', 'startShadow', 'stopShadow', 'listLiveRequests', 'proposeLive', 'approveLive', 'rejectLive'),
    backtestingApi: fns('simulate'),
    marketApi: fns('getCandles'),
    strategyGuideApi: fns('get', 'describe'),
  };
});
const trading = vi.hoisted(() => ({ listeners: new Set(), addNotification: vi.fn(), accounts: [] }));
vi.mock('../../services/api', () => api);
vi.mock('../../context/TradingContext', () => ({
  useTradingContext: () => ({
    ...trading, wsReady: true, isLoadingAccounts: false, accountsError: '', refreshAccounts: vi.fn(), lastBotEvent: null, defaultAccountId: null,
    addWsListener: trading.add,
  }),
}));
trading.add = (fn) => { trading.listeners.add(fn); return () => trading.listeners.delete(fn); };
vi.mock('../../components/shared/CodeEditor', () => ({
  CodeEditor: ({ label, value, onChange, readOnly }) => <textarea aria-label={label} value={value} readOnly={readOnly} onChange={(event) => onChange?.(event.target.value)} />,
}));
vi.mock('../../components/Backtesting/BacktestChartPanel', () => ({ default: ({ result }) => <div data-testid="chart">{result.candles.length} velas</div> }));

const { labApi } = api;
const send = (message) => act(async () => trading.listeners.forEach((fn) => fn({ type: 'lab_event', event: 'updated', ...message })));

beforeEach(() => {
  Object.values(api).forEach((group) => Object.values(group).forEach((fn) => fn.mockReset()));
  trading.addNotification.mockClear();
  localStorage.clear();
  trading.accounts = [];
  answerDefaults(api);
});

describe('Resultado de una prueba recién terminada', () => {
  it('si no llega el resumen, la franja enseña las cifras del detalle y el resumen se vuelve a pedir', async () => {
    labApi.listExperiments.mockResolvedValue(page([experiment(31, { status: 'running', runs: [run(331, { status: 'running', metrics: null })] })]));
    renderLab('/laboratorio/7/experimentos?prueba=31');
    expect(await screen.findByRole('heading', { name: 'Prueba 31 · v2' })).toBeTruthy();
    // El refresco tras el aviso «terminada» falla, y la lista también.
    labApi.getExperiment.mockRejectedValueOnce(failure('sin red')).mockImplementation(async (id) => experiment(id));
    labApi.listExperiments.mockRejectedValue(failure('sin red'));
    await send({ experiment: { id: 31, strategyId: 7, status: 'completed' }, run: { id: 331, status: 'completed' } });
    const strip = await screen.findByText('Resultado neto');
    await waitFor(() => expect(within(strip.closest('dl')).getByText('+$943.20')).toBeTruthy());
    expect(screen.queryByText('No está en el resultado')).toBeNull();
    // El resumen fallido se reintenta solo.
    await waitFor(() => expect(labApi.getExperiment).toHaveBeenCalledTimes(2), { timeout: 8_000 });
  });
});

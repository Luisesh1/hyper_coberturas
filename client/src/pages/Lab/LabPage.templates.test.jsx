import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GUIDE } from './test/guide';
import { answerDefaults, renderLab, strategy } from './test/mocks';

const api = vi.hoisted(() => {
  const fns = (...names) => Object.fromEntries(names.map((name) => [name, vi.fn()]));
  return {
    strategiesApi: fns('list', 'getById', 'create', 'update', 'remove', 'validateDraft', 'listVersions', 'saveVersion', 'getVersion', 'diffVersions'),
    indicatorsApi: fns('list', 'create', 'update', 'remove'),
    botsApi: fns('list', 'getById', 'getRuns', 'getConfig'),
    labApi: fns('listExperiments', 'getExperiment', 'createExperiment', 'cancelExperiment', 'getRun', 'compareRuns', 'listDecisions', 'recordDecision', 'getSweepParams'),
    backtestingApi: fns('simulate'),
    marketApi: fns('getCandles'),
    strategyGuideApi: fns('get', 'describe'),
  };
});
vi.mock('../../services/api', () => api);
vi.mock('../../context/TradingContext', () => ({
  useTradingContext: () => ({
    addNotification: vi.fn(), accounts: [], wsReady: true, isLoadingAccounts: false, accountsError: '', refreshAccounts: vi.fn(), lastBotEvent: null, defaultAccountId: null, addWsListener: () => () => {},
  }),
}));
vi.mock('../../components/shared/CodeEditor', () => ({
  CodeEditor: ({ label, value, onChange, readOnly }) => <textarea aria-label={label} value={value} readOnly={readOnly} onChange={(event) => onChange?.(event.target.value)} />,
}));

const { strategiesApi, strategyGuideApi, labApi } = api;
const [MA_CROSS, , TWO_TIMEFRAMES] = GUIDE.templates;

beforeEach(() => {
  Object.values(api).forEach((group) => Object.values(group).forEach((fn) => fn.mockReset()));
  localStorage.clear();
  answerDefaults(api);
});

describe('Laboratorio: empezar con una plantilla', () => {
  it('se elige una plantilla v2 y el editor enseña sus parámetros y la guía', async () => {
    let created = null;
    strategiesApi.list.mockResolvedValue([]);
    strategiesApi.listVersions.mockResolvedValue([]);
    strategiesApi.create.mockImplementation(async (payload) => { created = strategy({ id: 9, ...payload }); return created; });
    strategiesApi.getById.mockImplementation(async () => created);
    renderLab('/laboratorio');

    await userEvent.click(await screen.findByRole('button', { name: '+ Nueva estrategia' }));
    const dialog = await screen.findByRole('dialog', { name: 'Nueva estrategia' });
    await userEvent.click(await within(dialog).findByRole('radio', { name: /Dos temporalidades/ }));
    await userEvent.type(within(dialog).getByLabelText('Nombre'), 'Tendencia');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Crear y abrir el código' }));
    await waitFor(() => expect(strategiesApi.create).toHaveBeenCalledWith(expect.objectContaining({ scriptSource: TWO_TIMEFRAMES.scriptSource, defaultParams: {} })));

    // El formulario sale de lo que declara el código.
    expect(await screen.findByText('Entero de 5 a 250 · inicial 50')).toBeTruthy();
    expect(strategyGuideApi.describe).toHaveBeenCalledWith(TWO_TIMEFRAMES.scriptSource, expect.anything());
    const tendencia = screen.getByText('tendencia', { selector: 'b' }).closest('label');
    await userEvent.clear(within(tendencia).getByRole('textbox'));
    await userEvent.type(within(tendencia).getByRole('textbox'), '80');
    expect(screen.getByLabelText('Parámetros (JSON)').value).toMatch(/"tendencia": 80/);
    expect(screen.getByText(/con cambios sin guardar|Cambios sin guardar/)).toBeTruthy();

    await userEvent.click(screen.getByText('Guía para escribir estrategias'));
    expect(await screen.findByRole('heading', { name: 'Igual en la prueba y en real' })).toBeTruthy();
  });
  it('avisa si la estrategia es de 4 h o más y lee las velas de 4 h como tendencia', async () => {
    const saved = strategy({ id: 9, timeframe: '4h', scriptSource: TWO_TIMEFRAMES.scriptSource, defaultParams: {} });
    strategiesApi.list.mockResolvedValue([saved]);
    strategiesApi.getById.mockResolvedValue(saved);
    strategiesApi.listVersions.mockResolvedValue([]);
    renderLab('/laboratorio/9/codigo');
    expect(await screen.findByText(/El código lee velas de 4h y la estrategia es de 4h/)).toBeTruthy();
  });

  it('los parámetros de una prueba de una versión v2 salen de lo que declara su código', async () => {
    const saved = strategy({ id: 7, scriptSource: MA_CROSS.scriptSource, defaultParams: {} });
    strategiesApi.list.mockResolvedValue([saved]);
    strategiesApi.getById.mockResolvedValue(saved);
    strategiesApi.getVersion.mockImplementation(async (id) => ({ id, number: id - 40, scriptSource: MA_CROSS.scriptSource, params: { mediaRapida: 12 }, indicators: [] }));
    labApi.createExperiment.mockImplementation(async () => ({ id: 50, strategyId: 7, kind: 'single', status: 'pending', runs: [] }));
    renderLab('/laboratorio/7/experimentos');
    await userEvent.click(await screen.findByRole('button', { name: 'Nueva prueba' }));
    const dialog = within(await screen.findByRole('dialog'));
    await userEvent.click(await dialog.findByText('Cambiar parámetros solo en esta prueba'));

    expect(await dialog.findByText('Entero de 2 a 100 · inicial 9')).toBeTruthy();
    expect(strategyGuideApi.describe).toHaveBeenCalledWith(MA_CROSS.scriptSource, expect.anything());
    const lados = dialog.getByText('lados', { selector: 'b' }).closest('label');
    expect(lados).toBeTruthy();
    const rapida = dialog.getByText('mediaRapida', { selector: 'b' }).closest('label');
    expect(within(rapida).getByRole('textbox').value).toBe('12');
    await userEvent.clear(within(rapida).getByRole('textbox'));
    await userEvent.type(within(rapida).getByRole('textbox'), '15');
    await userEvent.click(dialog.getByRole('button', { name: 'Probar' }));
    await waitFor(() => expect(labApi.createExperiment).toHaveBeenCalled());
    expect(labApi.createExperiment.mock.calls[0][0].params).toEqual({ mediaRapida: 15 });
  });
});

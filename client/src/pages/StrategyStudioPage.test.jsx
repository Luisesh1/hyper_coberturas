import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import StrategyStudioPage from './StrategyStudio/StrategyStudioPage';

const { strategiesApi, indicatorsApi, backtestingApi, botsApi, addNotification } = vi.hoisted(() => ({
  strategiesApi: {
    list: vi.fn(),
    getById: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    remove: vi.fn(),
    validateDraft: vi.fn(),
    validate: vi.fn(),
    backtest: vi.fn(),
    listVersions: vi.fn(),
    saveVersion: vi.fn(),
    getVersion: vi.fn(),
    diffVersions: vi.fn(),
  },
  botsApi: { list: vi.fn() },
  indicatorsApi: {
    list: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    remove: vi.fn(),
  },
  backtestingApi: {
    simulate: vi.fn(),
  },
  addNotification: vi.fn(),
}));

vi.mock('../services/api', () => ({
  strategiesApi,
  indicatorsApi,
  backtestingApi,
  botsApi,
}));

vi.mock('../context/TradingContext', () => ({
  useTradingContext: () => ({
    addNotification,
  }),
}));

describe('StrategyStudioPage', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    botsApi.list.mockResolvedValue([]);
    strategiesApi.listVersions.mockResolvedValue([]);
    strategiesApi.list.mockResolvedValue([{
      id: 11,
      name: 'Trend Rider',
      description: 'Cruce EMA',
      assetUniverse: ['BTC'],
      timeframe: '15m',
      defaultParams: { fastPeriod: 9, slowPeriod: 21 },
      scriptSource: 'module.exports.evaluate = async () => signal.hold();',
      isActiveDraft: true,
      latestBacktest: {
        summary: { trades: 4, winRate: 75 },
      },
      updatedAt: Date.now(),
    }]);
    indicatorsApi.list.mockResolvedValue([{
      id: 7,
      name: 'Volume Z-Score',
      slug: 'volume-zscore',
      parameterSchema: { defaults: { period: 10 } },
      scriptSource: 'module.exports.compute = function compute() { return []; };',
    }]);
  });

  it('carga estrategias e indicadores y muestra los paneles principales', async () => {
    render(
      <MemoryRouter>
        <StrategyStudioPage />
      </MemoryRouter>
    );

    expect(await screen.findByText('Trend Rider')).toBeTruthy();
    expect(screen.getByText('@volume-zscore')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Validar' })).toBeTruthy();
    expect(screen.getAllByRole('button', { name: 'Backtest' }).length).toBeGreaterThan(0);
  });

  it('ejecuta validacion y backtest de la estrategia seleccionada', async () => {
    strategiesApi.validateDraft.mockResolvedValue({
      asset: 'BTC',
      timeframe: '15m',
      signal: { type: 'long' },
      diagnostics: { candles: 250 },
    });
    backtestingApi.simulate.mockResolvedValue({
      config: {
        strategyId: 11,
        strategyMode: 'draft',
        strategyName: 'Trend Rider',
        asset: 'BTC',
        timeframe: '15m',
        params: { fastPeriod: 9, slowPeriod: 21 },
        limit: 300,
      },
      metrics: { trades: 8, winRate: 62.5, netPnl: 12.5, maxDrawdown: 4.2, profitFactor: 1.9, expectancy: 1.56 },
      trades: [{ side: 'long', entryPrice: 100, exitPrice: 105, pnl: 5, entryTime: 1, reason: 'signal_close' }],
      signals: [{ closeTime: Date.now(), type: 'long', action: 'open_long', price: 101 }],
      equitySeries: [{ time: 1, value: 0 }, { time: 2, value: 5 }],
      drawdownSeries: [{ time: 1, value: 0 }, { time: 2, value: 0.5 }],
      assumptions: { entryMode: 'close_with_slippage' },
      benchmarks: {},
    });

    render(
      <MemoryRouter>
        <StrategyStudioPage />
      </MemoryRouter>
    );
    await screen.findByText('Trend Rider');
    await userEvent.click(screen.getByRole('button', { name: /Trend Rider/i }));

    await userEvent.click(screen.getByRole('button', { name: 'Validar' }));
    await waitFor(() => expect(strategiesApi.validateDraft).toHaveBeenCalledWith(expect.objectContaining({
      strategyId: 11,
      draftStrategy: expect.objectContaining({ name: 'Trend Rider' }),
    })));
    expect(await screen.findByText('Señal')).toBeTruthy();
    expect(screen.getAllByText('long').length).toBeGreaterThan(0);

    await userEvent.click(screen.getAllByRole('button', { name: 'Backtest' })[0]);
    await waitFor(() => expect(backtestingApi.simulate).toHaveBeenCalledWith(expect.objectContaining({
      strategyId: 11,
      draftStrategy: expect.objectContaining({ name: 'Trend Rider' }),
    })));
    expect(await screen.findByText('8 operaciones')).toBeTruthy();
    expect(screen.getAllByText('Backtest con el borrador').length).toBeGreaterThan(0);
  });

  it('avisa en pantalla mientras espera el backtest', async () => {
    let finish;
    backtestingApi.simulate.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    render(<MemoryRouter><StrategyStudioPage /></MemoryRouter>);
    await userEvent.click(await screen.findByRole('button', { name: /Trend Rider/i }));
    expect(screen.queryByRole('status')).toBeNull();

    await userEvent.click(screen.getByRole('button', { name: 'Backtest' }));
    expect(screen.getByRole('status').textContent).toMatch(/calculando el backtest/i);

    finish({ metrics: { trades: 3 } });
    expect(await screen.findByText('3 operaciones')).toBeTruthy();
    expect(screen.queryByRole('status')).toBeNull();
  });

  const open = async () => {
    render(<MemoryRouter><StrategyStudioPage /></MemoryRouter>);
    await userEvent.click(await screen.findByRole('button', { name: /Trend Rider/i }));
  };
  const bot = (extra) => ({ id: 21, strategyId: 11, asset: 'BTC', status: 'paused', version: { id: 5, number: 1 }, ...extra });

  it('al guardar una estrategia con bots explica que siguen con su versión', async () => {
    botsApi.list.mockResolvedValue([bot()]);
    strategiesApi.update.mockImplementation(async (id, payload) => ({ id, ...payload }));
    await open();
    expect(screen.queryByText(/Los bots siguen con su versión/)).toBeNull();
    await userEvent.type(screen.getByLabelText(/Nombre/), ' 2');
    await userEvent.click(screen.getByRole('button', { name: 'Guardar' }));
    expect(await screen.findByText('Los bots siguen con su versión. Actualízalos cuando quieras aplicar los cambios.')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Ver los bots' }).getAttribute('href')).toBe('/bots');
  });

  it('sin bots no habla de ellos', async () => {
    strategiesApi.update.mockImplementation(async (id, payload) => ({ id, ...payload }));
    await open();
    await userEvent.click(screen.getByRole('button', { name: 'Guardar' }));
    await waitFor(() => expect(addNotification).toHaveBeenCalledWith('success', expect.stringContaining('guardada')));
    expect(screen.queryByText(/Los bots siguen/)).toBeNull();
  });

  it('archiva tras confirmar y nunca dice eliminar', async () => {
    strategiesApi.remove.mockResolvedValue({ archived: true });
    await open();
    expect(screen.queryByRole('button', { name: 'Eliminar' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Archivar' }));
    const dialog = screen.getByRole('dialog', { name: 'Archivar estrategia' });
    expect(dialog.textContent).not.toMatch(/eliminar/i);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Archivar' }));
    await waitFor(() => expect(strategiesApi.remove).toHaveBeenCalledWith(11));
  });

  it('con un bot activo no se puede archivar y dice cuál es', async () => {
    botsApi.list.mockResolvedValue([bot({ status: 'active' })]);
    await open();
    expect(screen.getByRole('button', { name: 'Archivar' }).disabled).toBe(true);
    expect(screen.getByText(/La usa un bot activo \(#21\)/)).toBeTruthy();
  });

  it('guarda una versión: primero el borrador, y si falla conserva la nota para reintentar', async () => {
    strategiesApi.update.mockImplementation(async (id, payload) => ({ id, ...payload }));
    strategiesApi.listVersions.mockResolvedValue([{ id: 5, number: 1, createdAt: 1 }]);
    strategiesApi.saveVersion
      .mockRejectedValueOnce(new Error('El ejecutor de estrategias no está disponible'))
      .mockResolvedValueOnce({ id: 6, number: 2 });
    await open();
    await userEvent.type(screen.getByLabelText(/Nombre/), ' 2');
    await userEvent.click(screen.getByRole('button', { name: 'Guardar versión' }));
    const dialog = screen.getByRole('dialog');
    await userEvent.type(within(dialog).getByLabelText(/Qué cambia/), 'Stop más amplio');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Guardar versión' }));
    expect((await within(dialog).findByRole('alert')).textContent).toMatch(/no está disponible/);
    expect(within(dialog).getByLabelText(/Qué cambia/).value).toBe('Stop más amplio');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Reintentar' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(strategiesApi.update).toHaveBeenCalledTimes(1);
    expect(strategiesApi.saveVersion).toHaveBeenLastCalledWith(11, { parentVersionId: 5, changeNote: 'Stop más amplio' });
    expect(addNotification).toHaveBeenCalledWith('success', expect.stringContaining('v2'));
  });

  it('si el contenido ya era una versión, lo dice', async () => {
    strategiesApi.listVersions.mockResolvedValue([{ id: 5, number: 1, createdAt: 1 }]);
    strategiesApi.saveVersion.mockResolvedValue({ id: 5, number: 1 });
    await open();
    await userEvent.click(screen.getByRole('button', { name: 'Guardar versión' }));
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Guardar versión' }));
    await waitFor(() => expect(addNotification).toHaveBeenCalledWith('info', expect.stringMatching(/ya estaba guardado como v1/)));
  });

  it('cambiar de estrategia con texto sin guardar pregunta antes', async () => {
    await open();
    await userEvent.type(screen.getByLabelText(/Nombre/), ' 2');
    await userEvent.click(screen.getByRole('button', { name: 'Nueva estrategia' }));
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancelar' }));
    expect(screen.getByLabelText(/Nombre/).value).toBe('Trend Rider 2');
  });

  it('eliminar un indicador sí pide confirmación', async () => {
    render(<MemoryRouter><StrategyStudioPage /></MemoryRouter>);
    await userEvent.click(await screen.findByRole('button', { name: /@volume-zscore/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Eliminar' }));
    expect(screen.getByRole('dialog', { name: 'Eliminar indicador' })).toBeTruthy();
  });

  it('el aviso de los bots no sale en otra estrategia abierta mientras se guardaba', async () => {
    const [first] = await strategiesApi.list();
    strategiesApi.list.mockResolvedValue([first, { ...first, id: 12, name: 'Otra' }]);
    botsApi.list.mockResolvedValue([bot(), bot({ id: 22, strategyId: 12 })]);
    let finish;
    strategiesApi.update.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    await open();
    await userEvent.click(screen.getByRole('button', { name: 'Guardar' }));
    await userEvent.click(screen.getByRole('button', { name: /^Otra/ }));
    finish(first);
    await waitFor(() => expect(addNotification).toHaveBeenCalledWith('success', expect.stringContaining('guardada')));
    expect(screen.queryByText(/Los bots siguen/)).toBeNull();
  });
});

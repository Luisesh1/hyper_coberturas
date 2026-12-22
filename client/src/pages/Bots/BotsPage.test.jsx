import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, Link, RouterProvider, useLocation } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import BotsPage from './BotsPage';
import { buildBot, buildRun } from './test/fixtures';

const { botsApi, strategiesApi, labApi, addNotification, trading } = vi.hoisted(() => ({
  trading: { accounts: [], accountsError: '', refreshAccounts: vi.fn() },
  botsApi: {
    list: vi.fn(),
    getById: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    remove: vi.fn(),
    duplicate: vi.fn(),
    activate: vi.fn(),
    pause: vi.fn(),
    stop: vi.fn(),
    updateVersion: vi.fn(),
    getRuns: vi.fn(),
    getConfig: vi.fn(),
  },
  strategiesApi: {
    list: vi.fn(),
  },
  labApi: { listExperiments: vi.fn(), proposeRaise: vi.fn(), approveRaise: vi.fn() },
  addNotification: vi.fn(),
}));

vi.mock('../../services/api', () => ({
  botsApi,
  strategiesApi,
  labApi,
}));

vi.mock('../../context/TradingContext', () => ({
  useTradingContext: () => ({
    ...trading,
    defaultAccountId: 1,
    isLoadingAccounts: false,
    lastBotEvent: null,
    addNotification,
  }),
}));

const account = (id, alias, purpose, isDefault = false) => ({
  id, alias, purpose, isDefault, address: `0x${String(id).padStart(40, '0')}`, shortAddress: `0x…${id}`, balanceUsd: 1234,
});
function Where() {
  return <><output data-testid="url">{useLocation().search}</output><Link to="?bot=99">ir al 99</Link></>;
}
const renderPage = (entry = '/laboratorio/bots') => {
  const router = createMemoryRouter([
    { path: '/laboratorio/bots', element: <><BotsPage selectedAsset="BTC" /><Where /></> }, { path: '*', element: <p>otra pantalla</p> },
  ], { initialEntries: ['/', entry], initialIndex: 1 });
  render(<RouterProvider router={router} />);
  return router;
};
const openBot = async () => userEvent.click(await screen.findByRole('button', { name: /#21 · BTC/i }));

describe('BotsPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    trading.accounts = [account(1, 'Cuenta Alpha', 'bots', true)];
    trading.accountsError = '';
    botsApi.getById.mockImplementation(async (id) => (await botsApi.list()).find((bot) => bot.id === id));
    botsApi.getConfig.mockResolvedValue({ parityEnabled: true });
    strategiesApi.list.mockResolvedValue([{
      id: 11,
      name: 'Trend Rider',
      timeframe: '15m',
      assetUniverse: ['SOL'],
    }]);
    labApi.listExperiments.mockResolvedValue({ items: [], nextCursor: null });
    botsApi.list.mockResolvedValue([buildBot()]);
    botsApi.getRuns.mockResolvedValue([
      buildRun(),
      buildRun({
        id: 2,
        action: 'market_data_failed',
        status: 'error',
        signal: null,
        details: { message: 'Sin velas', actionTaken: 'Reintento programado' },
      }),
    ]);
  });

  it('carga bots y muestra el historial de ejecuciones', async () => {
    renderPage();

    expect(await screen.findByText(/#21 · BTC/)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: /#21 · BTC/i }));
    expect(screen.getByRole('heading', { name: /#21 · Trend Rider v2/ })).toBeTruthy();
    expect(await screen.findByText(/^hold$/)).toBeTruthy();
  });

  it('activa el bot seleccionado y refresca su estado', async () => {
    const active = buildBot({ status: 'active' });
    botsApi.activate.mockResolvedValue(active);
    botsApi.list.mockResolvedValueOnce([buildBot()]).mockResolvedValue([active]);
    botsApi.getById.mockResolvedValue(buildBot());

    renderPage();
    await screen.findByText(/#21 · BTC/);
    await userEvent.click(screen.getByRole('button', { name: /#21 · BTC/i }));

    await userEvent.click(screen.getByRole('button', { name: 'Activar' }));
    // Sin la contraseña no se puede confirmar; no se guarda en ningún sitio.
    const go = await screen.findByRole('button', { name: 'Operar con dinero real' });
    expect(go.disabled).toBe(true);
    await userEvent.type(screen.getByLabelText('Tu contraseña'), 'secreta');
    await userEvent.click(go);
    await waitFor(() => expect(botsApi.activate).toHaveBeenCalledWith(21, 1710000000000, { password: 'secreta' }));
    expect(JSON.stringify({ ...sessionStorage, ...localStorage })).not.toContain('secreta');
    expect(await screen.findByRole('button', { name: 'Pausar' })).toBeTruthy();
  });

  it('mientras se abre un bot enlazado no hay un formulario donde perder lo escrito', async () => {
    let finish;
    botsApi.list.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    renderPage('/laboratorio/bots?bot=21');

    expect(screen.queryByLabelText(/Monto en USD/)).toBeNull();
    expect(screen.queryByText('Nuevo bot')).toBeNull();

    finish([buildBot()]);
    expect(await screen.findByLabelText(/Monto en USD/)).toBeTruthy();
    expect(screen.getByRole('heading', { name: /#21 · Trend Rider v2/ })).toBeTruthy();
  });

  it('permite filtrar el historial para ver solo errores', async () => {
    renderPage();

    expect(await screen.findByText(/#21 · BTC/)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: /#21 · BTC/i }));
    expect(await screen.findByText('market_data_failed')).toBeTruthy();

    await userEvent.click(screen.getByRole('button', { name: 'Solo errores' }));

    expect(screen.queryByText('hold')).toBeFalsy();
    expect(screen.getByText('market_data_failed')).toBeTruthy();
    expect(screen.getByText('Sin velas')).toBeTruthy();
  });

  it('notifica el error cuando falla la carga inicial', async () => {
    botsApi.list.mockRejectedValue(new Error('backend caido'));

    renderPage();

    await waitFor(() => expect(addNotification).toHaveBeenCalledWith('error', expect.stringMatching(/backend caido/i)));
  });

  it('el selector de cuenta no ofrece cuentas de coberturas y lo explica', async () => {
    trading.accounts = [account(1, 'Cuenta LP', 'hedge', true), account(2, 'Robots', 'bots'), account(3, 'Reserva', null)];
    renderPage('/laboratorio/bots?bot=nuevo');
    await screen.findByText(/#21 · BTC/);
    expect(screen.getByText(/Una cuenta de coberturas no puede usarla un bot: Hyperliquid mantiene una sola posición por activo y se mezclarían\./)).toBeTruthy();
    const trigger = screen.getByRole('button', { name: /Cuenta Hyperliquid/ });
    expect(trigger.textContent).not.toContain('Cuenta LP');
    await userEvent.click(trigger);
    expect(within(screen.getByRole('listbox')).getAllByRole('option').map((o) => o.textContent)).toEqual([
      expect.stringContaining('Robots'), expect.stringContaining('Reserva'),
    ]);
    expect(screen.queryByRole('option', { name: /Cuenta LP/ })).toBeNull();
  });

  it('sin cuentas para bots dice qué hacer', async () => {
    trading.accounts = [account(1, 'Cuenta LP', 'hedge', true)];
    renderPage('/laboratorio/bots?bot=nuevo');
    expect(await screen.findByText(/No tienes ninguna cuenta para bots/)).toBeTruthy();
  });

  it('avisa de la cuenta mixta en la lista y en la ficha, y no enseña el motivo interno', async () => {
    trading.accounts = [account(1, 'Cuenta Alpha', 'hedge', true)];
    const bot = buildBot({ status: 'paused', runtime: { state: 'paused_by_system', systemPauseReason: 'mixed_account' } });
    botsApi.list.mockResolvedValue([bot]);
    renderPage();
    const item = await screen.findByRole('button', { name: /#21 · BTC/i });
    expect(item.textContent).toContain('Cuenta compartida con coberturas');
    await openBot();
    expect(screen.getByText('Cuenta compartida con coberturas. Nadie gestiona las posiciones abiertas de este bot: revísalas.')).toBeTruthy();
    expect(document.body.textContent).not.toContain('mixed_account');
  });

  it('actualiza el bot tras confirmar y recarga su ficha', async () => {
    botsApi.list.mockResolvedValue([buildBot({ status: 'paused', hasPendingChanges: true })]);
    botsApi.updateVersion.mockResolvedValue(buildBot({ status: 'paused', version: { id: 6, number: 3 } }));
    renderPage();
    await openBot();
    await userEvent.click(screen.getByRole('button', { name: 'Actualizar bot' }));
    const dialog = screen.getByRole('dialog');
    expect(botsApi.updateVersion).not.toHaveBeenCalled();
    await userEvent.click(dialog.querySelectorAll('button')[1]);
    await waitFor(() => expect(botsApi.updateVersion).toHaveBeenCalledWith(21));
    expect(addNotification).toHaveBeenCalledWith('success', expect.stringContaining('v3'));
  });

  it('un bot de la ejecución anterior avisa de lo que cambia antes de actualizarlo, y solo entonces lo pide', async () => {
    botsApi.list.mockResolvedValue([buildBot({ status: 'paused', hasPendingChanges: true, executionProfile: 'legacy' })]);
    botsApi.updateVersion.mockResolvedValue(buildBot({ status: 'paused', version: { id: 6, number: 3 }, executionProfile: 'parity' }));
    renderPage();
    await openBot();
    await userEvent.click(screen.getByRole('button', { name: 'Actualizar bot' }));
    const dialog = screen.getByRole('dialog');
    expect(dialog.textContent).toContain('ejecución anterior');
    expect(dialog.textContent).toContain('salidas parciales');
    expect(dialog.textContent).toContain('precio medio');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancelar' }));
    expect(botsApi.updateVersion).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Actualizar bot' }));
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /pasar a la nueva/ }));
    await waitFor(() => expect(botsApi.updateVersion).toHaveBeenCalledWith(21, { acceptParity: true }));
  });

  it('guardar un bot de la ejecución anterior lo avisa en el formulario y pide confirmarlo', async () => {
    botsApi.list.mockResolvedValue([buildBot({ status: 'paused', executionProfile: 'legacy' })]);
    botsApi.update.mockResolvedValue(buildBot({ status: 'paused', executionProfile: 'parity' }));
    renderPage();
    await openBot();
    expect(screen.getByText(/Al guardarlo pasará a la nueva/)).toBeTruthy();
    await userEvent.selectOptions(screen.getByLabelText('Tamaño'), 'pct_equity');
    await userEvent.type(screen.getByLabelText(/% del capital \*/), '5');
    await userEvent.click(screen.getByRole('button', { name: 'Guardar cambios' }));
    const dialog = screen.getByRole('dialog');
    expect(botsApi.update).not.toHaveBeenCalled();
    await userEvent.click(within(dialog).getByRole('button', { name: /pasar a la nueva/ }));
    await waitFor(() => expect(botsApi.update).toHaveBeenCalled());
    expect(botsApi.update.mock.calls[0][1]).toMatchObject({ acceptParity: true, sizingMode: 'pct_equity', pctEquity: 5 });
  });

  it('con la ejecución nueva apagada en el servidor no ofrece «% del capital» ni dice que los bots nuevos la usan', async () => {
    botsApi.getConfig.mockResolvedValue({ parityEnabled: false });
    botsApi.list.mockResolvedValue([buildBot({ status: 'paused', executionProfile: 'legacy' })]);
    renderPage('/laboratorio/bots?bot=nuevo');
    await screen.findByLabelText('Tamaño');
    await waitFor(() => expect(botsApi.getConfig).toHaveBeenCalled());
    const options = () => [...screen.getByLabelText('Tamaño').querySelectorAll('option')].map(({ value }) => value);
    expect(options()).toEqual(['usd']);
    expect(screen.queryByText(/Los bots nuevos usan la ejecución nueva/)).toBeNull();
  });

  it('si no se sabe si está encendida (falla la consulta), tampoco lo ofrece', async () => {
    botsApi.getConfig.mockRejectedValue(new Error('sin red'));
    botsApi.list.mockResolvedValue([]);
    renderPage('/laboratorio/bots?bot=nuevo');
    await screen.findByLabelText('Tamaño');
    await waitFor(() => expect(botsApi.getConfig).toHaveBeenCalled());
    expect([...screen.getByLabelText('Tamaño').querySelectorAll('option')].map(({ value }) => value)).toEqual(['usd']);
    expect(screen.queryByText(/Los bots nuevos usan la ejecución nueva/)).toBeNull();
  });

  it('encendida, sí: el bot nuevo puede usar «% del capital» y lo dice', async () => {
    botsApi.list.mockResolvedValue([]);
    renderPage('/laboratorio/bots?bot=nuevo');
    await screen.findByText(/Los bots nuevos usan la ejecución nueva/);
    expect([...screen.getByLabelText('Tamaño').querySelectorAll('option')].map(({ value }) => value)).toEqual(['usd', 'pct_equity']);
  });

  it('apagada, un bot que ya usa «% del capital» lo sigue enseñando tal cual', async () => {
    botsApi.getConfig.mockResolvedValue({ parityEnabled: false });
    botsApi.list.mockResolvedValue([buildBot({ status: 'paused', executionProfile: 'parity', sizingMode: 'pct_equity', pctEquity: 5 })]);
    renderPage();
    await openBot();
    await waitFor(() => expect(botsApi.getConfig).toHaveBeenCalled());
    expect(screen.getByLabelText('Tamaño').value).toBe('pct_equity');
    expect(screen.getByLabelText(/% del capital \*/).value).toBe('5');
  });

  it('un bot de la ejecución nueva se guarda sin preguntar', async () => {
    botsApi.list.mockResolvedValue([buildBot({ status: 'paused', executionProfile: 'parity' })]);
    botsApi.update.mockResolvedValue(buildBot({ status: 'paused', executionProfile: 'parity' }));
    renderPage();
    await openBot();
    expect(screen.queryByText(/Al guardarlo pasará a la nueva/)).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Guardar cambios' }));
    await waitFor(() => expect(botsApi.update).toHaveBeenCalled());
    expect(botsApi.update.mock.calls[0][1].acceptParity).toBeUndefined();
  });

  it('si el servidor rechaza una acción, el motivo se queda en la ficha y no se pierden los ajustes', async () => {
    botsApi.list.mockResolvedValue([buildBot({ status: 'paused' })]);
    renderPage();
    botsApi.duplicate.mockRejectedValue(new Error('Hay una posición LONG abierta en BTC que no abrió este bot'));
    await openBot();
    const size = screen.getByLabelText(/Monto/);
    await userEvent.clear(size);
    await userEvent.type(size, '77');
    await userEvent.click(screen.getByRole('button', { name: 'Duplicar' }));
    expect((await screen.findByRole('alert')).textContent).toContain('que no abrió este bot');
    expect(screen.getByLabelText(/Monto/).value).toBe('77');
  });

  it('archiva tras confirmar', async () => {
    botsApi.list.mockResolvedValue([buildBot({ status: 'stopped' })]);
    botsApi.remove.mockResolvedValue({ removed: true });
    renderPage();
    await openBot();
    await userEvent.click(screen.getByRole('button', { name: 'Archivar' }));
    const dialog = screen.getByRole('dialog', { name: /Archivar bot/ });
    expect(dialog.textContent).toMatch(/historial se conserva/);
    expect(dialog.textContent).not.toMatch(/eliminar/i);
    await userEvent.click(dialog.querySelectorAll('button')[1]);
    await waitFor(() => expect(botsApi.remove).toHaveBeenCalledWith(21));
    await waitFor(() => expect(screen.getByTestId('url').textContent).toBe(''));
  });

  it('la ficha abierta vive en la URL: recargar la conserva y «Bots» vuelve a la lista', async () => {
    renderPage('/laboratorio/bots?bot=21');
    expect(await screen.findByRole('heading', { name: /#21/ })).toBeTruthy();
    await userEvent.click(screen.getByLabelText(/Volver a la lista/));
    expect(screen.getByTestId('url').textContent).toBe('');
  });

  it('abrir otro bot con cambios sin guardar pregunta antes', async () => {
    botsApi.list.mockResolvedValue([buildBot(), buildBot({ id: 22, asset: 'ETH' })]);
    renderPage();
    await openBot();
    await userEvent.type(screen.getByLabelText(/Monto/), '5');
    await userEvent.click(screen.getByRole('button', { name: /#22 · ETH/ }));
    const dialog = screen.getByRole('dialog');
    await userEvent.click(dialog.querySelectorAll('button')[0]);
    expect(screen.getByTestId('url').textContent).toBe('?bot=21');
  });

  const paused = (extra) => buildBot({ status: 'paused', sizeUsd: 1000, leverage: 5, ...extra });

  it('el botón «atrás» del navegador también pregunta antes de perder los ajustes', async () => {
    const router = renderPage('/laboratorio/bots?bot=21');
    await userEvent.type(await screen.findByLabelText(/Monto en USD/), '5');
    await act(() => router.navigate(-1));
    expect(await screen.findByRole('dialog', { name: 'Hay cambios sin guardar' })).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Seguir aquí' }));
    expect(screen.getByLabelText(/Monto en USD/).value).toMatch(/5$/);
  });

  it('un bot nuevo desde una estrategia ya la trae elegida, y sin tocar nada no pregunta al salir', async () => {
    labApi.listExperiments.mockResolvedValue({ items: [{ id: 31, runs: [{ metrics: { netPnl: 9.4, trades: 12, winRate: 50 } }] }], nextCursor: null });
    const router = renderPage('/laboratorio/bots?bot=nuevo&estrategia=11');
    await waitFor(() => expect(screen.getByLabelText(/Estrategia/).value).toBe('11'));
    expect(screen.getByLabelText('Activo').value).toBe('SOL');
    expect((await screen.findByRole('link', { name: 'Prueba 31' })).getAttribute('href')).toBe('/laboratorio/11/experimentos?prueba=31');
    await act(() => router.navigate('/fuera'));
    expect(screen.getByText('otra pantalla')).toBeTruthy();
  });

  it('con ajustes sin guardar no se puede reanudar: operaría con los guardados', async () => {
    botsApi.list.mockResolvedValue([paused()]);
    renderPage();
    await openBot();
    const size = screen.getByLabelText(/Monto/);
    await userEvent.clear(size);
    await userEvent.type(size, '50');
    const resume = screen.getByRole('button', { name: 'Reanudar' });
    expect(resume.disabled).toBe(true);
    expect(screen.getByText('Guarda o descarta los cambios antes de activarlo.')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Descartar cambios' }));
    expect(screen.getByLabelText(/Monto/).value).toBe('1000');
    expect(resume.disabled).toBe(false);
    expect(botsApi.activate).not.toHaveBeenCalled();
  });

  describe('si la configuración se guardó desde otro sitio', () => {
    const size = () => screen.getByLabelText(/Monto en USD/);
    const press = async (name) => userEvent.click(await screen.findByRole('button', { name }));
    beforeEach(() => {
      localStorage.clear();
      localStorage.setItem('hl_token', 't');
      localStorage.setItem('hl_user', JSON.stringify({ id: 1 }));
      strategiesApi.list.mockResolvedValue([{ id: 11, name: 'Trend Rider', timeframe: '15m', assetUniverse: ['SOL'] }]);
      botsApi.update.mockReset().mockImplementation(async (id, payload) => buildBot({ ...payload, status: 'paused', updatedAt: 50 }));
    });

    it('no la pisa: se elige, y lo escrito se puede recuperar', async () => {
      botsApi.list.mockResolvedValue([buildBot({ status: 'paused', sizeUsd: 100 })]);
      renderPage('/laboratorio/bots?bot=21');
      await userEvent.type(await screen.findByLabelText(/Monto en USD/), '5');
      botsApi.list.mockResolvedValue([buildBot({ status: 'paused', sizeUsd: 100, leverage: 3, updatedAt: 30 })]);
      await press('Guardar cambios');
      expect((await screen.findByRole('alert')).textContent).toMatch(/desde otro sitio/);
      expect(botsApi.update).not.toHaveBeenCalled();
      await press('Cargar lo guardado');
      await waitFor(() => expect(screen.getByLabelText('Apalancamiento').value).toBe('3'));
      expect(size().value).toBe('100');
      await press('Recuperar');
      expect(size().value).toBe('1005');
      await press('Guardar cambios');
      await waitFor(() => expect(botsApi.update).toHaveBeenCalledWith(21, expect.objectContaining({ sizeUsd: 1005, expectedUpdatedAt: 30 })));
    });

    it('guardar lo mío lo guarda igualmente', async () => {
      botsApi.list.mockResolvedValue([buildBot({ status: 'paused', sizeUsd: 100 })]);
      renderPage('/laboratorio/bots?bot=21');
      await userEvent.type(await screen.findByLabelText(/Monto en USD/), '5');
      botsApi.list.mockResolvedValue([buildBot({ status: 'paused', sizeUsd: 100, leverage: 3, updatedAt: 30 })]);
      await press('Guardar cambios');
      await press('Guardar lo mío');
      await waitFor(() => expect(botsApi.update).toHaveBeenCalledWith(21, expect.objectContaining({ sizeUsd: 1005, leverage: 10 })));
      expect(botsApi.update.mock.calls[0][1]).not.toHaveProperty('expectedUpdatedAt');
    });

    it('pausar o evaluar cambia la fecha del bot, no su configuración: se guarda sin preguntar', async () => {
      botsApi.list.mockResolvedValue([buildBot({ status: 'active', sizeUsd: 100 })]);
      const paused = buildBot({ status: 'paused', sizeUsd: 100, updatedAt: 1710000099999 });
      botsApi.pause.mockResolvedValue(paused);
      renderPage('/laboratorio/bots?bot=21');
      await userEvent.type(await screen.findByLabelText(/Monto en USD/), '5');
      botsApi.list.mockResolvedValue([paused]);
      await press('Pausar');
      await press('Guardar cambios');
      await waitFor(() => expect(botsApi.update).toHaveBeenCalledWith(21, expect.objectContaining({ sizeUsd: 1005, expectedUpdatedAt: paused.updatedAt })));
    });

    it('una copia de antes de ese cambio lo dice; la de antes de una pausa, no', async () => {
      const open = async (bot) => {
        botsApi.list.mockResolvedValue([buildBot({ status: 'paused', sizeUsd: 100, ...bot })]);
        renderPage('/laboratorio/bots?bot=21');
        await screen.findByLabelText(/Monto en USD/);
      };
      await open();
      await userEvent.type(size(), '5');
      cleanup();
      await open({ updatedAt: 1710000099999 });
      await screen.findByText(/que no se guardaron/);
      expect(screen.queryByText(/Después se guardaron otros/)).toBeNull();
      cleanup();
      await open({ leverage: 3 });
      expect(await screen.findByText(/Después se guardaron otros/)).toBeTruthy();
    });
  });

  it('con la ejecución nueva y una estrategia v2, el diálogo dice que el importe es el tope de la estrategia', async () => {
    const v2 = { id: 9, number: 2, contract: 'v2' };
    botsApi.list.mockResolvedValue([paused({ executionProfile: 'parity', version: v2 })]);
    botsApi.getById.mockResolvedValue(paused({ executionProfile: 'parity', sizeUsd: 1200, version: v2 }));
    renderPage();
    await openBot();
    await userEvent.click(screen.getByRole('button', { name: 'Reanudar' }));
    const dialog = await screen.findByRole('dialog', { name: /Reanudar bot #21/ });
    expect(dialog.textContent).toContain('La estrategia puede operar hasta $1,200.00 por operación, nunca más.');
  });

  it('con una estrategia del formato anterior no promete el tope: su multiplicador puede pasarlo', async () => {
    for (const version of [{ id: 9, number: 2, contract: 'legacy' }, { id: 9, number: 2 }]) {
      botsApi.list.mockResolvedValue([paused({ executionProfile: 'parity', version })]);
      botsApi.getById.mockResolvedValue(paused({ executionProfile: 'parity', sizeUsd: 1200, version }));
      renderPage();
      await openBot();
      await userEvent.click(screen.getByRole('button', { name: 'Reanudar' }));
      const dialog = await screen.findByRole('dialog', { name: /Reanudar bot #21/ });
      expect(dialog.textContent).toContain('$1,200.00 por operación');
      expect(dialog.textContent).not.toContain('nunca más');
      cleanup();
    }
  });

  it('reanudar confirma con lo que hay guardado ahora en el servidor', async () => {
    botsApi.list.mockResolvedValue([paused()]);
    botsApi.getById.mockResolvedValue(paused({ sizeUsd: 1200, asset: 'ETH', updatedAt: 1710000000999 }));
    botsApi.activate.mockResolvedValue(paused({ status: 'active' }));
    renderPage();
    await openBot();
    await userEvent.click(screen.getByRole('button', { name: 'Reanudar' }));
    const dialog = await screen.findByRole('dialog', { name: /Reanudar bot #21/ });
    for (const part of ['ETH', '$1,200', '5x', 'Cuenta Alpha', 'v2', 'dinero real']) expect(dialog.textContent).toContain(part);
    expect(botsApi.activate).not.toHaveBeenCalled();
    await userEvent.type(within(dialog).getByLabelText('Tu contraseña'), 'secreta');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Operar con dinero real' }));
    await waitFor(() => expect(botsApi.activate).toHaveBeenCalledWith(21, 1710000000999, { password: 'secreta' }));
  });

  it('si al ir a activarlo ya estaba activo, no lo ofrece: recarga y lo dice', async () => {
    const active = paused({ status: 'active', sizeUsd: 1200 });
    botsApi.list.mockResolvedValueOnce([paused()]).mockResolvedValue([active]);
    botsApi.getById.mockResolvedValue(active);
    renderPage();
    await openBot();
    await userEvent.click(screen.getByRole('button', { name: 'Reanudar' }));
    expect(await screen.findByRole('button', { name: 'Pausar' })).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(addNotification).toHaveBeenCalledWith('info', 'El bot #21 ya estaba activo.');
    expect(screen.getByLabelText(/Monto/).value).toBe('1200');
    expect(botsApi.activate).not.toHaveBeenCalled();
  });

  it('con la activación desactivada en el servidor, lo dice y no deja pulsar', async () => {
    const message = 'Activar bots con dinero real está desactivado por ahora en este servidor.';
    botsApi.list.mockResolvedValue([paused({ activationBlock: { code: 'BOT_LIVE_ACTIVATION_DISABLED', message } })]);
    renderPage();
    await openBot();
    expect(screen.getByRole('button', { name: 'Reanudar' }).disabled).toBe(true);
    expect(screen.getByText(message)).toBeTruthy();
  });

  it('con posición, el formulario dice antes de guardar que el SL y el TP no se pueden cambiar', async () => {
    botsApi.list.mockResolvedValue([paused({ managedPosition: { side: 'long', size: 1, openedAt: 1 } }), buildBot({ id: 22, asset: 'ETH' })]);
    renderPage();
    await openBot();
    const hint = screen.getByText(/no se pueden cambiar el stop loss ni el take profit/i);
    for (const name of [/Stop loss/, /Take profit/]) expect(screen.getByLabelText(name).getAttribute('aria-describedby')).toBe(hint.id);
    await userEvent.click(screen.getByRole('button', { name: /#22 · ETH/ }));
    expect(screen.queryByText(/no se pueden cambiar el stop loss/i)).toBeNull();
  });

  describe('tras una recarga fallida', () => {
    const active = (id, asset) => buildBot({ id, asset, status: 'active' });
    /** Con el #21 abierto, falla la recarga que sigue a una acción. */
    const failReload = async () => {
      botsApi.list.mockResolvedValue([active(21, 'BTC'), active(22, 'ETH')]);
      botsApi.duplicate.mockResolvedValue(active(23, 'BTC'));
      botsApi.pause.mockResolvedValue(active(22, 'ETH'));
      renderPage();
      await openBot();
      botsApi.list.mockRejectedValue(new Error('sin red'));
      await userEvent.click(screen.getByRole('button', { name: 'Duplicar' }));
      await screen.findByText(/No se han podido cargar los bots/);
      botsApi.duplicate.mockClear();
    };

    it('abrir otro bot enseña y maneja ese, nunca el anterior', async () => {
      await failReload();
      await userEvent.click(screen.getByRole('button', { name: /#22 · ETH/ }));
      expect(screen.getByTestId('url').textContent).toBe('?bot=22');
      expect(screen.getByRole('heading', { name: /#22/ })).toBeTruthy();
      expect(screen.queryByRole('heading', { name: /#21/ })).toBeNull();
      expect(screen.getByLabelText('Activo').value).toBe('ETH');
      await userEvent.click(screen.getByRole('button', { name: 'Pausar' }));
      await waitFor(() => expect(botsApi.pause).toHaveBeenCalledWith(22));
      expect(botsApi.pause).not.toHaveBeenCalledWith(21);
    });

    it('si el bot de la URL no está en la lista, no queda a la vista el anterior; al reintentar se abre', async () => {
      await failReload();
      await userEvent.click(screen.getByRole('link', { name: 'ir al 99' }));
      expect(screen.getByTestId('url').textContent).toBe('?bot=99');
      expect(screen.queryByRole('heading', { name: /#21/ })).toBeNull();
      for (const name of ['Pausar', 'Detener', 'Duplicar', 'Archivar', 'Guardar cambios', 'Crear bot']) {
        expect(screen.queryByRole('button', { name })).toBeNull();
      }
      expect(screen.queryByText('Funcionamiento')).toBeNull();
      expect(screen.queryByRole('button', { name: 'Solo errores' })).toBeNull();
      botsApi.list.mockResolvedValue([active(21, 'BTC'), active(99, 'SOL')]);
      await userEvent.click(screen.getByRole('button', { name: 'Reintentar' }));
      expect(await screen.findByRole('heading', { name: /#99/ })).toBeTruthy();
    });
  });

  it('si no se puede leer lo guardado, no ofrece activarlo', async () => {
    botsApi.list.mockResolvedValue([paused()]);
    botsApi.getById.mockRejectedValue(new Error('sin red'));
    renderPage();
    await openBot();
    await userEvent.click(screen.getByRole('button', { name: 'Reanudar' }));
    expect((await screen.findByRole('alert')).textContent).toContain('sin red');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('pausar con posición avisa de que sigue abierta; sin ella es inmediato', async () => {
    const position = { asset: 'BTC', side: 'long', size: 0.5 };
    botsApi.list.mockResolvedValue([buildBot({ status: 'active', managedPosition: position })]);
    botsApi.pause.mockResolvedValue(paused());
    renderPage();
    await openBot();
    await userEvent.click(screen.getByRole('button', { name: 'Pausar' }));
    const dialog = screen.getByRole('dialog', { name: /Pausar bot/ });
    expect(dialog.textContent).toMatch(/posición.*sigue abierta/i);
    expect(botsApi.pause).not.toHaveBeenCalled();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Pausar' }));
    await waitFor(() => expect(botsApi.pause).toHaveBeenCalledWith(21));
  });

  it('pausar sin posición no pregunta', async () => {
    botsApi.list.mockResolvedValue([buildBot({ status: 'active' })]);
    botsApi.pause.mockResolvedValue(paused());
    renderPage();
    await openBot();
    await userEvent.click(screen.getByRole('button', { name: 'Pausar' }));
    await waitFor(() => expect(botsApi.pause).toHaveBeenCalledWith(21));
  });

  it('un archivado lento no cierra la ficha de otro bot', async () => {
    let finish;
    botsApi.list.mockResolvedValue([buildBot({ status: 'stopped' }), buildBot({ id: 22, asset: 'ETH' })]);
    botsApi.remove.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    renderPage();
    await openBot();
    await userEvent.click(screen.getByRole('button', { name: 'Archivar' }));
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Archivar' }));
    await userEvent.click(screen.getByRole('button', { name: /#22 · ETH/ }));
    botsApi.list.mockResolvedValue([buildBot({ id: 22, asset: 'ETH' })]);
    finish({ archived: true });
    await waitFor(() => expect(addNotification).toHaveBeenCalledWith('success', 'Bot #21 archivado'));
    await new Promise((resolve) => { setTimeout(resolve, 50); });
    expect(screen.getByTestId('url').textContent).toBe('?bot=22');
    expect(screen.getByRole('heading', { name: /#22/ })).toBeTruthy();
  });

  it('si las cuentas no se han podido cargar lo dice, y no «no tienes ninguna»', async () => {
    trading.accounts = [];
    trading.accountsError = 'sin red';
    renderPage('/laboratorio/bots?bot=nuevo');
    expect(await screen.findByText(/No se han podido cargar las cuentas/)).toBeTruthy();
    expect(screen.queryByText(/No tienes ninguna cuenta/)).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Reintentar' }));
    expect(trading.refreshAccounts).toHaveBeenCalled();
  });

  describe('requisitos para operar con dinero real', () => {
    const missing = (extra = []) => Object.assign(new Error('No cumple los requisitos para operar en real: …'), {
      status: 400,
      details: {
        gates: [
          { id: 'backtest', passed: false, waivable: true, detail: 'La última prueba válida tiene 12 operaciones y necesita 30.' },
          { id: 'shadow', passed: false, waivable: true, detail: 'No hay ninguna sombra de esta versión en BTC 15m.' },
          { id: 'account', passed: true, waivable: false, detail: 'Cuenta de bots, sin coberturas y sin otro bot activo en BTC.' },
          ...extra,
        ],
      },
    });

    it('al activar sin cumplirlos dice qué falta, y con un motivo de 20 caracteres o más lo reintenta', async () => {
      localStorage.setItem('hl_user', JSON.stringify({ id: 1 })); // con sesión: lo escrito se guarda
      const active = buildBot({ status: 'active' });
      botsApi.activate.mockRejectedValueOnce(missing()).mockResolvedValue(active);
      botsApi.list.mockResolvedValue([buildBot()]);
      renderPage();
      await openBot();
      await userEvent.click(screen.getByRole('button', { name: 'Activar' }));
      await userEvent.type(await screen.findByLabelText('Tu contraseña'), 'secreta');
      await userEvent.click(await screen.findByRole('button', { name: 'Operar con dinero real' }));
      const sheet = await screen.findByRole('dialog', { name: 'Activar sin cumplir los requisitos' });
      expect(within(sheet).getByText(/tiene 12 operaciones y necesita 30/)).toBeTruthy();
      expect(within(sheet).getByText(/No hay ninguna sombra/)).toBeTruthy();
      expect(within(sheet).getAllByText('Falta')).toHaveLength(2);
      expect(within(sheet).getByText('Cumplido')).toBeTruthy();
      // Avisa de que desde aquí no se fijan máximos.
      expect(within(sheet).getByText(/Desde aquí no se fijan máximos/)).toBeTruthy();
      expect(within(sheet).getByText(/pásalo a real desde el Laboratorio/)).toBeTruthy();
      // Sin motivo, o corto, no se envía.
      await userEvent.click(within(sheet).getByRole('button', { name: 'Activar con excepción' }));
      expect(within(sheet).getByText(/Explica por qué, en 20 caracteres/)).toBeTruthy();
      await userEvent.type(within(sheet).getByLabelText(/Motivo/), 'Muy corto');
      await userEvent.click(within(sheet).getByRole('button', { name: 'Activar con excepción' }));
      expect(within(sheet).getByText(/Faltan 12 caracteres/)).toBeTruthy();
      // Lo escrito se guarda para este bot, no para cualquiera del mismo activo.
      expect(Object.keys(sessionStorage).filter((key) => /waiver:/.test(key))).toEqual([expect.stringMatching(/waiver:\w+:21:/)]);
      expect(botsApi.activate).toHaveBeenCalledTimes(1);
      await userEvent.type(within(sheet).getByLabelText(/Motivo/), ' pero ya lo he visto bien');
      // La contraseña, otra vez: la del diálogo no se guarda.
      await userEvent.click(within(sheet).getByRole('button', { name: 'Activar con excepción' }));
      expect(within(sheet).getByText('Escribe tu contraseña para confirmarlo')).toBeTruthy();
      expect(botsApi.activate).toHaveBeenCalledTimes(1);
      // Mal: lo dice en la hoja y deja volver a escribirla.
      botsApi.activate.mockRejectedValueOnce(Object.assign(new Error('La contraseña no es correcta'), { status: 403, code: 'PASSWORD_WRONG' }));
      await userEvent.type(within(sheet).getByLabelText('Tu contraseña'), 'mala');
      await userEvent.click(within(sheet).getByRole('button', { name: 'Activar con excepción' }));
      expect(await within(sheet).findByText(/La contraseña no es correcta/)).toBeTruthy();
      expect(within(sheet).getByLabelText('Tu contraseña').value).toBe('');
      await userEvent.type(within(sheet).getByLabelText('Tu contraseña'), 'secreta');
      await userEvent.click(within(sheet).getByRole('button', { name: 'Activar con excepción' }));
      await waitFor(() => expect(botsApi.activate).toHaveBeenLastCalledWith(21, 1710000000000, { waiverReason: 'Muy corto pero ya lo he visto bien', password: 'secreta' }));
      expect(JSON.stringify({ ...sessionStorage })).not.toContain('secreta');
      await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Activar sin cumplir los requisitos' })).toBeNull());
      localStorage.removeItem('hl_user');
      sessionStorage.clear();
    });

    it('si falla el de cuenta no ofrece excepción: dice cómo marcarla para bots', async () => {
      const refused = missing();
      refused.details.gates[2] = { id: 'account', passed: false, waivable: false, detail: 'Esta cuenta no está asignada a bots. Asígnale el uso «Bots» en Cuentas, sin posiciones ni órdenes abiertas.' };
      botsApi.activate.mockRejectedValueOnce(refused);
      renderPage();
      await openBot();
      await userEvent.click(screen.getByRole('button', { name: 'Activar' }));
      await userEvent.type(await screen.findByLabelText('Tu contraseña'), 'secreta');
      await userEvent.click(await screen.findByRole('button', { name: 'Operar con dinero real' }));
      const sheet = await screen.findByRole('dialog', { name: 'Activar sin cumplir los requisitos' });
      expect(within(sheet).getAllByText(/no admite excepción/).length).toBeGreaterThan(0);
      expect(within(sheet).queryByLabelText('Tu contraseña')).toBeNull();
      expect(within(sheet).queryByLabelText(/Motivo/)).toBeNull();
      expect(within(sheet).queryByRole('button', { name: 'Activar con excepción' })).toBeNull();
      expect(within(sheet).getAllByRole('link', { name: 'Cuentas' })[0].getAttribute('href')).toBe('/config?section=accounts');
    });

    it('al crear un bot real sin cumplirlos se puede crear con el motivo', async () => {
      botsApi.create.mockRejectedValueOnce(missing()).mockResolvedValue(buildBot({ id: 30, status: 'draft' }));
      renderPage('/laboratorio/bots?bot=nuevo');
      await userEvent.selectOptions(await screen.findByLabelText(/^Estrategia/), '11');
      await userEvent.click(screen.getByRole('button', { name: 'Crear bot' }));
      const sheet = await screen.findByRole('dialog', { name: 'Crear sin cumplir los requisitos' });
      await userEvent.type(within(sheet).getByLabelText(/Motivo/), 'La he seguido a mano dos semanas');
      await userEvent.type(within(sheet).getByLabelText('Tu contraseña'), 'secreta');
      await userEvent.click(within(sheet).getByRole('button', { name: 'Crear con excepción' }));
      await waitFor(() => expect(botsApi.create).toHaveBeenLastCalledWith(expect.objectContaining({ strategyId: 11, waiverReason: 'La he seguido a mano dos semanas', password: 'secreta' })));
      expect(botsApi.create.mock.calls[0][0].waiverReason).toBeUndefined();
      expect(botsApi.create.mock.calls[0][0].password).toBeUndefined();
    });

    it('un bot anterior al Laboratorio sin versión no se presenta como listo para activar', async () => {
      botsApi.list.mockResolvedValue([buildBot({ version: null, gateExemptReason: 'pre_lab' })]);
      renderPage();
      await openBot();
      expect(await screen.findByText(/no tiene versión: no se puede activar así/)).toBeTruthy();
    });
  });

  describe('máximos aprobados', () => {
    const limited = (extra = {}) => buildBot({ status: 'paused', sizeUsd: 100, leverage: 2, maxSizeUsd: 100, maxLeverage: 2, maxDailyLossUsd: 20, ...extra });

    it('el formulario enseña los máximos y no deja guardar por encima', async () => {
      botsApi.list.mockResolvedValue([limited()]);
      renderPage();
      await openBot();
      expect(screen.getByText(/Máximo aprobado: \$100\.00\. Para más, «Pedir más»/)).toBeTruthy();
      expect(screen.getByText('Máximo aprobado: x2.')).toBeTruthy();
      const size = screen.getByLabelText(/Monto en USD/);
      await userEvent.clear(size);
      await userEvent.type(size, '150');
      await userEvent.click(screen.getByRole('button', { name: /Guardar/ }));
      expect(await screen.findByText(/Máximo aprobado: \$100\.00\. Para más/)).toBeTruthy();
      expect(botsApi.update).not.toHaveBeenCalled();
    });

    it('«Pedir más» pide los máximos nuevos, enseña antes y después, y aprueba con la contraseña', async () => {
      botsApi.list.mockResolvedValue([limited()]);
      labApi.proposeRaise.mockResolvedValue({ id: 80, kind: 'raise' });
      labApi.approveRaise
        .mockRejectedValueOnce(Object.assign(new Error('La contraseña no es correcta'), { status: 403, code: 'PASSWORD_WRONG' }))
        .mockResolvedValue(limited({ maxSizeUsd: 250, maxLeverage: 5, maxDailyLossUsd: 40 }));
      renderPage();
      await openBot();
      // Un bot sin máximos no lo ofrece; este sí.
      await userEvent.click(screen.getByRole('button', { name: 'Pedir más' }));
      const sheet = await screen.findByRole('dialog', { name: 'Pedir más para el bot #21' });
      const field = (name) => within(sheet).getByLabelText(name);
      expect(field(/^Tamaño máximo por operación/).value).toBe('100');
      await userEvent.clear(field(/^Tamaño máximo por operación/));
      await userEvent.type(field(/^Tamaño máximo por operación/), '250');
      await userEvent.clear(field(/^Apalancamiento máximo/));
      await userEvent.type(field(/^Apalancamiento máximo/), '5');
      await userEvent.clear(field(/^Pérdida máxima al día/));
      await userEvent.type(field(/^Pérdida máxima al día/), '400');
      await userEvent.click(within(sheet).getByRole('button', { name: 'Revisar' }));
      expect(within(sheet).getByText('No puede ser mayor que el tamaño')).toBeTruthy();
      await userEvent.clear(field(/^Pérdida máxima al día/));
      await userEvent.type(field(/^Pérdida máxima al día/), '40');
      await userEvent.click(within(sheet).getByRole('button', { name: 'Revisar' }));
      const confirm = await screen.findByRole('dialog', { name: 'Confirmar los máximos nuevos' });
      const row = (label) => within(confirm).getByText(label).closest('div');
      expect(within(row('Tamaño por operación')).getByText('$250.00')).toBeTruthy();
      expect(within(row('Tamaño por operación')).getByText('Antes: $100.00')).toBeTruthy();
      expect(within(row('Apalancamiento')).getByText('x5')).toBeTruthy();
      const go = within(confirm).getByRole('button', { name: 'Aprobar los máximos' });
      expect(go.disabled).toBe(true);
      await userEvent.click(within(confirm).getByLabelText('Entiendo que es dinero real'));
      expect(go.disabled).toBe(true);
      await userEvent.type(within(confirm).getByLabelText('Tu contraseña'), 'mala');
      await userEvent.click(go);
      expect(await within(confirm).findByText('La contraseña no es correcta')).toBeTruthy();
      await userEvent.type(within(confirm).getByLabelText('Tu contraseña'), 'secreta');
      await userEvent.click(within(confirm).getByRole('button', { name: 'Aprobar los máximos' }));
      await waitFor(() => expect(addNotification).toHaveBeenCalledWith('success', 'Máximos del bot #21 aprobados'));
      expect(labApi.proposeRaise).toHaveBeenLastCalledWith(21, { sizeUsd: 250, leverage: 5, maxDailyLossUsd: 40 });
      expect(labApi.approveRaise).toHaveBeenLastCalledWith(80, 'secreta');
      expect(screen.queryByRole('dialog', { name: /máximos nuevos/ })).toBeNull();
    });
  });
});

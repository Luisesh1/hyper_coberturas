import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import BotsPage from './Bots/BotsPage';
import { buildBot, buildRun } from './Bots/test/fixtures';

const { botsApi, strategiesApi, addNotification, trading } = vi.hoisted(() => ({
  trading: { accounts: [] },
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
  },
  strategiesApi: {
    list: vi.fn(),
  },
  addNotification: vi.fn(),
}));

vi.mock('../services/api', () => ({
  botsApi,
  strategiesApi,
}));

vi.mock('../context/TradingContext', () => ({
  useTradingContext: () => ({
    accounts: trading.accounts,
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
  return <output data-testid="url">{useLocation().search}</output>;
}
const renderPage = (entry = '/bots') => render(
  <MemoryRouter initialEntries={[entry]}><BotsPage selectedAsset="BTC" /><Where /></MemoryRouter>,
);
const openBot = async () => userEvent.click(await screen.findByRole('button', { name: /#21 · BTC/i }));

describe('BotsPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    trading.accounts = [account(1, 'Cuenta Alpha', 'bots', true)];
    strategiesApi.list.mockResolvedValue([{
      id: 11,
      name: 'Trend Rider',
      timeframe: '15m',
      latestBacktest: { summary: { trades: 4, winRate: 75 } },
    }]);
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

    renderPage();
    await screen.findByText(/#21 · BTC/);
    await userEvent.click(screen.getByRole('button', { name: /#21 · BTC/i }));

    await userEvent.click(screen.getByRole('button', { name: 'Activar' }));
    await waitFor(() => expect(botsApi.activate).toHaveBeenCalledWith(21));
    expect(await screen.findByRole('button', { name: 'Pausar' })).toBeTruthy();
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
    renderPage('/bots?bot=nuevo');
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
    renderPage('/bots?bot=nuevo');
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

  it('si el servidor rechaza una acción, el motivo se queda en la ficha y no se pierden los ajustes', async () => {
    botsApi.list.mockResolvedValue([buildBot({ status: 'paused' })]);
    botsApi.activate.mockRejectedValue(new Error('Hay una posición LONG abierta en BTC que no abrió este bot'));
    renderPage();
    await openBot();
    const size = screen.getByLabelText(/Monto/);
    await userEvent.clear(size);
    await userEvent.type(size, '77');
    await userEvent.click(screen.getByRole('button', { name: 'Reanudar' }));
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
    renderPage('/bots?bot=21');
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
});

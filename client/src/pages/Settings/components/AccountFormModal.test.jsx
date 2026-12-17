import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AccountFormModal } from './AccountFormModal';
import { HEDGE_ACCOUNT_REASON } from '../../../utils/accountPurpose';

const { settingsApi, addNotification } = vi.hoisted(() => ({
  settingsApi: { createHyperliquidAccount: vi.fn(), updateHyperliquidAccount: vi.fn() },
  addNotification: vi.fn(),
}));
vi.mock('../../../services/api', () => ({ settingsApi }));
vi.mock('../../../context/TradingContext', () => ({ useTradingContext: () => ({ addNotification }) }));

const ADDRESS = '0x00000000000000000000000000000000000000aa';
async function fill() {
  await userEvent.type(screen.getByLabelText('Nombre'), 'Bots ETH');
  await userEvent.type(screen.getByLabelText('Wallet'), ADDRESS);
  await userEvent.type(screen.getByLabelText('Clave privada'), 'clave-falsa');
}

describe('AccountFormModal', () => {
  beforeEach(() => vi.resetAllMocks());

  it('al crear pide el uso, explica por qué no puede ser mixto y lo envía', async () => {
    const onSaved = vi.fn();
    settingsApi.createHyperliquidAccount.mockResolvedValue({ id: 1 });
    render(<AccountFormModal account={null} onClose={() => {}} onSaved={onSaved} />);
    expect(screen.getByText(HEDGE_ACCOUNT_REASON)).toBeTruthy();
    await fill();
    await userEvent.click(screen.getByRole('button', { name: 'Crear cuenta' }));
    expect(screen.getByRole('alert').textContent).toMatch(/elige para qué/i);
    expect(settingsApi.createHyperliquidAccount).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole('radio', { name: /Para bots/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Crear cuenta' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(settingsApi.createHyperliquidAccount).toHaveBeenCalledWith({
      alias: 'Bots ETH', address: ADDRESS, privateKey: 'clave-falsa', isDefault: false, purpose: 'bots',
    });
  });

  it('si el servidor rechaza el uso, lo dice en el diálogo y conserva lo escrito', async () => {
    settingsApi.createHyperliquidAccount.mockRejectedValue(new Error('Esta cuenta no está disponible para ese uso'));
    const onSaved = vi.fn();
    render(<AccountFormModal account={null} onClose={() => {}} onSaved={onSaved} />);
    await fill();
    await userEvent.click(screen.getByRole('radio', { name: /Sin asignar/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Crear cuenta' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/no está disponible/);
    expect(screen.getByLabelText('Wallet').value).toBe(ADDRESS);
    expect(settingsApi.createHyperliquidAccount.mock.calls[0][0].purpose).toBeNull();
    expect(onSaved).not.toHaveBeenCalled();
  });

  it('Escape con datos escritos pregunta antes de perderlos', async () => {
    const onClose = vi.fn();
    render(<AccountFormModal account={null} onClose={onClose} onSaved={() => {}} />);
    await userEvent.type(screen.getByLabelText('Nombre'), 'Bots');
    await userEvent.keyboard('{Escape}');
    expect(onClose).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Seguir editando' }));
    expect(screen.getByLabelText('Nombre').value).toBe('Bots');
    await userEvent.keyboard('{Escape}');
    await userEvent.click(screen.getByRole('button', { name: 'Descartar' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('al editar no ofrece el uso y sin cambios cierra sin preguntar', async () => {
    const onClose = vi.fn();
    render(<AccountFormModal account={{ id: 3, alias: 'A', address: ADDRESS, purpose: 'hedge' }} onClose={onClose} onSaved={() => {}} />);
    expect(screen.queryByRole('radio')).toBeNull();
    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalled();
  });
});

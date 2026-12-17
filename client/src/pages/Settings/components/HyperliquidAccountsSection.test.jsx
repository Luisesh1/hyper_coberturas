import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { HyperliquidAccountsSection } from './HyperliquidAccountsSection';

const { settingsApi, ctx } = vi.hoisted(() => ({
  settingsApi: { setDefaultHyperliquidAccount: vi.fn(), setHyperliquidAccountPurpose: vi.fn() },
  ctx: { accounts: [], refreshAccounts: vi.fn(), isLoadingAccounts: false, addNotification: vi.fn() },
}));
vi.mock('../../../services/api', () => ({ settingsApi }));
vi.mock('../../../context/TradingContext', () => ({ useTradingContext: () => ctx }));

const account = (id, alias, purpose) => ({ id, alias, purpose, address: `0x${String(id).padStart(40, '0')}`, shortAddress: `0x…${id}`, balanceUsd: 10, isDefault: id === 1 });
const card = (alias) => screen.getByText(alias).closest('article');

describe('HyperliquidAccountsSection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    ctx.refreshAccounts.mockResolvedValue([]);
    ctx.accounts = [account(1, 'LP', 'hedge'), account(2, 'Robots', 'bots'), account(3, 'Reserva', null)];
  });

  it('cada cuenta muestra su uso', () => {
    render(<HyperliquidAccountsSection onOpenForm={() => {}} onDeleteAccount={() => {}} />);
    expect(within(card('LP')).getByText('Para coberturas')).toBeTruthy();
    expect(within(card('Robots')).getByText('Para bots')).toBeTruthy();
    expect(within(card('Reserva')).getByText('Sin asignar')).toBeTruthy();
    expect(within(card('Reserva')).getByRole('button', { name: /Elegir uso/ })).toBeTruthy();
  });

  it('cambia el uso y, si el servidor lo rechaza, deja el motivo a la vista', async () => {
    settingsApi.setHyperliquidAccountPurpose.mockRejectedValueOnce(new Error('Ciérralas antes.')).mockResolvedValueOnce({});
    render(<HyperliquidAccountsSection onOpenForm={() => {}} onDeleteAccount={() => {}} />);
    const trigger = within(card('Robots')).getByRole('button', { name: /Cambiar uso/ });
    await userEvent.click(trigger);
    const dialog = screen.getByRole('dialog');
    const save = within(dialog).getByRole('button', { name: 'Guardar uso' });
    expect(save.disabled).toBe(true);
    await userEvent.click(within(dialog).getByRole('radio', { name: /Sin asignar/ }));
    await userEvent.click(save);
    expect((await within(dialog).findByRole('alert')).textContent).toContain('Ciérralas antes.');

    await userEvent.click(within(dialog).getByRole('button', { name: 'Guardar uso' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(settingsApi.setHyperliquidAccountPurpose).toHaveBeenLastCalledWith(2, null);
    expect(ctx.refreshAccounts).toHaveBeenCalled();
    expect(document.activeElement).toBe(trigger);
  });

  it('un cambio de uso fallido vuelve a leer las cuentas', async () => {
    settingsApi.setHyperliquidAccountPurpose.mockRejectedValue(new Error('corte'));
    render(<HyperliquidAccountsSection onOpenForm={() => {}} onDeleteAccount={() => {}} />);
    await userEvent.click(within(card('Robots')).getByRole('button', { name: /Cambiar uso/ }));
    await userEvent.click(screen.getByRole('radio', { name: /Sin asignar/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Guardar uso' }));
    await screen.findByRole('alert');
    expect(ctx.refreshAccounts).toHaveBeenCalled();
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('una carga fallida no se confunde con no tener cuentas', () => {
    ctx.accounts = [];
    ctx.accountsError = 'sin red';
    render(<HyperliquidAccountsSection onOpenForm={() => {}} onDeleteAccount={() => {}} />);
    expect(screen.getByRole('alert').textContent).toContain('sin red');
    expect(screen.queryByText('No hay cuentas')).toBeNull();
    ctx.accountsError = '';
  });
});

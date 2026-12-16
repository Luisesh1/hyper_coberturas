import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { buildBot } from '../test/fixtures';
import { MIXED_ACCOUNT_TEXT } from '../botView';
import { BotNotices } from './BotNotices';

const setup = (bot, props = {}) => {
  const handlers = { onUpdate: vi.fn(), onRecheck: vi.fn(), onOpenAccounts: vi.fn() };
  render(<BotNotices bot={buildBot(bot)} account={{ purpose: 'bots' }} {...handlers} {...props} />);
  return handlers;
};

describe('BotNotices', () => {
  it('con cambios sin aplicar ofrece «Actualizar bot»', async () => {
    const { onUpdate } = setup({ status: 'paused', hasPendingChanges: true });
    expect(screen.getByText('Hay cambios sin aplicar')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Actualizar bot' }));
    expect(onUpdate).toHaveBeenCalled();
  });

  it.each([
    ['activo', { status: 'active' }, /Pausa el bot/],
    ['con posición', { status: 'paused', managedPosition: { side: 'long', size: 1 } }, /posición abierta/],
  ])('%s: «Actualizar bot» está desactivado y el motivo se lee', (_name, bot, reason) => {
    setup({ ...bot, hasPendingChanges: true });
    const button = screen.getByRole('button', { name: 'Actualizar bot' });
    expect(button.disabled).toBe(true);
    const text = screen.getByText(reason);
    expect(button.getAttribute('aria-describedby')).toBe(text.id);
  });

  it('null no es «sin cambios»: lo dice y deja volver a comprobar', async () => {
    const { onRecheck } = setup({ hasPendingChanges: null });
    expect(screen.getByText(/No se ha podido comprobar/)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Volver a comprobar' }));
    expect(onRecheck).toHaveBeenCalled();
  });

  it('sin cambios no dice nada', () => {
    setup({ hasPendingChanges: false });
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('la cuenta mixta se avisa con su texto y manda sobre los cambios pendientes', async () => {
    const { onOpenAccounts } = setup(
      { status: 'paused', hasPendingChanges: true, runtime: { systemPauseReason: 'mixed_account' } },
      { account: { purpose: 'hedge' } },
    );
    expect(screen.getByText(MIXED_ACCOUNT_TEXT)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Actualizar bot' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Ver la cuenta' }));
    expect(onOpenAccounts).toHaveBeenCalled();
  });

  it('una pausa pedida y sin guardar se avisa', () => {
    setup({ status: 'active', pendingStop: 'paused' });
    expect(screen.getByText(/aún no se ha guardado/)).toBeTruthy();
  });
});

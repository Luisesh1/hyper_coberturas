import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { buildBot } from '../test/fixtures';
import { BotActionBar } from './BotActionBar';

describe('BotActionBar', () => {
  it('ofrece archivar, no eliminar', async () => {
    const onAction = vi.fn();
    render(<BotActionBar bot={buildBot({ status: 'stopped' })} onAction={onAction} />);
    expect(screen.queryByRole('button', { name: /eliminar/i })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Archivar' }));
    expect(onAction).toHaveBeenCalledWith('archive');
  });

  it('un bot activo no se puede archivar, y el motivo se lee sin pasar el ratón', () => {
    render(<BotActionBar bot={buildBot({ status: 'active' })} onAction={() => {}} />);
    const button = screen.getByRole('button', { name: 'Archivar' });
    expect(button.disabled).toBe(true);
    expect(document.getElementById(button.getAttribute('aria-describedby')).textContent).toMatch(/Detén el bot/);
  });
});

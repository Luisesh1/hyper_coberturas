import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { BotSidebar } from './BotSidebar';
import { buildBot } from '../test/fixtures';

describe('BotSidebar', () => {
  it('muestra badges de runtime y permite filtrar bots en recovery', async () => {
    const onSelectBot = vi.fn();

    render(<BotSidebar
      bots={[
        buildBot({
          id: 21,
          asset: 'BTC',
          strategyName: 'Trend Rider',
          status: 'active',
          runtime: { state: 'healthy' },
        }),
        buildBot({
          id: 22,
          asset: 'ETH',
          strategyName: 'Mean Revert',
          status: 'active',
          runtime: {
            state: 'retrying',
            nextRetryAt: 1710000600000,
          },
        }),
      ]}
      selectedBotId={22}
      onSelectBot={onSelectBot}
      onNewBot={() => {}}
    />);

    expect(screen.getByText('Reintentando')).toBeTruthy();

    await userEvent.click(screen.getByRole('button', { name: /Con problemas/i }));

    expect(screen.queryByText(/#21 · BTC/i)).toBeFalsy();
    expect(screen.getByText(/#22 · ETH/i)).toBeTruthy();

    await userEvent.click(screen.getByRole('button', { name: /#22 · ETH/i }));
    expect(onSelectBot).toHaveBeenCalled();
  });

  const item = (bot, account) => {
    render(<BotSidebar bots={[buildBot(bot)]} accounts={account ? [{ id: 1, ...account }] : []} onSelectBot={() => {}} onNewBot={() => {}} />);
    return screen.getByRole('button', { name: /#21 · BTC/ }).textContent;
  };

  it('no saber si hay cambios también se dice', () => {
    expect(item({ hasPendingChanges: null })).toContain('Cambios sin comprobar');
  });

  it('cuenta el problema del bot, no solo que lo tiene', () => {
    expect(item({ hasPendingChanges: true, lastError: 'La posición LONG de BTC está abierta sin SL/TP', runtime: { state: 'degraded' } })).toContain('abierta sin SL/TP');
  });

  it('avisa de una cuenta que ahora es de coberturas', () => {
    expect(item({ status: 'active' }, { purpose: 'hedge' })).toContain('Su cuenta es de coberturas');
  });
});

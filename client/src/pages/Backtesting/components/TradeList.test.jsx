import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import TradeList from './TradeList';

const trades = [
  { side: 'long', entryTime: 1, exitTime: 2, entryPrice: 100, exitPrice: 104, qty: 1, pnl: 4, reason: 'take_profit' },
  { side: 'short', entryTime: 3, exitTime: 4, entryPrice: 100, exitPrice: 104, qty: 1, pnl: -4, reason: 'stop_loss' },
];

function List() {
  const [focused, setFocused] = useState(null);
  return <TradeList visibleTrades={trades} tradeFilter="all" setTradeFilter={() => {}} focusedTradeId={focused} setFocusedTradeId={setFocused} />;
}

describe('TradeList', () => {
  it('permite elegir una operación con el teclado', async () => {
    render(<List />);
    const button = screen.getByRole('button', { name: /^short, entrada .*PnL -4/ });
    button.focus();
    await userEvent.keyboard('{Enter}');
    expect(button.getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: /^long, / }).getAttribute('aria-pressed')).toBe('false');
  });
});

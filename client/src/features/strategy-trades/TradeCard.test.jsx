import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import TradeCard from './TradeCard';
import { operationAt } from './tradeModel';

const H = 3_600_000;
const T0 = Date.UTC(2026, 0, 5);
const operation = {
  id: 'a',
  side: 'short',
  entry: { time: T0, price: 100, reason: 'Momentum negativo' },
  exits: [
    { time: T0 + H, price: 90, qty: 1, reason: 'partial_atr', pnl: 9 },
    { time: T0 + 2.5 * H, price: 120, qty: 1, reason: 'stop_loss', pnl: -21 },
  ],
  qty: 2,
  stop: [{ from: T0, to: T0 + 2.5 * H, price: 120 }],
  takeProfit: [],
  fees: 1.5,
  funding: -0.25,
  pnl: -12,
  status: 'closed',
};
const value = (label) => screen.getByText(label).nextElementSibling.textContent;

describe('TradeCard', () => {
  it('explica la operación con signo y texto', () => {
    render(<TradeCard operation={operation} title="SQZMOM v7" />);
    expect(screen.getByRole('dialog', { name: 'Detalle de la operación' })).toBeTruthy();
    expect(screen.getByRole('heading').textContent).toBe('SQZMOM v7 · Corto');
    expect(screen.getByText('Perdió −$12.00 (−6%)')).toBeTruthy();
    expect(value('Tamaño')).toBe('$200 (2)');
    expect(value('Salida parcial, 50%')).toContain('90');
    expect(value('Salida del resto')).toContain('120');
    expect(value('Stop / objetivo')).toBe('120 / sin objetivo');
    expect(value('Motivo de entrada')).toBe('Momentum negativo');
    expect(value('Motivo de salida')).toBe('Tocó el primer objetivo. Después: Tocó el stop');
    expect(value('Duración')).toBe('2 h 30 min');
    expect(value('Comisiones')).toBe('−$1.50');
    expect(value('Funding')).toBe('−$0.25');
  });

  it('con el corte de replay no muestra salida, resultado, motivo, comisiones ni funding', () => {
    const { container } = render(<TradeCard operation={operationAt(operation, T0 + H / 2)} />);
    expect(screen.getByText('Abierta en este momento')).toBeTruthy();
    expect(container.textContent).not.toMatch(/Salida|Motivo de salida|Ganó|Perdió|Comisiones|Funding|Duración/);
  });

  it('en vivo dice cuánto gana o pierde lo que sigue abierto', () => {
    const open = { ...operation, status: 'open', exits: operation.exits.slice(0, 1), pnl: 9 };
    render(<TradeCard operation={open} lastPrice={95} />);
    expect(screen.getByText('Abierta, gana +$5.00')).toBeTruthy();
  });

  it('avisa si falta el registro del cierre en vez de dar un resultado', () => {
    render(<TradeCard operation={{ ...operation, incomplete: true }} />);
    expect(screen.getByText('Cerrada, falta el registro de alguna salida')).toBeTruthy();
    expect(screen.queryByText(/Perdió|Ganó/)).toBeNull();
  });

  it('recorre las operaciones y desactiva el extremo', async () => {
    const onNext = vi.fn();
    const onClose = vi.fn();
    render(<TradeCard operation={operation} onNext={onNext} onClose={onClose} index={0} total={4} />);
    expect(screen.getByRole('button', { name: 'Anterior' }).getAttribute('aria-disabled')).toBe('true');
    expect(screen.getByText('1 de 4')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Siguiente' }));
    expect(onNext).toHaveBeenCalledOnce();
    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('al abrirse desde un botón toma el foco y lo devuelve al cerrarse', () => {
    const opener = document.body.appendChild(document.createElement('button'));
    opener.focus();
    const card = (props) => <TradeCard operation={operation} onNext={() => {}} index={0} total={2} {...props} />;
    const { rerender } = render(card({ focusRequest: 1 }));
    expect(document.activeElement).toBe(screen.getByRole('dialog'));
    screen.getByRole('button', { name: 'Siguiente' }).focus();
    rerender(card({ focusRequest: 0, index: 1, onNext: undefined }));
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Siguiente' })); // en el extremo no se pierde
    rerender(null);
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });

  it('al abrirse con un toque no mueve el foco', () => {
    const opener = document.body.appendChild(document.createElement('button'));
    opener.focus();
    const { rerender } = render(<TradeCard operation={operation} />);
    expect(document.activeElement).toBe(opener);
    screen.getByRole('dialog');
    rerender(<TradeCard operation={operation} focusRequest={1} />); // ya abierta, pedida desde el botón
    expect(document.activeElement).toBe(screen.getByRole('dialog'));
    opener.remove();
  });

  it('anuncia lado, resultado y posición, sin repetir cada cambio de precio', () => {
    const { rerender } = render(<TradeCard operation={operation} title="SQZMOM v7" index={1} total={4} />);
    const status = screen.getByRole('status');
    expect(status.textContent).toBe('SQZMOM v7 · Corto. Perdió −$12.00 (−6%). 2 de 4');
    const open = { ...operation, status: 'open', exits: [] };
    rerender(<TradeCard operation={open} index={2} total={4} lastPrice={95} />);
    const text = status.textContent;
    expect(text).toBe('Corto. Abierta en este momento. 3 de 4');
    rerender(<TradeCard operation={open} index={2} total={4} lastPrice={96} />);
    expect(status.textContent).toBe(text);
  });

  it('no se rompe con datos que faltan', () => {
    expect(render(<TradeCard operation={null} />).container.innerHTML).toBe('');
    render(<TradeCard operation={{ id: 'x', side: 'long', status: 'closed' }} />);
    expect(screen.getByText('Resultado no disponible')).toBeTruthy();
    expect(value('Motivo de entrada')).toBe('No consta');
  });
});

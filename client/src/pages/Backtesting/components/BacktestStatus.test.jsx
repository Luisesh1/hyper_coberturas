import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { BacktestStatus } from './BacktestStatus';

const job = (extra) => ({ jobId: 'b1', asset: 'BTC', timeframe: '15m', status: 'pending', waitedMs: 0, isOffline: false, ...extra });

describe('BacktestStatus', () => {
  it('en cola dice a qué espera y cuánto lleva, y deja de esperar', async () => {
    const onStopWaiting = vi.fn();
    render(<BacktestStatus job={job({ waitedMs: 130_000 })} onStopWaiting={onStopWaiting} />);
    expect(screen.getByText(/En cola: BTC 15m/)).toBeTruthy();
    expect(screen.getByText(/Llevas 2 min esperando/)).toBeTruthy();
    expect(screen.getByText(/El cálculo sigue en el servidor/)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Dejar de esperar' }));
    expect(onStopWaiting).toHaveBeenCalled();
  });

  it('distingue calculando, y avisa si no hay conexión', () => {
    render(<BacktestStatus job={job({ status: 'running', isOffline: true })} />);
    expect(screen.getByText(/Calculando: BTC 15m/)).toBeTruthy();
    expect(screen.getByText(/No se puede consultar el servidor/)).toBeTruthy();
  });

  it('un error se queda en pantalla hasta cerrarlo', async () => {
    const onDismiss = vi.fn();
    render(<BacktestStatus error="Motivo" onDismiss={onDismiss} />);
    expect(screen.getByRole('alert').textContent).toContain('Motivo');
    await userEvent.click(screen.getByRole('button', { name: 'Entendido' }));
    expect(onDismiss).toHaveBeenCalled();
  });

  it('sin nada que contar no ocupa sitio', () => {
    expect(render(<BacktestStatus />).container.textContent).toBe('');
  });
});

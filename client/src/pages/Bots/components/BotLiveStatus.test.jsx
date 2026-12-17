import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { BotLiveStatus } from './BotLiveStatus';
import { buildBot, buildRun } from '../test/fixtures';

describe('BotLiveStatus', () => {
  it('muestra estado vacio si no hay bot seleccionado', () => {
    render(<BotLiveStatus bot={null} />);

    expect(screen.getByText(/Selecciona un bot/i)).toBeTruthy();
  });

  it('muestra runtime, reintento y motivo de pausa cuando existen', () => {
    render(<BotLiveStatus bot={buildBot({
      lastError: 'Market down',
      runtime: {
        state: 'paused_by_system',
        consecutiveFailures: 5,
        nextRetryAt: 1710000600000,
        lastRecoveryAction: 'system_paused',
        systemPauseReason: 'Market down',
      },
    })} />);

    expect(screen.getByText('Pausado por el sistema')).toBeTruthy();
    expect(screen.getAllByText('Market down').length).toBeGreaterThan(0);
    expect(screen.getByText('5')).toBeTruthy();
    expect(screen.getByText('Motivo de la pausa')).toBeTruthy();
  });

  it('sin cierres por señal no dice «$0»: pudo cerrar por SL', () => {
    render(<BotLiveStatus bot={buildBot()} runs={[buildRun()]} />);
    for (const label of ['Resultado por señal', 'Media por operación']) expect(screen.getByText(label).nextSibling.textContent).toBe('—');
  });

  it('cuenta los cierres por señal, y dice que faltan los de SL, TP y a mano', () => {
    render(
      <BotLiveStatus
        bot={buildBot()}
        runs={[
          buildRun({
            action: 'close',
            details: {
              closedTrade: { pnl: 12.5, entryPrice: 100, closePrice: 112.5 },
            },
          }),
          buildRun({
            id: 2,
            action: 'open_short',
            details: {
              closedTrade: { pnl: -4.25, entryPrice: 110, closePrice: 114.25 },
            },
          }),
        ]}
      />
    );

    expect(screen.getByText('Resultado por señal')).toBeTruthy();
    expect(screen.queryByText('Resultado real')).toBeNull();
    expect(screen.getByText('Cierres por señal')).toBeTruthy();
    expect(screen.getByText(/no incluyen lo cerrado por stop loss, por take profit o a mano/i)).toBeTruthy();
    expect(screen.getByText('+$8.25')).toBeTruthy();
    expect(screen.getByText('50%')).toBeTruthy();
    expect(screen.getByText('2')).toBeTruthy();
  });
});

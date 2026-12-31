import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import OrchestratorCard from './OrchestratorCard';

const BASE = {
  id: 57,
  name: 'ETH/USDC',
  token0Symbol: 'WETH',
  token1Symbol: 'USDC',
  network: 'arbitrum',
  version: 'v3',
  phase: 'lp_active',
  status: 'active',
  activePositionIdentifier: '224599',
  walletAddress: '0x00000000000000000000000000000000000000ff',
  initialTotalUsd: 1000,
  accounting: {},
  activeHedge: { hedgeValueUsd: 500 },
  lastEvaluation: null,
};

const TEXT = 'Ajuste en curso: la cobertura espera al LP nuevo';

describe('OrchestratorCard · ajuste en curso', () => {
  it('con el tramo en closing sustituye el texto de cobertura', () => {
    render(<OrchestratorCard orchestrator={{ ...BASE, activeSegment: { id: 1, seq: 3, status: 'closing' } }} />);
    expect(screen.getByText(TEXT)).toBeTruthy();
    expect(screen.queryByText(/\$500/)).toBeNull();
  });

  it('con el tramo abierto muestra la cobertura normal', () => {
    render(<OrchestratorCard orchestrator={{ ...BASE, activeSegment: { id: 1, seq: 3, status: 'open' } }} />);
    expect(screen.queryByText(TEXT)).toBeNull();
    expect(screen.getByText(/\$500/)).toBeTruthy();
  });
});

describe('OrchestratorCard · cerrar y archivar en USD', () => {
  const open = async (props) => {
    render(<OrchestratorCard orchestrator={BASE} walletConnected {...props} />);
    await userEvent.click(screen.getByRole('button', { name: 'Más acciones' }));
    return screen.getByRole('menuitem', { name: 'Cerrar y archivar en USD' });
  };

  it('es una opción aparte de «Cerrar y archivar»', async () => {
    const onKillAndArchive = vi.fn();
    const onKillAndArchiveUsd = vi.fn();
    const item = await open({ onKillAndArchive, onKillAndArchiveUsd });
    expect(item.title).toMatch(/convierte todo a USDC/);
    await userEvent.click(item);
    expect(onKillAndArchiveUsd).toHaveBeenCalledWith(BASE);
    expect(onKillAndArchive).not.toHaveBeenCalled();
  });

  it('sin wallet conectada no se puede usar', async () => {
    const item = await open({ onKillAndArchiveUsd: vi.fn(), walletConnected: false });
    expect(item.disabled).toBe(true);
  });
});

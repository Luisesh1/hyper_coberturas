import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import PositionActionModal from './PositionActionModal';

// Entre las dos fases de un redespliegue v3 el LP no existe: el modal lo tiene
// que decir sin rodeos y dejar continuar o dejar los fondos en la wallet.

const { uniswapApi } = vi.hoisted(() => ({
  uniswapApi: {
    preparePositionAction: vi.fn(),
    finalizePositionAction: vi.fn(),
    prepareRedeployMint: vi.fn(),
    abandonRedeploy: vi.fn(),
    recordRedeployWithdrawn: vi.fn(),
  },
}));

vi.mock('../../../services/api', () => ({ uniswapApi }));

const WALLET = '0x00000000000000000000000000000000000000aa';
const pool = {
  mode: 'lp_position', version: 'v3', network: 'arbitrum', chainId: 42161, identifier: '777', owner: WALLET,
  token0: { symbol: 'WETH' }, token1: { symbol: 'USDC' }, rangeLowerPrice: 2000, rangeUpperPrice: 2200, priceCurrent: 2100,
};
const walletState = { isConnected: true, address: WALLET, chainId: 42161 };
const REDEPLOY_ROW = {
  id: 5, action: 'modify-range', network: 'arbitrum', version: 'v3', walletAddress: WALLET, positionIdentifier: '777',
  phase: 'redeploying', released: { amount0Raw: '1', amount1Raw: '2' }, withdrawTxHashes: [`0x${'d'.repeat(64)}`],
};

describe('PositionActionModal · redespliegue v3 entre fases', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('dice que el LP está retirado y los fondos en la wallet, y ofrece continuar o dejarlos', async () => {
    render(<PositionActionModal action="modify-range" pool={pool} wallet={walletState} pendingRedeploy={REDEPLOY_ROW} onClose={vi.fn()} />);

    expect(screen.getByText(/Tu LP #777 está retirado/)).toBeInTheDocument();
    expect(screen.getByText(/Los fondos están en tu wallet, sin posición/)).toBeInTheDocument();
    expect(screen.getByText(/Falta crear la posición nueva/)).toBeInTheDocument();
    expect(screen.getByText(/24 h/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Continuar' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Dejar los fondos en la wallet' })).toBeInTheDocument();
  });

  it('Continuar prepara el mint y muestra la revisión', async () => {
    uniswapApi.prepareRedeployMint.mockResolvedValue({
      action: 'modify-range', network: 'arbitrum', version: 'v3', walletAddress: WALLET, positionIdentifier: '777',
      priorTxHashes: REDEPLOY_ROW.withdrawTxHashes,
      quoteSummary: { redeploy: { id: 5, phase: 2, slippageBps: 50 } },
      txPlan: [{ kind: 'mint_position', label: 'Mint', to: WALLET, data: '0x', value: '0x0', chainId: 42161 }],
    });
    render(<PositionActionModal action="modify-range" pool={pool} wallet={walletState} pendingRedeploy={REDEPLOY_ROW} onClose={vi.fn()} />);

    await userEvent.click(screen.getByRole('button', { name: 'Continuar' }));
    expect(uniswapApi.prepareRedeployMint).toHaveBeenCalledWith(5);
    expect(await screen.findByRole('button', { name: /Firmar 1 transacción/ })).toBeInTheDocument();
  });

  it('dejar los fondos cierra el redespliegue y lo confirma', async () => {
    uniswapApi.abandonRedeploy.mockResolvedValue({ ...REDEPLOY_ROW, phase: 'abandoned' });
    render(<PositionActionModal action="modify-range" pool={pool} wallet={walletState} pendingRedeploy={REDEPLOY_ROW} onClose={vi.fn()} />);

    await userEvent.click(screen.getByRole('button', { name: 'Dejar los fondos en la wallet' }));
    expect(uniswapApi.abandonRedeploy).toHaveBeenCalledWith(5);
    await waitFor(() => expect(screen.getByText(/Los fondos siguen en tu wallet, sin posición/)).toBeInTheDocument());
  });

  it('la revisión de la fase 1 avisa que va en dos pasos y que entre ellos no hay LP', () => {
    const phase1 = {
      network: 'arbitrum', version: 'v3', walletAddress: WALLET, positionIdentifier: '777',
      txPlan: [
        { kind: 'decrease_liquidity', label: 'Retirar', to: WALLET, data: '0x', value: '0x0', chainId: 42161 },
        { kind: 'swap', label: 'Swap', to: WALLET, data: '0x', value: '0x0', chainId: 42161 },
      ],
      quoteSummary: { redeploy: { phase: 1, phases: 2, tickLower: -1, tickUpper: 1, slippageBps: 50 } },
    };
    render(<PositionActionModal action="modify-range" pool={pool} wallet={walletState} prefilledPrepareResult={phase1} onClose={vi.fn()} />);

    expect(screen.getByText(/va en dos pasos/)).toBeInTheDocument();
    expect(screen.getByText(/los fondos quedan en tu wallet, sin posición/)).toBeInTheDocument();
  });
});

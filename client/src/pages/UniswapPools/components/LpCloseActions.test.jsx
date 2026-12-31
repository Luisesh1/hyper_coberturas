import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import PoolCard from './PoolCard';
import ProtectedPoolCard from './ProtectedPoolCard';
import PositionActionModal from './PositionActionModal';

const { uniswapApi } = vi.hoisted(() => ({
  uniswapApi: {
    preparePositionAction: vi.fn(),
    finalizePositionAction: vi.fn(),
  },
}));

vi.mock('../../../services/api', () => ({
  uniswapApi,
}));

const basePool = {
  mode: 'lp_position',
  version: 'v3',
  network: 'arbitrum',
  networkLabel: 'Arbitrum One',
  chainId: 42161,
  identifier: '123',
  owner: '0x00000000000000000000000000000000000000aa',
  token0: { symbol: 'WETH' },
  token1: { symbol: 'USDC' },
  currentValueUsd: 100,
  pnlTotalUsd: 0,
  yieldPct: 0,
  unclaimedFeesUsd: 0,
  rangeLowerPrice: 2000,
  rangeUpperPrice: 2200,
  priceCurrent: 2100,
  explorerUrl: 'https://arbiscan.io',
};

const walletState = {
  isConnected: true,
  address: '0x00000000000000000000000000000000000000aa',
  chainId: 42161,
};

describe('LP close actions UI', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('muestra botones de cierre en PoolCard', async () => {
    const onClaimFees = vi.fn();
    render(
      <PoolCard
        pool={basePool}
        hasAccounts={false}
        onApplyProtection={vi.fn()}
        walletState={walletState}
        onClaimFees={onClaimFees}
      />
    );

    await userEvent.click(screen.getByRole('button', { name: /Cerrar a USDC/i }));
    await userEvent.click(screen.getByRole('button', { name: /Cerrar LP/i }));

    expect(onClaimFees).toHaveBeenNthCalledWith(1, 'close-to-usdc', basePool);
    expect(onClaimFees).toHaveBeenNthCalledWith(2, 'close-keep-assets', basePool);
  });

  it('muestra botones de cierre en ProtectedPoolCard', async () => {
    const onClaimFees = vi.fn();
    render(
      <ProtectedPoolCard
        protection={{
          id: 1,
          network: 'arbitrum',
          version: 'v3',
          positionIdentifier: '123',
          token0Symbol: 'WETH',
          token1Symbol: 'USDC',
          walletAddress: walletState.address,
          status: 'active',
          protectionMode: 'static',
          leverage: 3,
          configuredHedgeNotionalUsd: 100,
          poolSnapshot: basePool,
        }}
        isDeactivating={false}
        onDeactivate={vi.fn()}
        walletState={walletState}
        onClaimFees={onClaimFees}
      />
    );

    await userEvent.click(screen.getByRole('button', { name: /Cerrar a USDC/i }));
    await userEvent.click(screen.getByRole('button', { name: /Cerrar LP/i }));

    expect(onClaimFees).toHaveBeenNthCalledWith(1, 'close-to-usdc', expect.objectContaining({ identifier: '123' }));
    expect(onClaimFees).toHaveBeenNthCalledWith(2, 'close-keep-assets', expect.objectContaining({ identifier: '123' }));
  });

  it('prepara close-to-usdc con slippage y muestra aviso de protección', async () => {
    uniswapApi.preparePositionAction.mockResolvedValueOnce({
      action: 'close-to-usdc',
      network: 'arbitrum',
      version: 'v3',
      walletAddress: walletState.address,
      positionIdentifier: '123',
      quoteSummary: {
        targetStableSymbol: 'USDC',
        gasReserve: { symbol: 'ETH', reservedAmount: '0.002' },
      },
      txPlan: [{ label: 'Swap WETH -> USDC' }],
      protectionImpact: { willDeactivateProtection: true },
    });

    render(
      <PositionActionModal
        action="close-to-usdc"
        pool={basePool}
        wallet={walletState}
        sendTransaction={vi.fn()}
        defaults={{ network: 'arbitrum', version: 'v3', walletAddress: walletState.address }}
        onClose={vi.fn()}
      />
    );

    await userEvent.clear(screen.getByLabelText(/Slippage/i));
    await userEvent.type(screen.getByLabelText(/Slippage/i), '150');
    await userEvent.click(screen.getByRole('button', { name: /Preparar acción/i }));

    await waitFor(() => expect(uniswapApi.preparePositionAction).toHaveBeenCalledWith('close-to-usdc', expect.objectContaining({
      positionIdentifier: '123',
      slippageBps: 150,
    })));
    expect(await screen.findByText(/quedará desactivada/i)).toBeTruthy();
  });

  // El retiro del cierre lleva mínimos de la banda ±slippage: si el mercado
  // está movido, la persona tiene que poder ensancharla, como en close-to-usdc.
  it('prepara close-keep-assets con el slippage elegido', async () => {
    uniswapApi.preparePositionAction.mockResolvedValueOnce({
      action: 'close-keep-assets',
      network: 'arbitrum',
      version: 'v3',
      walletAddress: walletState.address,
      positionIdentifier: '123',
      quoteSummary: {
        closeMode: 'keep_assets',
      },
      txPlan: [{ label: 'Decrease liquidity' }],
      protectionImpact: { willDeactivateProtection: true },
    });

    render(
      <PositionActionModal
        action="close-keep-assets"
        pool={basePool}
        wallet={walletState}
        sendTransaction={vi.fn()}
        defaults={{ network: 'arbitrum', version: 'v3', walletAddress: walletState.address }}
        onClose={vi.fn()}
      />
    );

    await userEvent.clear(screen.getByLabelText(/Slippage/i));
    await userEvent.type(screen.getByLabelText(/Slippage/i), '300');
    await userEvent.click(screen.getByRole('button', { name: /Preparar acción/i }));

    await waitFor(() => expect(uniswapApi.preparePositionAction).toHaveBeenCalledWith('close-keep-assets', expect.objectContaining({
      positionIdentifier: '123',
      slippageBps: 300,
    })));
  });

  // El mensaje de un revert por slippage dice «subí el slippage»: tiene que
  // poder hacerse ahí mismo, también cuando el cierre lo preparó el
  // orquestador y el modal abrió directo en la revisión, sin formulario.
  it('tras un error deja cambiar el slippage y Reintentar lo usa', async () => {
    uniswapApi.preparePositionAction
      .mockRejectedValueOnce(new Error('El precio del pool se movió más que el slippage elegido'))
      .mockResolvedValueOnce({
        action: 'close-keep-assets',
        network: 'arbitrum',
        version: 'v3',
        walletAddress: walletState.address,
        positionIdentifier: '123',
        quoteSummary: { closeMode: 'keep_assets' },
        txPlan: [{ label: 'Decrease liquidity' }],
      });

    render(
      <PositionActionModal
        action="close-keep-assets"
        pool={basePool}
        wallet={walletState}
        sendTransaction={vi.fn()}
        defaults={{ network: 'arbitrum', version: 'v3', walletAddress: walletState.address }}
        onClose={vi.fn()}
      />
    );

    await userEvent.click(screen.getByRole('button', { name: /Preparar acción/i }));
    expect(await screen.findByText(/se movió más que el slippage/i)).toBeTruthy();

    await userEvent.clear(screen.getByLabelText(/Slippage/i));
    await userEvent.type(screen.getByLabelText(/Slippage/i), '400');
    await userEvent.click(screen.getByRole('button', { name: /Reintentar/i }));

    await waitFor(() => expect(uniswapApi.preparePositionAction).toHaveBeenLastCalledWith('close-keep-assets', expect.objectContaining({
      slippageBps: 400,
    })));
  });

  it('el cierre que preparó el orquestador, si falla, también deja cambiar el slippage', async () => {
    render(
      <PositionActionModal
        action="close-keep-assets"
        pool={basePool}
        wallet={walletState}
        sendTransaction={vi.fn()}
        defaults={{ network: 'arbitrum', version: 'v3', walletAddress: walletState.address }}
        prefilledPrepareResult={{
          action: 'close-keep-assets',
          network: 'arbitrum',
          version: 'v3',
          walletAddress: walletState.address,
          positionIdentifier: '123',
          quoteSummary: { closeMode: 'keep_assets' },
          txPlan: [],
        }}
        onClose={vi.fn()}
      />
    );

    // Sin formulario: abre en la revisión.
    expect(screen.queryByRole('button', { name: /Preparar acción/i })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: /Firmar/i }));
    expect(await screen.findByRole('button', { name: /Reintentar/i })).toBeTruthy();
    expect(screen.getByLabelText(/Slippage/i)).toBeTruthy();
  });

  it('el resumen del cierre a estable dice qué se convierte y a qué', () => {
    render(
      <PositionActionModal
        action="close-to-usdc"
        pool={basePool}
        wallet={walletState}
        sendTransaction={vi.fn()}
        defaults={{ network: 'arbitrum', version: 'v3', walletAddress: walletState.address }}
        prefilledPrepareResult={{
          action: 'close-to-usdc',
          walletAddress: walletState.address,
          conversionAfterTx: 0,
          quoteSummary: {
            targetStableSymbol: 'USDT',
            expectedUsdcOut: '935.3',
            expectedReceipts: [
              { symbol: 'WETH', amount: '0.378', conversion: 'swap_to_usdc' },
              { symbol: 'USDT', amount: '354.3', conversion: 'direct_usdc' },
            ],
            swapPlan: [{ tokenIn: 'WETH', tokenOut: 'USDT', minAmountOut: '581' }],
            gasReserve: { symbol: 'ETH', reservedAmount: '0.002' },
          },
          warnings: ['aviso de prueba'],
          txPlan: [{ kind: 'decrease_liquidity', label: 'Retiro' }, { kind: 'swap', label: 'Swap' }],
        }}
        onClose={vi.fn()}
      />
    );
    expect(screen.getByText('935.3 USDT')).toBeTruthy();
    expect(screen.getByText(/WETH → USDT: mínimo 581 USDT/)).toBeTruthy();
    expect(screen.getByText(/Primero se firma el retiro/)).toBeTruthy();
    expect(screen.getByText('aviso de prueba')).toBeTruthy();
    expect(screen.queryByText(/object Object/)).toBeNull();
  });

  // Cerrar el LP del orquestador con otra cuenta conectada revertia con
  // NotApproved (un custom error que la wallet muestra como "Execution
  // reverted for an unknown reason"), y no habia forma de cambiar de cuenta
  // sin salir del modal.
  it('avisa del mismatch de wallet y permite cambiarla desde el modal', async () => {
    const changeWallet = vi.fn().mockResolvedValue(null);
    const owner = '0x00000000000000000000000000000000000000e1';

    render(
      <PositionActionModal
        action="close-keep-assets"
        pool={basePool}
        wallet={{ ...walletState, changeWallet }}
        ownerAddress={owner}
        sendTransaction={vi.fn()}
        defaults={{ network: 'arbitrum', version: 'v3', walletAddress: owner }}
        onClose={vi.fn()}
      />
    );

    expect(screen.getByText('Firmando con')).toBeTruthy();
    expect(screen.getByText(/la transacción revierte/i)).toBeTruthy();

    await userEvent.click(screen.getByRole('button', { name: /Cambiar wallet/i }));
    expect(changeWallet).toHaveBeenCalledTimes(1);
  });

  // El prepare tiene que ir contra la duena de la posicion aunque la conectada
  // sea otra: mandar la conectada devolvia un 400 "no es duena de esta
  // posicion" justo cuando el usuario apretaba "Reintentar".
  it('prepara contra la wallet duena, no contra la conectada', async () => {
    const owner = '0x00000000000000000000000000000000000000e1';
    uniswapApi.preparePositionAction.mockResolvedValueOnce({
      action: 'close-keep-assets',
      network: 'arbitrum',
      version: 'v3',
      walletAddress: owner,
      positionIdentifier: '123',
      quoteSummary: { closeMode: 'keep_assets' },
      txPlan: [{ label: 'Decrease liquidity' }],
    });

    render(
      <PositionActionModal
        action="close-keep-assets"
        pool={basePool}
        wallet={walletState}
        ownerAddress={owner}
        sendTransaction={vi.fn()}
        defaults={{ network: 'arbitrum', version: 'v3', walletAddress: owner }}
        onClose={vi.fn()}
      />
    );

    await userEvent.click(screen.getByRole('button', { name: /Preparar acción/i }));

    await waitFor(() => expect(uniswapApi.preparePositionAction).toHaveBeenCalledWith(
      'close-keep-assets',
      expect.objectContaining({ walletAddress: owner }),
    ));
  });
});

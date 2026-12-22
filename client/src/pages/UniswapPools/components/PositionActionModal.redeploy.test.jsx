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
    markRedeployMintSent: vi.fn(),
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
  abandonsAt: Date.UTC(2026, 11, 23, 15, 30),
};

describe('PositionActionModal · redespliegue v3 entre fases', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('dice que el LP está retirado y los fondos en la wallet, y ofrece continuar o dejarlos', async () => {
    render(<PositionActionModal action="modify-range" pool={pool} wallet={walletState} pendingRedeploy={REDEPLOY_ROW} onClose={vi.fn()} />);

    expect(screen.getByText(/Tu LP #777 está retirado/)).toBeTruthy();
    expect(screen.getByText(/Los fondos están en tu wallet, sin posición/)).toBeTruthy();
    expect(screen.getByText(/Falta crear la posición nueva/)).toBeTruthy();
    expect(screen.getByText(/24 h/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Continuar' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Dejar los fondos en la wallet' })).toBeTruthy();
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
    expect(await screen.findByRole('button', { name: /Firmar 1 transacción/ })).toBeTruthy();
  });

  it('dejar los fondos cierra el redespliegue y lo confirma', async () => {
    uniswapApi.abandonRedeploy.mockResolvedValue({ ...REDEPLOY_ROW, phase: 'abandoned' });
    render(<PositionActionModal action="modify-range" pool={pool} wallet={walletState} pendingRedeploy={REDEPLOY_ROW} onClose={vi.fn()} />);

    await userEvent.click(screen.getByRole('button', { name: 'Dejar los fondos en la wallet' }));
    // Primero confirma en palabras claras: apaga la protección y cierra el hedge.
    expect(uniswapApi.abandonRedeploy).not.toHaveBeenCalled();
    expect(screen.getByText(/se apaga la protección y se cierra el hedge/)).toBeTruthy();
    expect(screen.getByText(/Los fondos se quedan en tu wallet/)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Sí, cerrar el hedge y dejar los fondos' }));
    expect(uniswapApi.abandonRedeploy).toHaveBeenCalledWith(5);
    await waitFor(() => expect(screen.getByText(/Los fondos siguen en tu wallet, sin posición/)).toBeTruthy());
  });

  it('desde la confirmación se puede volver atrás sin cerrar nada', async () => {
    render(<PositionActionModal action="modify-range" pool={pool} wallet={walletState} pendingRedeploy={REDEPLOY_ROW} onClose={vi.fn()} />);
    await userEvent.click(screen.getByRole('button', { name: 'Dejar los fondos en la wallet' }));
    await userEvent.click(screen.getByRole('button', { name: 'Volver' }));
    expect(uniswapApi.abandonRedeploy).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Continuar' })).toBeTruthy();
  });

  it('el aviso pendiente dice el plazo y que al vencer se cierra el hedge', () => {
    render(<PositionActionModal action="modify-range" pool={pool} wallet={walletState} pendingRedeploy={REDEPLOY_ROW} onClose={vi.fn()} />);
    const hint = screen.getByText(/24 h/);
    expect(hint.textContent).toMatch(/se apaga la protección y se cierra el hedge/);
    expect(hint.textContent).toMatch(/los fondos se quedan en la wallet/);
  });

  it('sin plazo (decisión de la persona) dice que el hedge sigue abierto hasta continuar o dejar los fondos', () => {
    const { container } = render(<PositionActionModal action="modify-range" pool={pool} wallet={walletState} pendingRedeploy={{ ...REDEPLOY_ROW, abandonsAt: null }} onClose={vi.fn()} />);
    expect(container.textContent).not.toMatch(/24 h|se da por abandonado|se cerrará/);
    expect(screen.getByText(/El hedge sigue abierto \(paga funding y no se reajusta\) hasta que continúes o dejes los fondos en la wallet/)).toBeTruthy();
  });

  it('sin plazo y con una protección sin orquestador, también dice que el hedge sigue abierto', () => {
    render(<PositionActionModal action="modify-range" pool={pool} wallet={walletState} pendingRedeploy={{ ...REDEPLOY_ROW, abandonsAt: null, abandonEffect: 'protection_stays' }} onClose={vi.fn()} />);
    expect(screen.getByText(/El hedge sigue abierto/)).toBeTruthy();
  });

  it('si el LP nuevo ya existía, Continuar no pide firmar: dice que ya está creado', async () => {
    uniswapApi.prepareRedeployMint.mockResolvedValue({
      alreadyMinted: true, newPositionIdentifier: '888', action: 'modify-range', network: 'arbitrum', version: 'v3',
      walletAddress: WALLET, positionIdentifier: '777', redeploy: { ...REDEPLOY_ROW, phase: 'done' }, finalize: null,
    });
    render(<PositionActionModal action="modify-range" pool={pool} wallet={walletState} pendingRedeploy={REDEPLOY_ROW} onClose={vi.fn()} />);
    await userEvent.click(screen.getByRole('button', { name: 'Continuar' }));
    expect(await screen.findByText(/La posición nueva #888 ya estaba creada/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Firmar/ })).toBeNull();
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

    expect(screen.getByText(/va en dos pasos/)).toBeTruthy();
    expect(screen.getByText(/los fondos quedan en tu wallet, sin posición/)).toBeTruthy();
  });

  it('el resumen de la fase 1 se lee como texto, sin bloques JSON', () => {
    const phase1 = {
      network: 'arbitrum', version: 'v3', walletAddress: WALLET, positionIdentifier: '777',
      txPlan: [{ kind: 'decrease_liquidity', label: 'Retirar', to: WALLET, data: '0x', value: '0x0', chainId: 42161 }],
      quoteSummary: {
        token0: { symbol: 'WETH', address: WALLET, decimals: 18 },
        token1: { symbol: 'USDC', address: WALLET, decimals: 6 },
        newRange: { tickLower: -1, tickUpper: 1, rangeLowerPrice: 1900.5, rangeUpperPrice: 2300 },
        swap: { direction: 'token0_to_token1', amountIn: '0.5', tokenIn: 'WETH', tokenOut: 'USDC', minAmountOut: '1000' },
        expectedRedeployAmounts: { amount0: '1.2', amount1: '2400' },
        redeploy: { phase: 1, phases: 2, tickLower: -1, tickUpper: 1, slippageBps: 50 },
      },
    };
    const { container } = render(<PositionActionModal action="modify-range" pool={pool} wallet={walletState} prefilledPrepareResult={phase1} onClose={vi.fn()} />);
    expect(container.textContent).not.toMatch(/[{}"]/);
    expect(screen.getByText(/Se cambian 0\.5 WETH por al menos 1000 USDC/)).toBeTruthy();
    expect(screen.getByText(/1900\.5 – 2300/)).toBeTruthy();
    expect(screen.getByText(/1\.2 WETH y 2400 USDC/)).toBeTruthy();
  });

  // ---- Revisión 2 ----

  it('el botón que cierra el hedge tiene estilo de peligro', async () => {
    render(<PositionActionModal action="modify-range" pool={pool} wallet={walletState} pendingRedeploy={REDEPLOY_ROW} onClose={vi.fn()} />);
    await userEvent.click(screen.getByRole('button', { name: 'Dejar los fondos en la wallet' }));
    const confirm = screen.getByRole('button', { name: 'Sí, cerrar el hedge y dejar los fondos' });
    expect(confirm.className).toMatch(/btnDanger/);
  });

  it('con una protección sin orquestador no promete cerrar el hedge: dice que sigue abierto', async () => {
    const row = { ...REDEPLOY_ROW, abandonEffect: 'protection_stays' };
    render(<PositionActionModal action="modify-range" pool={pool} wallet={walletState} pendingRedeploy={row} onClose={vi.fn()} />);
    expect(screen.queryByText(/se cierra el hedge/)).toBeNull();
    expect(screen.getByText(/24 h/).textContent).toMatch(/la protección no se toca y el hedge sigue abierto/);
    await userEvent.click(screen.getByRole('button', { name: 'Dejar los fondos en la wallet' }));
    expect(screen.getByText(/La protección de este LP no se toca: el hedge sigue abierto/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Sí, dejar los fondos en la wallet' })).toBeTruthy();
  });

  it('sin cobertura no habla de hedge', async () => {
    const row = { ...REDEPLOY_ROW, abandonEffect: 'none' };
    const { container } = render(<PositionActionModal action="modify-range" pool={pool} wallet={walletState} pendingRedeploy={row} onClose={vi.fn()} />);
    await userEvent.click(screen.getByRole('button', { name: 'Dejar los fondos en la wallet' }));
    expect(container.textContent).not.toMatch(/hedge/);
  });

  it('si el servidor no pudo migrar la protección al LP nuevo, lo dice y qué hacer', async () => {
    uniswapApi.prepareRedeployMint.mockResolvedValue({
      alreadyMinted: true, newPositionIdentifier: '888', action: 'modify-range', network: 'arbitrum', version: 'v3',
      walletAddress: WALLET, positionIdentifier: '777', redeploy: { ...REDEPLOY_ROW, phase: 'done' }, finalize: null,
      protectionMigrated: false,
    });
    render(<PositionActionModal action="modify-range" pool={pool} wallet={walletState} pendingRedeploy={REDEPLOY_ROW} onClose={vi.fn()} />);
    await userEvent.click(screen.getByRole('button', { name: 'Continuar' }));
    expect(await screen.findByText(/La protección sigue en el LP viejo #777/)).toBeTruthy();
    expect(screen.getByText(/volvé a protegerla sobre #888/)).toBeTruthy();
  });

  // Revisión 3 (m-D): el LP nuevo se minteó y la persona lo cerró (quemó)
  // fuera de la app antes de volver.
  const BURNED = {
    alreadyMinted: true, burned: true, newPositionIdentifier: '888', action: 'modify-range', network: 'arbitrum', version: 'v3',
    walletAddress: WALLET, positionIdentifier: '777', redeploy: { ...REDEPLOY_ROW, phase: 'done' }, finalize: null,
    protectionMigrated: null,
  };

  it('con el LP nuevo cerrado fuera de la app, lo dice, dice dónde están los fondos y que la protección sigue en el viejo', async () => {
    uniswapApi.prepareRedeployMint.mockResolvedValue({ ...BURNED, protectionOnOldLp: true });
    render(<PositionActionModal action="modify-range" pool={pool} wallet={walletState} pendingRedeploy={REDEPLOY_ROW} onClose={vi.fn()} />);
    await userEvent.click(screen.getByRole('button', { name: 'Continuar' }));
    expect(await screen.findByText(/La posición nueva #888 se creó y después se cerró fuera de la app/)).toBeTruthy();
    expect(screen.getByText(/Los fondos están en tu wallet/)).toBeTruthy();
    expect(screen.getByText(/La protección sigue en el LP viejo #777/)).toBeTruthy();
    expect(screen.queryByText(/ya estaba creada/)).toBeNull();
  });

  it('sin protección, no habla de protección', async () => {
    uniswapApi.prepareRedeployMint.mockResolvedValue({ ...BURNED, protectionOnOldLp: false });
    const { container } = render(<PositionActionModal action="modify-range" pool={pool} wallet={walletState} pendingRedeploy={REDEPLOY_ROW} onClose={vi.fn()} />);
    await userEvent.click(screen.getByRole('button', { name: 'Continuar' }));
    expect(await screen.findByText(/se cerró fuera de la app/)).toBeTruthy();
    expect(container.textContent).not.toMatch(/protecci/i);
  });
});

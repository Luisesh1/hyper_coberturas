import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import PendingRedeploysBanner from './PendingRedeploysBanner';

// Tras cerrar la pestaña o recargar, un redespliegue v3 entre fases tiene que
// seguir a la vista: la fila vive en el servidor (lp_redeploys).

const { uniswapApi } = vi.hoisted(() => ({ uniswapApi: { listRedeploys: vi.fn() } }));
vi.mock('../../../services/api', () => ({ uniswapApi }));

const ROW = {
  id: 5, action: 'modify-range', network: 'arbitrum', version: 'v3',
  walletAddress: '0x00000000000000000000000000000000000000aa', positionIdentifier: '777', phase: 'redeploying',
};

describe('PendingRedeploysBanner', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('lista los redespliegues pendientes y Continuar abre el que se eligió', async () => {
    uniswapApi.listRedeploys.mockResolvedValue([ROW]);
    const onContinue = vi.fn();
    render(<PendingRedeploysBanner onContinue={onContinue} />);

    expect(await screen.findByText(/Tu LP #777 está retirado/)).toBeTruthy();
    expect(screen.getByText(/Los fondos están en tu wallet, sin posición/)).toBeTruthy();
    expect(screen.getByText(/Falta crear la posición nueva/)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: /Continuar/ }));
    expect(onContinue).toHaveBeenCalledWith(ROW);
  });

  it('sin pendientes, o si la consulta falla, no muestra nada', async () => {
    uniswapApi.listRedeploys.mockResolvedValueOnce([]);
    const { container, rerender } = render(<PendingRedeploysBanner onContinue={vi.fn()} refreshKey={0} />);
    await waitFor(() => expect(uniswapApi.listRedeploys).toHaveBeenCalledTimes(1));
    expect(container.textContent).toBe('');

    uniswapApi.listRedeploys.mockRejectedValueOnce(new Error('red'));
    rerender(<PendingRedeploysBanner onContinue={vi.fn()} refreshKey={1} />);
    await waitFor(() => expect(uniswapApi.listRedeploys).toHaveBeenCalledTimes(2));
    expect(container.textContent).toBe('');
  });

  it('vuelve a consultar cuando cambia refreshKey (p. ej. al cerrar el modal)', async () => {
    uniswapApi.listRedeploys.mockResolvedValueOnce([ROW]).mockResolvedValueOnce([]);
    const { rerender } = render(<PendingRedeploysBanner onContinue={vi.fn()} refreshKey={0} />);
    expect(await screen.findByText(/Tu LP #777 está retirado/)).toBeTruthy();
    rerender(<PendingRedeploysBanner onContinue={vi.fn()} refreshKey={1} />);
    await waitFor(() => expect(screen.queryByText(/Tu LP #777 está retirado/)).toBeNull());
  });
});

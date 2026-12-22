import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { tradingApi } from '../../services/api';
import { TradingPanel } from './TradingPanel';

let ctx;
vi.mock('../../context/TradingContext', () => ({ useTradingContext: () => ctx }));

const ACCOUNT = { id: 7, alias: 'Principal', address: '0x' + 'a'.repeat(40) };

function makeContext(overrides = {}) {
  return {
    prices: { BTC: '50000' },
    account: { withdrawable: '500', accountValue: '800', totalMarginUsed: '0', positions: [] },
    accounts: [ACCOUNT],
    defaultAccountId: 7,
    isLoadingAccount: false,
    isLoadingAccounts: false,
    isPriceStale: false,
    isConnected: true,
    openPosition: vi.fn().mockResolvedValue({}),
    closePosition: vi.fn().mockResolvedValue({}),
    refreshAccount: vi.fn().mockResolvedValue({}),
    refreshAccountSummary: vi.fn().mockResolvedValue({}),
    addNotification: vi.fn(),
    ...overrides,
  };
}

const sizeInput = () => screen.getByPlaceholderText(/ej: (100|0\.001)$/);
const submit = () => screen.getByRole('button', { name: /a mercado$/ });

describe('/trade: formulario de abrir posición', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(tradingApi, 'getOpenOrders').mockResolvedValue({ orders: [] });
    ctx = makeContext();
  });

  it('en USDC convierte el importe a BTC, enseña nocional y margen, y abre con el tamaño en BTC', async () => {
    const user = userEvent.setup();
    render(<TradingPanel selectedAsset="BTC" />);

    await user.type(sizeInput(), '1000');

    expect(screen.getByText('0.020000')).toBeTruthy();
    expect(screen.getByText('$1,000')).toBeTruthy();
    expect(screen.getByText('$100.00 / $500.00')).toBeTruthy();

    await user.click(submit());

    await waitFor(() => expect(ctx.openPosition).toHaveBeenCalledTimes(1));
    expect(ctx.openPosition).toHaveBeenCalledWith({
      accountId: 7, asset: 'BTC', side: 'long', size: 0.02, leverage: 10, marginMode: 'cross',
    });
    await waitFor(() => expect(sizeInput().value).toBe(""));
    expect(ctx.refreshAccountSummary).toHaveBeenCalledWith(7, { force: true });
  });

  it('en BTC abre short isolated con el tamaño tal cual y el apalancamiento elegido', async () => {
    const user = userEvent.setup();
    ctx = makeContext({ account: { withdrawable: '5000', positions: [] } });
    render(<TradingPanel selectedAsset="BTC" />);

    await user.click(screen.getByRole('button', { name: '▼ Short' }));
    await user.click(screen.getByRole('button', { name: 'Isolated' }));
    await user.click(screen.getByRole('button', { name: '20x' }));
    await user.click(screen.getByRole('button', { name: 'BTC' }));
    await user.type(sizeInput(), '0.05');

    expect(screen.queryByText('En BTC')).toBeNull();
    expect(screen.getByText('$2,500')).toBeTruthy();
    expect(screen.getByText('$125.00 / $5000.00')).toBeTruthy();

    await user.click(screen.getByRole('button', { name: '▼ Short BTC a mercado' }));

    await waitFor(() => expect(ctx.openPosition).toHaveBeenCalledWith({
      accountId: 7, asset: 'BTC', side: 'short', size: 0.05, leverage: 20, marginMode: 'isolated',
    }));
  });

  it('con margen insuficiente avisa y no deja enviar', async () => {
    const user = userEvent.setup();
    render(<TradingPanel selectedAsset="BTC" />);

    await user.click(screen.getByRole('button', { name: '2x' }));
    await user.type(sizeInput(), '2000');

    expect(screen.getByText('Margen insuficiente: req $1000.00')).toBeTruthy();
    expect(submit().disabled).toBe(true);
  });

  it('sin precio, o con precios desactualizados, no deja operar', async () => {
    const user = userEvent.setup();
    ctx = makeContext({ prices: {} });
    const { unmount } = render(<TradingPanel selectedAsset="BTC" />);
    await user.type(sizeInput(), '100');
    expect(screen.getByText('Esperando precio...')).toBeTruthy();
    expect(submit().disabled).toBe(true);
    unmount();

    ctx = makeContext({ isPriceStale: true });
    render(<TradingPanel selectedAsset="BTC" />);
    await user.type(sizeInput(), '100');
    expect(screen.getByText(/Precios desactualizados/)).toBeTruthy();
    expect(submit().disabled).toBe(true);
    expect(ctx.openPosition).not.toHaveBeenCalled();
  });
});

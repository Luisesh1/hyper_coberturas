import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { tradingApi } from '../../services/api';
import { TradingPanel } from './TradingPanel';

let ctx;
vi.mock('../../context/TradingContext', () => ({ useTradingContext: () => ctx }));

const ACCOUNT = { id: 7, alias: 'Principal', address: '0x' + 'a'.repeat(40) };

const BTC_LONG = {
  asset: 'BTC', side: 'long', size: '0.1', entryPrice: '48000', marginUsed: '500',
  liquidationPrice: '40000', unrealizedPnl: '999', leverage: { value: 10 },
};
const ETH_SHORT = {
  asset: 'ETH', side: 'short', size: '-0.2', entryPrice: '3000', marginUsed: '50', unrealizedPnl: '-12.5',
};

function makeContext(overrides = {}) {
  return {
    prices: { BTC: '50000' },
    account: { withdrawable: '500', accountValue: '800', totalMarginUsed: '550', positions: [BTC_LONG, ETH_SHORT] },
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

/** La tarjeta de la posición de un activo. */
const card = (asset) => screen.getAllByText(asset, { selector: 'span' })
  .map((el) => el.closest('[class*="posCard"]'))
  .find(Boolean);
/** El valor que acompaña a una etiqueta dentro de una tarjeta. */
const detail = (asset, label) => within(card(asset)).getByText(label).nextSibling.textContent;
const sltpDialog = () => screen.queryByRole('dialog', { name: 'Configurar SL/TP' });

describe('/trade: posiciones abiertas', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(tradingApi, 'getOpenOrders').mockResolvedValue({ orders: [] });
    ctx = makeContext();
  });

  it('un long con precio en vivo calcula PnL, ROE, valor y distancia a liquidación con ese precio', () => {
    render(<TradingPanel selectedAsset="BTC" />);

    const btc = within(card('BTC'));
    expect(btc.getByText('▲ L 10x')).toBeTruthy();
    expect(btc.getByText('+$200.00')).toBeTruthy();
    expect(detail('BTC', 'Tamano')).toBe('0.1000 BTC');
    expect(detail('BTC', 'Valor')).toBe('$5,000.00');
    expect(detail('BTC', 'Entrada')).toBe('$48,000.00');
    expect(detail('BTC', 'Actual')).toBe('$50,000.00');
    expect(detail('BTC', 'Liquidacion')).toBe('$40,000.00 (20.0%)');
    expect(detail('BTC', 'Margen')).toBe('$500.00');
    expect(detail('BTC', 'ROE')).toBe('40.00%');
  });

  it('un short sin precio en vivo usa el PnL del exchange, el tamaño en positivo y el apalancamiento del formulario', async () => {
    const user = userEvent.setup();
    render(<TradingPanel selectedAsset="BTC" />);

    const eth = within(card('ETH'));
    expect(eth.getByText('▼ S 10x')).toBeTruthy();
    expect(eth.getByText('$-12.50')).toBeTruthy();
    expect(detail('ETH', 'Tamano')).toBe('0.2000 ETH');
    expect(detail('ETH', 'Valor')).toBe('—');
    expect(detail('ETH', 'Actual')).toBe('—');
    expect(eth.queryByText('Liquidacion')).toBeNull();
    expect(detail('ETH', 'ROE')).toBe('-25.00%');

    await user.click(screen.getByRole('button', { name: '20x' }));
    expect(eth.getByText('▼ S 20x')).toBeTruthy();
    expect(within(card('BTC')).getByText('▲ L 10x')).toBeTruthy();
  });

  it('cuenta las posiciones y, sin ninguna, cargando o sin cuenta, lo dice', () => {
    const { unmount } = render(<TradingPanel selectedAsset="BTC" />);
    expect(screen.getByText('Posiciones abiertas').textContent).toBe('Posiciones abiertas2');
    unmount();

    ctx = makeContext({ account: { withdrawable: '500', positions: [] } });
    const second = render(<TradingPanel selectedAsset="BTC" />);
    expect(screen.getByText('Sin posiciones abiertas')).toBeTruthy();
    expect(screen.getByText('Posiciones abiertas').textContent).toBe('Posiciones abiertas');
    second.unmount();

    ctx = makeContext({ isLoadingAccount: true, account: null });
    const third = render(<TradingPanel selectedAsset="BTC" />);
    expect(screen.getByText('Cargando posiciones...')).toBeTruthy();
    expect(screen.queryByText('Sin posiciones abiertas')).toBeNull();
    third.unmount();

    ctx = makeContext({ defaultAccountId: null, account: null });
    tradingApi.getOpenOrders.mockClear();
    render(<TradingPanel selectedAsset="BTC" />);
    expect(screen.getByText('Selecciona una cuenta')).toBeTruthy();
    expect(screen.queryByText('Sin posiciones abiertas')).toBeNull();
    expect(tradingApi.getOpenOrders).not.toHaveBeenCalled();
  });

  it('"Cerrar todo" pide confirmación, cierra esa posición en la cuenta elegida y luego refresca la cuenta', async () => {
    let finish;
    ctx = makeContext({ closePosition: vi.fn(() => new Promise((resolve) => { finish = resolve; })) });
    const user = userEvent.setup();
    render(<TradingPanel selectedAsset="BTC" />);

    await user.click(within(card('ETH')).getByRole('button', { name: 'Cerrar todo' }));
    const confirm = screen.getByRole('dialog', { name: 'Cerrar posicion' });
    expect(within(confirm).getByText('¿Cerrar toda la posicion de ETH a mercado? Esta accion no se puede deshacer.')).toBeTruthy();
    await user.click(within(confirm).getByRole('button', { name: 'Cancelar' }));
    expect(screen.queryByRole('dialog', { name: 'Cerrar posicion' })).toBeNull();
    expect(ctx.closePosition).not.toHaveBeenCalled();

    await user.click(within(card('ETH')).getByRole('button', { name: 'Cerrar todo' }));
    await user.click(within(screen.getByRole('dialog', { name: 'Cerrar posicion' })).getByRole('button', { name: 'Cerrar posicion' }));

    expect(ctx.closePosition).toHaveBeenCalledWith({ accountId: 7, asset: 'ETH' });
    const closing = await within(card('ETH')).findByRole('button', { name: 'Cerrando...' });
    expect(closing.disabled).toBe(true);
    expect(within(card('BTC')).getByRole('button', { name: 'Cerrar todo' }).disabled).toBe(false);

    ctx.refreshAccount.mockClear();
    finish({});
    await within(card('ETH')).findByRole('button', { name: 'Cerrar todo' });
    await waitFor(
      () => expect(ctx.refreshAccount).toHaveBeenCalledWith({ accountId: 7, force: true }),
      { timeout: 2000 },
    );
  });

  it('si cerrar falla, el botón vuelve a "Cerrar todo" y no refresca', async () => {
    ctx = makeContext({ closePosition: vi.fn().mockRejectedValue(new Error('rechazado')) });
    const user = userEvent.setup();
    render(<TradingPanel selectedAsset="BTC" />);

    ctx.refreshAccount.mockClear();
    await user.click(within(card('BTC')).getByRole('button', { name: 'Cerrar todo' }));
    await user.click(within(screen.getByRole('dialog', { name: 'Cerrar posicion' })).getByRole('button', { name: 'Cerrar posicion' }));

    await waitFor(() => expect(ctx.closePosition).toHaveBeenCalledWith({ accountId: 7, asset: 'BTC' }));
    expect((await within(card('BTC')).findByRole('button', { name: 'Cerrar todo' })).disabled).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(ctx.refreshAccount).not.toHaveBeenCalled();
  });
});

describe('/trade: SL/TP de una posición', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(tradingApi, 'getOpenOrders').mockResolvedValue({ orders: [] });
    ctx = makeContext();
  });

  it('solo con stop loss: envía el tamaño de la posición y deja el take profit fuera, cierra y avisa con la cuenta', async () => {
    const setSLTP = vi.spyOn(tradingApi, 'setSLTP').mockResolvedValue({});
    const user = userEvent.setup();
    render(<TradingPanel selectedAsset="BTC" />);

    await user.click(within(card('BTC')).getByRole('button', { name: 'SL/TP' }));
    const dialog = sltpDialog();
    expect(within(dialog).getByText('SL / TP — BTC ▲ Long')).toBeTruthy();
    const confirmBtn = within(dialog).getByRole('button', { name: 'Confirmar SL/TP' });
    expect(confirmBtn.disabled).toBe(true);

    await user.type(within(dialog).getByPlaceholderText('ej: 90000'), '45000');
    expect(confirmBtn.disabled).toBe(false);
    await user.click(confirmBtn);

    await waitFor(() => expect(sltpDialog()).toBeNull());
    expect(setSLTP).toHaveBeenCalledWith({
      accountId: 7, asset: 'BTC', side: 'long', size: 0.1, slPrice: 45000, tpPrice: undefined,
    });
    expect(ctx.addNotification).toHaveBeenCalledWith('success', expect.stringMatching(/^Principal.*\nSL\/TP configurado para BTC$/));
  });

  it('en un short con tamaño negativo envía el tamaño en positivo y los dos precios; mientras, dice "Enviando..."', async () => {
    let finish;
    const setSLTP = vi.spyOn(tradingApi, 'setSLTP').mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const user = userEvent.setup();
    render(<TradingPanel selectedAsset="BTC" />);

    await user.click(within(card('ETH')).getByRole('button', { name: 'SL/TP' }));
    const dialog = sltpDialog();
    expect(within(dialog).getByText('SL / TP — ETH ▼ Short')).toBeTruthy();
    await user.type(within(dialog).getByPlaceholderText('ej: 90000'), '3200');
    await user.type(within(dialog).getByPlaceholderText('ej: 105000'), '2500.5');
    await user.keyboard('{Enter}');

    const busy = await within(dialog).findByRole('button', { name: 'Enviando...' });
    expect(busy.disabled).toBe(true);
    expect(setSLTP).toHaveBeenCalledWith({
      accountId: 7, asset: 'ETH', side: 'short', size: 0.2, slPrice: 3200, tpPrice: 2500.5,
    });
    finish({});
    await waitFor(() => expect(sltpDialog()).toBeNull());
  });

  it('si el exchange lo rechaza, enseña el error y no cierra; al abrirlo de nuevo empieza vacío', async () => {
    vi.spyOn(tradingApi, 'setSLTP').mockRejectedValue(new Error('Trigger inválido'));
    const user = userEvent.setup();
    render(<TradingPanel selectedAsset="BTC" />);

    await user.click(within(card('BTC')).getByRole('button', { name: 'SL/TP' }));
    await user.type(within(sltpDialog()).getByPlaceholderText('ej: 105000'), '60000');
    await user.click(within(sltpDialog()).getByRole('button', { name: 'Confirmar SL/TP' }));

    expect(await within(sltpDialog()).findByText('Trigger inválido')).toBeTruthy();
    expect(within(sltpDialog()).getByRole('button', { name: 'Confirmar SL/TP' }).disabled).toBe(false);
    expect(ctx.addNotification).not.toHaveBeenCalledWith('success', expect.anything());

    await user.click(within(sltpDialog()).getByRole('button', { name: 'Cerrar' }));
    expect(sltpDialog()).toBeNull();

    await user.click(within(card('ETH')).getByRole('button', { name: 'SL/TP' }));
    expect(within(sltpDialog()).getByText('SL / TP — ETH ▼ Short')).toBeTruthy();
    expect(within(sltpDialog()).queryByText('Trigger inválido')).toBeNull();
    expect(within(sltpDialog()).getByPlaceholderText('ej: 90000').value).toBe('');
    expect(within(sltpDialog()).getByPlaceholderText('ej: 105000').value).toBe('');
  });

  it('tocar fuera cierra sin enviar; tocar dentro no', async () => {
    const setSLTP = vi.spyOn(tradingApi, 'setSLTP').mockResolvedValue({});
    const user = userEvent.setup();
    render(<TradingPanel selectedAsset="BTC" />);

    await user.click(within(card('BTC')).getByRole('button', { name: 'SL/TP' }));
    await user.click(within(sltpDialog()).getByText('Stop Loss (precio trigger)'));
    expect(sltpDialog()).toBeTruthy();
    await user.click(sltpDialog().parentElement);
    expect(sltpDialog()).toBeNull();
    expect(setSLTP).not.toHaveBeenCalled();
  });
});

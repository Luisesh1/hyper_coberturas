import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { HedgePanel } from './HedgePanel';

let ctx;
vi.mock('../../context/TradingContext', () => ({ useTradingContext: () => ctx }));
vi.mock('../../context/AuthContext', () => ({ useAuth: () => ({ user: { username: 'ana' } }) }));

const ACCOUNT = { id: 7, alias: 'Principal', address: '0x' + 'b'.repeat(40) };

function makeContext(overrides = {}) {
  return {
    prices: { BTC: '95000' },
    hedges: [],
    accounts: [ACCOUNT],
    defaultAccountId: 7,
    isLoadingAccounts: false,
    createHedge: vi.fn().mockResolvedValue({}),
    cancelHedge: vi.fn().mockResolvedValue({}),
    refreshHedges: vi.fn().mockResolvedValue({}),
    refreshAccountSummary: vi.fn().mockResolvedValue({}),
    isPriceStale: false,
    isConnected: true,
    ...overrides,
  };
}

const entryInput = () => screen.getByPlaceholderText('ej: 95000');
const exitInput = (long = false) => screen.getByPlaceholderText(long ? 'ej: 90000' : 'ej: 100000');
const sizeInput = () => screen.getByPlaceholderText(/^ej: (500|0\.01)$/);
const text = (t) => screen.queryByText(t);

describe('/coberturas: formulario de abrir cobertura', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    ctx = makeContext();
  });

  it('short por defecto: la salida automática sube un 0,05 %, el tamaño en USDC se divide por la entrada y se envía todo', async () => {
    const user = userEvent.setup();
    render(<HedgePanel selectedAsset="BTC" />);

    await user.type(entryInput(), '100000');
    expect(exitInput().value).toBe('100050.00');
    expect(exitInput().disabled).toBe(true);
    expect(text('⚡ Activaria inmediatamente')).toBeTruthy();

    await user.type(sizeInput(), '1000');
    await user.type(screen.getByPlaceholderText('ej: Cobertura BTC bajista Q3'), 'Q3');

    expect(text('≈ 0.010000 BTC')).toBeTruthy();
    expect(text('SHORT Isolated 10x')).toBeTruthy();
    expect(text('$1,000')).toBeTruthy();
    expect(text('$100')).toBeTruthy();

    await user.click(screen.getByRole('button', { name: '▼ Activar cobertura SHORT' }));

    await waitFor(() => expect(ctx.createHedge).toHaveBeenCalledTimes(1));
    expect(ctx.createHedge).toHaveBeenCalledWith({
      accountId: 7, asset: 'BTC', entryPrice: '100000', exitPrice: '100050.00',
      size: 0.01, leverage: 10, label: 'Q3', direction: 'short',
    });
    await waitFor(() => expect(entryInput().value).toBe(''));
    expect(sizeInput().value).toBe('');
    expect(ctx.refreshAccountSummary).toHaveBeenCalledWith(7, { force: true });
  });

  it('long con salida manual: rechaza un SL por encima de la entrada y acepta uno por debajo', async () => {
    const user = userEvent.setup();
    render(<HedgePanel selectedAsset="BTC" />);

    await user.click(screen.getByRole('button', { name: '▲ Long' }));
    await user.click(screen.getByRole('checkbox'));
    await user.type(entryInput(), '100000');
    expect(text('+5.26% del precio actual')).toBeTruthy();

    await user.type(exitInput(true), '101000');
    expect(text('SL debe ser < entrada')).toBeTruthy();
    const submit = () => screen.getByRole('button', { name: '▲ Activar cobertura LONG' });
    await user.click(screen.getByRole('button', { name: 'BTC' }));
    await user.type(sizeInput(), '0.5');
    expect(submit().disabled).toBe(true);

    await user.clear(exitInput(true));
    await user.type(exitInput(true), '95000');
    expect(text('SL debe ser < entrada')).toBeNull();
    expect(text('SL a 5.00% bajo entrada')).toBeTruthy();

    await user.click(screen.getByRole('button', { name: '5x' }));
    expect(text('LONG Isolated 5x')).toBeTruthy();
    expect(text('$50,000')).toBeTruthy();
    expect(text('$10,000')).toBeTruthy();

    await user.click(submit());
    await waitFor(() => expect(ctx.createHedge).toHaveBeenCalledWith({
      accountId: 7, asset: 'BTC', entryPrice: '100000', exitPrice: '95000',
      size: 0.5, leverage: 5, label: '', direction: 'long',
    }));
  });

  it('el porcentaje automático se guarda por persona y mueve la salida; sin entrada, el tamaño usa el precio actual', async () => {
    const user = userEvent.setup();
    render(<HedgePanel selectedAsset="BTC" />);

    await user.type(sizeInput(), '950');
    expect(text('≈ 0.010000 BTC')).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Editar porcentaje de auto-exit' }));
    const dialog = screen.getByRole('dialog', { name: 'Editar diferencial automatico' });
    const pct = dialog.querySelector('input');
    await user.clear(pct);
    await user.type(pct, '1');
    await user.click(screen.getByRole('button', { name: 'Guardar' }));

    expect(localStorage.getItem('hedge_autoexit_pct_ana')).toBe('1');
    expect(text('Auto 1%')).toBeTruthy();
    await user.type(entryInput(), '100000');
    expect(exitInput().value).toBe('101000.00');
  });

  it('lo tecleado en el porcentaje no se pierde aunque se escriba despacio', async () => {
    const user = userEvent.setup();
    render(<HedgePanel selectedAsset="BTC" />);

    await user.click(screen.getByRole('button', { name: 'Editar porcentaje de auto-exit' }));
    const pct = screen.getByRole('dialog', { name: 'Editar diferencial automatico' }).querySelector('input');
    await user.clear(pct);
    await user.type(pct, '10');
    await new Promise((resolve) => setTimeout(resolve, 120));
    await user.type(pct, '1');

    expect(pct.value).toBe('101');
  });

  it('un porcentaje de 0 o de más de 100 no se guarda; una entrada short bajo el precio dice cuánto baja', async () => {
    const user = userEvent.setup();
    render(<HedgePanel selectedAsset="BTC" />);

    for (const bad of ['0', '101']) {
      await user.click(screen.getByRole('button', { name: 'Editar porcentaje de auto-exit' }));
      const pct = (await screen.findByRole('dialog', { name: 'Editar diferencial automatico' })).querySelector('input');
      await user.clear(pct);
      await user.type(pct, bad);
      await user.click(screen.getByRole('button', { name: 'Guardar' }));
      expect(screen.getByRole('dialog', { name: 'Editar diferencial automatico' })).toBeTruthy();
      expect(localStorage.getItem('hedge_autoexit_pct_ana')).toBeNull();
      await user.click(screen.getByRole('button', { name: 'Cancelar' }));
    }
    expect(text('Auto 0.05%')).toBeTruthy();

    await user.type(entryInput(), '90250');
    expect(text('-5.00% del precio actual')).toBeTruthy();
    expect(exitInput().value).toBe('90295.13');
  });

  it('sin cuenta no deja crear la cobertura', async () => {
    const user = userEvent.setup();
    ctx = makeContext({ defaultAccountId: null });
    render(<HedgePanel selectedAsset="BTC" />);

    await user.type(entryInput(), '100000');
    await user.type(sizeInput(), '1000');

    expect(text('Selecciona una cuenta para crear la cobertura.')).toBeTruthy();
    expect(screen.getByRole('button', { name: '▼ Activar cobertura SHORT' }).disabled).toBe(true);
    expect(ctx.createHedge).not.toHaveBeenCalled();
  });
});

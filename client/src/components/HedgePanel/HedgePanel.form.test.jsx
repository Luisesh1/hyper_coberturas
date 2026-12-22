import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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

describe('/coberturas: detalles del formulario que la división en piezas no debe cambiar', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    ctx = makeContext();
  });

  const openPct = async (user) => {
    await user.click(screen.getByRole('button', { name: 'Editar porcentaje de auto-exit' }));
    return screen.getByRole('dialog', { name: 'Editar diferencial automatico' });
  };
  const dialog = () => screen.queryByRole('dialog', { name: 'Editar diferencial automatico' });

  it('el porcentaje guardado de la persona se carga al entrar y el modal lo trae seleccionado para reemplazarlo', async () => {
    localStorage.setItem('hedge_autoexit_pct_ana', '2');
    const user = userEvent.setup();
    render(<HedgePanel selectedAsset="BTC" />);

    expect(text('Auto 2%')).toBeTruthy();
    const modal = await openPct(user);
    const pct = modal.querySelector('input');
    expect(pct.value).toBe('2');
    expect(document.activeElement).toBe(pct);
    expect(text('Valor actual: 2% · personalizado')).toBeTruthy();

    await user.keyboard('3');
    expect(pct.value).toBe('3');
  });

  it('con el valor por defecto el modal lo dice; Enter guarda y Escape cierra sin guardar', async () => {
    const user = userEvent.setup();
    render(<HedgePanel selectedAsset="BTC" />);

    const modal = await openPct(user);
    expect(text('Valor actual: 0.05% · valor por defecto')).toBeTruthy();
    await user.keyboard('7{Escape}');
    expect(dialog()).toBeNull();
    expect(localStorage.getItem('hedge_autoexit_pct_ana')).toBeNull();
    expect(text('Auto 0.05%')).toBeTruthy();
    expect(modal.isConnected).toBe(false);

    await openPct(user);
    await user.keyboard('0.5{Enter}');
    expect(dialog()).toBeNull();
    expect(localStorage.getItem('hedge_autoexit_pct_ana')).toBe('0.5');
    expect(text('Auto 0.5%')).toBeTruthy();
  });

  it('el modal se cierra sin guardar con la cruz o tocando fuera, y no se cierra tocando dentro', async () => {
    const user = userEvent.setup();
    render(<HedgePanel selectedAsset="BTC" />);

    await openPct(user);
    await user.keyboard('9');
    await user.click(screen.getByRole('button', { name: 'Cerrar' }));
    expect(dialog()).toBeNull();

    const modal = await openPct(user);
    expect(modal.querySelector('input').value).toBe('0.05');
    await user.click(screen.getByText('Porcentaje de separacion entre precio de entrada y SL automatico.'));
    expect(dialog()).toBeTruthy();
    await user.click(modal.parentElement);
    expect(dialog()).toBeNull();
    expect(localStorage.getItem('hedge_autoexit_pct_ana')).toBeNull();
    expect(text('Auto 0.05%')).toBeTruthy();
  });

  it('cambiar de dirección borra la salida y cambia textos; el botón Actual pone el precio en entrada y, en manual, en salida', async () => {
    const user = userEvent.setup();
    render(<HedgePanel selectedAsset="BTC" />);

    expect(text('$95,000.00')).toBeTruthy();
    expect(text('precio ≤')).toBeTruthy();
    expect(text('Salida')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: 'Actual' })).toHaveLength(1);

    await user.click(screen.getByRole('button', { name: 'Actual' }));
    expect(entryInput().value).toBe('95000.00');
    expect(exitInput().value).toBe('95047.50');
    expect(text('⚡ Activaria inmediatamente')).toBeTruthy();

    await user.click(screen.getByRole('button', { name: '▲ Long' }));
    expect(text('precio ≥')).toBeTruthy();
    expect(text('Salida SL')).toBeTruthy();
    expect(exitInput(true).value).toBe('94952.50');
    expect(screen.getByPlaceholderText('ej: Cobertura BTC alcista Q3')).toBeTruthy();

    await user.click(screen.getByRole('checkbox'));
    await user.click(screen.getByRole('button', { name: '▼ Short' }));
    expect(exitInput().value).toBe('');
    expect(exitInput().disabled).toBe(false);
    const [, exitActual] = screen.getAllByRole('button', { name: 'Actual' });
    await user.click(exitActual);
    expect(exitInput().value).toBe('95000.00');
    expect(text('Salida debe ser > entrada')).toBeTruthy();
  });

  it('cambiar la unidad del tamaño lo borra; el par se escribe en mayúsculas; el deslizador fija el apalancamiento', async () => {
    const user = userEvent.setup();
    render(<HedgePanel selectedAsset="BTC" />);

    expect(text('Cantidad (USDC)')).toBeTruthy();
    await user.type(sizeInput(), '500');
    await user.click(screen.getByRole('button', { name: 'BTC' }));
    expect(text('Cantidad (BTC)')).toBeTruthy();
    expect(sizeInput().value).toBe('');
    expect(sizeInput().getAttribute('step')).toBe('0.0001');
    await user.type(sizeInput(), '0.25');
    expect(text(/≈/)).toBeNull();

    const slider = screen.getByRole('slider');
    fireEvent.change(slider, { target: { value: '33' } });
    expect(text('33x Isolated')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: '20x' }));
    expect(text('20x Isolated')).toBeTruthy();
    expect(slider.value).toBe('20');

    const pair = screen.getByPlaceholderText('BTC');
    await user.clear(pair);
    await user.type(pair, 'eth');
    expect(pair.value).toBe('ETH');
    expect(screen.getByText('Precio actual').nextSibling.textContent).toBe('—');
    expect(screen.queryAllByRole('button', { name: 'Actual' })).toHaveLength(0);
    expect(screen.getByRole('button', { name: 'ETH' })).toBeTruthy();
  });

  it('el resumen muestra cuándo activa, cuándo cierra y el rango', async () => {
    const user = userEvent.setup();
    render(<HedgePanel selectedAsset="BTC" />);

    expect(text('Resumen')).toBeNull();
    await user.type(entryInput(), '100000');
    await user.type(sizeInput(), '1000');

    expect(text('Resumen')).toBeTruthy();
    const value = (label) => screen.getByText(label).nextSibling.textContent;
    // Estas tres cifras usan la configuración regional del navegador (el nocional y el margen, en-US).
    const [a, b] = [(100000).toLocaleString(), (100050).toLocaleString()];
    expect(value('Activa cuando')).toBe(`≤ $${a}`);
    expect(value('Cierra SL cuando')).toBe(`≥ $${b}`);
    expect(value('Rango')).toBe(`$${a} — $${b}`);
  });

  it('mientras se crea dice "Creando..." y no deja repetir; si falla, conserva lo escrito', async () => {
    let reject;
    ctx = makeContext({ createHedge: vi.fn(() => new Promise((_, r) => { reject = r; })) });
    const user = userEvent.setup();
    render(<HedgePanel selectedAsset="BTC" />);

    await user.type(entryInput(), '100000');
    await user.type(sizeInput(), '1000');
    await user.click(screen.getByRole('button', { name: '▼ Activar cobertura SHORT' }));

    const busy = await screen.findByRole('button', { name: 'Creando...' });
    expect(busy.disabled).toBe(true);
    reject(new Error('rechazada'));

    await screen.findByRole('button', { name: '▼ Activar cobertura SHORT' });
    expect(entryInput().value).toBe('100000');
    expect(sizeInput().value).toBe('1000');
    expect(ctx.refreshAccountSummary).not.toHaveBeenCalled();
  });

  it('elegir otra cuenta la usa al crear y refresca su saldo', async () => {
    const other = { id: 9, alias: 'Secundaria', address: '0x' + 'c'.repeat(40) };
    ctx = makeContext({ accounts: [ACCOUNT, other] });
    const user = userEvent.setup();
    render(<HedgePanel selectedAsset="BTC" />);

    await user.click(screen.getByRole('button', { name: /Cuenta de cobertura/ }));
    await user.click(within(screen.getByRole('listbox')).getByRole('option', { name: /Secundaria/ }));
    expect(ctx.refreshAccountSummary).toHaveBeenCalledWith(9, { force: true });

    await user.type(entryInput(), '100000');
    await user.type(sizeInput(), '1000');
    await user.click(screen.getByRole('button', { name: '▼ Activar cobertura SHORT' }));
    await waitFor(() => expect(ctx.createHedge).toHaveBeenCalledWith(expect.objectContaining({ accountId: 9 })));
  });
});

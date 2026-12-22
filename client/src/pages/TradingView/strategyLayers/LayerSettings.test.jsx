import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { NO_CUTOFF } from '../../../features/strategy-trades/tradeModel';
import LayerSettings, { RangeDialog } from './LayerSettings';
import StrategyChips from './StrategyChips';

const H = 3_600_000;
const FROM = Date.UTC(2026, 9, 1);
const ETH = { symbol: 'ETH', datasource: 'hyperliquid' };
const trade = (id, hour, pnl) => ({
  id, side: 'long', qty: 1, status: 'closed', pnl, entry: { time: FROM + hour * H, price: 10 }, exits: [{ time: FROM + (hour + 2) * H, price: 11, qty: 1, pnl }],
});
const LAYER = {
  id: 1, origin: 'simulation', versionId: 7, strategyId: 1, name: 'Cruce', number: 3, asset: 'ETH', datasource: 'hyperliquid', timeframe: '1h',
  from: FROM, to: FROM + 500 * H, actualFrom: FROM, actualTo: FROM + 500 * H, color: '#5ca3ff', visible: true, status: 'ready', showLinks: true, showLevels: true,
  operations: [trade('a', 1, 30), trade('b', 5, -10)],
};
const open = (layer, props = {}) => render(
  <MemoryRouter><LayerSettings layer={{ ...LAYER, ...layer }} asset={ETH} cutoffMs={NO_CUTOFF} shownCount={2} onClose={() => {}} {...props} /></MemoryRouter>,
);
const text = () => screen.getByRole('dialog').textContent;
afterEach(cleanup);

describe('LayerSettings', () => {
  it('resume las cerradas', () => {
    open();
    expect(text()).toMatch(/2 operaciones, 2 cerradas\. Resultado de las cerradas: \+\$?20/);
  });

  it('si no se ven las más antiguas, el resultado dice que es solo el de las que se ven', () => {
    open({ origin: 'shadow', botId: 5, dropped: 4 });
    expect(text()).toMatch(/Resultado de las cerradas que se ven aquí: \+\$?20/);
  });

  it('en replay solo cuenta lo conocido y no ofrece ampliar', () => {
    open({}, { cutoffMs: FROM + 4 * H });
    expect(text()).toMatch(/Hasta este momento del replay: 1 operación, 1 cerrada\..*\+\$?30/);
    expect(screen.queryByRole('button', { name: 'Ampliar rango' })).toBeNull();
    cleanup();
    open({}, { cutoffMs: FROM + 2 * H, shownCount: 1 });
    expect(text()).toContain('Hasta este momento del replay: 1 operación, 0 cerradas.');
    expect(text()).not.toContain('Resultado');
    cleanup();
    open({}, { cutoffMs: FROM - H, shownCount: 0 });
    expect(text()).toContain('es anterior a las operaciones calculadas');
  });

  it('una capa de otro activo ofrece abrirlo y no enseña operaciones', () => {
    const onOpenAsset = vi.fn();
    open({ asset: 'BTC' }, { onOpenAsset });
    fireEvent.click(screen.getByRole('button', { name: 'Abrir BTC en Hyperliquid' }));
    expect(onOpenAsset).toHaveBeenCalledWith({ symbol: 'BTC', datasource: 'hyperliquid', name: 'BTC' });
    expect(screen.queryByRole('button', { name: 'Ver operaciones' })).toBeNull();
  });

  it('explica el fallo y deja reintentar', () => {
    const onRetry = vi.fn();
    open({ status: 'error', error: 'El activo no existe', operations: null }, { onRetry });
    expect(screen.getByRole('alert').textContent).toContain('El activo no existe');
    fireEvent.click(screen.getByRole('button', { name: 'Calcular de nuevo' }));
    expect(onRetry).toHaveBeenCalledWith(1);
  });
});

describe('RangeDialog', () => {
  it('calcula solo al confirmar y no ofrece lo que pasa de 4.000 velas', () => {
    const onExtend = vi.fn();
    render(<MemoryRouter><RangeDialog layer={LAYER} start={{ label: 'Desde lo que ves ahora', from: FROM - 5_000 * H }} onExtend={onExtend} onClose={() => {}} /></MemoryRouter>);
    expect(screen.getByRole('radio', { name: /Desde lo que ves ahora/ }).disabled).toBe(true);
    expect(text()).toContain('crea una prueba en el Laboratorio');
    fireEvent.click(screen.getByRole('radio', { name: /El máximo en pantalla/ }));
    expect(onExtend).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Calcular de nuevo' }));
    expect(onExtend).toHaveBeenCalledWith(LAYER.to - 4_000 * H);
  });
});

describe('avisos para lectores de pantalla', () => {
  it('dicen que se calcula, que falló y que terminó, sin contar operaciones', () => {
    const props = { asset: ETH, timeframe: '1h', onOpen: () => {} };
    const { rerender } = render(<StrategyChips layers={[]} {...props} />);
    const status = screen.getByRole('status');
    const show = (layer) => rerender(<StrategyChips layers={[{ ...LAYER, ...layer }]} {...props} />);
    show({ status: 'loading' });
    expect(status.textContent).toBe('Cruce v3: calculando.');
    show({ status: 'error' });
    expect(status.textContent).toBe('Cruce v3: no se pudo calcular.');
    show({});
    expect(status.textContent).toBe('Cruce v3: ya está en la gráfica.');
    show({ operations: [] });
    expect(status.textContent).toBe('Cruce v3: ya está en la gráfica.');
  });
});

describe('StrategyChips', () => {
  const chips = (layer, props) => render(<StrategyChips layers={[{ ...LAYER, ...layer }]} asset={ETH} timeframe="1h" onOpen={() => {}} {...props} />);
  it.each([
    [{}, {}, '2 op.'],
    [{}, { cutoffMs: FROM + 2 * H }, '1 op.'],
    [{}, { timeframe: '4h' }, 'calculada en 1h'],
    [{ datasource: 'binance' }, { asset: { symbol: 'ETH', datasource: 'binance' } }, 'Datos de Binance'],
    [{ status: 'loading' }, {}, 'Calculando'],
    [{ status: 'loading', isWaiting: true }, {}, 'En espera'],
    [{ status: 'error' }, {}, 'No se pudo calcular'],
    [{ visible: false }, {}, 'oculta'],
    [{ asset: 'BTC' }, {}, 'Opera BTC: aquí no se pinta'],
  ])('dice con palabras su estado: %j %j', (layer, props, expected) => {
    chips(layer, props);
    expect(screen.getByRole('group').textContent).toContain(expected);
  });
});

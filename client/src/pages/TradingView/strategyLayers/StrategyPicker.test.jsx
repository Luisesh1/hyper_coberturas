import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';

vi.mock('../../../services/api', () => ({
  labApi: { listExperiments: vi.fn(), listShadows: vi.fn() },
  strategiesApi: { list: vi.fn(), listVersions: vi.fn() },
  botsApi: { list: vi.fn() },
}));
import { botsApi, labApi, strategiesApi } from '../../../services/api';
import StrategyPicker from './StrategyPicker';

const H = 3_600_000;
const FROM = Date.UTC(2026, 9, 1);
const ETH = { symbol: 'ETH', datasource: 'hyperliquid' };
const experiment = (id, asset) => ({
  id, strategyId: 1, versionId: 7, hypothesis: `idea ${id}`, config: { asset, timeframe: '4h' },
  runs: [{ id: id * 10, status: 'completed', from: FROM, to: FROM + 90 * H }, { id: id * 10 + 1, status: 'failed', from: FROM, to: FROM + H }],
});
const layers = (count) => Array.from({ length: count }, (_, id) => ({ id, origin: 'simulation', versionId: id, asset: 'ETH', datasource: 'hyperliquid', timeframe: '1h' }));

function open(props = {}) {
  const on = { onSimulate: vi.fn(), onAddExperiment: vi.fn(), onOpenAsset: vi.fn(), onRemove: vi.fn(), onClose: vi.fn() };
  render(
    <MemoryRouter>
      <StrategyPicker layers={[]} asset={ETH} timeframes={['1h']} rangeOf={() => ({ from: FROM, to: FROM + 500 * H, candles: 500, isLimited: false })} {...on} {...props} />
    </MemoryRouter>,
  );
  return on;
}
const simulateButton = () => screen.findByRole('button', { name: 'Simular en esta gráfica' });
const showExperiments = async () => { fireEvent.click(await screen.findByRole('button', { name: 'Experimento' })); };

beforeEach(() => {
  strategiesApi.list.mockResolvedValue([{ id: 1, name: 'Cruce' }]);
  strategiesApi.listVersions.mockResolvedValue([{ id: 6, number: 2 }, { id: 7, number: 3, changeNote: 'más lenta' }]);
  labApi.listExperiments.mockResolvedValue({ items: [experiment(1, 'BTC'), experiment(2, 'ETH')], nextCursor: null });
});
afterEach(cleanup);

describe('StrategyPicker', () => {
  it('propone la última versión sobre lo que se ve', async () => {
    const on = open();
    await screen.findByText('v3 · más lenta');
    fireEvent.click(await simulateButton());
    expect(on.onSimulate).toHaveBeenCalledWith({
      strategyId: 1, versionId: 7, name: 'Cruce', number: 3, asset: 'ETH', datasource: 'hyperliquid', timeframe: '1h', from: FROM, to: FROM + 500 * H,
    });
  });

  it('avisa si los datos no son de Hyperliquid', async () => {
    open({ asset: { symbol: 'ETHUSDT', datasource: 'binance' } });
    expect(await screen.findByText(/Los datos son de Binance/)).toBeTruthy();
  });

  it('si la gráfica abarca más de 4.000 velas, lo dice antes de calcular y manda las largas al Laboratorio', async () => {
    open({ rangeOf: () => ({ from: FROM, to: FROM + 4_000 * H, candles: 4_000, isLimited: true }) });
    expect((await screen.findByText(/más de 4[.,\s]?000 velas/)).textContent).toMatch(/Se calculará solo.*crea una prueba en el Laboratorio: admite 20[.,\s]?000 velas/);
  });

  it('con tres capas no deja añadir otra y explica por qué', async () => {
    open({ layers: layers(3) });
    expect(screen.getByText(/Quita una para añadir otra/)).toBeTruthy();
    await screen.findByText('v3 · más lenta');
    expect((await simulateButton()).disabled).toBe(true);
    await showExperiments();
    expect((await screen.findByRole('button', { name: /^Añadir Prueba 2/ })).disabled).toBe(true);
  });

  it('con tres capas deja calcular otra vez una que ya está', async () => {
    const [first, ...rest] = layers(3);
    open({ layers: [{ ...first, versionId: 7 }, ...rest] });
    await screen.findByText('v3 · más lenta');
    expect((await simulateButton()).disabled).toBe(false);
  });

  it('una prueba de otro activo ofrece abrirlo; primero van las de este', async () => {
    const on = open();
    await showExperiments();
    const open1 = await screen.findByRole('button', { name: /^Abrir BTC y pintar Prueba 1/ });
    expect(screen.getAllByRole('listitem').map((item) => item.textContent.match(/Prueba \d/)[0])).toEqual(['Prueba 2', 'Prueba 1']);
    expect(screen.getByText('Se pinta sobre BTC en Hyperliquid.')).toBeTruthy();
    fireEvent.click(open1);
    expect(on.onOpenAsset).toHaveBeenCalledWith({ symbol: 'BTC', datasource: 'hyperliquid', name: 'BTC' }, expect.objectContaining({ runId: 10, experimentId: 1, versionId: 7 }));
    fireEvent.click(screen.getByRole('button', { name: /^Añadir Prueba 2/ }));
    expect(on.onAddExperiment).toHaveBeenCalledWith(expect.objectContaining({ runId: 20, number: 3, asset: 'ETH' }));
  });

  it('si falla la carga, se puede reintentar', async () => {
    labApi.listExperiments.mockRejectedValueOnce(Object.assign(new Error('x'), { code: 'INTERNAL_ERROR' }));
    open();
    await showExperiments();
    fireEvent.click(await screen.findByRole('button', { name: 'Reintentar' }));
    await waitFor(() => expect(screen.getAllByRole('listitem')).toHaveLength(2));
  });

  it('sin estrategias lleva al Laboratorio', async () => {
    strategiesApi.list.mockResolvedValue([]);
    open();
    expect((await screen.findByRole('link', { name: /Crea una/ })).getAttribute('href')).toBe('/laboratorio');
  });

  it('en el móvil, las sombras detenidas van plegadas', async () => {
    const bot = (id, status) => ({ id, strategyId: 1, strategyName: 'Cruce', version: { id: 7, number: 3 }, asset: 'ETH', timeframe: '1h', status });
    botsApi.list.mockResolvedValue([bot(12, 'paused')]);
    labApi.listShadows.mockResolvedValue({ items: [bot(5, 'active'), bot(6, 'stopped'), bot(8, 'stopped')], nextCursor: null, activeCount: 1 });
    open({ mobile: true, onAddBot: vi.fn() });
    fireEvent.click(await screen.findByRole('button', { name: 'Bots' }));
    expect(await screen.findByRole('button', { name: 'Añadir Real #12 de Cruce v3' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Añadir Sombra #5 de Cruce v3' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Añadir Sombra #6 de Cruce v3' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Ver las 2 sombras detenidas' }));
    expect(screen.getByRole('button', { name: 'Añadir Sombra #6 de Cruce v3' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /sombras detenidas/ })).toBeNull();
  });
});

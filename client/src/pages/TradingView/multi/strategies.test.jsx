import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

// La vista entera, con los paneles de verdad y un gráfico falso.
const lw = vi.hoisted(() => ({ charts: [] }));
vi.mock('lightweight-charts', () => {
  const none = () => {};
  return {
    CandlestickSeries: {}, CrosshairMode: { Normal: 0, Magnet: 1 }, LineStyle: { Solid: 0, Dashed: 2 }, TrackingModeExitMode: { OnTouchEnd: 0 },
    createSeriesMarkers: () => ({ setMarkers: none, detach: none }),
    createChart: () => {
      const listeners = new Set();
      const timeScale = {
        listeners, applyOptions: none, scrollToRealTime: none, options: () => ({ barSpacing: 6 }), width: () => 800, timeToIndex: () => 5,
        getVisibleRange: () => null, getVisibleLogicalRange: () => ({ from: 0, to: 60 }), setVisibleLogicalRange: none,
        subscribeVisibleLogicalRangeChange: (fn) => listeners.add(fn), unsubscribeVisibleLogicalRangeChange: (fn) => listeners.delete(fn),
        subscribeVisibleTimeRangeChange: none, unsubscribeVisibleTimeRangeChange: none,
      };
      const priceScale = () => ({ applyOptions: none, options: () => ({ scaleMargins: { top: 0.2, bottom: 0.1 } }) });
      const chart = {
        primitives: new Set(), clicks: new Set(),
        addSeries: () => ({
          setData: none, update: none, applyOptions: none, priceToCoordinate: () => 10, coordinateToPrice: () => 1, priceScale,
          attachPrimitive: (item) => chart.primitives.add(item), detachPrimitive: (item) => chart.primitives.delete(item),
        }),
        applyOptions: none, remove: none, timeScale: () => timeScale, priceScale, paneSize: () => ({ width: 800, height: 300 }),
        setCrosshairPosition: none, clearCrosshairPosition: none, subscribeCrosshairMove: none, unsubscribeCrosshairMove: none,
        subscribeClick: (fn) => chart.clicks.add(fn), unsubscribeClick: (fn) => chart.clicks.delete(fn), chartElement: () => document.createElement('div'),
      };
      lw.charts.push(chart);
      return chart;
    },
  };
});
vi.mock('../../../services/api', () => ({
  marketApi: { getCandles: vi.fn() },
  settingsApi: {
    getChartIndicators: vi.fn(async () => ({ indicators: [] })), getChartAlertMarkers: vi.fn(async () => ({ items: [] })), saveChartAlertMarkers: vi.fn(),
    getChartDrawings: vi.fn(async () => ({ drawings: [] })), saveChartDrawings: vi.fn(),
  },
  alertsApi: { list: vi.fn(async () => []), backtest: vi.fn() },
  labApi: { simulate: vi.fn(), getRun: vi.fn(), listExperiments: vi.fn() },
  strategiesApi: { list: vi.fn(), listVersions: vi.fn(), getVersion: vi.fn() },
}));
const context = vi.hoisted(() => ({ selectedAsset: 'ETH', addNotification: vi.fn() }));
vi.mock('../../../context/TradingContext', () => ({ useTradingContext: () => context }));
vi.mock('../indicators/renderAdapter', () => ({ createIndicatorsController: () => ({ render: () => {}, removeAll: () => {} }) }));
vi.mock('../drawings/use-drawings', () => ({ useDrawings: () => ({ drawings: [], selectedUid: null, redraw: () => {} }) }));
const media = vi.hoisted(() => ({ mobile: false }));
vi.mock('../useMediaQuery', async (importOriginal) => ({ ...(await importOriginal()), useMediaQuery: () => media.mobile }));

import { labApi, marketApi, strategiesApi } from '../../../services/api';
import { forgetLayers } from '../strategyLayers/useStrategyLayers';
import MultiTimeframePage from './MultiTimeframePage';

const H = 3_600_000;
const NOW = Date.UTC(2026, 10, 1, 12);
const TF = { '1m': 60_000, '5m': 300_000, '15m': 900_000, '1h': H, '4h': 4 * H, '1d': 24 * H, '1w': 168 * H };
const NAME = 'Cruce de medias';
const CARD = { name: 'Detalle de la operación' };
const candlesFor = ({ timeframe, limit }) => Array.from({ length: limit }, (_, i) => {
  const time = Math.floor(NOW / TF[timeframe]) * TF[timeframe] - (limit - 1 - i) * TF[timeframe];
  return { time, open: 100, high: 110, low: 90, close: 105, volume: 1 };
});
const operations = [1, 2].map((id) => ({
  id, side: 'long', qty: 1, status: 'closed', pnl: 5, entry: { time: NOW - id * 2 * H, price: 100 },
  exits: [{ time: NOW - id * 2 * H + 30 * 60_000, price: 105, qty: 1, pnl: 5 }],
}));
const panels = () => screen.getAllByTestId(/^synced-chart-\d+$/);
/** Operaciones que tiene dibujadas un gráfico. */
const drawnIn = ({ primitives }) => [...primitives].flatMap(({ _data }) => _data.layers.flatMap(({ timeline }) => timeline));

async function openWithSimulation() {
  render(<MemoryRouter initialEntries={['/trading-view/multi?symbol=ETH&datasource=hyperliquid']}><MultiTimeframePage /></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', { name: /^Estrategias/ }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Simular en esta gráfica' }).disabled).toBe(false));
  fireEvent.change(screen.getByLabelText('Temporalidad', { selector: '[role=dialog] select' }), { target: { value: '1h' } });
  fireEvent.click(screen.getByRole('button', { name: 'Simular en esta gráfica' }));
  const group = await screen.findByRole('group', { name: 'Estrategias en la gráfica' });
  await within(group).findByText('2 op.');
  return group;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  localStorage.clear();
  forgetLayers();
  lw.charts.length = 0;
  media.mobile = false;
  marketApi.getCandles.mockImplementation(async (params) => candlesFor(params));
  strategiesApi.list.mockResolvedValue([{ id: 1, name: NAME }]);
  strategiesApi.listVersions.mockResolvedValue([{ id: 7, strategyId: 1, number: 3 }]);
  labApi.simulate.mockImplementation(async ({ versionId, config }) => ({
    strategyId: 1, versionId, config, from: config.from, to: config.to, actualFrom: config.from, actualTo: config.to, operations,
  }));
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

// Monta la página entera: con la máquina ocupada pasa de los 5 s de serie.
vi.setConfig({ testTimeout: 20_000 });

describe('Multi‑TF · estrategias', () => {
  it('se simula una vez, con la temporalidad elegida, y se pinta en todos los paneles', async () => {
    await openWithSimulation();
    expect(labApi.simulate).toHaveBeenCalledTimes(1);
    const { config } = labApi.simulate.mock.calls[0][0];
    expect(config.timeframe).toBe('1h');
    expect(config.from).toBe(candlesFor({ timeframe: '1h', limit: 500 })[0].time);
    expect(lw.charts.length).toBeGreaterThan(1);
    for (const chart of lw.charts) expect(drawnIn(chart)).toHaveLength(2);
  });

  it('el periodo llega hasta ahora aunque la página lleve horas abierta', async () => {
    render(<MemoryRouter initialEntries={['/trading-view/multi?symbol=ETH&datasource=hyperliquid']}><MultiTimeframePage /></MemoryRouter>);
    await waitFor(() => expect(marketApi.getCandles).toHaveBeenCalled());
    await act(async () => {});
    vi.setSystemTime(NOW + 5 * H);
    fireEvent.click(await screen.findByRole('button', { name: /^Estrategias/ }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Simular en esta gráfica' }).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Simular en esta gráfica' }));
    await waitFor(() => expect(labApi.simulate).toHaveBeenCalled());
    expect(labApi.simulate.mock.calls[0][0].config.to).toBe(NOW + 5 * H);
  });

  it('cambiar la temporalidad de un panel no vuelve a simular', async () => {
    const group = await openWithSimulation();
    fireEvent.change(within(panels()[0]).getByLabelText('Temporalidad'), { target: { value: '5m' } });
    await waitFor(() => expect(marketApi.getCandles.mock.calls.some(([{ timeframe }]) => timeframe === '5m')).toBe(true));
    await within(group).findByText('2 op.');
    expect(labApi.simulate).toHaveBeenCalledTimes(1);
  });

  it('«Ver operaciones» abre una sola tarjeta; elegir en otro panel cierra la anterior', async () => {
    const group = await openWithSimulation();
    fireEvent.click(within(group).getByText(`${NAME} v3`));
    fireEvent.click(await screen.findByRole('button', { name: 'Ver operaciones' }));
    await screen.findByRole('dialog', CARD);
    // En el panel con la temporalidad de la simulación.
    const openPanel = () => panels().findIndex((panel) => panel.parentElement.hasAttribute('data-trade-open'));
    const first = openPanel();
    expect(within(panels()[first]).getByLabelText('Temporalidad').value).toBe('1h');

    const other = first === 0 ? 1 : 0;
    const [primitive] = lw.charts[other].primitives;
    const [{ layerId }] = [{ layerId: primitive._data.layers[0].id }];
    primitive.tradeAt = () => ({ layerId, operationId: 1 });
    act(() => { lw.charts[other].clicks.forEach((fn) => fn({ point: { x: 10, y: 10 }, paneIndex: 0 })); });
    await waitFor(() => expect(openPanel()).toBe(other));
    expect(screen.getAllByRole('dialog', CARD)).toHaveLength(1);
  });

  it('móvil: el panel de la operación elegida pasa arriba, donde la hoja no lo tapa', async () => {
    media.mobile = true;
    const group = await openWithSimulation();
    fireEvent.click(within(group).getByText(`${NAME} v3`));
    fireEvent.click(await screen.findByRole('button', { name: 'Ver operaciones' }));
    const card = await screen.findByRole('dialog', CARD);
    expect(card.closest('[data-trade-open]')).toBe(card.closest('[data-testid^="synced-chart-"]').parentElement);
  });
});

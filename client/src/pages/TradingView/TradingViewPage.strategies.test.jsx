import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Link, MemoryRouter, useLocation } from 'react-router-dom';

// Gráfico falso: guarda lo que se le pide pintar. El replay y la capa de operaciones son los de verdad.
const lw = vi.hoisted(() => ({ charts: [], ranges: [], markers: [], data: [] }));
vi.mock('lightweight-charts', () => {
  const none = () => {};
  const createTimeScale = () => {
    const listeners = new Set();
    return {
      listeners,
      applyOptions: none, scrollToRealTime: none, scrollToPosition: none, setVisibleRange: none,
      options: () => ({ barSpacing: 6 }), width: () => 800, timeToIndex: () => 5,
      getVisibleLogicalRange: () => ({ from: 100, to: 160 }), setVisibleLogicalRange: (range) => lw.ranges.push(range),
      getVisibleRange: () => null, timeToCoordinate: () => null, coordinateToTime: () => null,
      logicalToCoordinate: () => null, coordinateToLogical: () => null,
      subscribeVisibleLogicalRangeChange: (fn) => listeners.add(fn), unsubscribeVisibleLogicalRangeChange: (fn) => listeners.delete(fn),
      subscribeVisibleTimeRangeChange: none, unsubscribeVisibleTimeRangeChange: none,
    };
  };
  const priceScale = () => ({ applyOptions: none, options: () => ({ scaleMargins: { top: 0.2, bottom: 0.1 } }) });
  const series = () => ({
    setData: (data) => lw.data.push(data), update: none, applyOptions: none, priceToCoordinate: () => 10, coordinateToPrice: () => null, priceScale, data: () => [],
    attachPrimitive: none, detachPrimitive: none,
  });
  return {
    CandlestickSeries: 'Candlestick', LineSeries: 'Line', HistogramSeries: 'Histogram', AreaSeries: 'Area',
    CrosshairMode: { Normal: 0, Magnet: 1 }, PriceScaleMode: { Normal: 0, Logarithmic: 1 }, LineStyle: { Solid: 0, Dashed: 2 },
    createChart: () => {
      const timeScale = createTimeScale();
      const chart = {
        addSeries: series, removeSeries: none, remove: none, applyOptions: none, timeScale: () => timeScale, priceScale,
        paneSize: () => ({ width: 800, height: 400 }), panes: () => [],
        subscribeCrosshairMove: none, unsubscribeCrosshairMove: none, clicks: new Set(),
        subscribeClick: (fn) => chart.clicks.add(fn), unsubscribeClick: (fn) => chart.clicks.delete(fn),
        chartElement: () => document.createElement('div'),
      };
      lw.charts.push(chart);
      return chart;
    },
    createSeriesMarkers: () => ({ setMarkers: (markers) => lw.markers.push(markers), detach: none }),
  };
});

vi.mock('../../services/api', () => ({
  marketApi: { getCandles: vi.fn() },
  settingsApi: {
    getChartIndicators: vi.fn(async () => null), saveChartIndicators: vi.fn(), getChartAlertMarkers: vi.fn(), saveChartAlertMarkers: vi.fn(),
    getChartDrawings: vi.fn(async () => []), saveChartDrawings: vi.fn(),
  },
  alertsApi: { list: vi.fn(), backtest: vi.fn() },
  labApi: { simulate: vi.fn(), getRun: vi.fn(), listExperiments: vi.fn(), createExperiment: vi.fn() },
  strategiesApi: { list: vi.fn(), listVersions: vi.fn(), getVersion: vi.fn() },
}));
const context = vi.hoisted(() => ({ selectedAsset: 'ETH', addNotification: vi.fn() }));
vi.mock('../../context/TradingContext', () => ({ useTradingContext: () => context }));
vi.mock('./indicators/renderAdapter', () => ({ createIndicatorsController: () => ({ render: () => {}, removeAll: () => {} }) }));
vi.mock('./drawings/use-drawings', () => ({ useDrawings: () => ({ drawings: [], selectedUid: null }) }));
vi.mock('./components/AssetPickerModal', () => ({
  default: ({ open, onSelect }) => open && (
    <button type="button" onClick={() => onSelect({ symbol: 'SOL', datasource: 'hyperliquid', name: 'SOL' })}>elegir SOL</button>
  ),
}));
const media = vi.hoisted(() => ({ mobile: false }));
vi.mock('./useMediaQuery', async (importOriginal) => ({ ...(await importOriginal()), useMediaQuery: () => media.mobile }));

import { alertsApi, labApi, marketApi, settingsApi, strategiesApi } from '../../services/api';
import { TradesPrimitive } from '../../features/strategy-trades/TradesPrimitive';
import { forgetLayers } from './strategyLayers/useStrategyLayers';
import TradingViewPage from './TradingViewPage';

const H = 3_600_000;
const NOW = Date.UTC(2026, 10, 1, 12);
const NAME = 'Cruce de medias';
const TF = { '1m': 60_000, '5m': 300_000, '15m': 900_000, '1h': H, '4h': 4 * H, '1d': 24 * H };

// Mercado sin huecos: hasta 500 velas terminadas antes de `endTime` o desde `startTime`.
function candlesFor({ timeframe, limit, startTime, endTime }) {
  const step = TF[timeframe];
  const end = Math.min(endTime ?? NOW, NOW);
  const last = Math.floor(end / step) * step;
  const first = startTime != null ? Math.ceil(startTime / step) * step : last - (limit - 1) * step;
  const candles = [];
  for (let time = first; time <= last && candles.length < limit; time += step) {
    candles.push({ time, open: 100, high: 110, low: 90, close: 105, volume: 1, closeTime: time + step - 1 });
  }
  return candles;
}

// Una operación cada 4 h: entra al cierre de una vela y sale dos después.
const tradesBetween = (from, to) => {
  const trades = [];
  for (let time = Math.ceil(from / (4 * H)) * 4 * H + H - 1; time + 2 * H <= to; time += 4 * H) {
    const id = `t${time}`;
    trades.push({
      id, side: 'long', qty: 1, status: 'closed', pnl: 5, fees: 0, funding: 0, entry: { time, price: 100 },
      exits: [{ time: time + 2 * H, price: 105, qty: 1, pnl: 5 }],
      stop: [{ from: time, to: time + 2 * H, price: 95 }], takeProfit: [{ from: time, to: time + 2 * H, price: 120 }],
    });
  }
  return trades;
};
const resultFor = (versionId, config) => ({
  strategyId: 1, versionId, config, from: config.from, to: config.to, actualFrom: config.from, actualTo: config.to,
  partial: false, coverage: null, operations: tradesBetween(config.from, config.to),
});
const runFor = (id, config) => ({ ...resultFor(7, config), id, experimentId: 90 + id, status: 'completed' });

let drawn;
let location;
function Where() { location = useLocation(); return null; }
const renderPage = (query = 'symbol=ETH&datasource=hyperliquid&tf=1h') => render(
  <MemoryRouter initialEntries={[`/trading-view?${query}`]}><TradingViewPage /><Where /></MemoryRouter>,
);
const chips = () => screen.findByRole('group', { name: 'Estrategias en la gráfica' });
const lastDrawn = () => drawn.mock.calls.at(-1)?.[0].layers ?? [];
const settle = async () => { await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); }); };

async function simulate() {
  fireEvent.click(await screen.findByRole('button', { name: /^Estrategias/ }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Simular en esta gráfica' }).disabled).toBe(false));
  fireEvent.click(screen.getByRole('button', { name: 'Simular en esta gráfica' }));
  return chips();
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  localStorage.clear();
  forgetLayers();
  lw.charts.length = 0;
  lw.ranges.length = 0;
  lw.markers.length = 0;
  media.mobile = false;
  drawn = vi.spyOn(TradesPrimitive.prototype, 'setData');
  marketApi.getCandles.mockImplementation(async (params) => candlesFor(params));
  settingsApi.getChartAlertMarkers.mockResolvedValue({ items: [] });
  alertsApi.list.mockResolvedValue([]);
  strategiesApi.list.mockResolvedValue([{ id: 1, name: NAME }]);
  strategiesApi.listVersions.mockResolvedValue([{ id: 7, strategyId: 1, number: 3 }]);
  strategiesApi.getVersion.mockResolvedValue({ id: 7, strategyId: 1, number: 3 });
  labApi.simulate.mockImplementation(async ({ versionId, config }) => resultFor(versionId, config));
  labApi.listExperiments.mockResolvedValue({ items: [], nextCursor: null });
});
afterEach(() => { cleanup(); vi.useRealTimers(); drawn.mockRestore(); });

describe('TradingViewPage · estrategias', { timeout: 15_000 }, () => {
  it('simula sobre las velas cargadas y pinta las operaciones', async () => {
    renderPage();
    const group = await simulate();
    await waitFor(() => expect(within(group).getByText(/\d+ op\./)).toBeTruthy());
    const { versionId, config } = labApi.simulate.mock.calls[0][0];
    expect(versionId).toBe(7);
    expect(config).toEqual({ asset: 'ETH', datasource: 'hyperliquid', timeframe: '1h', from: Math.floor(NOW / H) * H - 499 * H, to: NOW });
    expect(lastDrawn()[0].timeline.length).toBeGreaterThan(100);
    expect(within(group).getByText(`${NAME} v3`)).toBeTruthy();
  });

  it('desplazar y cambiar de temporalidad no simulan; «Ampliar rango» sí', async () => {
    renderPage();
    await simulate();
    const extend = await screen.findByRole('button', { name: 'Ampliar rango' });
    const before = marketApi.getCandles.mock.calls.length;
    const [chart] = lw.charts;
    await act(async () => { chart.timeScale().listeners.forEach((fn) => fn({ from: -20, to: 60 })); });
    await waitFor(() => expect(marketApi.getCandles.mock.calls.length).toBeGreaterThan(before));
    fireEvent.click(screen.getByRole('button', { name: '4h' }));
    const group = await chips();
    await waitFor(() => expect(within(group).getByText('calculada en 1h')).toBeTruthy());
    expect(labApi.simulate).toHaveBeenCalledTimes(1);

    const { from } = labApi.simulate.mock.calls[0][0].config;
    fireEvent.click(extend);
    fireEvent.click(await screen.findByRole('button', { name: 'Calcular de nuevo' }));
    await waitFor(() => expect(labApi.simulate).toHaveBeenCalledTimes(2));
    expect(labApi.simulate.mock.calls[1][0].config.timeframe).toBe('1h');
    expect(labApi.simulate.mock.calls[1][0].config.from).toBeLessThan(from);
  });

  it('al cambiar de activo descarta la respuesta pendiente y no pinta nada en el nuevo', async () => {
    let answer;
    labApi.simulate.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    renderPage();
    const group = await simulate();
    await within(group).findByText('Calculando');
    const { signal } = labApi.simulate.mock.calls[0][1];
    fireEvent.click(screen.getByRole('button', { name: /^ETH/ }));
    fireEvent.click(screen.getByText('elegir SOL'));
    await waitFor(() => expect(signal.aborted).toBe(true));
    await act(async () => { answer(resultFor(7, labApi.simulate.mock.calls[0][0].config)); });
    expect(within(group).getByText('Opera ETH: aquí no se pinta')).toBeTruthy();
    expect(drawn.mock.calls.every(([{ layers }]) => !layers.length)).toBe(true);
  });

  it('con una operación elegida, la tarjeta de la alerta no está abierta', async () => {
    const alert = {
      id: 'a1', name: 'RSI bajo', updatedAt: 1, datasource: 'hyperliquid', direction: 'bullish',
      rules: [{ conditions: [{ indicatorType: 'rsi', timeframe: '1h', operand: { kind: 'value', value: 30 } }] }],
    };
    const hour = Math.floor(NOW / H) * H - 10 * H;
    settingsApi.getChartAlertMarkers.mockResolvedValue({ items: [{ alertId: 'a1', color: '#facc15', hidden: false }] });
    alertsApi.list.mockResolvedValue([alert]);
    alertsApi.backtest.mockResolvedValue({
      alertId: 'a1', baseTimeframe: '1h', insufficient: 0, events: [{ evalTime: hour + 3000, time: hour, score: 72, threshold: 60, suppressed: false, rules: [] }],
    });
    media.mobile = true;
    renderPage();
    await waitFor(() => expect(lw.markers.at(-1)).toHaveLength(1));
    const tap = () => act(() => { lw.charts[0].clicks.forEach((fn) => fn({ time: hour / 1000, point: { x: 10, y: 10 } })); });
    tap();
    expect(screen.getByText('Disparo de alerta')).toBeTruthy();

    const group = await simulate();
    await within(group).findByText(/\d+ op\./);
    fireEvent.click(within(group).getByText(`${NAME} v3`));
    fireEvent.click(await screen.findByRole('button', { name: 'Ver operaciones' }));
    expect(await screen.findByRole('dialog', { name: 'Detalle de la operación' })).toBeTruthy();
    expect(screen.queryByText('Disparo de alerta')).toBeNull();
    // Las flechas propias dejan sitio a la marca de la alerta.
    expect(drawn.mock.calls.at(-1)[0].reserved).toEqual([expect.objectContaining({ time: hour / 1000 })]);
  });
});

describe('TradingViewPage · «Ver en gráfica»', { timeout: 15_000 }, () => {
  const past = { asset: 'BTC', datasource: 'hyperliquid', timeframe: '4h', from: NOW - 900 * 24 * H, to: NOW - 700 * 24 * H };

  it('abre el activo, la temporalidad y la época de la prueba, y la operación pedida', async () => {
    const run = runFor(12, past);
    labApi.getRun.mockResolvedValue(run);
    const trade = run.operations[20];
    renderPage(`layer=experiment:12&trade=${trade.id}`);
    expect(await screen.findByRole('dialog', { name: 'Detalle de la operación' })).toBeTruthy();
    expect(labApi.simulate).not.toHaveBeenCalled();
    const load = marketApi.getCandles.mock.calls.map(([params]) => params).filter(({ asset }) => asset === 'BTC').at(-1);
    expect(load.timeframe).toBe('4h');
    expect(load.endTime).toBeGreaterThan(trade.entry.time);
    expect(load.endTime).toBeLessThan(trade.entry.time + 60 * 4 * H);
    expect(screen.getByRole('button', { name: 'Volver a ahora' })).toBeTruthy();
  });

  it('si ya se eligió otro activo a mano, no lo cambia y ofrece abrir el de la prueba', async () => {
    let answer;
    labApi.getRun.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    renderPage('layer=experiment:12');
    await waitFor(() => expect(labApi.getRun).toHaveBeenCalled());
    fireEvent.click(await screen.findByRole('button', { name: /^ETH/ }));
    fireEvent.click(screen.getByText('elegir SOL'));
    await act(async () => { answer(runFor(12, past)); });
    const group = await chips();
    expect(await within(group).findByText('Opera BTC: aquí no se pinta')).toBeTruthy();
    fireEvent.click(within(group).getByRole('button', { name: /no se pinta/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Abrir BTC en Hyperliquid' }));
    await waitFor(() => expect(within(group).queryByText(/no se pinta/)).toBeNull());
    expect(await screen.findByRole('button', { name: /^BTC/ })).toBeTruthy();
  });

  it('simula la versión del enlace sobre el activo, la temporalidad y el periodo que pide', async () => {
    renderPage(`layer=simulation:7&symbol=BTC&tf=4h&from=${NOW - 100 * 4 * H}&to=${NOW - 4 * H}`);
    await waitFor(() => expect(labApi.simulate).toHaveBeenCalledTimes(1));
    expect(labApi.simulate.mock.calls[0][0]).toEqual({
      versionId: 7, config: { asset: 'BTC', datasource: 'hyperliquid', timeframe: '4h', from: NOW - 100 * 4 * H, to: NOW - 4 * H },
    });
    expect(await within(await chips()).findByText(`${NAME} v3`)).toBeTruthy();
  });

  it('un segundo enlace con otro periodo calcula otra vez; con otro activo, también', async () => {
    const link = (rest) => `/trading-view?layer=simulation:7&symbol=BTC&tf=4h&${rest}`;
    render(
      <MemoryRouter initialEntries={[link(`from=${NOW - 100 * 4 * H}&to=${NOW - 4 * H}`)]}>
        <TradingViewPage />
        <Link to={link(`from=${NOW - 200 * 4 * H}&to=${NOW - 4 * H}`)}>otro periodo</Link>
        <Link to={`/trading-view?layer=simulation:7&symbol=SOL&tf=4h&from=${NOW - 50 * 4 * H}&to=${NOW - 4 * H}`}>otro activo</Link>
      </MemoryRouter>,
    );
    const asked = () => labApi.simulate.mock.calls.map(([{ config }]) => [config.asset, (NOW - config.from) / (4 * H)]);
    await waitFor(() => expect(asked()).toEqual([['BTC', 100]]));
    await within(await chips()).findByText(/\d+ op\./);
    fireEvent.click(screen.getByText('otro periodo'));
    await waitFor(() => expect(asked()).toEqual([['BTC', 100], ['BTC', 200]]));
    fireEvent.click(screen.getByText('otro activo'));
    await waitFor(() => expect(asked()).toEqual([['BTC', 100], ['BTC', 200], ['SOL', 50]]));
  });

  it('un enlace que no vale se explica y no pide nada', async () => {
    renderPage('layer=experiment:abc&symbol=%3Cscript%3E');
    await waitFor(() => expect(context.addNotification).toHaveBeenCalledWith('alert', expect.stringContaining('no es válido')));
    await settle();
    expect(labApi.getRun).not.toHaveBeenCalled();
    expect(marketApi.getCandles.mock.calls.every(([{ asset }]) => asset === 'ETH')).toBe(true);
  });

  it('al quitar la capa sale también de la dirección', async () => {
    labApi.getRun.mockResolvedValue(runFor(12, { ...past, asset: 'ETH', timeframe: '1h', from: NOW - 200 * H, to: NOW - H }));
    renderPage('symbol=ETH&datasource=hyperliquid&tf=1h&layer=experiment:12');
    const group = await chips();
    await within(group).findByText(/\d+ op\./);
    fireEvent.click(await within(group).findByRole('button', { name: `Quitar ${NAME} v3` }));
    await waitFor(() => expect(location.search).not.toContain('layer'));
    expect(location.search).toContain('symbol=ETH');
    await settle();
    expect(screen.queryByRole('group', { name: 'Estrategias en la gráfica' })).toBeNull();
    expect(labApi.getRun).toHaveBeenCalledTimes(1);
  });
});

describe('TradingViewPage · Replay no adelanta el futuro', { timeout: 20_000 }, () => {
  // A mitad de una vela, como suele caer.
  const ANCHOR = Math.floor(NOW / H) * H - 200 * H + 23 * 60_000;
  const START = Math.floor(ANCHOR / H) * H;

  /** Ninguna hora ni resultado posterior a `cutoffMs` en lo dibujado. */
  function expectNothingAfter(cutoffMs, layers = lastDrawn()) {
    for (const layer of layers) {
      for (const { operation } of layer.timeline) {
        expect(operation.entry.time).toBeLessThanOrEqual(cutoffMs);
        for (const exit of operation.exits) expect(exit.time).toBeLessThanOrEqual(cutoffMs);
        if (!operation.exits.length) expect(operation).toMatchObject({ status: 'open', pnl: null });
      }
      for (const { time } of layer.markers) expect(time * 1000).toBeLessThanOrEqual(cutoffMs);
      for (const { to } of layer.riskLines) expect(to * 1000).toBeLessThanOrEqual(cutoffMs);
      for (const { to } of layer.links) expect(to.time * 1000).toBeLessThanOrEqual(cutoffMs);
    }
  }
  const countIn = (group) => Number(within(group).getByText(/\d+ op\./).textContent.match(/\d+/)[0]);
  const expectedCount = (cutoffMs) => {
    const { from, to } = labApi.simulate.mock.calls[0][0].config;
    return tradesBetween(from, to).filter(({ entry }) => entry.time <= cutoffMs).length;
  };
  const click = (name) => act(async () => { fireEvent.click(screen.getByLabelText(name)); });

  async function openReplay() {
    renderPage();
    const group = await simulate();
    await within(group).findByText(/\d+ op\./);
    await startReplay();
    return group;
  }
  async function startReplay() {
    fireEvent.click(screen.getByRole('button', { name: /^Replay/ }));
    const date = new Date(ANCHOR);
    const pad = (value) => String(value).padStart(2, '0');
    const local = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
    fireEvent.change(document.querySelector('input[type="datetime-local"]'), { target: { value: local } });
    drawn.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Iniciar replay' }));
    await screen.findByRole('button', { name: 'Volver al anchor original' });
  }

  it('al empezar, al avanzar, al volver al inicio y al avanzar otra vez', async () => {
    const group = await openReplay();
    expect(screen.queryByRole('button', { name: 'Ampliar rango' })).toBeNull();
    // Recién empezado manda el final de la última vela pintada, no el ancla.
    expectNothingAfter(START - 1);
    expect(countIn(group)).toBe(expectedCount(START - 1));
    const initial = countIn(group);

    let cutoff = START - 1;
    const advance = async (steps) => {
      for (let i = 0; i < steps; i += 1) {
        await click('Avanzar 1 sub-vela');
        cutoff += 15 * 60_000;
        expectNothingAfter(cutoff);
        expect(countIn(group)).toBe(expectedCount(cutoff));
      }
    };
    await advance(18);
    expect(countIn(group)).toBeGreaterThan(initial);

    // Volver al ancla: en ningún repintado intermedio puede verse más de lo ya visto.
    drawn.mockClear();
    const seen = cutoff;
    let release;
    marketApi.getCandles.mockImplementation((params) => new Promise((resolve) => {
      const wait = release;
      release = () => { wait?.(); resolve(candlesFor(params)); };
    }));
    await click('Volver al anchor original');
    expect(countIn(group)).toBeLessThanOrEqual(expectedCount(seen));
    await act(async () => { release(); });
    await settle();
    drawn.mock.calls.forEach(([{ layers }]) => expectNothingAfter(seen, layers));
    cutoff = START - 1;
    expectNothingAfter(cutoff);
    expect(countIn(group)).toBe(initial);
    marketApi.getCandles.mockImplementation(async (params) => candlesFor(params));
    await advance(6);
    expect(labApi.simulate).toHaveBeenCalledTimes(1);
  });

  it('si no se puede volver al ancla, no enseña el futuro sobre las velas del replay', async () => {
    const group = await openReplay();
    await click('Avanzar 1 sub-vela');
    drawn.mockClear();
    const seen = START + 15 * 60_000 - 1;
    const before = countIn(group);
    marketApi.getCandles.mockRejectedValue(new Error('sin red'));
    await click('Volver al anchor original');
    await settle();
    expect(countIn(group)).toBe(before);
    drawn.mock.calls.forEach(([{ layers }]) => expectNothingAfter(seen, layers));
    marketApi.getCandles.mockImplementation(async (params) => candlesFor(params));
    await act(async () => { fireEvent.click(screen.getByTitle('Refrescar datos')); });
    await waitFor(() => expect(countIn(group)).toBeGreaterThan(before));
  });

  it('las marcas de alertas tampoco, ni al empezar ni mientras se vuelve al ancla', async () => {
    const ms = 15 * 60_000;
    settingsApi.getChartAlertMarkers.mockResolvedValue({ items: [{ alertId: 'a1', color: '#facc15', hidden: false }] });
    alertsApi.list.mockResolvedValue([{
      id: 'a1', name: 'RSI bajo', updatedAt: 1, datasource: 'hyperliquid', direction: 'bullish',
      rules: [{ conditions: [{ indicatorType: 'rsi', timeframe: '15m', operand: { kind: 'value', value: 30 } }] }],
    }]);
    // Un disparo al cierre de cada sub-vela, también entre el inicio de la vela y el ancla.
    const events = Array.from({ length: 100 }, (_, i) => ({ evalTime: START + (i - 50) * ms, time: START + (i - 51) * ms, score: 72, threshold: 60, suppressed: false, rules: [] }));
    alertsApi.backtest.mockResolvedValue({ alertId: 'a1', baseTimeframe: '15m', insufficient: 0, events });
    const group = await openReplay();
    const shots = () => Number(screen.getByTitle('Disparos en el rango').textContent);
    await waitFor(() => expect(shots()).toBe(51));
    await click('Avanzar 1 sub-vela');
    await click('Avanzar 1 sub-vela');
    expect(shots()).toBe(53);

    marketApi.getCandles.mockImplementation(() => new Promise(() => {}));
    await click('Volver al anchor original');
    expect(shots()).toBe(53);
    for (const marker of lw.markers.at(-1)) expect(marker.time * 1000).toBeLessThanOrEqual(START + 2 * ms);
    expect(countIn(group)).toBe(expectedCount(START + 2 * ms - 1));
  });

  const inReplay = () => screen.queryByRole('button', { name: 'Volver al anchor original' }) != null;
  const oldRun = (asset) => runFor(12, { asset, datasource: 'hyperliquid', timeframe: '4h', from: NOW - 900 * 24 * H, to: NOW - 700 * 24 * H });

  it('una prueba que llega tarde por un enlace no cambia de activo ni corta el replay, y se explica', async () => {
    let answer;
    labApi.getRun.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    renderPage('layer=experiment:12');
    await waitFor(() => expect(labApi.getRun).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('button', { name: '1h' }));
    await settle();
    await startReplay();
    await click('Avanzar 1 sub-vela');
    expect(context.addNotification).toHaveBeenCalledWith('alert', expect.stringContaining('sal del replay'));
    await act(async () => { answer(oldRun('BTC')); });
    await settle();
    expect(inReplay()).toBe(true);
    expect(screen.getByRole('button', { name: /^ETH/ })).toBeTruthy();
    expect(within(await chips()).getByText('Opera BTC: aquí no se pinta')).toBeTruthy();
  });

  it('una carga de velas en marcha no pisa las del replay', async () => {
    labApi.getRun.mockResolvedValue(oldRun('ETH'));
    const held = [];
    marketApi.getCandles.mockImplementation((params) => {
      const isJump = params.endTime < NOW - 600 * 24 * H;
      return isJump ? new Promise((resolve) => { held.push(() => resolve(candlesFor(params))); }) : Promise.resolve(candlesFor(params));
    });
    renderPage('symbol=ETH&datasource=hyperliquid&tf=1h&layer=experiment:12');
    await waitFor(() => expect(held).toHaveLength(1));
    lw.data.length = 0;
    await startReplay();
    await act(async () => { held[0](); });
    await settle();
    // La última carga del gráfico sigue siendo la del replay, que acaba justo antes del inicio.
    expect(lw.data.at(-1).at(-1).time * 1000).toBe(START - H);
    await click('Avanzar 1 sub-vela');
    expect(inReplay()).toBe(true);
    expect(context.addNotification).toHaveBeenCalledWith('alert', expect.stringContaining('sal del replay'));
    expect(screen.queryByRole('button', { name: 'Volver a ahora' })).toBeNull();
  });

  it('no deja refrescar durante el replay, y sí al salir', async () => {
    await openReplay();
    expect(screen.getByRole('button', { name: 'Refrescar' }).disabled).toBe(true);
    await click('Salir del modo replay');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Refrescar' }).disabled).toBe(false));
  });

  it('cambiar de temporalidad mientras se prepara el replay lo cancela', async () => {
    renderPage();
    await settle();
    let release;
    marketApi.getCandles.mockImplementation((params) => (params.startTime
      ? new Promise((resolve) => { release = () => resolve(candlesFor(params)); })
      : Promise.resolve(candlesFor(params))));
    fireEvent.click(screen.getByRole('button', { name: /^Replay/ }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Iniciar replay' })); });
    fireEvent.click(screen.getByRole('button', { name: '4h' }));
    await act(async () => { release(); });
    await settle();
    expect(inReplay()).toBe(false);
  });

  it('la tarjeta abierta no cuenta una salida que aún no ocurrió', async () => {
    const group = await openReplay();
    // Hasta que la última operación esté abierta.
    const open = () => lastDrawn()[0].timeline.at(-1).operation.status === 'open';
    for (let i = 0; i < 20 && !open(); i += 1) await click('Avanzar 1 sub-vela');
    fireEvent.click(within(group).getByText(`${NAME} v3`));
    expect((await screen.findByRole('dialog', { name: `${NAME} v3` })).textContent).toContain('Hasta este momento del replay');
    fireEvent.click(screen.getByRole('button', { name: 'Ver operaciones' }));
    const card = await screen.findByRole('dialog', { name: 'Detalle de la operación' });
    expect(card.textContent).toContain('Abierta en este momento');
    expect(card.textContent).not.toMatch(/Ganó|\+\$?5|105/);
  });

  it('al terminar el replay vuelven todas', async () => {
    const group = await openReplay();
    await click('Salir del modo replay');
    await waitFor(() => expect(countIn(group)).toBe(tradesBetween(...Object.values((({ from, to }) => ({ from, to }))(labApi.simulate.mock.calls[0][0].config))).length));
  });
});

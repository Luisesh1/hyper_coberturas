import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';

const lw = vi.hoisted(() => ({ plugins: [] }));
vi.mock('lightweight-charts', () => ({
  createSeriesMarkers: vi.fn((series) => {
    const plugin = { series, setMarkers: vi.fn(), detach: vi.fn() };
    lw.plugins.push(plugin);
    return plugin;
  }),
}));

import { useTradeLayer } from './useTradeLayer';

const H = 3_600_000;
const T0 = Date.UTC(2026, 0, 5);
const candles = Array.from({ length: 10 }, (_, i) => ({ time: T0 + i * H, open: 1, high: 2, low: 1, close: 2 }));
const op = (id, at = 1, over = {}) => ({
  id, side: 'long', entry: { time: T0 + at * H, price: 1 }, qty: 1, pnl: 5, status: 'closed', stop: [], takeProfit: [],
  exits: [{ time: T0 + (at + 2) * H, price: 2, qty: 1, reason: 'take_profit', pnl: 5 }], ...over,
});
const layer = (id, operations, over = {}) => ({ id, color: '#112233', label: id, operations, ...over });

function fakeChart() {
  const clicks = new Set();
  const ts = {
    timeToIndex: vi.fn((t) => (t - T0 / 1000) / 3600),
    timeToCoordinate: vi.fn(() => 100),
    getVisibleLogicalRange: vi.fn(() => ({ from: 0, to: 9 })),
    setVisibleLogicalRange: vi.fn(),
    width: () => 800,
  };
  return {
    ts,
    chart: {
      timeScale: () => ts,
      subscribeClick: (fn) => clicks.add(fn),
      unsubscribeClick: (fn) => clicks.delete(fn),
    },
    series: { attachPrimitive: vi.fn(), detachPrimitive: vi.fn() },
    click: (param) => act(() => clicks.forEach((fn) => fn(param))),
    clicks,
  };
}

function setup(props = {}) {
  const fake = fakeChart();
  const refs = { chartRef: { current: fake.chart }, seriesRef: { current: fake.series } };
  const initialProps = { ...refs, candles, layers: [layer('v7', [op('a'), op('b', 5)])], timeframe: '1h', ...props };
  const hook = renderHook((p) => useTradeLayer(p), { initialProps });
  const rerender = (over) => hook.rerender({ ...initialProps, ...over });
  const primitive = () => fake.series.attachPrimitive.mock.calls.at(-1)[0];
  return { ...hook, rerender, fake, refs, primitive, initialProps };
}

beforeEach(() => { lw.plugins.length = 0; });

describe('useTradeLayer', () => {
  it('dibuja las flechas de todas las capas con un solo plugin, en orden y con su color', () => {
    const { result } = setup({
      layers: [layer('v7', [op('a', 4)]), layer('v6', [op('a', 2)], { color: '#445566' })],
    });
    expect(lw.plugins).toHaveLength(1);
    const markers = lw.plugins[0].setMarkers.mock.calls.at(-1)[0];
    expect(markers.map((m) => [m.color, m.shape, m.text])).toEqual([
      ['#445566', 'arrowUp', ''], ['#112233', 'arrowUp', ''],
    ]);
    expect(result.current.timeline.map((t) => t.layerId)).toEqual(['v6', 'v7']);
  });

  it('no vuelve a dibujar si nada cambia, aunque la lista de capas sea nueva', () => {
    const operations = [op('a')];
    const { rerender, primitive } = setup({ layers: [layer('v7', operations)] });
    const setData = vi.spyOn(primitive(), 'setData');
    const draws = lw.plugins[0].setMarkers.mock.calls.length;
    rerender({ layers: [layer('v7', operations)] });
    expect(setData).not.toHaveBeenCalled();
    expect(lw.plugins[0].setMarkers.mock.calls.length).toBe(draws);
  });

  it('se actualiza con velas cambiadas en sitio (replay) y con el corte', () => {
    const live = candles.slice(0, 3);
    const open = op('a', 1, { status: 'open', exits: [] });
    const { rerender, primitive } = setup({ candles: live, layers: [layer('v7', [open])], cutoffMs: T0 + 3 * H - 1 });
    const setData = vi.spyOn(primitive(), 'setData');
    live[2] = { ...live[2], close: 1.5 };
    rerender({ candles: live, layers: [layer('v7', [open])], cutoffMs: T0 + 3 * H - 1 });
    expect(setData.mock.calls.at(-1)[0].layers[0].links[0].to.price).toBe(1.5);
    rerender({ candles: live, layers: [layer('v7', [open])], cutoffMs: T0 });
    expect(setData.mock.calls.at(-1)[0].layers[0].links).toEqual([]);
  });

  it('se engancha al gráfico nuevo y suelta el anterior, aunque ya esté destruido', () => {
    const { rerender, refs, fake, unmount } = setup();
    fake.series.detachPrimitive.mockImplementation(() => { throw new Error('destruido'); });
    const next = fakeChart();
    refs.chartRef.current = next.chart;
    refs.seriesRef.current = next.series;
    rerender({});
    expect(fake.clicks.size).toBe(0);
    expect(lw.plugins[0].detach).toHaveBeenCalled();
    expect(next.series.attachPrimitive).toHaveBeenCalledOnce();
    expect(lw.plugins[1].setMarkers.mock.calls.at(-1)[0]).toHaveLength(2);
    unmount();
    expect(next.series.detachPrimitive).toHaveBeenCalledOnce();
    expect(next.clicks.size).toBe(0);
  });

  it('oculta una capa sin dejarla en la lista', () => {
    const { result } = setup({ layers: [layer('v7', [op('a')], { hidden: true })] });
    expect(lw.plugins[0].setMarkers.mock.calls.at(-1)[0]).toEqual([]);
    expect(result.current.timeline).toEqual([]);
  });

  it('abre la operación tocada, recorre las de su capa y centra la gráfica', () => {
    const { result, fake, primitive } = setup({
      layers: [layer('v7', [op('a'), op('b', 5)]), layer('v6', [op('z', 3)])],
    });
    vi.spyOn(primitive(), 'tradeAt').mockReturnValue({ layerId: 'v7', operationId: 'a' });
    fake.click({ point: { x: 10, y: 10 }, paneIndex: 1 });
    expect(result.current.selected).toBeNull();
    fake.click({ point: { x: 10, y: 10 }, paneIndex: 0 });
    expect(result.current.selected).toMatchObject({ layerId: 'v7', index: 0, total: 2, onPrev: undefined });
    act(() => result.current.selected.onNext());
    expect(result.current.selected).toMatchObject({ index: 1, onNext: undefined });
    expect(result.current.selected.operation.id).toBe('b');
    expect(fake.ts.setVisibleLogicalRange).toHaveBeenCalled();
    primitive().tradeAt.mockReturnValue(null);
    fake.click({ point: { x: 10, y: 10 } });
    expect(result.current.selected).toBeNull();
  });

  it('cierra la tarjeta si el replay vuelve a antes de la entrada y no la reabre', () => {
    const { result, rerender } = setup();
    act(() => result.current.select('v7', 'b'));
    expect(result.current.selected.operation.id).toBe('b');
    rerender({ cutoffMs: T0 + 2 * H });
    expect(result.current.selected).toBeNull();
    rerender({});
    expect(result.current.selected).toBeNull();
  });

  it('con el corte, la operación elegida se ve abierta', () => {
    const { result } = setup({ cutoffMs: T0 + 2 * H });
    act(() => result.current.select('v7', 'a'));
    expect(result.current.selected.operation).toMatchObject({ status: 'open', exits: [], pnl: null });
  });

  it('no falla sin gráfico, sin velas ni sin capas', () => {
    expect(() => setup({ chartRef: { current: null }, seriesRef: { current: null } })).not.toThrow();
    expect(() => setup({ candles: undefined, layers: undefined })).not.toThrow();
  });
});

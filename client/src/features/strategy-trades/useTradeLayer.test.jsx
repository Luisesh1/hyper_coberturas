import { describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useTradeLayer } from './useTradeLayer';
import { NO_CUTOFF } from './tradeModel';

const H = 3_600_000;
const T0 = Date.UTC(2026, 0, 5);
const candles = Array.from({ length: 10 }, (_, i) => ({ time: T0 + i * H, open: 1, high: 2, low: 1, close: 2 }));
const op = (id, at = 1, over = {}) => ({
  id, side: 'long', entry: { time: T0 + at * H, price: 1 }, qty: 1, pnl: 5, status: 'closed', stop: [], takeProfit: [],
  exits: [{ time: T0 + (at + 2) * H, price: 2, qty: 1, reason: 'take_profit', pnl: 5 }], ...over,
});
const layer = (id, operations, over = {}) => ({ id, color: '#112233', label: id, operations, ...over });

function fakeChart() {
  const margins = { top: 0.2, bottom: 0.1 };
  const scaleOptions = { scaleMargins: margins, autoScale: true };
  // Como la librería: `options()` da el objeto vivo y `applyOptions` lo modifica por dentro.
  const priceScale = {
    options: () => scaleOptions,
    applyOptions: vi.fn(({ scaleMargins, ...rest }) => {
      Object.assign(scaleOptions, rest);
      Object.assign(scaleOptions.scaleMargins, scaleMargins);
    }),
  };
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
      unsubscribeClick: vi.fn((fn) => clicks.delete(fn)),
      paneSize: () => ({ height: 200 }),
      chartElement: () => ({ getBoundingClientRect: () => ({ top: 100 }) }),
    },
    priceScale,
    series: {
      attachPrimitive: vi.fn(), detachPrimitive: vi.fn(), priceScale: () => priceScale, priceToCoordinate: vi.fn(() => 50),
      applyOptions: vi.fn(),
    },
    click: (param) => act(() => clicks.forEach((fn) => fn(param))),
    clicks,
  };
}

function setup(props = {}) {
  const fake = fakeChart();
  const refs = { chartRef: { current: fake.chart }, seriesRef: { current: fake.series } };
  const initialProps = { ...refs, candles, layers: [layer('v7', [op('a'), op('b', 5)])], timeframe: '1h', cutoffMs: NO_CUTOFF, ...props };
  const hook = renderHook((p) => useTradeLayer(p), { initialProps });
  const rerender = (over) => hook.rerender({ ...initialProps, ...over });
  const primitive = () => fake.series.attachPrimitive.mock.calls.at(-1)[0];
  const drawn = () => primitive()._data;
  return { ...hook, rerender, fake, refs, primitive, drawn, initialProps };
}

describe('useTradeLayer', () => {
  it('pasa a la primitiva todas las capas con su color y junta la lista por orden de entrada', () => {
    const { result, drawn } = setup({
      layers: [layer('v7', [op('a', 4)]), null, layer('v6', [op('a', 2)], { color: '#445566' })],
    });
    expect(drawn().layers.map((l) => [l.id, l.color, l.markers.length])).toEqual([['v7', '#112233', 2], ['v6', '#445566', 2]]);
    expect(result.current.timeline.map((t) => t.layerId)).toEqual(['v6', 'v7']);
  });

  it('sin corte explícito no enseña nada', () => {
    const { result, drawn } = setup({ cutoffMs: undefined });
    expect(result.current.timeline).toEqual([]);
    expect(drawn().layers[0].markers).toEqual([]);
  });

  it('pasa a la primitiva las marcas ajenas', () => {
    const reserved = [{ time: 1, position: 'belowBar' }];
    const { drawn, rerender } = setup({ reserved });
    expect(drawn().reserved).toBe(reserved);
    rerender({ reserved: undefined });
    expect(drawn().reserved).toEqual([]);
  });

  it('no vuelve a dibujar si nada cambia, aunque la lista de capas sea nueva', () => {
    const operations = [op('a')];
    const { rerender, primitive } = setup({ layers: [layer('v7', operations)] });
    const setData = vi.spyOn(primitive(), 'setData');
    rerender({ layers: [layer('v7', operations)] });
    expect(setData).not.toHaveBeenCalled();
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

  it('se engancha al gráfico nuevo sin tocar el anterior, que ya está destruido', () => {
    const { rerender, refs, fake, primitive, unmount } = setup();
    const old = primitive();
    const detached = vi.spyOn(old, 'detached');
    const next = fakeChart();
    refs.chartRef.current = next.chart;
    refs.seriesRef.current = next.series;
    rerender({});
    expect(fake.series.detachPrimitive).not.toHaveBeenCalled();
    expect(fake.chart.unsubscribeClick).not.toHaveBeenCalled();
    expect(detached).toHaveBeenCalled();
    expect(next.series.attachPrimitive.mock.calls[0][0]._data.layers[0].markers).toHaveLength(4);
    refs.chartRef.current = null; // el componente destruye su gráfico antes de que el hook se desmonte
    unmount();
    expect(next.series.detachPrimitive).not.toHaveBeenCalled();
  });

  it('se suelta del todo si el gráfico sigue vivo', () => {
    const { rerender, refs, fake, unmount } = setup();
    const first = fake.series.attachPrimitive.mock.calls[0][0];
    const other = { ...fake.series, attachPrimitive: vi.fn(), detachPrimitive: vi.fn() };
    refs.seriesRef.current = other;
    rerender({});
    expect(fake.series.detachPrimitive).toHaveBeenCalledWith(first);
    expect(fake.clicks.size).toBe(1);
    unmount();
    expect(other.detachPrimitive).toHaveBeenCalledOnce();
    expect(fake.clicks.size).toBe(0);
  });

  it('mientras la tarjeta es una hoja inferior, sube los precios por encima de ella', () => {
    const { result, rerender, fake, primitive } = setup();
    const setFreeHeight = vi.spyOn(primitive(), 'setFreeHeight');
    const card = document.body.appendChild(document.createElement('div'));
    card.getBoundingClientRect = () => ({ top: 200 }); // tapa 100 de los 200 px del panel
    act(() => result.current.select('v7', 'a'));
    result.current.selected.cardRef.current = card;
    rerender({});
    expect(fake.priceScale.applyOptions).not.toHaveBeenCalled(); // en escritorio flota a un lado
    act(() => result.current.clear());
    card.style.position = 'fixed';
    document.body.scrollIntoView = vi.fn();
    act(() => result.current.select('v7', 'a'));
    expect(fake.priceScale.options().scaleMargins).toEqual({ top: 0.2, bottom: 0.56 });
    expect(setFreeHeight).toHaveBeenLastCalledWith(100);
    expect(document.body.scrollIntoView).toHaveBeenCalledWith({ block: 'start', behavior: 'instant' });
    delete document.body.scrollIntoView;
    act(() => result.current.clear());
    expect(fake.priceScale.options().scaleMargins).toEqual({ top: 0.2, bottom: 0.1 });
    expect(setFreeHeight).toHaveBeenLastCalledWith(Infinity);
    card.remove();
  });

  it('solo desplaza la página al abrir o cambiar de operación, no con cada cambio de tamaño', () => {
    let resized;
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback) { resized = callback; }
      observe() {}
      disconnect() {}
    });
    const card = document.body.appendChild(document.createElement('div'));
    card.style.position = 'fixed';
    card.getBoundingClientRect = () => ({ top: 200 });
    const scroll = vi.fn();
    document.body.scrollIntoView = scroll;
    try {
      const { result, fake } = setup({ layers: [layer('v6', [op('a')]), layer('v7', [op('a'), op('b', 5)])] });
      act(() => result.current.select('v7', 'a'));
      result.current.selected.cardRef.current = card;
      act(() => result.current.select('v7', 'b'));
      expect(scroll).toHaveBeenCalled();
      scroll.mockClear();
      card.getBoundingClientRect = () => ({ top: 180 }); // se esconde la barra de direcciones
      act(() => resized());
      expect(scroll).not.toHaveBeenCalled();
      expect(fake.priceScale.options().scaleMargins.bottom).toBeCloseTo(0.65); // los precios sí se recolocan
      act(() => result.current.selected.onPrev());
      expect(scroll).toHaveBeenCalled();
      scroll.mockClear();
      act(() => result.current.select('v6', 'a')); // mismo id en otra capa: también es otra operación
      expect(scroll).toHaveBeenCalled();
    } finally {
      delete document.body.scrollIntoView;
      card.remove();
      vi.unstubAllGlobals();
    }
  });

  it('al elegir una operación fuera de la escala movida a mano, la escala vuelve a ajustarse sola', () => {
    const { result, fake } = setup();
    act(() => result.current.select('v7', 'a'));
    expect(fake.priceScale.applyOptions).not.toHaveBeenCalled();
    fake.series.priceToCoordinate.mockReturnValue(900);
    act(() => result.current.select('v7', 'b'));
    expect(fake.priceScale.applyOptions).toHaveBeenCalledWith({ autoScale: true });
  });

  it('pide el foco para la tarjeta desde botones y listas, no al tocar el gráfico', () => {
    const { result, fake, primitive } = setup();
    act(() => result.current.select('v7', 'a'));
    const first = result.current.selected.focusRequest;
    expect(first).toBeGreaterThan(0);
    act(() => result.current.select('v7', 'a'));
    expect(result.current.selected.focusRequest).not.toBe(first);
    vi.spyOn(primitive(), 'tradeAt').mockReturnValue({ layerId: 'v7', operationId: 'a' });
    fake.click({ point: { x: 10, y: 10 } });
    expect(result.current.selected.focusRequest).toBe(0);
  });

  it('oculta una capa sin dejarla en la lista', () => {
    const { result, drawn } = setup({ layers: [layer('v7', [op('a')], { hidden: true })] });
    expect(drawn().layers).toEqual([]);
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

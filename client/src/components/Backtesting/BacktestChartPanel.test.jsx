import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const lw = vi.hoisted(() => ({ charts: [] }));
vi.mock('lightweight-charts', async () => {
  const { vi: v } = await import('vitest');
  const makeChart = () => {
    const ts = {
      fitContent: v.fn(), setVisibleRange: v.fn(), setVisibleLogicalRange: v.fn(),
      getVisibleLogicalRange: () => ({ from: 0, to: 9 }), timeToIndex: (t) => t, timeToCoordinate: (t) => t, width: () => 800,
    };
    const chart = {
      series: [], clicks: new Set(), moves: new Set(), ts,
      addSeries: v.fn((type, options, pane) => {
        const series = {
          type, options, pane, setData: v.fn(), attachPrimitive: v.fn(), detachPrimitive: v.fn(), applyOptions: v.fn(), priceToCoordinate: () => 10,
          priceScale: () => ({ options: () => ({ scaleMargins: { top: 0.2, bottom: 0.1 } }), applyOptions: v.fn() }),
        };
        chart.series.push(series);
        return series;
      }),
      panes: () => [], paneSize: () => ({ height: 100 }), chartElement: () => document.body, timeScale: () => ts, applyOptions: v.fn(), remove: v.fn(),
      subscribeCrosshairMove: (fn) => chart.moves.add(fn),
      subscribeClick: (fn) => chart.clicks.add(fn), unsubscribeClick: (fn) => chart.clicks.delete(fn),
    };
    lw.charts.push(chart);
    return chart;
  };
  return {
    createChart: v.fn(makeChart),
    AreaSeries: 'Area', CandlestickSeries: 'Candles', LineSeries: 'Line', ColorType: { Solid: 'solid' }, CrosshairMode: { Normal: 0 },
  };
});

import { createChart } from 'lightweight-charts';
import BacktestChartPanel from './BacktestChartPanel';

const H = 3_600_000;
const T0 = Date.UTC(2026, 0, 5);
const close = (i) => T0 + (i + 1) * H - 1;
const trade = (id, from, to, over) => ({
  positionId: id, side: 'long', entryTime: close(from), entryPrice: 100, exitTime: close(to), exitPrice: 104,
  qty: 1, sizeUsd: 100, pnl: 4, fees: 0, reason: 'take_profit', riskHistory: [], ...over,
});
const makeResult = (trades = [trade('pos-1', 1, 3), trade('pos-2', 4, 6, { side: 'short', pnl: -4, reason: 'stop_loss' })]) => ({
  candles: Array.from({ length: 8 }, (_, i) => ({ time: T0 + i * H, closeTime: close(i), open: 100, high: 105, low: 95, close: 101 })),
  trades,
  positionSegments: [],
  equitySeries: [{ time: close(1), value: 3 }],
  drawdownSeries: [{ time: close(1), value: 1 }],
  overlays: [{ pane: 'price', series: [{ id: 'ema', label: 'EMA 9', points: [{ time: close(1), value: 100 }] }] }],
});
// Entradas que recibe la primitiva del último gráfico.
const drawn = () => lw.charts.at(-1).series[0].attachPrimitive.mock.calls[0][0]._data;
const entries = () => drawn().layers[0].markers.filter((m) => m.kind === 'entry');
const tap = (trade_) => {
  const chart = lw.charts.at(-1);
  const primitive = chart.series[0].attachPrimitive.mock.calls[0][0];
  vi.spyOn(primitive, 'tradeAt').mockReturnValue(trade_);
  act(() => chart.clicks.forEach((fn) => fn({ point: { x: 5, y: 5 }, paneIndex: 0 })));
};

beforeEach(() => { lw.charts.length = 0; });

describe('BacktestChartPanel', () => {
  it('conserva las series y marca las entradas en la hora de la serie', () => {
    render(<BacktestChartPanel result={makeResult()} compareEquity={[{ time: close(1), value: 2 }]} />);
    const chart = lw.charts[0];
    expect(chart.series.map((s) => [s.type, s.pane])).toEqual([
      ['Candles', 0], ['Line', 0], ['Line', 1], ['Line', 1], ['Area', 2],
    ]);
    const times = chart.series[0].setData.mock.calls[0][0].map((c) => c.time);
    expect(entries().map((m) => [m.time, m.shape])).toEqual([[times[1], 'arrowUp'], [times[4], 'arrowDown']]);
    expect(chart.ts.fitContent).toHaveBeenCalled();
  });

  it('los colores siguen al tema, también si cambia con la gráfica abierta', async () => {
    document.documentElement.setAttribute('data-theme', 'light');
    const { container } = render(<BacktestChartPanel result={makeResult()} />);
    expect(createChart.mock.lastCall[1].layout.background.color).toBe('#ffffff');
    document.documentElement.removeAttribute('data-theme');
    await waitFor(() => expect(lw.charts[0].applyOptions).toHaveBeenCalledWith(expect.objectContaining({ layout: expect.objectContaining({ textColor: '#cbd5e1' }) })));
    expect(container.textContent).not.toMatch(/equity|drawdown|timeline|suite/i);
  });

  it('la leyenda sigue al cursor', () => {
    render(<BacktestChartPanel result={makeResult()} />);
    const chart = lw.charts[0];
    expect(screen.getByText(/Mueve el cursor/)).toBeTruthy();
    act(() => chart.moves.forEach((fn) => fn({ point: { x: 1, y: 1 }, seriesData: new Map([[chart.series[0], { close: 101 }]]) })));
    expect(screen.getByText(/Precio:/).textContent).toBe('Precio: 101');
  });

  it('al elegir una fila centra su rango y resalta la operación sin abrir la tarjeta', () => {
    const result = makeResult();
    const { rerender } = render(<BacktestChartPanel result={result} />);
    rerender(<BacktestChartPanel result={result} focusedTrade={result.trades[1]} />);
    const chart = lw.charts[0];
    expect(lw.charts).toHaveLength(1);
    expect(chart.ts.setVisibleRange).toHaveBeenCalledWith({
      from: Math.floor(close(4) / 1000) - 600, to: Math.floor(close(6) / 1000) + 600,
    });
    expect(drawn().selected).toEqual({ layerId: 'backtest', operationId: entries()[1].operationId });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('al tocar una operación abre su tarjeta y permite recorrerlas', () => {
    render(<BacktestChartPanel result={makeResult()} />);
    tap({ layerId: 'backtest', operationId: 'pos-1' });
    expect(screen.getByText('Ganó +$4.00 (+4%)')).toBeTruthy();
    act(() => screen.getByRole('button', { name: 'Siguiente' }).click());
    expect(screen.getByText('Perdió −$4.00 (−4%)')).toBeTruthy();
    expect(screen.getByText('2 de 2')).toBeTruthy();
    act(() => screen.getByRole('button', { name: 'Cerrar' }).click());
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('se abre y se cierra con el teclado, empezando por la resaltada en la lista', async () => {
    const result = makeResult();
    const { rerender } = render(<BacktestChartPanel result={result} />);
    const button = screen.getByRole('button', { name: 'Ver operaciones' });
    button.focus();
    await userEvent.keyboard('{Enter}');
    expect(document.activeElement).toBe(screen.getByRole('dialog'));
    expect(screen.getByText('1 de 2')).toBeTruthy();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(button);
    rerender(<BacktestChartPanel result={result} focusedTrade={result.trades[1]} />);
    await userEvent.keyboard('{Enter}');
    expect(screen.getByText('2 de 2')).toBeTruthy();
  });

  it('otro resultado cierra la tarjeta y dibuja en el gráfico nuevo', () => {
    const { rerender } = render(<BacktestChartPanel result={makeResult()} />);
    tap({ layerId: 'backtest', operationId: 'pos-1' });
    rerender(<BacktestChartPanel result={makeResult([trade('pos-1', 2, 5)])} />);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(lw.charts).toHaveLength(2);
    expect(entries()).toHaveLength(1);
    expect(lw.charts[0].series[0].detachPrimitive).not.toHaveBeenCalled();
  });

  it('no falla sin operaciones ni sin velas', () => {
    const { rerender } = render(<BacktestChartPanel result={{ ...makeResult([]), trades: undefined }} />);
    expect(screen.queryByRole('button', { name: 'Ver operaciones' })).toBeNull();
    expect(() => rerender(<BacktestChartPanel result={{ candles: [], trades: [trade('a', 1, 2)] }} />)).not.toThrow();
    expect(() => rerender(<BacktestChartPanel result={null} />)).not.toThrow();
  });
});

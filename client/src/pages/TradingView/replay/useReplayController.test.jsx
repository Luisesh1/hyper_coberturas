import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../services/api', () => ({ marketApi: { getCandles: vi.fn() } }));
import { useRef } from 'react';
import { marketApi } from '../../../services/api';
import { replayInstant } from './useReplayCutoff';
import { useReplayController } from './useReplayController';

describe('useReplayController stop', () => {
  it('notifica al padre para que recargue los datos vivos', () => {
    const onStopped = vi.fn();
    const { result } = renderHook(() => {
      const candleSeriesRef = useRef({ setData: vi.fn() });
      const candlesRef = useRef([]);
      const indicatorsControllerRef = useRef({ render: vi.fn() });
      const indicatorsRef = useRef([]);
      const chartRef = useRef(null);
      return useReplayController({
        asset: { symbol: 'BTC', datasource: 'binance' },
        timeframe: '1m',
        candleSeriesRef,
        candlesRef,
        indicatorsControllerRef,
        indicatorsRef,
        chartRef,
        onStopped,
      });
    });

    act(() => result.current.stop());
    expect(onStopped).toHaveBeenCalledTimes(1);
  });
});

describe('useReplayController a 16×', () => {
  const M15 = 900_000;
  const H = 4 * M15;
  afterEach(() => vi.useRealTimers());

  async function play(speed) {
    vi.useFakeTimers();
    const candle = (time, close) => ({ time, open: close, high: close, low: close, close });
    marketApi.getCandles.mockImplementation(async ({ timeframe, startTime }) => (timeframe === '1h'
      ? [candle(98 * H, 1), candle(99 * H, 1)]
      : Array.from({ length: 500 }, (_, i) => candle(startTime + i * M15, i))));
    const series = { setData: vi.fn(), update: vi.fn() };
    const render = vi.fn();
    const asset = { symbol: 'BTC', datasource: 'hyperliquid' };
    const view = renderHook(() => useReplayController({
      asset, timeframe: '1h', candleSeriesRef: useRef(series), candlesRef: useRef([]), indicatorsControllerRef: useRef({ render }),
      indicatorsRef: useRef([]), chartRef: useRef(null),
    }));
    await act(() => view.result.current.start({ anchor: 100 * H + 5, subTf: '15m' }));
    act(() => view.result.current.setSpeed(speed));
    act(() => view.result.current.play());
    render.mockClear();
    return { view, series, render };
  }

  it('avanza dos sub-velas por repintado, al mismo ritmo, y el corte llega a la última', async () => {
    const { view, series, render } = await play(16);
    act(() => { vi.advanceTimersByTime(125); });
    expect(render).toHaveBeenCalledTimes(1);
    expect(view.result.current.progress.ltfTime).toBe(100 * H + M15);
    expect(replayInstant(view.result.current)).toBe(100 * H + 2 * M15 - 1);
    act(() => { vi.advanceTimersByTime(875); });
    expect(view.result.current.progress.ltfTime).toBe(100 * H + 15 * M15);
    // Cada vela queda con su último precio, también la que termina a mitad de un repintado.
    expect(series.update.mock.calls.filter(([{ time }]) => time === 100 * H / 1000).at(-1)[0].close).toBe(3);
  });

  it('a menos velocidad, y en el paso a mano, de una en una', async () => {
    const { view } = await play(8);
    act(() => { vi.advanceTimersByTime(125); });
    expect(view.result.current.progress.ltfTime).toBe(100 * H);
    act(() => view.result.current.setSpeed(16));
    act(() => view.result.current.step());
    expect(view.result.current.progress.ltfTime).toBe(100 * H + M15);
  });
});

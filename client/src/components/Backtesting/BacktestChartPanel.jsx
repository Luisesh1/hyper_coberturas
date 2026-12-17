import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AreaSeries,
  CandlestickSeries,
  ColorType,
  CrosshairMode,
  LineSeries,
  createChart,
} from 'lightweight-charts';
import TradeCard from '../../features/strategy-trades/TradeCard';
import { NO_CUTOFF } from '../../features/strategy-trades/tradeModel';
import { useTradeLayer } from '../../features/strategy-trades/useTradeLayer';
import { formatNumber } from '../../utils/formatters';
import { findOperation, operationsFromResult } from './backtest-operations';
import styles from './BacktestChartPanel.module.css';

const PANE_PRICE = 0;
const PANE_EQUITY = 1;
const PANE_DRAWDOWN = 2;
const PANE_INDICATOR = 3;
const LAYER_ID = 'backtest';
const LAYER_COLOR = '#818cf8';
// La gráfica no lee variables CSS: sus colores se eligen aquí, uno por tema.
const PALETTES = {
  dark: { background: '#07111f', text: '#cbd5e1', grid: 'rgba(148, 163, 184, 0.08)', border: 'rgba(148, 163, 184, 0.18)' },
  light: { background: '#ffffff', text: '#334155', grid: 'rgba(51, 65, 85, 0.1)', border: 'rgba(51, 65, 85, 0.25)' },
};
function themeOptions() {
  const { background, text, grid, border } = PALETTES[document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark'];
  return {
    layout: { background: { type: ColorType.Solid, color: background }, textColor: text },
    grid: { vertLines: { color: grid }, horzLines: { color: grid } },
    rightPriceScale: { borderColor: border },
    timeScale: { borderColor: border },
  };
}
const OVERLAY_COLORS = ['#22c55e', '#38bdf8', '#f59e0b', '#fb7185', '#a78bfa', '#34d399'];

function toChartTime(value) {
  return Math.floor(Number(value) / 1000);
}

function formatLegendValue(value) {
  if (value == null || Number.isNaN(Number(value))) return '—';
  return formatNumber(value, 4);
}

function getLineValue(value) {
  if (value == null) return null;
  if (typeof value === 'number') return value;
  if (typeof value === 'object' && value.value != null) return Number(value.value);
  return null;
}

function BacktestChartPanel({ result, focusedTrade, compareEquity }) {
  const containerRef = useRef(null);
  const chartRef = useRef(null);
  const priceSeriesRef = useRef(null);
  const legendRefs = useRef([]);
  const [legend, setLegend] = useState([]);

  const chartPayload = useMemo(() => {
    if (!result?.candles?.length) return null;

    const candles = result.candles.map((candle) => ({
      time: toChartTime(candle.closeTime || candle.time),
      open: Number(candle.open),
      high: Number(candle.high),
      low: Number(candle.low),
      close: Number(candle.close),
    }));

    const priceOverlays = [];
    const indicatorOverlays = [];
    let colorIndex = 0;

    for (const overlay of result.overlays || []) {
      const target = overlay.pane === 'separate' ? indicatorOverlays : priceOverlays;
      for (const series of overlay.series || []) {
        target.push({
          id: series.id,
          label: series.label,
          color: OVERLAY_COLORS[colorIndex % OVERLAY_COLORS.length],
          points: (series.points || [])
            .filter((point) => point.value != null && point.time != null)
            .map((point) => ({ time: toChartTime(point.time), value: Number(point.value) })),
        });
        colorIndex += 1;
      }
    }

    const equity = (result.equitySeries || []).map((point) => ({
      time: toChartTime(point.time),
      value: Number(point.value),
    }));
    const drawdown = (result.drawdownSeries || []).map((point) => ({
      time: toChartTime(point.time),
      value: Number(point.value),
    }));

    return {
      candles,
      priceOverlays,
      indicatorOverlays,
      equity,
      drawdown,
    };
  }, [result]);

  useEffect(() => {
    if (!containerRef.current || !chartPayload) return undefined;

    const containerHeight = containerRef.current.clientHeight || 500;
    const colors = themeOptions();
    const chart = createChart(containerRef.current, {
      ...colors,
      autoSize: true,
      height: containerHeight,
      layout: { ...colors.layout, attributionLogo: false },
      crosshair: {
        mode: CrosshairMode.Normal,
      },
      timeScale: {
        ...colors.timeScale,
        timeVisible: true,
        secondsVisible: false,
      },
      handleScroll: true,
      handleScale: true,
    });
    chartRef.current = chart;
    legendRefs.current = [];

    const priceSeries = chart.addSeries(CandlestickSeries, {
      upColor: '#22c55e',
      downColor: '#ef4444',
      borderUpColor: '#22c55e',
      borderDownColor: '#ef4444',
      wickUpColor: '#22c55e',
      wickDownColor: '#ef4444',
      priceLineVisible: false,
      lastValueVisible: true,
    }, PANE_PRICE);
    priceSeries.setData(chartPayload.candles);
    priceSeriesRef.current = priceSeries;
    legendRefs.current.push({ series: priceSeries, label: 'Precio' });

    for (const overlay of chartPayload.priceOverlays) {
      const series = chart.addSeries(LineSeries, {
        color: overlay.color,
        lineWidth: 2,
        priceLineVisible: false,
        lastValueVisible: false,
      }, PANE_PRICE);
      series.setData(overlay.points);
      legendRefs.current.push({ series, label: overlay.label });
    }

    const equitySeries = chart.addSeries(LineSeries, {
      color: '#38bdf8',
      lineWidth: 2,
      priceLineVisible: false,
      lastValueVisible: true,
    }, PANE_EQUITY);
    equitySeries.setData(chartPayload.equity);
    legendRefs.current.push({ series: equitySeries, label: 'Ganancia acumulada' });

    if (compareEquity?.length) {
      const compareEquitySeries = chart.addSeries(LineSeries, {
        color: '#6366f1',
        lineWidth: 2,
        lineStyle: 2,
        priceLineVisible: false,
        lastValueVisible: false,
      }, PANE_EQUITY);
      compareEquitySeries.setData(
        compareEquity.map((p) => ({ time: toChartTime(p.time), value: Number(p.value) })),
      );
      legendRefs.current.push({ series: compareEquitySeries, label: 'Ganancia acumulada del otro' });
    }

    const drawdownSeries = chart.addSeries(AreaSeries, {
      lineColor: '#fb7185',
      topColor: 'rgba(251, 113, 133, 0.35)',
      bottomColor: 'rgba(251, 113, 133, 0.02)',
      lineWidth: 2,
      priceLineVisible: false,
      lastValueVisible: true,
    }, PANE_DRAWDOWN);
    drawdownSeries.setData(chartPayload.drawdown);
    legendRefs.current.push({ series: drawdownSeries, label: 'Caída' });

    for (const overlay of chartPayload.indicatorOverlays) {
      const series = chart.addSeries(LineSeries, {
        color: overlay.color,
        lineWidth: 2,
        priceLineVisible: false,
        lastValueVisible: false,
      }, PANE_INDICATOR);
      series.setData(overlay.points);
      legendRefs.current.push({ series, label: overlay.label });
    }

    const panes = chart.panes?.() || [];
    const hasIndicators = chartPayload.indicatorOverlays.length > 0;
    const totalParts = 34 + 13 + 11 + (hasIndicators ? 15 : 0);
    const unit = containerHeight / totalParts;
    panes[PANE_PRICE]?.setHeight?.(Math.round(34 * unit));
    panes[PANE_EQUITY]?.setHeight?.(Math.round(13 * unit));
    panes[PANE_DRAWDOWN]?.setHeight?.(Math.round(11 * unit));
    if (hasIndicators) {
      panes[PANE_INDICATOR]?.setHeight?.(Math.round(15 * unit));
    }

    chart.subscribeCrosshairMove((param) => {
      if (!param?.point || param.point.x < 0 || param.point.y < 0) {
        setLegend([]);
        return;
      }
      const rows = legendRefs.current.map(({ series, label }) => {
        const data = param.seriesData.get(series);
        const value = data?.close ?? getLineValue(data);
        return { label, value };
      });
      setLegend(rows.filter((row) => row.value != null));
    });

    chart.timeScale().fitContent();

    const themeObserver = new MutationObserver(() => chart.applyOptions(themeOptions()));
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

    let cleanupResize = () => {};
    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver((entries) => {
        const entry = entries[0];
        if (!entry?.contentRect) return;
        chart.applyOptions({
          width: Math.max(320, Math.floor(entry.contentRect.width)),
          height: Math.max(200, Math.floor(entry.contentRect.height)),
        });
      });
      observer.observe(containerRef.current);
      cleanupResize = () => observer.disconnect();
    } else {
      const handleResize = () => {
        const width = containerRef.current?.clientWidth || 960;
        chart.applyOptions({ width });
      };
      window.addEventListener('resize', handleResize);
      cleanupResize = () => window.removeEventListener('resize', handleResize);
    }

    return () => {
      cleanupResize();
      themeObserver.disconnect();
      chart.remove();
      chartRef.current = null;
      priceSeriesRef.current = null;
      legendRefs.current = [];
    };
  }, [chartPayload, compareEquity]);

  useEffect(() => {
    const chart = chartRef.current;
    if (!chart || !result?.candles?.length) return;

    if (!focusedTrade) {
      chart.timeScale().fitContent();
      return;
    }

    const from = Math.max(0, toChartTime(focusedTrade.entryTime) - 10 * 60);
    const to = toChartTime(focusedTrade.exitTime) + (10 * 60);
    chart.timeScale().setVisibleRange({ from, to });
  }, [focusedTrade, result]);

  const operations = useMemo(() => operationsFromResult(result), [result]);
  // Las series del panel usan el cierre de cada vela como hora.
  const tradeCandles = useMemo(
    () => (result?.candles || []).map((candle) => ({ ...candle, chartTime: toChartTime(candle.closeTime || candle.time) })),
    [result],
  );
  const focusedOperation = useMemo(() => findOperation(operations, focusedTrade), [operations, focusedTrade]);
  const { timeline, selected, select, clear } = useTradeLayer({
    chartRef,
    seriesRef: priceSeriesRef,
    layers: [{ id: LAYER_ID, color: LAYER_COLOR, operations }],
    candles: tradeCandles,
    cutoffMs: NO_CUTOFF,
    highlight: focusedOperation && { layerId: LAYER_ID, operationId: focusedOperation.id },
  });
  // Los ids se repiten entre resultados: la tarjeta no puede pasar de uno a otro.
  useEffect(() => { clear(); }, [result, focusedTrade, clear]);

  const openTrades = () => {
    const target = timeline.find(({ operation }) => operation.id === focusedOperation?.id) ?? timeline[0];
    select(LAYER_ID, target.operation.id);
  };

  return (
    <section className={styles.panel}>
      <div className={styles.header}>
        <div>
          <span className={styles.eyebrow}>Gráfica</span>
          <h2>Precio, ganancia acumulada, caída e indicadores</h2>
        </div>
        <div className={styles.legend}>
          {legend.length ? legend.map((item) => (
            <span key={item.label}>{item.label}: <strong>{formatLegendValue(item.value)}</strong></span>
          )) : (
            <span>Mueve el cursor para ver los valores</span>
          )}
        </div>
        {timeline.length > 0 && (
          <button type="button" className={styles.tradesButton} onClick={openTrades}>Ver operaciones</button>
        )}
      </div>
      <div className={styles.chartArea}>
        <div ref={containerRef} className={styles.chart} data-testid="backtest-chart" />
        {selected && <TradeCard {...selected} color={LAYER_COLOR} onClose={clear} />}
      </div>
    </section>
  );
}

export default BacktestChartPanel;

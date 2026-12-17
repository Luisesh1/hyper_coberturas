import { useCallback, useEffect, useRef, useState } from 'react';
import { createSeriesMarkers } from 'lightweight-charts';
import { buildTradeShapes } from './tradeModel';
import { TradesPrimitive, entryMarkers } from './TradesPrimitive';

const TOUCH_QUERY = '(pointer: coarse), (max-width: 768px)';
const TOUCH_RADIUS = 22; // objetivo táctil de 44 px
const MOUSE_RADIUS = 12;
const MIN_BARS = 26;
const MAX_BARS = 90;
const NO_LAYERS = [];

const isTouch = () => window.matchMedia?.(TOUCH_QUERY)?.matches ?? false;

// Como useMemo, con una lista de dependencias de longitud variable.
function useMemoList(dependencies, build) {
  const ref = useRef(null);
  const previous = ref.current?.dependencies;
  if (previous?.length !== dependencies.length || dependencies.some((item, i) => !Object.is(item, previous[i]))) {
    ref.current = { dependencies, value: build() };
  }
  return ref.current.value;
}

// En replay y en vivo las velas cambian dentro del mismo array: su primera y su última delatan el cambio.
function candleSignature(candles) {
  const first = candles?.[0];
  const last = candles?.[candles.length - 1];
  return [candles?.length, first?.time, last?.time, last?.high, last?.low, last?.close];
}

const withAlpha = (color, isDimmed) => (isDimmed && /^#[0-9a-f]{6}$/i.test(color) ? `${color}59` : color);

function arrowsOf(layers, selected) {
  return entryMarkers(layers).map(({ layer, marker }) => ({
    id: `${layer.id}:${marker.id}`,
    time: marker.time,
    position: marker.position,
    shape: marker.shape,
    color: withAlpha(
      layer.color,
      selected && (selected.layerId !== layer.id || selected.operationId !== marker.operationId),
    ),
    text: '', // las etiquetas las coloca TradesPrimitive, que evita que se encimen
  }));
}

function attach(chart, series, onClick) {
  const primitive = new TradesPrimitive();
  const arrows = createSeriesMarkers(series, []);
  series.attachPrimitive(primitive);
  chart.subscribeClick(onClick);
  const detach = () => {
    // Si el gráfico ya se destruyó, sus métodos pueden lanzar; hay que intentar los tres.
    for (const undo of [
      () => chart.unsubscribeClick(onClick), () => series.detachPrimitive(primitive), () => arrows.detach(),
    ]) {
      try { undo(); } catch { /* gráfico ya destruido */ }
    }
  };
  return { chart, series, primitive, arrows, detach, drawn: null };
}

/**
 * Dibuja las operaciones de varias capas en un gráfico y lleva la operación elegida.
 *
 * Llamarlo DESPUÉS del efecto que crea el gráfico: en cada render comprueba si
 * la serie cambió y, si es otra, se vuelve a enganchar.
 *
 * - `layers`: `[{ id, color, label?, operations, hidden?, showLinks?, showLevels? }]`. `color` en `#rrggbb`.
 *   Se recalcula al cambiar `operations` (por identidad), no la lista.
 * - `candles`: velas con `time` en ms; pueden cambiar en sitio. `chartTime` (s) si la serie no usa la apertura.
 * - `cutoffMs`: instante del replay; nada posterior se dibuja ni se devuelve.
 * - `timeframe`: temporalidad del gráfico. Sin ella se deduce de las velas.
 * - `highlight`: `{ layerId, operationId }` resaltada mientras no haya otra elegida; no abre tarjeta.
 * - `disabled`: no responde a los toques (p. ej. mientras se dibuja encima).
 *
 * Devuelve `{ timeline, selected, select, clear }`. `timeline` es
 * `[{ layerId, operation, from, to }]` por orden de entrada, y `selected` es null o
 * `{ layerId, operation, index, total, side, onPrev, onNext }`, listo para TradeCard:
 * `side` es el lado del gráfico que deja libre y los botones recorren solo su capa.
 */
export function useTradeLayer({
  chartRef, seriesRef, layers, candles, cutoffMs = Infinity, timeframe, highlight = null, disabled = false,
}) {
  const [selection, setSelection] = useState(null); // { layerId, operationId, side }
  const attachedRef = useRef(null);
  const visible = (layers ?? NO_LAYERS).filter((layer) => !layer.hidden);

  const drawing = useMemoList(
    [...candleSignature(candles), candles, cutoffMs, timeframe,
      ...visible.flatMap((l) => [l.id, l.operations, l.color, l.label, l.showLinks, l.showLevels])],
    () => {
      const shapes = visible.map(({ id, color, label, showLinks, showLevels, operations }) => ({
        id, color, label, showLinks, showLevels, ...buildTradeShapes({ operations, candles, timeframe, cutoffMs }),
      }));
      const timeline = shapes
        .flatMap((layer) => layer.timeline.map((item) => ({ layerId: layer.id, ...item })))
        .sort((a, b) => a.operation.entry.time - b.operation.entry.time);
      return { shapes, timeline };
    },
  );
  const { shapes, timeline } = drawing;

  const isItem = (item, target) =>
    item.layerId === target?.layerId && item.operation.id === target?.operationId;
  const siblings = selection ? timeline.filter((item) => item.layerId === selection.layerId) : [];
  const index = siblings.findIndex((item) => isItem(item, selection));
  const current = siblings[index] ?? null;
  const marked = current ? selection : timeline.some((item) => isItem(item, highlight)) ? highlight : null;
  const layerId = marked?.layerId;
  const operationId = marked?.operationId;

  const clear = useCallback(() => setSelection(null), []);

  // Centra la operación conservando el zoom, salvo que no quepa o se vea diminuta.
  const reveal = (item) => {
    try {
      const timeScale = chartRef.current.timeScale();
      const from = timeScale.timeToIndex(item.from, true);
      const to = timeScale.timeToIndex(item.to, true);
      const range = timeScale.getVisibleLogicalRange();
      if (from == null || to == null || !range) return;
      const bars = Math.max((to - from) * 2.4, Math.min(range.to - range.from, MAX_BARS), MIN_BARS);
      const middle = (from + to) / 2;
      timeScale.setVisibleLogicalRange({ from: middle - bars / 2, to: middle + bars / 2 });
    } catch { /* gráfico sin datos o destruido */ }
  };

  const open = (item, { centered = true, side = 'right' } = {}) => {
    if (centered) reveal(item);
    setSelection({ layerId: item.layerId, operationId: item.operation.id, side });
  };
  const select = (targetLayer, targetOperation) => {
    const item = timeline.find((entry) => isItem(entry, { layerId: targetLayer, operationId: targetOperation }));
    if (item) open(item);
  };

  const onClickRef = useRef(null);
  onClickRef.current = (param) => {
    const attached = attachedRef.current;
    if (disabled || !attached || !param?.point) return;
    const { x, y } = param.point;
    const touch = isTouch();
    const trade = param.paneIndex ? null : attached.primitive.tradeAt(x, y, touch ? TOUCH_RADIUS : MOUSE_RADIUS);
    const item = trade && timeline.find((entry) => isItem(entry, trade));
    if (!item) { clear(); return; }
    open(item, { centered: touch, side: x > attached.chart.timeScale().width() / 2 ? 'left' : 'right' });
  };

  // Sin dependencias a propósito: el gráfico se recrea sin que cambien las props.
  useEffect(() => {
    const chart = chartRef?.current ?? null;
    const series = seriesRef?.current ?? null;
    let attached = attachedRef.current;
    if (attached && (attached.series !== series || attached.chart !== chart)) {
      attached.detach();
      attached = null;
    }
    if (!attached && chart && series) attached = attach(chart, series, (param) => onClickRef.current(param));
    attachedRef.current = attached;
    if (!attached) return;
    const { drawn } = attached;
    if (drawn?.shapes === shapes && drawn.layerId === layerId && drawn.operationId === operationId) return;
    const target = layerId == null ? null : { layerId, operationId };
    attached.arrows.setMarkers(arrowsOf(shapes, target));
    attached.primitive.setData({ layers: shapes, selected: target });
    attached.drawn = { shapes, layerId, operationId };
  });
  useEffect(() => () => { attachedRef.current?.detach(); attachedRef.current = null; }, []);

  // Si la elegida deja de estar (replay, capa oculta, otras velas), se olvida: no debe reabrirse sola.
  const isLost = selection != null && !current;
  useEffect(() => { if (isLost) clear(); }, [isLost, clear]);
  useEffect(() => { if (disabled) clear(); }, [disabled, clear]);

  const selected = current && {
    layerId: current.layerId,
    operation: current.operation,
    index,
    total: siblings.length,
    side: selection.side,
    onPrev: index > 0 ? () => open(siblings[index - 1]) : undefined,
    onNext: index < siblings.length - 1 ? () => open(siblings[index + 1]) : undefined,
  };
  return { timeline, selected, select, clear };
}

export default useTradeLayer;

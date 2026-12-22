import { useCallback, useEffect, useRef, useState } from 'react';
import { createShapesBuilder } from './tradeModel';
import { TradesPrimitive } from './TradesPrimitive';

const TOUCH_QUERY = '(pointer: coarse), (max-width: 768px)';
const TOUCH_RADIUS = 22; // objetivo táctil de 44 px
const MOUSE_RADIUS = 12;
const MIN_BARS = 26;
const MAX_BARS = 90;
const SHEET_GAP = 0.06;
const MAX_COVERED = 0.3; // parte del panel de precios que la hoja puede tapar sin desplazar la página
const MAX_MARGIN = 0.85; // los precios conservan al menos el 15 % del alto
const NO_LIST = [];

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

function attach(chart, series, onClick) {
  const primitive = new TradesPrimitive();
  series.attachPrimitive(primitive);
  chart.subscribeClick(onClick);
  // Un gráfico ya destruido no se toca: soltar sus piezas programa un repintado que falla fuera de aquí.
  const detach = (isAlive) => {
    attached.sheet?.release(isAlive);
    primitive.detached();
    if (!isAlive) return;
    chart.unsubscribeClick(onClick);
    series.detachPrimitive(primitive);
  };
  const attached = { chart, series, primitive, detach, drawn: null, sheet: null };
  return attached;
}

/**
 * Mientras la tarjeta es una hoja inferior, deja los precios a la vista: si tapa
 * mucho, desplaza la página hasta el contenedor de la tarjeta (su `scroll-margin-top`
 * reserva la cabecera fija), y sube los precios a la parte que queda libre.
 */
function reserveForSheet({ chart, series, primitive }, card) {
  const priceScale = series.priceScale();
  const original = { ...priceScale.options().scaleMargins }; // copia: la librería modifica ese mismo objeto
  let bottom = original.bottom;
  const apply = (value, freeHeight = Infinity) => {
    primitive.setFreeHeight(freeHeight);
    if (Math.abs(value - bottom) < 0.005) return;
    bottom = value;
    priceScale.applyOptions({ scaleMargins: { top: original.top, bottom } });
  };
  // `canScroll` solo al abrir o cambiar de operación: en el teléfono el tamaño cambia al desplazarse.
  const measure = (canScroll) => {
    const { height } = chart.paneSize(0);
    if (!(height > 0) || getComputedStyle(card).position !== 'fixed') {
      apply(original.bottom);
      return;
    }
    const covered = () =>
      (chart.chartElement().getBoundingClientRect().top + height - card.getBoundingClientRect().top) / height;
    if (canScroll && covered() > MAX_COVERED) card.parentElement?.scrollIntoView?.({ block: 'start', behavior: 'instant' });
    const share = covered();
    if (share <= 0) apply(original.bottom);
    else apply(Math.max(original.bottom, Math.min(share + SHEET_GAP, MAX_MARGIN - original.top)), height * (1 - share));
  };
  measure(true);
  const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => measure(false));
  observer?.observe(card);
  observer?.observe(chart.chartElement());
  return {
    card,
    measure,
    release: (isAlive) => {
      observer?.disconnect();
      if (isAlive) apply(original.bottom);
    },
  };
}

/**
 * Dibuja las operaciones de varias capas en un gráfico y lleva la operación elegida.
 *
 * Llamarlo DESPUÉS del efecto que crea el gráfico: en cada render comprueba si
 * la serie cambió y, si es otra, se vuelve a enganchar.
 *
 * - `layers`: `[{ id, color, label?, operations, hidden?, showLinks?, showLevels?, mark?, isLabelled?, operationLabels? }]`. `color` en `#rrggbb`.
 *   `operationLabels`: `Map(id de operación -> etiqueta)` para las que no llevan la de la capa.
 *   `mark`: forma de las flechas ('solid', 'hollow', 'ringed'); `isLabelled`: la etiqueta va siempre, aunque sea la única.
 *   Se recalcula al cambiar `operations` (por identidad), no la lista.
 * - `candles`: velas con `time` en ms; pueden cambiar en sitio. `chartTime` (s) si la serie no usa la apertura.
 * - `cutoffMs`: instante del replay; nada posterior se dibuja ni se devuelve. Sin replay hay que
 *   pasar NO_CUTOFF (tradeModel): si falta, no se dibuja nada.
 * - `reserved`: `[{ time (s), position, text? }]` de marcas ajenas (p. ej. alertas); las flechas
 *   propias de esa vela y lado se ponen detrás. Se compara por identidad.
 * - `timeframe`: temporalidad del gráfico. Sin ella se deduce de las velas.
 * - `highlight`: `{ layerId, operationId }` resaltada mientras no haya otra elegida; no abre tarjeta.
 * - `disabled`: no responde a los toques (p. ej. mientras se dibuja encima).
 *
 * Devuelve `{ timeline, selected, select, clear }`. `timeline` es
 * `[{ layerId, operation, from, to }]` por orden de entrada, y `selected` es null o
 * `{ layerId, operation, index, total, side, focusRequest, cardRef, onPrev, onNext }`, listo para TradeCard:
 * `side` es el lado del gráfico que deja libre y los botones recorren solo su capa. Con `cardRef`,
 * la gráfica sabe cuánto tapa la hoja del móvil. `select(layerId, operationId)` es para botones y
 * listas: la tarjeta toma el foco, cosa que no hace al tocar el gráfico.
 */
export function useTradeLayer({
  chartRef, seriesRef, layers, candles, cutoffMs, timeframe, highlight = null, reserved = NO_LIST, disabled = false,
}) {
  const [selection, setSelection] = useState(null); // { layerId, operationId, side, focusRequest }
  const attachedRef = useRef(null);
  const cardRef = useRef(null);
  const focusRequests = useRef(0);
  const builderRef = useRef(null);
  builderRef.current ??= createShapesBuilder();
  const visible = (layers ?? NO_LIST).filter((layer) => layer && !layer.hidden);

  const built = useMemoList(
    [...candleSignature(candles), candles, cutoffMs, timeframe, ...visible.flatMap((layer) => [layer.id, layer.operations])],
    () => builderRef.current({ layers: visible, candles, timeframe, cutoffMs }),
  );
  const { shapes, timeline } = useMemoList(
    [...built, ...visible.flatMap((l) => [l.id, l.color, l.label, l.showLinks, l.showLevels, l.mark, l.isLabelled, l.operationLabels])],
    () => ({
      shapes: visible.map(({ id, color, label, showLinks, showLevels, mark, isLabelled, operationLabels }, i) => ({
        id, color, label, showLinks, showLevels, mark, isLabelled, operationLabels, ...built[i],
      })),
      timeline: visible
        .flatMap(({ id }, i) => built[i].timeline.map((item) => ({ layerId: id, ...item })))
        .sort((a, b) => a.operation.entry.time - b.operation.entry.time),
    }),
  );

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
      // Con la escala de precios movida a mano, la operación puede haber quedado fuera.
      const y = seriesRef.current.priceToCoordinate(item.operation.entry.price);
      if (y == null || y < 0 || y > chartRef.current.paneSize(0).height) {
        seriesRef.current.priceScale().applyOptions({ autoScale: true });
      }
    } catch { /* gráfico sin datos o destruido */ }
  };

  const open = (item, { centered = true, side = 'right', focusRequest = 0 } = {}) => {
    if (centered) reveal(item);
    setSelection({ layerId: item.layerId, operationId: item.operation.id, side, focusRequest });
  };
  const select = (targetLayer, targetOperation) => {
    const item = timeline.find((entry) => isItem(entry, { layerId: targetLayer, operationId: targetOperation }));
    if (!item) return;
    focusRequests.current += 1;
    open(item, { focusRequest: focusRequests.current });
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
      attached.detach(attached.chart === chart);
      attached = null;
    }
    if (!attached && chart && series) attached = attach(chart, series, (param) => onClickRef.current(param));
    attachedRef.current = attached;
    if (!attached) return;
    const card = current ? cardRef.current : null;
    if ((attached.sheet?.card ?? null) !== card) {
      attached.sheet?.release(true);
      attached.sheet = card && reserveForSheet(attached, card);
    }
    const { drawn } = attached;
    if (drawn?.shapes === shapes && drawn.reserved === reserved
      && drawn.layerId === layerId && drawn.operationId === operationId) return;
    if (drawn && (drawn.layerId !== layerId || drawn.operationId !== operationId)) attached.sheet?.measure(true);
    const target = layerId == null ? null : { layerId, operationId };
    attached.primitive.setData({ layers: shapes, selected: target, reserved });
    attached.drawn = { shapes, reserved, layerId, operationId };
  });
  useEffect(() => () => {
    // El componente suele destruir su gráfico antes, y entonces ya no está en la ref.
    attachedRef.current?.detach(attachedRef.current.chart === chartRef?.current);
    attachedRef.current = null;
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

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
    focusRequest: selection.focusRequest,
    cardRef,
    onPrev: index > 0 ? () => open(siblings[index - 1]) : undefined,
    onNext: index < siblings.length - 1 ? () => open(siblings[index + 1]) : undefined,
  };
  return { timeline, selected, select, clear };
}

export default useTradeLayer;

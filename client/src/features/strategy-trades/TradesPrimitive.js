// Dibuja sobre la serie de velas lo que `createSeriesMarkers` no sabe hacer:
// enlaces, niveles, salidas a su precio y etiquetas que no se enciman.
// Las flechas de entrada las pone el plugin de marcas (useTradeLayer).

const OUTCOME_COLORS = { win: '#4ade80', loss: '#f87171', flat: '#cbd5e1', open: '#cbd5e1' };
const TEXT_COLORS = { win: '#86efac', loss: '#fda4af' };
const NEUTRAL_TEXT = '#e2e8f0';
const LEVELS = {
  stop: { color: '#f87171', dash: [], name: 'SL' },
  takeProfit: { color: '#2dd4bf', dash: [5, 3], name: 'TP' },
};
const DASHES = { solid: [], dashed: [6, 4], dotted: [2, 3] };
const LABEL_BACKGROUND = 'rgba(15, 17, 20, 0.86)';
const OUTLINE = '#0f1114';
const FONT = '600 11px system-ui, -apple-system, "Segoe UI", sans-serif';

const LABEL_HEIGHT = 16;
const LABEL_PADDING = 4;
const EXIT_RADIUS = 5.5;
const EXIT_STEP = 13;
const DIMMED = 0.35;
// Por debajo de este ancho de vela, o con más de una operación por cada tantos píxeles,
// solo se rotulan resultados: los más recientes que quepan, pegados a su marca.
const MIN_LABEL_BAR = 3.6;
const LABEL_ROOM = 52;
// Un nivel más lejos que esto de la entrada aplastaría las velas si la escala lo incluyera.
const MAX_SCALE_DISTANCE = 0.25;
const COLUMN_WIDTH = 64;
const MAX_ROWS = 6;
const MAX_ROWS_CROWDED = 2;
const RANK = { level: 0, result: 1, open: 2, entry: 3, partial: 4 };

const intersects = (a, b) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;

/** Rectángulos ocupados, repartidos en columnas para no comparar cada etiqueta con todos. */
function createOccupancy() {
  const columns = new Map();
  const columnsOf = ({ x, w }) => {
    const first = Math.floor(x / COLUMN_WIDTH);
    return Array.from({ length: Math.floor((x + w) / COLUMN_WIDTH) - first + 1 }, (_, i) => first + i);
  };
  return {
    add: (box) => columnsOf(box).forEach((column) => {
      if (!columns.has(column)) columns.set(column, []);
      columns.get(column).push(box);
    }),
    isFree: (box) => !columnsOf(box).some((column) => columns.get(column)?.some((other) => intersects(box, other))),
  };
}

const isSame = (selected, layerId, operationId) =>
  selected != null && selected.layerId === layerId && selected.operationId === operationId;

// Mismas medidas que el plugin de marcas de lightweight-charts, para saber dónde quedan sus flechas.
const odd = (value) => { const up = Math.ceil(value); return up % 2 === 0 ? up - 1 : up; };
const arrowSize = (barSpacing) => { const size = odd(Math.min(Math.max(barSpacing, 12), 30)); return size - (size % 2); };
const arrowMargin = (barSpacing) => Math.max(odd(Math.min(Math.max(barSpacing, 12), 30) * 0.1), 3);

/** Sitúa las flechas apiladas por vela y lado, en el mismo orden en que las recibe el plugin. */
function layoutArrows(layers, { xOf, yOf, barSpacing }) {
  const size = arrowSize(barSpacing);
  const step = size + arrowMargin(barSpacing);
  const stacks = new Map(); // cuántas flechas lleva cada vela y lado
  const keyOf = (marker) => `${marker.time}${marker.position}`;
  const arrows = entryMarkers(layers).map(({ layer, marker }) => {
    const key = keyOf(marker);
    const level = stacks.get(key) ?? 0;
    stacks.set(key, level + 1);
    const x = xOf(marker.time);
    const barY = marker.barPrice == null ? null : yOf(marker.barPrice);
    if (x == null || barY == null) return null;
    const direction = marker.position === 'belowBar' ? 1 : -1;
    const y = barY + direction * (arrowMargin(barSpacing) + size / 2 + level * step);
    return { layer, marker, x, y, direction, size, level };
  }).filter(Boolean);
  // Las etiquetas empiezan donde acaba la pila, para quedar juntas.
  return arrows.map((arrow) => ({
    ...arrow, stackEnd: arrow.y + arrow.direction * (stacks.get(keyOf(arrow.marker)) - 1 - arrow.level) * step,
  }));
}

/** Entradas de todas las capas en orden de tiempo: el que exige el plugin y con el que apila. */
export function entryMarkers(layers) {
  return layers
    .flatMap((layer) => layer.markers.filter((marker) => marker.kind === 'entry').map((marker) => ({ layer, marker })))
    .sort((a, b) => a.marker.time - b.marker.time);
}

/**
 * Coordenadas de todo lo visible. Pura: recibe las conversiones a píxeles y
 * devuelve `{ levels, links, exits, labels, hits }`.
 */
export function layoutTrades({ layers, selected = null, xOf, yOf, barSpacing, width, height, measure }) {
  const inView = (x, margin = 20) => x != null && x > -margin && x < width + margin;
  const crossesView = (a, b) => a != null && b != null && Math.max(a, b) > 0 && Math.min(a, b) < width;
  const hits = [];
  const levels = [];
  const links = [];
  const wanted = []; // etiquetas candidatas
  const busy = createOccupancy();
  const visible = new Set();
  const several = layers.length > 1;
  const prefixed = (layer, text) => (several && layer.label ? `${layer.label} ${text}` : text);
  const stateOf = (layer, operationId) => {
    const isSelected = isSame(selected, layer.id, operationId);
    return { isSelected, alpha: selected && !isSelected ? DIMMED : 1 };
  };
  const ownerOf = (layer, operationId) => ({ layerId: layer.id, operationId });
  const see = (layer, operationId) => visible.add(`${layer.id}:${operationId}`);

  for (const layer of layers) {
    if (layer.showLevels !== false) {
      for (const line of layer.riskLines) {
        const x1 = xOf(line.from);
        const x2 = xOf(line.to);
        const y = yOf(line.price);
        if (y == null || !crossesView(x1, x2 == null ? x2 : Math.max(x2, x1 + 4))) continue;
        const state = stateOf(layer, line.operationId);
        levels.push({ ...state, x1, x2: Math.max(x2, x1 + 4), y, ...LEVELS[line.kind] });
        if (state.isSelected) {
          const { name, color } = LEVELS[line.kind];
          wanted.push({ ...state, text: name, color, x: Math.max(x1, 0) - 14, y, direction: -1, offset: 0, rank: RANK.level });
        }
      }
    }
    for (const link of layer.links) {
      const x1 = xOf(link.from.time);
      const y1 = yOf(link.from.price);
      const x2 = xOf(link.to.time);
      const y2 = yOf(link.to.price);
      if (y1 == null || y2 == null || !crossesView(x1, x2)) continue;
      see(layer, link.operationId);
      const state = stateOf(layer, link.operationId);
      if (layer.showLinks !== false) {
        links.push({ ...state, x1, y1, x2, y2, color: OUTCOME_COLORS[link.outcome] ?? OUTCOME_COLORS.open, dash: DASHES[link.lineStyle] });
        hits.push({ ...ownerOf(layer, link.operationId), x1, y1, x2, y2 });
      }
      if (link.text && inView(x2)) {
        wanted.push({ ...state, text: prefixed(layer, link.text), color: NEUTRAL_TEXT, x: x2, y: y2, direction: -1, offset: 16, rank: RANK.open });
      }
    }
  }

  for (const { layer, marker, x, y, direction, size, stackEnd } of layoutArrows(layers, { xOf, yOf, barSpacing })) {
    if (!inView(x)) continue;
    see(layer, marker.operationId);
    hits.push({ ...ownerOf(layer, marker.operationId), x1: x, y1: y, x2: x, y2: y });
    busy.add({ x: x - size / 2, y: y - size / 2, w: size, h: size });
    wanted.push({
      ...stateOf(layer, marker.operationId),
      text: layer.label ? `${layer.label} ${marker.text}` : marker.text,
      color: layer.color, x, y: stackEnd, direction, offset: size / 2 + 10, rank: RANK.entry,
    });
  }

  const exits = layers
    .flatMap((layer) => layer.markers.filter((marker) => marker.kind !== 'entry').map((marker) => ({
      layer, marker, direction: marker.side === 'short' ? 1 : -1, x: xOf(marker.time), y: yOf(marker.price),
    })))
    .filter(({ x, y }) => inView(x) && y != null)
    .sort((a, b) => a.x - b.x);
  const placedExits = [];
  for (const { layer, marker, direction, x: exactX, y } of exits) {
    let x = exactX;
    // Salidas a la misma hora y precio, de varias capas: una junto a otra.
    const near = placedExits.slice(-12).filter((other) => Math.abs(other.y - y) < EXIT_STEP);
    const clash = () => near.find((other) => Math.abs(other.x - x) < EXIT_STEP);
    for (let other = clash(); other; other = clash()) x = other.x + EXIT_STEP;
    see(layer, marker.operationId);
    const state = stateOf(layer, marker.operationId);
    const box = { x: x - EXIT_RADIUS - 1, y: y - EXIT_RADIUS - 1, w: 2 * EXIT_RADIUS + 2, h: 2 * EXIT_RADIUS + 2 };
    placedExits.push({ ...state, x, y, kind: marker.kind, outcome: marker.outcome, color: layer.color });
    busy.add(box);
    hits.push({ ...ownerOf(layer, marker.operationId), x1: x, y1: y, x2: x, y2: y });
    wanted.push({
      ...state, text: prefixed(layer, marker.text), color: TEXT_COLORS[marker.outcome] ?? NEUTRAL_TEXT,
      x, y, direction, offset: 17, rank: marker.kind === 'exit' ? RANK.result : RANK.partial,
    });
  }

  const isCrowded = barSpacing < MIN_LABEL_BAR || visible.size > width / LABEL_ROOM;
  // Con cientos de operaciones a la vista, ni se intenta colocar todas en cada repintado.
  const thinned = isCrowded && !selected;
  const maxLabels = thinned ? Math.ceil(width / LABEL_ROOM) : Infinity;
  const labels = [];
  wanted
    .filter((label) => (selected ? label.isSelected : !isCrowded || label.rank === RANK.result))
    .sort((a, b) => a.rank - b.rank || b.x - a.x)
    .slice(0, 4 * maxLabels)
    .forEach((label) => {
      if (labels.length >= maxLabels) return;
      const rows = label.rank === RANK.level || thinned ? MAX_ROWS_CROWDED : MAX_ROWS;
      const w = measure(label.text) + 2 * LABEL_PADDING;
      const x = Math.max(0, Math.min(label.x - w / 2, width - w));
      // Primero hacia su lado, fila a fila; si no cabe, hacia el contrario.
      for (const direction of [label.direction, -label.direction]) {
        for (let row = 0; row < rows; row += 1) {
          const y = label.y + direction * (label.offset + row * (LABEL_HEIGHT + 1)) - LABEL_HEIGHT / 2;
          const box = { x, y, w, h: LABEL_HEIGHT };
          if (y < 0 || y + LABEL_HEIGHT > height || !busy.isFree(box)) continue;
          busy.add(box);
          labels.push({ ...box, text: label.text, color: label.color });
          return;
        }
      }
    });

  return { levels, links, exits: placedExits, labels, hits };
}

function strokeLine(ctx, { x1, y1, x2, y2, color, dash, alpha }, lineWidth) {
  ctx.globalAlpha = alpha;
  ctx.strokeStyle = color;
  ctx.lineWidth = lineWidth;
  ctx.setLineDash(dash);
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.lineTo(x2, y2);
  ctx.stroke();
}

function drawLines(ctx, { levels, links }) {
  for (const level of levels) {
    const y = Math.round(level.y) + 0.5;
    strokeLine(ctx, { ...level, y1: y, y2: y }, level.isSelected ? 2 : 1);
  }
  for (const link of links) strokeLine(ctx, link, link.isSelected ? 2.5 : 1.5);
}

// Parcial: círculo medio lleno. Cierre: cuadrado con + si ganó y − si perdió, por si no cabe su etiqueta.
function drawExit(ctx, { x, y, kind, outcome, color, alpha }) {
  ctx.globalAlpha = alpha;
  ctx.lineWidth = 2;
  ctx.strokeStyle = color;
  ctx.fillStyle = OUTLINE;
  ctx.setLineDash([]);
  ctx.beginPath();
  if (kind === 'partial') ctx.arc(x, y, EXIT_RADIUS, 0, 2 * Math.PI);
  else ctx.rect(x - 5, y - 5, 10, 10);
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = color;
  ctx.beginPath();
  if (kind === 'partial') ctx.arc(x, y, EXIT_RADIUS, Math.PI / 2, 1.5 * Math.PI);
  else if (outcome === 'win' || outcome === 'loss') ctx.rect(x - 3, y - 0.75, 6, 1.5);
  else ctx.rect(x - 2, y - 2, 4, 4);
  if (kind !== 'partial' && outcome === 'win') ctx.rect(x - 0.75, y - 3, 1.5, 6);
  ctx.fill();
}

function drawLabels(ctx, labels) {
  ctx.font = FONT;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.globalAlpha = 1;
  for (const { x, y, w, h, text, color } of labels) {
    ctx.fillStyle = LABEL_BACKGROUND;
    ctx.fillRect(x, y, w, h);
    ctx.fillStyle = color;
    ctx.fillText(text, x + LABEL_PADDING, y + h / 2 + 0.5);
  }
}

function distanceTo({ x1, y1, x2, y2 }, x, y) {
  const length = (x2 - x1) ** 2 + (y2 - y1) ** 2;
  const along = length ? Math.max(0, Math.min(1, ((x - x1) * (x2 - x1) + (y - y1) * (y2 - y1)) / length)) : 0;
  // Una marca gana a una línea que pase a la misma distancia.
  return Math.hypot(x - x1 - along * (x2 - x1), y - y1 - along * (y2 - y1)) + (length ? 4 : 0);
}

/** Primitiva de serie (`series.attachPrimitive`). Los datos se cambian con `setData`. */
export class TradesPrimitive {
  constructor() {
    this._data = { layers: [], selected: null };
    this._context = null;
    this._layout = null;
    this._isStale = false;
    this._views = [
      { zOrder: () => 'bottom', renderer: () => this._renderer(drawLines) },
      {
        zOrder: () => 'top',
        renderer: () => this._renderer((ctx, layout) => {
          layout.exits.forEach((exit) => drawExit(ctx, exit));
          drawLabels(ctx, layout.labels);
        }),
      },
    ];
  }

  attached(context) { this._context = context; context.requestUpdate(); }

  detached() { this._context = null; this._layout = null; }

  /** `{ layers: [{ id, color, label, showLinks, showLevels, ...buildTradeShapes() }], selected }` */
  setData(data) {
    this._data = data;
    this._layout = null;
    this._context?.requestUpdate();
  }

  // La anterior sigue sirviendo para saber qué se toca hasta el próximo pintado.
  updateAllViews() { this._isStale = true; }

  paneViews() { return this._views; }

  _renderer(draw) {
    if (!this._context || !this._data.layers.length) return null;
    return {
      draw: (target) => target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
        ctx.save();
        if (!this._layout || this._isStale) this._layout = this._computeLayout(ctx, mediaSize);
        this._isStale = false;
        draw(ctx, this._layout);
        ctx.restore();
      }),
    };
  }

  _computeLayout(ctx, { width, height }) {
    const { chart, series } = this._context;
    const timeScale = chart.timeScale();
    ctx.font = FONT;
    return layoutTrades({
      ...this._data,
      xOf: (time) => timeScale.timeToCoordinate(time),
      yOf: (price) => series.priceToCoordinate(price),
      barSpacing: timeScale.options().barSpacing,
      width,
      height,
      measure: (text) => ctx.measureText(text).width,
    });
  }

  /** Operación más cercana al punto, a `tolerance` px como mucho: `{ layerId, operationId }` o null. */
  tradeAt(x, y, tolerance) {
    let best = null;
    let bestDistance = tolerance;
    for (const hit of this._layout?.hits ?? []) {
      const distance = distanceTo(hit, x, y);
      if (distance > bestDistance) continue;
      bestDistance = distance;
      best = hit;
    }
    return best && { layerId: best.layerId, operationId: best.operationId };
  }

  // Cursor de mano al pasar por una operación.
  hitTest(x, y) {
    const trade = this.tradeAt(x, y, 10);
    return trade && { externalId: `trade:${trade.layerId}:${trade.operationId}`, cursorStyle: 'pointer', zOrder: 'top' };
  }

  // La escala incluye los precios de la operación elegida mientras se ve.
  autoscaleInfo(from, to) {
    const { layers, selected } = this._data;
    const layer = selected && layers.find(({ id }) => id === selected.layerId);
    if (!layer || !this._context) return null;
    const timeScale = this._context.chart.timeScale();
    const own = (shape) => shape.operationId === selected.operationId;
    const ranges = [
      ...layer.links.filter(own).map((link) => [link.from.time, link.to.time, link.from.price, link.to.price]),
      ...(layer.showLevels === false ? [] : layer.riskLines.filter(own).map((line) => [line.from, line.to, line.price])),
    ].filter(([start, end]) => timeScale.timeToIndex(start, true) <= to && timeScale.timeToIndex(end, true) >= from);
    const reference = layer.markers.find((marker) => own(marker) && marker.price != null)?.price;
    const prices = ranges.flatMap((range) => range.slice(2))
      .filter((price) => Math.abs(price - reference) <= Math.abs(reference) * MAX_SCALE_DISTANCE);
    return prices.length ? { priceRange: { minValue: Math.min(...prices), maxValue: Math.max(...prices) } } : null;
  }
}

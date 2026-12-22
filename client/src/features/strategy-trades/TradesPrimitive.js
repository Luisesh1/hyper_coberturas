// Dibuja las operaciones sobre la serie de velas. Las flechas de entrada también
// se dibujan aquí y no con `createSeriesMarkers`: el plugin copia todas las velas y
// recoloca todas las marcas en cada dato nuevo, demasiado para el replay.

const OUTCOME_COLORS = { win: '#4ade80', loss: '#f87171', flat: '#cbd5e1', open: '#cbd5e1' };
const TEXT_COLORS = { win: '#86efac', loss: '#fda4af' };
const NEUTRAL_TEXT = '#e2e8f0';
// Las entradas se leen por su sentido, no por su capa: largo verde, corto rojo.
const SIDE_COLORS = { long: '#4ade80', short: '#f87171' };
// El borde de las flechas reales: claro sobre cualquier fondo y color de capa.
const RING_COLOR = '#ffffff';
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
// Un nivel más corto queda en una mota junto a la marca de salida.
const MIN_LEVEL_WIDTH = 8;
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
  const first = ({ x }) => Math.floor(x / COLUMN_WIDTH);
  const last = ({ x, w }) => Math.floor((x + w) / COLUMN_WIDTH);
  return {
    add: (box) => {
      for (let column = first(box); column <= last(box); column += 1) {
        if (!columns.has(column)) columns.set(column, []);
        columns.get(column).push(box);
      }
    },
    isFree: (box) => {
      for (let column = first(box); column <= last(box); column += 1) {
        if (columns.get(column)?.some((other) => intersects(box, other))) return false;
      }
      return true;
    },
  };
}

// Las capas comparten velas: cada hora o precio se convierte una sola vez.
function remember(convert) {
  const known = new Map();
  return (value) => {
    let result = known.get(value);
    if (result === undefined) {
      result = convert(value);
      known.set(value, result);
    }
    return result;
  };
}

const isSame = (selected, layerId, operationId) =>
  selected != null && selected.layerId === layerId && selected.operationId === operationId;

// Mismas medidas que las marcas de lightweight-charts, para convivir con las de alertas en la misma vela.
const odd = (value) => { const up = Math.ceil(value); return up % 2 === 0 ? up - 1 : up; };
const arrowSize = (barSpacing) => { const size = odd(Math.min(Math.max(barSpacing, 12), 30)); return size - (size % 2); };
const arrowMargin = (barSpacing) => Math.max(odd(Math.min(Math.max(barSpacing, 12), 30) * 0.1), 3);
const RESERVED_TEXT = 15;

/**
 * Sitúa las flechas de entrada apiladas por vela y lado. `reserved` son marcas
 * que dibuja otro en la misma serie: ocupan los primeros puestos de su pila.
 */
function layoutArrows(layers, reserved, isNear, { xOf, yOf, barSpacing }) {
  const size = arrowSize(barSpacing);
  const step = size + arrowMargin(barSpacing);
  const stacks = new Map(); // px ocupados por vela y lado
  const keyOf = ({ time, position }) => `${time}${position}`;
  for (const marker of reserved) {
    if (!marker || !isNear(marker.time)) continue;
    const key = keyOf(marker);
    stacks.set(key, (stacks.get(key) ?? 0) + step + (marker.text ? RESERVED_TEXT : 0));
  }
  const arrows = [];
  for (const layer of layers) {
    for (const marker of layer.markers) {
      if (marker.kind !== 'entry' || !isNear(marker.time)) continue;
      const x = xOf(marker.time);
      const barY = marker.barPrice == null ? null : yOf(marker.barPrice);
      if (x == null || barY == null) continue;
      const key = keyOf(marker);
      const used = stacks.get(key) ?? 0;
      stacks.set(key, used + step);
      const direction = marker.position === 'belowBar' ? 1 : -1;
      arrows.push({ layer, marker, key, x, barY, y: barY + direction * (arrowMargin(barSpacing) + size / 2 + used), direction, size });
    }
  }
  // Las etiquetas empiezan donde acaba la pila, para quedar juntas.
  return arrows.map((arrow) => ({ ...arrow, stackEnd: arrow.barY + arrow.direction * (stacks.get(arrow.key) - size / 2) }));
}

/**
 * Coordenadas de todo lo visible. Pura: recibe las conversiones a píxeles y
 * devuelve `{ levels, links, arrows, exits, labels, hits }`. `timeRange` `{ from, to }`
 * (s, opcional) descarta lo lejano sin convertirlo: con miles de operaciones, es lo que más cuesta.
 */
export function layoutTrades({ layers, selected = null, reserved = [], xOf, yOf, barSpacing, width, height, measure, timeRange = null }) {
  const isNear = (from, to = from) => !timeRange || (to >= timeRange.from && from <= timeRange.to);
  const inView = (x, margin = 20) => x != null && x > -margin && x < width + margin;
  const crossesView = (a, b) => a != null && b != null && Math.max(a, b) > 0 && Math.min(a, b) < width;
  const hits = [];
  const levels = [];
  const links = [];
  const arrows = [];
  const wanted = []; // etiquetas candidatas
  const busy = createOccupancy();
  const visible = new Set();
  const several = layers.length > 1;
  // Las de un bot (`isLabelled`) llevan siempre su etiqueta, «Real» o «Sombra»: el color no basta.
  // `operationLabels`: la etiqueta de cada operación, si no es la de la capa (la versión de un bot).
  const labelOf = (layer, operationId) => layer.operationLabels?.get(operationId) ?? layer.label;
  const prefixed = (layer, operationId, text) => {
    const label = labelOf(layer, operationId);
    return (several || layer.isLabelled) && label ? `${label} ${text}` : text;
  };
  const stateOf = (layer, operationId) => {
    const isSelected = isSame(selected, layer.id, operationId);
    return { isSelected, alpha: selected && !isSelected ? DIMMED : 1 };
  };
  // Con velas tan finas solo caben resultados: lo demás ni se propone.
  const want = (label) => {
    if (selected ? label.isSelected : barSpacing >= MIN_LABEL_BAR || label.rank === RANK.result) wanted.push(label);
  };
  const ownerOf = (layer, operationId) => ({ layerId: layer.id, operationId });
  const see = (layer, operationId) => visible.add(`${layer.id}:${operationId}`);

  for (const layer of layers) {
    if (layer.showLevels !== false) {
      for (const line of layer.riskLines) {
        if (!isNear(line.from, line.to)) continue;
        const x1 = xOf(line.from);
        const end = xOf(line.to);
        const state = stateOf(layer, line.operationId);
        if (x1 == null || end == null || (end - x1 < MIN_LEVEL_WIDTH && !state.isSelected)) continue;
        const x2 = Math.max(end, x1 + 4);
        const y = yOf(line.price);
        if (y == null || !crossesView(x1, x2)) continue;
        const { name, color, dash } = LEVELS[line.kind];
        levels.push({ ...state, x1, x2, y, color, dash });
        if (state.isSelected) {
          want({ ...state, text: name, color, x: Math.max(x1, 0) - 14, y, direction: -1, offset: 0, rank: RANK.level });
        }
      }
    }
    for (const link of layer.links) {
      if (!isNear(link.from.time, link.to.time)) continue;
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
        want({ ...state, text: prefixed(layer, link.operationId, link.text), color: NEUTRAL_TEXT, x: x2, y: y2, direction: -1, offset: 16, rank: RANK.open });
      }
    }
  }

  for (const { layer, marker, x, y, direction, size, stackEnd } of layoutArrows(layers, reserved, isNear, { xOf, yOf, barSpacing })) {
    if (!inView(x)) continue;
    see(layer, marker.operationId);
    hits.push({ ...ownerOf(layer, marker.operationId), x1: x, y1: y, x2: x, y2: y });
    busy.add({ x: x - size / 2, y: y - size / 2, w: size, h: size });
    const state = stateOf(layer, marker.operationId);
    const sideColor = direction === 1 ? SIDE_COLORS.long : SIDE_COLORS.short;
    arrows.push({ ...state, x, y, size, direction, color: sideColor, mark: layer.mark ?? 'solid' });
    want({
      ...state,
      text: labelOf(layer, marker.operationId) ? `${labelOf(layer, marker.operationId)} ${marker.text}` : marker.text,
      color: sideColor, x, y: stackEnd, direction, offset: size / 2 + 10, rank: RANK.entry,
    });
  }

  const exits = layers
    .flatMap((layer) => layer.markers.filter((marker) => marker.kind !== 'entry' && isNear(marker.time)).map((marker) => ({
      layer, marker, direction: marker.side === 'short' ? 1 : -1, x: xOf(marker.time), y: yOf(marker.price),
    })))
    .filter(({ x, y }) => inView(x) && y != null)
    .sort((a, b) => a.x - b.x);
  const placedExits = [];
  for (const { layer, marker, direction, x: exactX, y } of exits) {
    let x = exactX;
    // Salidas a la misma hora y precio, de varias capas: una junto a otra.
    const near = [];
    for (let i = Math.max(0, placedExits.length - 12); i < placedExits.length; i += 1) {
      if (Math.abs(placedExits[i].y - y) < EXIT_STEP) near.push(placedExits[i]);
    }
    const isTaken = (candidate) => near.some((other) => Math.abs(other.x - candidate) < EXIT_STEP - 0.5);
    // Cada vecina tapa dos huecos como mucho, así que con estos siempre hay uno libre.
    for (let slot = 1; slot <= 2 * near.length && isTaken(x); slot += 1) x = exactX + slot * EXIT_STEP;
    see(layer, marker.operationId);
    const state = stateOf(layer, marker.operationId);
    const box = { x: x - EXIT_RADIUS - 1, y: y - EXIT_RADIUS - 1, w: 2 * EXIT_RADIUS + 2, h: 2 * EXIT_RADIUS + 2 };
    placedExits.push({ ...state, x, y, kind: marker.kind, outcome: marker.outcome, color: layer.color });
    busy.add(box);
    hits.push({ ...ownerOf(layer, marker.operationId), x1: x, y1: y, x2: x, y2: y });
    want({
      ...state, text: prefixed(layer, marker.operationId, marker.text), color: TEXT_COLORS[marker.outcome] ?? NEUTRAL_TEXT,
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

  return { levels, links, arrows, exits: placedExits, labels, hits };
}

// Un solo trazo por estilo: con cientos de formas, pintarlas una a una es lo que más cuesta.
// Lo atenuado va primero, para que la operación elegida quede encima.
function byStyle(shapes, keyOf) {
  const groups = new Map();
  for (const shape of shapes) {
    const key = keyOf(shape);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(shape);
  }
  return [...groups.values()].sort(([a], [b]) => a.alpha - b.alpha);
}

function path(ctx, shapes, add) {
  ctx.beginPath();
  shapes.forEach(add);
}

function drawLines(ctx, { levels, links }) {
  const lines = [
    ...levels.map((level) => {
      const y = Math.round(level.y) + 0.5;
      return { ...level, y1: y, y2: y, lineWidth: level.isSelected ? 2 : 1 };
    }),
    ...links.map((link) => ({ ...link, lineWidth: link.isSelected ? 2.5 : 1.5 })),
  ];
  for (const group of byStyle(lines, ({ color, dash, alpha, lineWidth }) => `${color}/${dash}/${alpha}/${lineWidth}`)) {
    const [{ color, dash, alpha, lineWidth }] = group;
    ctx.globalAlpha = alpha;
    ctx.strokeStyle = color;
    ctx.lineWidth = lineWidth;
    ctx.setLineDash(dash);
    path(ctx, group, ({ x1, y1, x2, y2 }) => { ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); });
    ctx.stroke();
  }
}

/**
 * Apuntan hacia la vela. `mark`: 'solid' rellena (calculada), 'hollow' solo el borde (sombra,
 * dinero simulado), 'ringed' rellena con un borde claro (real). Distintas por la forma, no solo el color.
 */
function drawArrows(ctx, arrows) {
  ctx.setLineDash([]);
  for (const group of byStyle(arrows, ({ color, alpha, mark }) => `${color}/${alpha}/${mark}`)) {
    const [{ alpha, color, mark }] = group;
    ctx.globalAlpha = alpha;
    ctx.fillStyle = color;
    ctx.strokeStyle = color;
    path(ctx, group, ({ x, y, size, direction }) => {
      const half = size / 2;
      const stem = size / 4;
      ctx.moveTo(x, y - direction * half);
      ctx.lineTo(x + half, y);
      ctx.lineTo(x + stem, y);
      ctx.lineTo(x + stem, y + direction * half);
      ctx.lineTo(x - stem, y + direction * half);
      ctx.lineTo(x - stem, y);
      ctx.lineTo(x - half, y);
      ctx.closePath();
    });
    if (mark === 'hollow') {
      ctx.lineWidth = 2;
      ctx.stroke();
      continue;
    }
    ctx.fill();
    if (mark === 'ringed') {
      ctx.lineWidth = 2;
      ctx.strokeStyle = RING_COLOR;
      ctx.stroke();
    }
  }
}

// Parcial: círculo medio lleno. Cierre: cuadrado con + si ganó y − si perdió, por si no cabe su etiqueta.
function drawExits(ctx, exits) {
  ctx.setLineDash([]);
  ctx.lineWidth = 2;
  for (const group of byStyle(exits, ({ color, alpha }) => `${color}/${alpha}`)) {
    const [{ color, alpha }] = group;
    ctx.globalAlpha = alpha;
    ctx.strokeStyle = color;
    ctx.fillStyle = OUTLINE;
    path(ctx, group, ({ x, y, kind }) => {
      if (kind === 'partial') {
        ctx.moveTo(x + EXIT_RADIUS, y);
        ctx.arc(x, y, EXIT_RADIUS, 0, 2 * Math.PI);
      } else ctx.rect(x - 5, y - 5, 10, 10);
    });
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = color;
    path(ctx, group, ({ x, y, kind, outcome }) => {
      if (kind === 'partial') {
        ctx.moveTo(x, y + EXIT_RADIUS);
        ctx.arc(x, y, EXIT_RADIUS, Math.PI / 2, 1.5 * Math.PI);
        return;
      }
      if (outcome === 'win' || outcome === 'loss') ctx.rect(x - 3, y - 0.75, 6, 1.5);
      else ctx.rect(x - 2, y - 2, 4, 4);
      if (outcome === 'win') ctx.rect(x - 0.75, y - 3, 1.5, 6);
    });
    ctx.fill();
  }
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
    this._geometry = [];
    this._freeHeight = Infinity;
    this._isStale = false;
    this._views = [
      { zOrder: () => 'bottom', renderer: () => this._renderer(drawLines) },
      // En 'normal' y no en 'top': la capa superior se repinta entera con cada movimiento del cursor.
      {
        zOrder: () => 'normal',
        renderer: () => this._renderer((ctx, layout) => {
          drawArrows(ctx, layout.arrows);
          drawExits(ctx, layout.exits);
        }),
      },
      { zOrder: () => 'top', renderer: () => this._renderer((ctx, layout) => drawLabels(ctx, layout.labels)) },
    ];
  }

  attached(context) { this._context = context; context.requestUpdate(); }

  detached() { this._context = null; this._layout = null; }

  /** `{ layers: [{ id, color, label, showLinks, showLevels, ...buildTradeShapes() }], selected, reserved? }` */
  setData(data) {
    const { layers, selected } = this._data;
    const affectsScale = data.selected || selected || (layers.length > 0) !== (data.layers.length > 0);
    this._data = data;
    this._layout = null;
    // `requestUpdate` recalcula la escala y pinta dos veces. Si la escala no depende de los datos
    // (replay, en vivo), basta con pedir un repintado, que se une al que ya pidió la vela nueva.
    if (affectsScale) this._context?.requestUpdate();
    else this._context?.series.applyOptions({});
  }

  /** Alto (px) que algo superpuesto deja a la vista: las etiquetas no pasan de ahí. */
  setFreeHeight(height) {
    if (height === this._freeHeight) return;
    this._freeHeight = height;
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
        this._refreshLayout(ctx, mediaSize);
        draw(ctx, this._layout);
        ctx.restore();
      }),
    };
  }

  // Mover el cursor también avisa de cambios: solo se recoloca si algo cambió de sitio.
  _refreshLayout(ctx, mediaSize) {
    if (this._layout && !this._isStale) return;
    this._isStale = false;
    const geometry = this._readGeometry(mediaSize);
    const isEqual = geometry.length === this._geometry.length && geometry.every((value, i) => value === this._geometry[i]);
    if (this._layout && isEqual) return;
    this._geometry = geometry;
    this._layout = this._computeLayout(ctx, mediaSize);
  }

  // Unas horas y tres precios bastan para notar cualquier cambio de las escalas, también de lineal a logarítmica.
  _readGeometry({ width, height }) {
    const { chart, series } = this._context;
    const timeScale = chart.timeScale();
    const range = timeScale.getVisibleLogicalRange();
    const markers = this._data.layers.flatMap((layer) => [layer.markers[0], layer.markers[layer.markers.length - 1]]).filter(Boolean);
    const price = markers.find((marker) => marker.price != null)?.price ?? 1;
    return [
      width, height, range?.from, range?.to, timeScale.options().barSpacing,
      ...markers.map((marker) => timeScale.timeToCoordinate(marker.time)),
      ...[0.9, 1, 1.1].map((factor) => series.priceToCoordinate(price * factor)),
    ];
  }

  // Horas a la vista, con margen para lo que asoma por los bordes.
  _timeRange() {
    const range = this._context.chart.timeScale().getVisibleRange();
    if (typeof range?.from !== 'number' || typeof range.to !== 'number') return null;
    const margin = (range.to - range.from) * 0.1;
    return { from: range.from - margin, to: range.to + margin };
  }

  _computeLayout(ctx, { width, height }) {
    const { chart, series } = this._context;
    const timeScale = chart.timeScale();
    ctx.font = FONT;
    return layoutTrades({
      ...this._data,
      xOf: remember((time) => timeScale.timeToCoordinate(time)),
      yOf: remember((price) => series.priceToCoordinate(price)),
      barSpacing: timeScale.options().barSpacing,
      width,
      height: Math.min(height, this._freeHeight),
      measure: (text) => ctx.measureText(text).width,
      timeRange: this._timeRange(),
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

  // Cursor de mano al pasar por una operación. Siempre el mismo id: si cambia, se repinta toda la gráfica.
  hitTest(x, y) {
    return this.tradeAt(x, y, 10) && { externalId: 'trade', cursorStyle: 'pointer', zOrder: 'top' };
  }

  // La escala deja sitio a las flechas e incluye los precios de la operación elegida mientras se ve.
  autoscaleInfo(from, to) {
    if (!this._context || !this._data.layers.length) return null;
    const { barSpacing } = this._context.chart.timeScale().options();
    const room = arrowSize(barSpacing) * 1.5 + arrowMargin(barSpacing) * 2;
    return { priceRange: this._selectedPrices(from, to), margins: { above: room, below: room } };
  }

  _selectedPrices(from, to) {
    const { layers, selected } = this._data;
    const layer = selected && layers.find(({ id }) => id === selected.layerId);
    if (!layer) return null;
    const timeScale = this._context.chart.timeScale();
    const own = (shape) => shape.operationId === selected.operationId;
    const ranges = [
      ...layer.links.filter(own).map((link) => [link.from.time, link.to.time, link.from.price, link.to.price]),
      ...(layer.showLevels === false ? [] : layer.riskLines.filter(own).map((line) => [line.from, line.to, line.price])),
    ].filter(([start, end]) => timeScale.timeToIndex(start, true) <= to && timeScale.timeToIndex(end, true) >= from);
    const reference = layer.markers.find((marker) => own(marker) && marker.price != null)?.price;
    const prices = ranges.flatMap((range) => range.slice(2))
      .filter((price) => Math.abs(price - reference) <= Math.abs(reference) * MAX_SCALE_DISTANCE);
    return prices.length ? { minValue: Math.min(...prices), maxValue: Math.max(...prices) } : null;
  }
}

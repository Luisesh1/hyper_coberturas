import { describe, expect, it, vi } from 'vitest';
import { TradesPrimitive, layoutTrades } from './TradesPrimitive';

const entry = (id, time, over) => ({
  id: `${id}:entry`, operationId: id, kind: 'entry', time, price: 50, barPrice: 48,
  position: 'belowBar', shape: 'arrowUp', text: 'Largo', outcome: null, ...over,
});
const exit = (id, time, over) => ({
  id: `${id}:0`, operationId: id, kind: 'exit', time, price: 60, position: 'atPriceMiddle', shape: 'square',
  text: 'Ganó +$10.00', outcome: 'win', ...over,
});
const link = (id, from, to, over) => ({
  operationId: id, from: { time: from, price: 50 }, to: { time: to, price: 60 }, outcome: 'win', lineStyle: 'solid', ...over,
});
const layer = (id, over = {}) => ({
  id, color: '#abc', label: id, markers: [entry('x', 10), exit('x', 30)], links: [link('x', 10, 30)],
  riskLines: [{ operationId: 'x', kind: 'stop', from: 10, to: 30, price: 40 }], ...over,
});
const view = {
  xOf: (t) => t * 10, yOf: (p) => 400 - p * 4, barSpacing: 10, width: 1000, height: 400, measure: (t) => t.length * 6,
};
const overlap = (a, b) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;

describe('layoutTrades', () => {
  it('no encima las etiquetas de tres capas iguales', () => {
    const { labels, exits } = layoutTrades({ layers: [layer('v4'), layer('v6'), layer('v7')], ...view });
    expect(labels.filter((l) => l.text.includes('Ganó')).map((l) => l.text).sort()).toEqual([
      'v4 Ganó +$10.00', 'v6 Ganó +$10.00', 'v7 Ganó +$10.00',
    ]);
    for (const a of labels) for (const b of labels) if (a !== b) expect(overlap(a, b)).toBe(false);
    expect(new Set(exits.map((e) => e.x)).size).toBe(3);
    for (const l of labels) for (const e of exits) expect(overlap(l, { x: e.x - 5, y: e.y - 5, w: 10, h: 10 })).toBe(false);
  });

  it('separa salidas encimadas con cualquier coordenada, sin quedarse en bucle', () => {
    const layers = ['v4', 'v6', 'v7'].map((id) => layer(id));
    const separated = (xOf) => {
      const { exits } = layoutTrades({ layers, ...view, xOf });
      const xs = exits.map((e) => e.x).sort((a, b) => a - b);
      return xs.length === 3 && xs[1] - xs[0] > 12 && xs[2] - xs[1] > 12;
    };
    // (x + 13) - x da menos de 13 con esta x.
    expect(separated(() => 7.507691529538862)).toBe(true);
    let seed = 1;
    const random = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
    for (let i = 0; i < 3000; i += 1) {
      const x = random() * 900;
      expect(separated(() => x)).toBe(true);
    }
    // Muchas salidas juntas, cada una con su decimal.
    const crowd = layer('v4', { links: [], riskLines: [], markers: Array.from({ length: 300 }, (_, i) => exit(`x${i}`, i)) });
    for (let i = 0; i < 50; i += 1) {
      const out = layoutTrades({ layers: [crowd], ...view, xOf: (t) => 100 + t * 0.37 + random() });
      expect(out.exits).toHaveLength(300);
    }
  });

  it('apila las flechas de la misma vela y lado, detrás de las reservadas', () => {
    const layers = [layer('v6'), layer('v7')];
    const ys = (reserved) => layoutTrades({ layers, reserved, ...view }).arrows.map((a) => a.y);
    const [first, second] = ys();
    expect(second - first).toBeGreaterThanOrEqual(12);
    expect(ys([{ time: 10, position: 'aboveBar' }, { time: 11, position: 'belowBar' }, null])).toEqual([first, second]);
    const alert = { time: 10, position: 'belowBar', text: 'Alerta' };
    expect(ys([alert])[0] - first).toBeGreaterThan(second - first);
    const { labels, arrows } = layoutTrades({ layers, reserved: [alert], ...view });
    const entries = labels.filter((l) => l.text.includes('Largo'));
    expect(entries).toHaveLength(2);
    for (const l of entries) expect(l.y).toBeGreaterThan(arrows[1].y);
  });

  it('los largos van en verde y los cortos en rojo, flecha y rótulo, sea cual sea el color de la capa', () => {
    const short = entry('y', 20, { position: 'aboveBar', shape: 'arrowDown', text: 'Corto', barPrice: 52 });
    const { arrows, labels } = layoutTrades({ layers: [layer('v7', { color: '#3b82f6', markers: [entry('x', 10), short], links: [], riskLines: [] })], ...view });
    expect(arrows.map(({ direction, color }) => [direction, color])).toEqual([[1, '#4ade80'], [-1, '#f87171']]);
    expect(labels.find((l) => l.text === 'v7 Largo').color).toBe('#4ade80');
    expect(labels.find((l) => l.text === 'v7 Corto').color).toBe('#f87171');
  });

  it('las de un bot dicen siempre si son «Real» o «Sombra», y sus flechas tienen otra forma', () => {
    const { labels, arrows } = layoutTrades({ layers: [layer('Real', { mark: 'ringed', isLabelled: true })], ...view });
    expect(labels.map((l) => l.text).sort()).toEqual(['Real Ganó +$10.00', 'Real Largo']);
    expect(arrows.map(({ mark }) => mark)).toEqual(['ringed']);
    expect(layoutTrades({ layers: [layer('Sombra', { mark: 'hollow', isLabelled: true })], ...view }).arrows[0].mark).toBe('hollow');
    expect(layoutTrades({ layers: [layer('v7')], ...view }).arrows[0].mark).toBe('solid');
  });

  it('cada operación de un bot lleva la etiqueta de su versión, no la de la capa', () => {
    const real = layer('Real', { mark: 'ringed', isLabelled: true, operationLabels: new Map([['x', 'Real v2']]) });
    expect(layoutTrades({ layers: [real], ...view }).labels.map((l) => l.text).sort()).toEqual(['Real v2 Ganó +$10.00', 'Real v2 Largo']);
  });

  it('una sola capa no repite su nombre en cada salida', () => {
    const { labels } = layoutTrades({ layers: [layer('v7')], ...view });
    expect(labels.map((l) => l.text).sort()).toEqual(['Ganó +$10.00', 'v7 Largo']);
  });

  it('con muchas operaciones rotula solo resultados que quepan, y todo lo de la elegida', () => {
    const ids = Array.from({ length: 40 }, (_, i) => `op${i}`);
    const dense = layer('v7', {
      markers: ids.flatMap((id, i) => [entry(id, i * 2), exit(id, i * 2 + 1)]),
      links: ids.map((id, i) => link(id, i * 2, i * 2 + 1)), riskLines: [],
    });
    const crowded = layoutTrades({ layers: [dense], ...view });
    expect(crowded.labels.length).toBeGreaterThan(0);
    expect(crowded.labels.length).toBeLessThanOrEqual(20);
    expect(crowded.labels.every((l) => l.text === 'Ganó +$10.00')).toBe(true);
    expect(crowded.exits.every((e) => e.outcome === 'win')).toBe(true);
    const { labels } = layoutTrades({ layers: [dense], selected: { layerId: 'v7', operationId: 'op20' }, ...view });
    expect(labels).toHaveLength(2);
  });

  it('descarta lo que queda fuera de la vista o sin coordenada', () => {
    const out = layoutTrades({ layers: [layer('v7')], ...view, xOf: (t) => t * 10 + 5000 });
    expect([out.links, out.exits, out.labels, out.hits]).toEqual([[], [], [], []]);
    expect(layoutTrades({ layers: [layer('v7')], ...view, xOf: () => null }).hits).toEqual([]);
  });

  it('no convierte lo que queda lejos del rango de horas visible', () => {
    const xOf = vi.fn(view.xOf);
    const far = layer('v7', {
      markers: [entry('x', 10), entry('lejos', 5000), exit('lejos', 5010)], links: [link('lejos', 5000, 5010)],
      riskLines: [{ operationId: 'lejos', kind: 'stop', from: 5000, to: 5010, price: 1 }],
    });
    const out = layoutTrades({ layers: [far], ...view, xOf, timeRange: { from: 0, to: 100 } });
    expect(out.hits.map((hit) => hit.operationId)).toEqual(['x']);
    expect(xOf.mock.calls.flat()).toEqual([10]);
    const crossing = layer('v7', { links: [link('x', -50, 500)] });
    expect(layoutTrades({ layers: [crossing], ...view, timeRange: { from: 0, to: 100 } }).links).toHaveLength(1);
  });

  it('no dibuja niveles diminutos, salvo los de la elegida', () => {
    const tiny = { layers: [layer('v7')], ...view, xOf: (t) => t / 10 };
    expect(layoutTrades(tiny).levels).toEqual([]);
    expect(layoutTrades({ ...tiny, selected: { layerId: 'v7', operationId: 'x' } }).levels).toHaveLength(1);
  });

  it('mantiene visible un enlace que cruza toda la pantalla', () => {
    const out = layoutTrades({ layers: [layer('v7')], ...view, xOf: (t) => (t === 10 ? -500 : 5000) });
    expect(out.links).toHaveLength(1);
  });
});

describe('TradesPrimitive', () => {
  const attach = (layers) => {
    const requestUpdate = vi.fn();
    const lightUpdate = vi.fn();
    const scale = { xOf: vi.fn(view.xOf), yOf: vi.fn(view.yOf) };
    const ops = [];
    const ctx = new Proxy({}, {
      get: (_, key) => (key === 'measureText' ? (t) => ({ width: t.length * 6 }) : (...args) => ops.push([key, ...args])),
      set: () => true,
    });
    const primitive = new TradesPrimitive();
    primitive.setData({ layers, selected: null });
    primitive.attached({
      chart: {
        timeScale: () => ({
          timeToCoordinate: scale.xOf, timeToIndex: (t) => t, options: () => ({ barSpacing: 10 }),
          getVisibleRange: () => ({ from: 0, to: 100 }), getVisibleLogicalRange: () => ({ from: 0, to: 100 }),
        }),
      },
      series: { priceToCoordinate: scale.yOf, applyOptions: lightUpdate },
      requestUpdate,
    });
    const target = { useMediaCoordinateSpace: (fn) => fn({ context: ctx, mediaSize: { width: 1000, height: 400 } }) };
    const paint = () => primitive.paneViews().forEach((v) => v.renderer()?.draw(target));
    return { primitive, paint, ops, requestUpdate, lightUpdate, scale };
  };

  it('no recoloca nada si solo se movió el cursor, y sí al cambiar cualquiera de las escalas', () => {
    const many = Array.from({ length: 50 }, (_, i) => exit(`x${i}`, i));
    const { primitive, paint, scale } = attach([layer('v7', { markers: [entry('x', 10), ...many] })]);
    const cost = () => { scale.xOf.mockClear(); primitive.updateAllViews(); paint(); return scale.xOf.mock.calls.length; };
    expect(cost()).toBeGreaterThan(50);
    expect(cost()).toBeLessThan(10);
    scale.yOf.mockImplementation((p) => 300 - p * 4);
    expect(cost()).toBeGreaterThan(50);
    expect(cost()).toBeLessThan(10);
    scale.xOf.mockImplementation((t) => t * 10 + 1);
    expect(cost()).toBeGreaterThan(50);
    expect(primitive.tradeAt(301, 62, 10)).not.toBeNull();
  });

  it('pinta la ganadora continua y la perdedora discontinua', () => {
    const { paint, ops } = attach([layer('v7', {
      riskLines: [], links: [link('x', 10, 30), link('x', 10, 30, { outcome: 'loss', lineStyle: 'dashed' })],
    })]);
    paint();
    const dashes = ops.filter(([k]) => k === 'setLineDash').map(([, d]) => d);
    expect(dashes).toContainEqual([]);
    expect(dashes).toContainEqual([6, 4]);
  });

  it('no pone etiquetas en la parte tapada', () => {
    const { primitive, paint, ops } = attach([layer('v7')]);
    const ys = () => { ops.length = 0; paint(); return ops.filter(([k]) => k === 'fillText').map(([, , , y]) => y); };
    expect(Math.max(...ys())).toBeGreaterThan(215);
    primitive.setFreeHeight(215);
    expect(ys()).toHaveLength(2);
    expect(Math.max(...ys())).toBeLessThan(215);
  });

  it('encuentra la operación tocada y nada en el vacío', () => {
    const { primitive, paint } = attach([layer('v7')]);
    paint();
    expect(primitive.tradeAt(301, 162, 10)).toEqual({ layerId: 'v7', operationId: 'x' });
    expect(primitive.tradeAt(200, 183, 22)).toEqual({ layerId: 'v7', operationId: 'x' });
    expect(primitive.tradeAt(800, 20, 22)).toBeNull();
    primitive.updateAllViews(); // mover el cursor invalida la vista antes del clic
    expect(primitive.tradeAt(301, 162, 10)).toEqual({ layerId: 'v7', operationId: 'x' });
  });

  it('amplía la escala solo para los niveles cercanos de la elegida', () => {
    const { primitive } = attach([layer('v7')]);
    expect(primitive.autoscaleInfo(0, 50)).toEqual({ priceRange: null, margins: { above: 21, below: 21 } });
    primitive.setData({ layers: [layer('v7')], selected: { layerId: 'v7', operationId: 'x' } });
    expect(primitive.autoscaleInfo(0, 50).priceRange).toEqual({ minValue: 40, maxValue: 60 });
    expect(primitive.autoscaleInfo(100, 150).priceRange).toBeNull();
    const far = layer('v7', { riskLines: [{ operationId: 'x', kind: 'stop', from: 10, to: 30, price: 0.1 }] });
    primitive.setData({ layers: [far], selected: { layerId: 'v7', operationId: 'x' } });
    expect(primitive.autoscaleInfo(0, 50).priceRange.minValue).toBe(50);
  });

  it('solo recalcula la escala si lo nuevo le afecta', () => {
    const { primitive, requestUpdate, lightUpdate } = attach([layer('v7')]);
    requestUpdate.mockClear();
    primitive.setData({ layers: [layer('v7')], selected: null });
    expect([requestUpdate.mock.calls.length, lightUpdate.mock.calls.length]).toEqual([0, 1]);
    primitive.setData({ layers: [layer('v7')], selected: { layerId: 'v7', operationId: 'x' } });
    primitive.setData({ layers: [], selected: null });
    primitive.setData({ layers: [layer('v7')], selected: null });
    expect([requestUpdate.mock.calls.length, lightUpdate.mock.calls.length]).toEqual([3, 1]);
  });

  it('deja de pedir repintados al soltarse', () => {
    const { primitive, requestUpdate, paint } = attach([layer('v7')]);
    primitive.detached();
    requestUpdate.mockClear();
    primitive.setData({ layers: [], selected: null });
    expect(requestUpdate).not.toHaveBeenCalled();
    expect(paint).not.toThrow();
  });
});

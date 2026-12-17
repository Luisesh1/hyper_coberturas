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

  it('mantiene visible un enlace que cruza toda la pantalla', () => {
    const out = layoutTrades({ layers: [layer('v7')], ...view, xOf: (t) => (t === 10 ? -500 : 5000) });
    expect(out.links).toHaveLength(1);
  });
});

describe('TradesPrimitive', () => {
  const attach = (layers) => {
    const requestUpdate = vi.fn();
    const ops = [];
    const ctx = new Proxy({}, {
      get: (_, key) => (key === 'measureText' ? (t) => ({ width: t.length * 6 }) : (...args) => ops.push([key, ...args])),
      set: () => true,
    });
    const primitive = new TradesPrimitive();
    primitive.setData({ layers, selected: null });
    primitive.attached({
      chart: { timeScale: () => ({ timeToCoordinate: view.xOf, timeToIndex: (t) => t, options: () => ({ barSpacing: 10 }) }) },
      series: { priceToCoordinate: view.yOf },
      requestUpdate,
    });
    const target = { useMediaCoordinateSpace: (fn) => fn({ context: ctx, mediaSize: { width: 1000, height: 400 } }) };
    const paint = () => primitive.paneViews().forEach((v) => v.renderer()?.draw(target));
    return { primitive, paint, ops, requestUpdate };
  };

  it('pinta la ganadora continua y la perdedora discontinua', () => {
    const { paint, ops } = attach([layer('v7', {
      riskLines: [], links: [link('x', 10, 30), link('x', 10, 30, { outcome: 'loss', lineStyle: 'dashed' })],
    })]);
    paint();
    const dashes = ops.filter(([k]) => k === 'setLineDash').map(([, d]) => d);
    expect(dashes).toContainEqual([]);
    expect(dashes).toContainEqual([6, 4]);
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
    expect(primitive.autoscaleInfo(0, 50)).toBeNull();
    primitive.setData({ layers: [layer('v7')], selected: { layerId: 'v7', operationId: 'x' } });
    expect(primitive.autoscaleInfo(0, 50).priceRange).toEqual({ minValue: 40, maxValue: 60 });
    expect(primitive.autoscaleInfo(100, 150)).toBeNull();
    const far = layer('v7', { riskLines: [{ operationId: 'x', kind: 'stop', from: 10, to: 30, price: 0.1 }] });
    primitive.setData({ layers: [far], selected: { layerId: 'v7', operationId: 'x' } });
    expect(primitive.autoscaleInfo(0, 50).priceRange.minValue).toBe(50);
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

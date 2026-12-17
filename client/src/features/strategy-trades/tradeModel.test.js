import { describe, expect, it } from 'vitest';
import { NO_CUTOFF, buildTradeShapes, createShapesBuilder, operationAt } from './tradeModel';

const MIN = 60_000;
const HOUR = 60 * MIN;
const T0 = Date.UTC(2026, 0, 5);

const hourly = (n, from = T0) => Array.from({ length: n }, (_, i) => ({
  time: from + i * HOUR, open: 100 + i, high: 102 + i, low: 98 + i, close: 101 + i,
}));
const sec = (ms) => ms / 1000;

const op = (over = {}) => ({
  id: 'a',
  side: 'long',
  entry: { time: T0 + HOUR, price: 100, reason: null },
  exits: [{ time: T0 + 5 * HOUR, price: 110, qty: 2, reason: 'take_profit', pnl: 19 }],
  qty: 2,
  stop: [{ from: T0 + HOUR, to: T0 + 5 * HOUR, price: 95 }],
  takeProfit: [{ from: T0 + HOUR, to: T0 + 5 * HOUR, price: 110 }],
  fees: 1,
  funding: 0.5,
  pnl: 19,
  status: 'closed',
  ...over,
});

const build = (operations, over = {}) =>
  buildTradeShapes({ operations, candles: hourly(10), timeframe: '1h', cutoffMs: NO_CUTOFF, ...over });

const EMPTY = { markers: [], links: [], riskLines: [], timeline: [] };

describe('marcas', () => {
  it('pone el largo con flecha arriba bajo la vela y el corto con flecha abajo sobre ella', () => {
    const { markers } = build([op(), op({ id: 'b', side: 'short' })]);
    const entries = markers.filter((m) => m.kind === 'entry');
    expect(entries[0]).toMatchObject({
      operationId: 'a', shape: 'arrowUp', position: 'belowBar', text: 'Largo', barPrice: 99,
    });
    expect(entries[1]).toMatchObject({
      operationId: 'b', shape: 'arrowDown', position: 'aboveBar', text: 'Corto', barPrice: 103,
    });
  });

  it('dibuja dos marcas y dos enlaces para dos salidas, aunque lleguen desordenadas', () => {
    const { markers, links } = build([op({
      exits: [
        { time: T0 + 6 * HOUR, price: 90, qty: 1, reason: 'stop_loss', pnl: -11 },
        { time: T0 + 3 * HOUR, price: 110, qty: 1, reason: 'partial_atr', pnl: 9 },
      ],
      pnl: -2,
    })]);
    const exits = markers.filter((m) => m.kind !== 'entry');
    expect(exits.map((m) => [m.kind, m.time, m.price, m.text])).toEqual([
      ['partial', sec(T0 + 3 * HOUR), 110, 'Cierra 50%'],
      ['exit', sec(T0 + 6 * HOUR), 90, 'Perdió −$2.00'],
    ]);
    expect(links.map((l) => [l.outcome, l.lineStyle, l.to.time])).toEqual([
      ['win', 'solid', sec(T0 + 3 * HOUR)],
      ['loss', 'dashed', sec(T0 + 6 * HOUR)],
    ]);
  });

  it('coloca un evento de 15m en la vela de 1h que lo contiene', () => {
    const { markers } = build([op({
      entry: { time: T0 + HOUR + 45 * MIN, price: 100, reason: null },
      exits: [{ time: T0 + 5 * HOUR - 1, price: 110, qty: 2, reason: 'x', pnl: 19 }],
    })]);
    expect(markers.map((m) => m.time)).toEqual([sec(T0 + HOUR), sec(T0 + 4 * HOUR)]);
  });

  it('usa la hora propia de la serie si la vela la trae', () => {
    const candles = hourly(10).map((c) => ({ ...c, chartTime: Math.floor((c.time + HOUR - 1) / 1000) }));
    const { markers } = build([op()], { candles });
    expect(markers[0].time).toBe(sec(T0 + 2 * HOUR) - 1);
  });

  it('deja el enlace sin ganancia punteado, para no confundirlo con uno que gana', () => {
    const exits = [{ time: T0 + 5 * HOUR, price: 100, qty: 2, reason: 'x', pnl: 0 }];
    expect(build([op({ exits, pnl: 0 })]).links[0]).toMatchObject({ outcome: 'flat', lineStyle: 'dotted' });
  });

  it('da signo y texto a ganar, perder y quedar igual', () => {
    const text = (pnl) => build([op({ pnl })]).markers.at(-1).text;
    expect(text(312.456)).toBe('Ganó +$312.46');
    expect(text(-88)).toBe('Perdió −$88.00');
    expect(text(-0.0042)).toBe('Perdió −$0.0042');
    expect(text(0)).toBe('Sin cambio $0.00');
    expect(text(null)).toBe('Salida');
  });
});

describe('corte de replay', () => {
  it('sin un corte explícito no enseña nada', () => {
    for (const cutoffMs of [undefined, null, NaN]) {
      expect(build([op()], { cutoffMs })).toEqual(EMPTY);
      expect(operationAt(op(), cutoffMs)).toBeNull();
    }
  });

  it('con el corte antes del cierre no deja rastro de la salida, el resultado ni el motivo', () => {
    const cutoffMs = T0 + 3 * HOUR;
    const shapes = build([op({ exitNote: 'secreto' })], { cutoffMs });
    expect(shapes.markers.map((m) => m.kind)).toEqual(['entry']);
    expect(shapes.links).toEqual([expect.objectContaining({
      outcome: 'open', lineStyle: 'dotted', text: 'Abierta', to: { time: sec(T0 + 3 * HOUR), price: 104 },
    })]);
    expect(shapes.riskLines.map((l) => l.to)).toEqual([sec(T0 + 3 * HOUR), sec(T0 + 3 * HOUR)]);
    expect(shapes.timeline).toHaveLength(1);
    expect(shapes.timeline[0].operation).toMatchObject({
      status: 'open', exits: [], pnl: null, fees: null, funding: null,
    });
    const raw = JSON.stringify(shapes);
    expect(raw).not.toMatch(/take_profit"|secreto|19/);
    expect(raw).not.toContain(String(T0 + 5 * HOUR));
  });

  it('conserva un parcial ya visto y oculta el cierre y el stop que se movió después', () => {
    const cut = operationAt(op({
      exits: [
        { time: T0 + 2 * HOUR, price: 105, qty: 1, reason: 'partial_atr', pnl: 4 },
        { time: T0 + 5 * HOUR, price: 100, qty: 1, reason: 'stop_loss', pnl: -1 },
      ],
      stop: [
        { from: T0 + HOUR, to: T0 + 4 * HOUR, price: 95 },
        { from: T0 + 4 * HOUR, to: T0 + 5 * HOUR, price: 100 },
      ],
    }), T0 + 3 * HOUR);
    expect(cut.exits).toHaveLength(1);
    expect(cut.stop).toEqual([{ from: T0 + HOUR, to: T0 + 3 * HOUR, price: 95 }]);
    expect(cut.status).toBe('open');
  });

  it('oculta una operación que aún no ha empezado y muestra entera la ya cerrada', () => {
    expect(operationAt(op(), T0)).toBeNull();
    const whole = op();
    expect(operationAt(whole, T0 + 5 * HOUR)).toBe(whole);
  });

  it('no revela que a una operación le falta el cierre ni el funding de una abierta', () => {
    const cut = operationAt(op({ incomplete: true, exits: [] }), T0 + 9 * HOUR);
    expect(cut.status).toBe('open');
    expect(cut.incomplete).toBeUndefined();
    expect(operationAt(op({ status: 'open', exits: [] }), T0 + 9 * HOUR).funding).toBeNull();
  });

  it('no usa velas posteriores al corte si quien llama no las recortó', () => {
    const { links } = build([op()], { cutoffMs: T0 + 2 * HOUR + 10 * MIN });
    expect(links[0].to.time).toBe(sec(T0 + 2 * HOUR));
  });
});

describe('cálculo incremental', () => {
  // Determinista: dos series iguales de operaciones y velas en cada prueba.
  const many = () => Array.from({ length: 60 }, (_, i) => op({
    id: `o${i}`,
    side: i % 2 ? 'long' : 'short',
    entry: { time: T0 + i * HOUR + 5 * MIN, price: 100 },
    exits: [
      { time: T0 + (i + 1) * HOUR, price: 101, qty: 1, reason: 'partial_atr', pnl: 1 },
      { time: T0 + (i + 1 + (i % 7)) * HOUR + 30 * MIN, price: 99, qty: 1, reason: 'x', pnl: i % 3 - 1 },
    ],
    stop: [{ from: T0 + i * HOUR + 5 * MIN, to: T0 + (i + 1 + (i % 7)) * HOUR + 30 * MIN, price: 95 }],
    pnl: i % 3 - 1,
    ...(i % 11 === 0 && { incomplete: true }),
    ...(i % 13 === 0 && { status: 'open', exits: [] }),
  }));

  it('da lo mismo que calcular de cero al avanzar, retroceder, cambiar velas o capas', () => {
    const operations = many();
    const all = hourly(70);
    const live = all.slice(0, 5);
    const builder = createShapesBuilder();
    const check = (candles, cutoffMs, list = operations, timeframe = '1h') => {
      const args = { candles, timeframe, cutoffMs };
      expect(builder({ layers: [{ id: 'a', operations: list }], ...args })[0])
        .toEqual(buildTradeShapes({ operations: list, ...args }));
    };
    for (let i = 5; i < 50; i += 1) { // replay: velas mutadas en sitio, en cuartos de hora
      for (let quarter = 1; quarter <= 4; quarter += 1) {
        live[i] = { ...all[i], close: 100 + quarter };
        check(live, all[i].time + quarter * 15 * MIN);
      }
    }
    check(live, T0 + 20 * HOUR); // atrás sin recortar las velas
    live.length = 12;
    check(live, T0 + 12 * HOUR);
    check(all, NO_CUTOFF);
    check(all.map((c) => ({ ...c, low: 1 })), NO_CUTOFF);
    check([...hourly(6, T0 - 6 * HOUR), ...all], NO_CUTOFF); // histórico hacia atrás
    check(all.slice().reverse(), NO_CUTOFF);
    check(all, T0 + 30 * HOUR, operations, '15m');
    check(all, T0 + 30 * HOUR, operations.slice(5));
    check([], NO_CUTOFF);
    check(all, undefined);
  });

  it('no rehace lo terminado y devuelve lo mismo si nada cambió', () => {
    const operations = [op(), op({ id: 'b', entry: { time: T0 + 30 * HOUR, price: 1 }, exits: [{ time: T0 + 31 * HOUR, price: 1 }] })];
    const builder = createShapesBuilder();
    const candles = hourly(8);
    const at = (cutoffMs) => builder({ layers: [{ id: 'a', operations }], candles, timeframe: '1h', cutoffMs })[0];
    const first = at(T0 + 7 * HOUR);
    candles[7] = { ...candles[7], close: 3 };
    expect(at(T0 + 7 * HOUR + 1)).toBe(first);
    expect(at(T0 + 3 * HOUR)).not.toBe(first);
  });
});

describe('operaciones abiertas', () => {
  it('llega hasta la última vela y prolonga el stop vigente', () => {
    const { links, riskLines } = build([op({
      status: 'open', exits: [], pnl: 0, stop: [{ from: T0 + HOUR, to: null, price: 95 }], takeProfit: [],
    })]);
    expect(links[0].to).toEqual({ time: sec(T0 + 9 * HOUR), price: 110 });
    expect(riskLines).toEqual([expect.objectContaining({
      kind: 'stop', from: sec(T0 + HOUR), to: sec(T0 + 9 * HOUR), price: 95,
    })]);
  });

  it('una cerrada a la que le falta el cierre no se dibuja abierta ni como ganadora', () => {
    const { links, markers } = build([op({
      incomplete: true, exits: [{ time: T0 + 2 * HOUR, price: 105, qty: 1, reason: null, pnl: 4 }],
    })]);
    expect(links.map((l) => l.outcome)).toEqual(['win']);
    expect(markers.map((m) => m.text)).toEqual(['Largo', 'Cierra 50%']);
  });
});

describe('datos fuera de rango o incorrectos', () => {
  it('no crea marcas fuera de las velas cargadas', () => {
    expect(build([op({
      entry: { time: T0 - 5 * HOUR, price: 1 }, exits: [{ time: T0 - HOUR, price: 1, qty: 2, pnl: 1 }],
      stop: [], takeProfit: [],
    })])).toEqual(EMPTY);
    expect(build([op({
      entry: { time: T0 + 10 * HOUR, price: 1 }, exits: [{ time: T0 + 11 * HOUR, price: 1, qty: 2, pnl: 1 }],
    })])).toEqual(EMPTY);
  });

  it('si solo la salida está en el rango, la marca y no inventa el enlace', () => {
    const { markers, links, riskLines, timeline } = build([op({
      entry: { time: T0 - 5 * HOUR, price: 100 },
      stop: [{ from: T0 - 5 * HOUR, to: T0 + 5 * HOUR, price: 95 }], takeProfit: [],
    })]);
    expect(markers.map((m) => m.kind)).toEqual(['exit']);
    expect(links).toEqual([]);
    expect(riskLines[0]).toMatchObject({ from: sec(T0), to: sec(T0 + 5 * HOUR) });
    expect(timeline[0]).toMatchObject({ from: sec(T0), to: sec(T0 + 5 * HOUR) });
  });

  it('no coloca en la vela anterior un evento que cae en un hueco de datos', () => {
    const candles = hourly(10).filter((_, i) => i !== 1 && i !== 2);
    expect(build([op()], { candles }).markers.map((m) => m.kind)).toEqual(['exit']);
  });

  it('un mes de 31 días contiene su último día', () => {
    const candles = [0, 1].map((m) => ({ time: Date.UTC(2026, m, 1), open: 1, high: 2, low: 1, close: 1 }));
    const entry = { time: Date.UTC(2026, 0, 31, 12), price: 1 };
    const { markers } = buildTradeShapes({ operations: [op({ entry, exits: [] })], candles, timeframe: '1M', cutoffMs: NO_CUTOFF });
    expect(markers[0].time).toBe(sec(Date.UTC(2026, 0, 1)));
  });

  it('acepta velas desordenadas, repetidas o rotas sin modificarlas', () => {
    const candles = [null, {}, ...hourly(10).reverse(), { time: 'x' }];
    const copy = structuredClone(candles);
    const { markers } = build([op()], { candles });
    expect(markers.map((m) => m.time)).toEqual([sec(T0 + HOUR), sec(T0 + 5 * HOUR)]);
    expect(candles).toEqual(copy);
  });

  it('devuelve las marcas en orden de tiempo', () => {
    const { markers, timeline } = build([
      op({ id: 'late', entry: { time: T0 + 4 * HOUR, price: 1 } }), op({ id: 'early' }),
    ]);
    const times = markers.map((m) => m.time);
    expect(times).toEqual([...times].sort((a, b) => a - b));
    expect(timeline.map((t) => t.operation.id)).toEqual(['early', 'late']);
  });

  it('descarta lo que no se puede dibujar sin lanzar', () => {
    for (const candles of [undefined, null, [], [{}]]) expect(build([op()], { candles })).toEqual(EMPTY);
    for (const operations of [undefined, null, [null, 3, {}, { side: 'long' }]]) {
      expect(build(operations)).toEqual(EMPTY);
    }
    expect(build([op({ side: 'raro' })])).toEqual(EMPTY);
    const broken = build([op({
      exits: [null, { time: null, price: 1 }, { time: T0, price: 50, pnl: 1 }, { time: T0 + 2 * HOUR, price: null }],
      stop: [null, { from: null, to: T0, price: 1 }, { from: T0 + HOUR, to: T0 + 2 * HOUR, price: null }],
      takeProfit: 'x',
    })]);
    expect(broken.markers.map((m) => m.kind)).toEqual(['entry']);
    expect(broken.links).toEqual([]);
    expect(broken.riskLines).toEqual([]);
  });

  it('mantiene un nivel usado dentro de una sola vela', () => {
    const t = T0 + 2 * HOUR;
    const { riskLines } = build([op({ stop: [{ from: t, to: t, price: 100 }], takeProfit: [] })]);
    expect(riskLines).toEqual([expect.objectContaining({ from: sec(t), to: sec(t), price: 100 })]);
  });
});

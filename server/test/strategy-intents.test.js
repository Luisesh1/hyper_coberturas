const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');

const { MAX_INTENTS, MAX_REASON_LENGTH, MESSAGES } = require('../src/strategy-runner/contract/intents');
const {
  checkAction, findCrossedLevel, normalizeSizing, planReduction, reduceIntents, resolveOpenSize, resolveLevel, splitQuantity,
} = require('../src/strategy-runner/contract/reducer');
const { legacyToIntents } = require('../src/strategy-runner/contract/legacy-adapter');
const { resolveExecution } = require('../src/services/backtest-execution');
const { runBacktest } = require('./helpers/strategy-engine');

const LONG = { side: 'long', qty: 2, entryPrice: 90 };
const SHORT = { side: 'short', qty: 2, entryPrice: 110 };
const SIZING = { contract: 'v2', sizingMode: 'usd', sizeUsd: 500, price: 100, equity: 1_000 };
const LEGACY = { ...SIZING, contract: 'legacy' };

const open = (side, extra = {}) => ({ kind: 'open', side, reason: 'entrada', ...extra });
const close = (extra = {}) => ({ kind: 'close', reason: 'salida', ...extra });
const reverse = (side, extra = {}) => ({ kind: 'reverse', side, reason: 'giro', ...extra });
const protect = (extra = {}) => ({ kind: 'protect', reason: 'proteger', ...extra });

const reduce = (position, intents, sizing = SIZING) => reduceIntents(position, intents, sizing);
const types = (result) => result.actions.map((action) => action.type);
const codes = (result) => result.rejected.map((item) => item.code);

function deepFreeze(value) {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
}

/** Aplica las acciones solo sobre la cantidad, como hará cada ejecutor. */
function applyQuantity(position, actions, { price = 100, equity = 1_000 } = {}) {
  let current = position && { side: position.side, qty: position.qty };
  const steps = [];
  for (const action of actions) {
    const before = current;
    if (action.type === 'open') current = { side: action.side, qty: resolveOpenSize(action.size, { price, equity }).qty };
    if (action.type === 'reduce') current = { side: current.side, qty: splitQuantity(current.qty, action.fraction).remaining };
    if (action.type === 'close') current = null;
    steps.push({ action, before, after: current });
  }
  return { position: current, steps };
}

/** mulberry32 con semilla fija. */
function seededRandom(seed) {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

// --- Cada intención por separado -------------------------------------------

test('abrir sin posición lleva tamaño, SL y TP', () => {
  assert.deepEqual(reduce(null, [open('long', { size: { usd: 250 }, stop: 95, takeProfit: 110 })]), {
    actions: [{
      type: 'open', side: 'long', size: { usd: 250 }, stop: { price: 95 }, takeProfit: { price: 110 }, reason: 'entrada', intentIndex: 0,
    }],
    rejected: [],
  });
});

test('abrir sin tamaño ni niveles usa la configuración de la prueba o del bot', () => {
  const pct = { ...SIZING, sizingMode: 'pct_equity', pctEquity: 10, stopLossPct: 2, takeProfitPct: 4 };
  const [action] = reduce(null, [open('short')], pct).actions;
  assert.deepEqual(action.size, { equityPct: 10 });
  assert.deepEqual([action.stop, action.takeProfit], [{ pct: 2 }, { pct: 4 }]);
  assert.deepEqual(reduce(null, [open('long')]).actions[0].size, { usd: 500 });
  assert.deepEqual(reduce(null, [open('long')], { ...SIZING, sizingMode: 'qty', tradeSize: 3 }).actions[0].size, { qty: 3 });
  // Un nivel propio sustituye solo al suyo.
  const mixed = reduce(null, [open('short', { stop: 105 })], pct).actions[0];
  assert.deepEqual([mixed.stop, mixed.takeProfit], [{ price: 105 }, { pct: 4 }]);
});

test('abrir con una posición abierta se rechaza, del mismo lado y del contrario', () => {
  assert.deepEqual(reduce(LONG, [open('long')]), {
    actions: [],
    rejected: [{ index: 0, kind: 'open', code: 'same_side', message: MESSAGES.same_side }],
  });
  assert.deepEqual(codes(reduce(LONG, [open('short')])), ['opposite_side']);
});

test('cerrar la mitad dos veces en una vela cierra el 75 %', () => {
  const result = reduce(LONG, [close({ fraction: 0.5 }), close({ fraction: 0.5 })]);
  assert.deepEqual(types(result), ['reduce', 'reduce']);
  assert.equal(applyQuantity(LONG, result.actions).position.qty, LONG.qty * 0.25);
});

test('cerrar sin fracción, o con fracción 1, cierra todo', () => {
  for (const extra of [{}, { fraction: 1 }, { fraction: undefined }]) {
    assert.deepEqual(reduce(SHORT, [close(extra)]).actions, [{ type: 'close', side: 'short', reason: 'salida', intentIndex: 0 }]);
  }
  assert.deepEqual(codes(reduce(null, [close()])), ['no_position']);
});

test('una reducción que solo dejaría un resto de redondeo cierra todo', () => {
  assert.deepEqual(types(reduce(LONG, [close({ fraction: 1 - Number.EPSILON })])), ['close']);
  const many = Array.from({ length: MAX_INTENTS }, () => close({ fraction: 0.9999 }));
  const result = reduce(LONG, many);
  assert.deepEqual(types(result), ['reduce', 'reduce', 'close']);
  assert.ok(codes(result).every((code) => code === 'no_position'));
});

test('invertir es cerrar y abrir', () => {
  const result = reduce(LONG, [reverse('short', { size: { equityPct: 25 } })]);
  assert.deepEqual(result, {
    actions: [
      { type: 'close', side: 'long', reason: 'giro', intentIndex: 0 },
      { type: 'open', side: 'short', size: { equityPct: 25 }, stop: null, takeProfit: null, reason: 'giro', intentIndex: 0 },
    ],
    rejected: [],
  });
  assert.deepEqual(codes(reduce(LONG, [reverse('long')])), ['same_side']);
  assert.deepEqual(types(reduce(null, [reverse('short')])), ['open']);
});

test('si la parte de abrir de una inversión no vale, se cierra igual', () => {
  const cases = [
    [reverse('short', { size: { usd: Number.NaN } }), SIZING, 'invalid_size'],
    [reverse('short', { stop: 105 }), SIZING, 'unknown_field'],
    [reverse('short', { reason: 7 }), SIZING, 'invalid_reason'],
    [reverse('short'), { ...SIZING, price: 0 }, 'invalid_price'],
    [reverse('short', { size: { equityPct: 10 } }), { ...SIZING, equity: 0 }, 'no_equity'],
  ];
  for (const [intent, sizing, code] of cases) {
    const result = reduce(LONG, [intent], sizing);
    assert.deepEqual([types(result), codes(result)], [['close'], [code]]);
  }
  // Pero nunca cierra una posición que ya está del lado pedido.
  const same = reduce(LONG, [reverse('long', { size: { usd: -1 } })]);
  assert.deepEqual([same.actions, codes(same)], [[], ['same_side']]);
});

test('proteger cambia solo los niveles indicados', () => {
  assert.deepEqual(reduce(LONG, [protect({ stop: 95 })]).actions, [
    { type: 'set_protection', side: 'long', stop: { price: 95 }, reason: 'proteger', intentIndex: 0 },
  ]);
  assert.deepEqual(reduce(SHORT, [protect({ takeProfit: 80 })]).actions, [
    { type: 'set_protection', side: 'short', takeProfit: { price: 80 }, reason: 'proteger', intentIndex: 0 },
  ]);
  assert.deepEqual(codes(reduce(LONG, [protect()])), ['empty_protection']);
  assert.deepEqual(codes(reduce(null, [protect({ stop: 95 })])), ['no_position']);
});

test('un SL o TP del lado equivocado del precio se rechaza', () => {
  const cases = [
    ['long', { stop: 100 }, 'stop_wrong_side'], ['long', { stop: 101 }, 'stop_wrong_side'],
    ['short', { stop: 100 }, 'stop_wrong_side'], ['short', { stop: 99 }, 'stop_wrong_side'],
    ['long', { takeProfit: 99 }, 'take_profit_wrong_side'], ['short', { takeProfit: 101 }, 'take_profit_wrong_side'],
  ];
  for (const [side, levels, code] of cases) {
    const opened = reduce(null, [open(side, levels)]);
    assert.deepEqual([types(opened), codes(opened)], [levels.stop ? [] : ['open'], [code]]);
    const result = reduce(side === 'long' ? LONG : SHORT, [protect(levels)]);
    assert.deepEqual([result.actions, codes(result)], [[], [code]]);
  }
  // El límite es el precio actual, no la entrada: un stop en ganancias es válido.
  assert.deepEqual(types(reduce(LONG, [protect({ stop: 99 })])), ['set_protection']);
});

test('proteger con un nivel malo aplica el bueno y rechaza solo el otro', () => {
  const cases = [
    [{ stop: 95, takeProfit: 99 }, { stop: { price: 95 } }, ['take_profit_wrong_side']],
    [{ stop: 95, takeProfit: Number.NaN }, { stop: { price: 95 } }, ['invalid_take_profit']],
    [{ stop: 101, takeProfit: 110 }, { takeProfit: { price: 110 } }, ['stop_wrong_side']],
    [{ stop: null, takeProfit: 110 }, { takeProfit: { price: 110 } }, ['invalid_stop']],
    [{ stop: 101, takeProfit: 99 }, null, ['stop_wrong_side', 'take_profit_wrong_side']],
    [{ stop: -1, takeProfit: 99 }, null, ['invalid_stop', 'take_profit_wrong_side']],
  ];
  for (const [levels, applied, expected] of cases) {
    const result = reduce(LONG, [protect(levels)]);
    assert.deepEqual(result.actions, applied
      ? [{ type: 'set_protection', side: 'long', ...applied, reason: 'proteger', intentIndex: 0 }]
      : []);
    assert.deepEqual(codes(result), expected);
  }
});

test('abrir con un stop malo se rechaza entero; con solo el take profit malo, abre con su stop', () => {
  for (const stop of [101, Number.NaN, null]) {
    const result = reduce(null, [open('long', { stop, takeProfit: 110 })]);
    assert.deepEqual([result.actions, codes(result)], [[], [stop === 101 ? 'stop_wrong_side' : 'invalid_stop']]);
  }
  for (const takeProfit of [99, Number.NaN, null]) {
    const result = reduce(null, [open('long', { stop: 95, takeProfit })], { ...SIZING, takeProfitPct: 3 });
    assert.deepEqual(codes(result), [takeProfit === 99 ? 'take_profit_wrong_side' : 'invalid_take_profit']);
    // El nivel descartado cuenta como no indicado: vale el de la configuración.
    assert.deepEqual([result.actions[0].stop, result.actions[0].takeProfit], [{ price: 95 }, { pct: 3 }]);
  }
});

// --- Varias intenciones en una vela -----------------------------------------

test('las intenciones de una vela se aplican en orden', () => {
  const cases = [
    ['abrir y cerrar', null, [open('long'), close()], ['open', 'close'], []],
    ['abrir y cerrar una parte', null, [open('long'), close({ fraction: 0.5 })], ['open', 'reduce'], []],
    ['cerrar y abrir del mismo lado', LONG, [close(), open('long')], ['close', 'open'], []],
    ['cerrar y abrir del contrario', LONG, [close(), open('short')], ['close', 'open'], []],
    ['cerrar una parte y abrir', LONG, [close({ fraction: 0.5 }), open('long')], ['reduce'], ['same_side']],
    ['parcial e invertir', LONG, [close({ fraction: 0.5 }), reverse('short')], ['reduce', 'close', 'open'], []],
    ['invertir y parcial', LONG, [reverse('short'), close({ fraction: 0.5 })], ['close', 'open', 'reduce'], []],
    ['cerrar e invertir', LONG, [close(), reverse('short')], ['close', 'open'], []],
    ['invertir dos veces', LONG, [reverse('short'), reverse('long')], ['close', 'open', 'close', 'open'], []],
    ['proteger y abrir', null, [protect({ stop: 95 }), open('long')], ['open'], ['no_position']],
    ['abrir y proteger', null, [open('long'), protect({ stop: 95 })], ['open', 'set_protection'], []],
    ['cerrar y proteger', LONG, [close(), protect({ stop: 95 })], ['close'], ['no_position']],
    ['invertir y proteger el lado nuevo', LONG, [reverse('short'), protect({ stop: 105 })], ['close', 'open', 'set_protection'], []],
    ['invertir y proteger el lado viejo', LONG, [reverse('short'), protect({ stop: 95 })], ['close', 'open'], ['stop_wrong_side']],
    ['cerrar dos veces', LONG, [close(), close()], ['close'], ['no_position']],
    ['lista vacía', LONG, [], [], []],
  ];
  for (const [name, position, intents, expectedTypes, expectedCodes] of cases) {
    const result = reduce(position, intents);
    assert.deepEqual([types(result), codes(result)], [expectedTypes, expectedCodes], name);
  }
});

test('una salida o una protección no se pierde porque otra intención falle', () => {
  const broken = [null, 7, open('long'), open('short', { size: { usd: Number.NaN } }), { kind: 'explotar' }, protect({ stop: 500 })];
  for (const bad of broken) {
    for (const intents of [[bad, close()], [close(), bad]]) {
      const result = reduce(LONG, intents);
      assert.equal(result.actions[0].type, 'close');
    }
    const result = reduce(LONG, [bad, protect({ stop: 95 }), bad]);
    assert.deepEqual([types(result), result.rejected.map((item) => item.index)], [['set_protection'], [0, 2]]);
  }
});

test('un motivo ausente o no válido no impide salir ni proteger, pero sí abrir', () => {
  for (const reason of [undefined, null, '', 5, 'x'.repeat(MAX_REASON_LENGTH + 1)]) {
    assert.deepEqual(reduce(LONG, [close({ reason })]).actions[0].reason, 'sin_motivo');
    assert.deepEqual(reduce(LONG, [protect({ stop: 95, reason })]).actions[0].reason, 'sin_motivo');
    assert.deepEqual(codes(reduce(null, [open('long', { reason })])), ['invalid_reason']);
  }
});

// --- Entrada hostil -----------------------------------------------------------

test('los valores no válidos se rechazan con código y mensaje', () => {
  const badNumbers = [Number.NaN, Infinity, -Infinity, 0, -1, '10', null, true, {}, 10n];
  const cases = [
    ...badNumbers.flatMap((value) => [
      [null, open('long', { size: { usd: value } }), 'invalid_size'],
      [null, open('long', { size: { equityPct: value } }), 'invalid_size'],
      [null, open('long', { stop: value }), 'invalid_stop'],
      [LONG, protect({ takeProfit: value }), 'invalid_take_profit'],
      [LONG, close({ fraction: value }), 'invalid_fraction'],
    ]),
    [LONG, close({ fraction: 1.0001 }), 'invalid_fraction'],
    [null, open('long', { size: { equityPct: 100.1 } }), 'invalid_size'],
    [null, open('long', { size: {} }), 'invalid_size'],
    [null, open('long', { size: { usd: 1, equityPct: 1 } }), 'invalid_size'],
    [null, open('long', { size: null }), 'invalid_size'],
    [null, open('long', { size: 100 }), 'invalid_size'],
    [null, open('long', { size: { usd: Number.MIN_VALUE } }), 'invalid_size'],
    [null, open('largo'), 'invalid_side'],
    [null, open(['long']), 'invalid_side'],
    [LONG, reverse(undefined), 'invalid_side'],
    [LONG, { reason: 'x' }, 'unknown_kind'],
    [LONG, { kind: '__proto__', reason: 'x' }, 'unknown_kind'],
    [LONG, { kind: 'constructor', reason: 'x' }, 'unknown_kind'],
    [LONG, close({ fracion: 0.5 }), 'unknown_field'],
    [LONG, close({ [Symbol('x')]: 1 }), 'unknown_field'],
    ...[null, undefined, 'close', 5, [], () => {}, new Date(0), new Map(), Object.create({ kind: 'close' }), new (class A {})(),
      ...[new Uint8Array(4), new ArrayBuffer(4), Object(1), Object('close')].map((value) => Object.setPrototypeOf(value, null))]
      .map((value) => [LONG, value, 'invalid_intent']),
  ];
  for (const [position, intent, code] of cases) {
    const result = reduce(position, [intent]);
    assert.deepEqual([result.actions, codes(result)], [[], [code]], `${code}: ${typeof intent}`);
    assert.equal(result.rejected[0].message, MESSAGES[code]);
  }
});

test('una lista no válida o demasiado larga se rechaza entera', () => {
  for (const value of [undefined, null, {}, 'close', close(), { length: 1, 0: close() }]) {
    assert.deepEqual(reduce(LONG, value).rejected, [{ index: null, kind: null, code: 'invalid_list', message: MESSAGES.invalid_list }]);
  }
  const long = Array.from({ length: MAX_INTENTS + 1 }, () => close());
  assert.deepEqual([reduce(LONG, long).actions, codes(reduce(LONG, long))], [[], ['too_many_intents']]);
  assert.deepEqual(codes(reduce(LONG, new Array(4_294_967_295))), ['too_many_intents']);
  // eslint-disable-next-line no-sparse-arrays
  assert.deepEqual([types(reduce(LONG, [, close()])), codes(reduce(LONG, [, close()]))], [['close'], ['invalid_intent']]);
});

test('leer una intención nunca ejecuta código de la estrategia', () => {
  const context = vm.createContext({ ran: [] });
  const hostile = vm.runInContext(`(() => {
    const hit = (name) => () => { ran.push(name); throw new Error(name); };
    const traps = new Proxy({}, { get: (_t, trap) => hit('trap ' + String(trap)) });
    const getter = (key, rest) => Object.defineProperty({ ...rest }, key, { enumerable: true, get: hit('get ' + key) });
    class Odd { constructor() { this.kind = 'close'; } get reason() { return hit('class')(); } }
    const lying = { toString: hit('toString'), valueOf: hit('valueOf'), [Symbol.toPrimitive]: hit('toPrimitive'), toJSON: hit('toJSON') };
    const { proxy, revoke } = Proxy.revocable({}, {}); revoke();
    const list = Object.defineProperty([], 0, { enumerable: true, get: hit('index') });
    const iter = [{ kind: 'close', reason: 'x' }]; iter[Symbol.iterator] = hit('iterator'); iter.map = hit('map');
    class OddList extends Array {}
    return {
      intents: [
        new Proxy({}, traps), proxy, getter('kind', { reason: 'x' }), getter('fraction', { kind: 'close', reason: 'x' }),
        new Odd(), Object.setPrototypeOf({ kind: 'close' }, new Proxy({}, traps)),
        { kind: lying, reason: 'x' }, { kind: 'close', fraction: lying, reason: 'x' },
        { kind: 'open', side: lying, reason: 'x' },
        { kind: 'open', side: 'long', reason: 'x', size: getter('usd', {}) },
        { kind: 'open', side: 'long', reason: 'x', size: new Proxy({}, traps) },
        { kind: 'open', side: 'long', reason: 'x', stop: lying },
      ],
      lists: [new Proxy([], traps), Object.setPrototypeOf([], new Proxy([], traps)), OddList.from([1])],
      list, iter,
    };
  })()`, context);

  for (const intent of hostile.intents) {
    for (const position of [null, LONG]) {
      const result = reduce(position, [intent]);
      assert.equal(result.actions.length, 0);
      assert.equal(result.rejected.length, 1);
    }
  }
  for (const list of hostile.lists) assert.deepEqual(codes(reduce(LONG, list)), ['invalid_list']);
  assert.deepEqual(codes(reduce(LONG, hostile.list)), ['accessor_field']);
  // Objetos corrientes de otro contexto sí valen, y no se usa su iterador.
  assert.deepEqual(types(reduce(LONG, hostile.iter)), ['close']);
  assert.equal(vm.runInContext('ran.length', context), 0);
});

test('las entradas no se modifican y el resultado no las comparte', () => {
  const position = deepFreeze({ ...LONG });
  const intents = deepFreeze([close({ fraction: 0.5 }), reverse('short', { size: { usd: 10 } }), protect({ stop: 120 })]);
  const sizing = deepFreeze({ ...SIZING });
  const first = reduceIntents(position, intents, sizing);
  assert.deepEqual(first, reduceIntents(position, intents, sizing));
  assert.notEqual(first.actions[2].size, intents[1].size);
});

test('sin tamaño o precio utilizables se rechaza abrir, pero se puede cerrar', () => {
  for (const sizing of [undefined, null, {}, { ...SIZING, price: Number.NaN }, { ...SIZING, sizeUsd: 0 }]) {
    assert.deepEqual(reduceIntents(null, [open('long')], sizing).actions, []);
    assert.deepEqual(types(reduceIntents(LONG, [close()], sizing)), ['close']);
  }
});

test('una posición mal formada es un error de quien llama', () => {
  for (const position of [{}, { side: 'LONG' }, { side: 'long', qty: -1 }, { side: 'long', qty: Number.NaN }]) {
    assert.throws(() => reduceIntents(position, [close()], SIZING), TypeError);
  }
  // En real la cantidad puede faltar mientras se confirma la entrada.
  assert.deepEqual(types(reduceIntents({ side: 'long', qty: null }, [close()], SIZING)), ['close']);
});

// --- Ayudas para los ejecutores --------------------------------------------------

test('resolveOpenSize y resolveLevel dan lo mismo que el motor histórico', () => {
  assert.deepEqual(resolveOpenSize({ usd: 500 }, { price: 250, equity: 0 }), { qty: 2, usd: 500 });
  assert.deepEqual(resolveOpenSize({ qty: 3 }, { price: 10, equity: 0 }), { qty: 3, usd: 30 });
  assert.deepEqual(resolveOpenSize({ equityPct: 10 }, { price: 10, equity: 1_000 }), { qty: 10, usd: 100 });
  assert.deepEqual(resolveOpenSize({ equityPct: 10, multiplier: 2, minUsd: 1 }, { price: 1, equity: -50 }), { qty: 2, usd: 2 });
  for (const equity of [0, -5, Number.NaN]) assert.deepEqual(resolveOpenSize({ equityPct: 10 }, { price: 10, equity }), { code: 'no_equity' });
  assert.deepEqual(resolveOpenSize({ usd: 5 }, { price: 0, equity: 1 }), { code: 'invalid_price' });

  assert.equal(resolveLevel('stop', { pct: 2 }, 'long', 100), 98);
  assert.equal(resolveLevel('stop', { pct: 2 }, 'short', 100), 102);
  assert.equal(resolveLevel('takeProfit', { pct: 2 }, 'long', 100), 102);
  assert.equal(resolveLevel('takeProfit', { pct: 2 }, 'short', 100), 98);
  assert.equal(resolveLevel('stop', { price: 97.5 }, 'long', 100), 97.5);
  assert.equal(resolveLevel('stop', null, 'long', 100), null);
});

test('las cantidades salen en pasos del activo y respetan el mínimo', () => {
  const btc = { szDecimals: 5, minOrderUsd: 0, price: 100_000 };
  assert.deepEqual(planReduction(0.0002, 0.5, btc), { type: 'reduce', qty: 0.0001, remaining: 0.0001 });
  assert.deepEqual(planReduction(0.0001, 0.9, btc), { type: 'reduce', qty: 0.00009, remaining: 0.00001 });
  const skipped = (remaining) => ({ type: 'skip', qty: 0, remaining, code: 'size_below_minimum' });
  assert.deepEqual(planReduction(0.00001, 0.5, btc), skipped(0.00001));
  assert.deepEqual(planReduction(1, 0.5, { szDecimals: 0, price: 5 }), skipped(1));
  assert.deepEqual(planReduction(1, 0.05, { szDecimals: 2, minOrderUsd: 10, price: 100 }), skipped(1));
  assert.equal(planReduction(1, 0.1, { szDecimals: 2, minOrderUsd: 10, price: 100 }).type, 'reduce');
  // 0,3 no es exacto en coma flotante: no debe perder un paso.
  assert.deepEqual(planReduction(0.1 + 0.2, 0.5, { szDecimals: 2, price: 1 }), { type: 'reduce', qty: 0.15, remaining: 0.15 });
  // Cerrar todo no tiene mínimo, tampoco con un resto menor que un paso.
  assert.deepEqual(planReduction(0.000001, 1, { ...btc, minOrderUsd: 10 }), { type: 'close', qty: 0.000001, remaining: 0 });
  assert.equal(planReduction(0, 0.5, btc).code, 'no_position');

  const limits = { price: 100, equity: 1_000, szDecimals: 2, minOrderUsd: 10 };
  assert.deepEqual(resolveOpenSize({ usd: 33.39 }, limits), { qty: 0.33, usd: 33 });
  assert.deepEqual(resolveOpenSize({ usd: 10 }, limits), { qty: 0.1, usd: 10 });
  for (const usd of [0.5, 9.99]) assert.deepEqual(resolveOpenSize({ usd }, limits), { code: 'size_below_minimum' });
  assert.deepEqual(codes(reduce(null, [open('long', { size: { usd: 9 } })], { ...SIZING, ...limits })), ['size_below_minimum']);
  for (const bad of [{ szDecimals: 1.5 }, { szDecimals: 9 }, { szDecimals: 'x' }, { minOrderUsd: -1 }]) {
    assert.deepEqual(codes(reduce(null, [open('long')], { ...SIZING, ...bad })), ['invalid_market_limits']);
  }
});

test('sin paso la reducción no se redondea, y un límite que no vale nunca da NaN ni quita el mínimo', () => {
  for (const limits of [{}, { szDecimals: null, minOrderUsd: null }, { price: 100 }, undefined]) {
    assert.deepEqual(planReduction(1, 0.25, limits), { type: 'reduce', qty: 0.25, remaining: 0.75 });
  }
  // De la base de datos o de JSON pueden llegar como texto.
  assert.deepEqual(planReduction(1, 0.337, { szDecimals: '2', minOrderUsd: '10', price: '100' }), { type: 'reduce', qty: 0.33, remaining: 0.67 });
  const skipped = (code) => ({ type: 'skip', qty: 0, remaining: 1, code });
  for (const bad of [{ szDecimals: Number.NaN }, { szDecimals: 1.5 }, { szDecimals: -1 }, { szDecimals: 9 }, { minOrderUsd: Number.NaN }, { minOrderUsd: -1 }, { minOrderUsd: 'x' }]) {
    assert.deepEqual(planReduction(1, 0.5, { price: 100, ...bad }), skipped('invalid_market_limits'));
    assert.deepEqual(resolveOpenSize({ usd: 50 }, { price: 100, equity: 1_000, ...bad }), { code: 'invalid_market_limits' });
    // Salir del todo no depende de los límites.
    assert.deepEqual(planReduction(1, 1, { price: 100, ...bad }), { type: 'close', qty: 1, remaining: 0 });
  }
  for (const price of [undefined, 0, Number.NaN]) assert.deepEqual(planReduction(1, 0.5, { minOrderUsd: 10, price }), skipped('invalid_price'));
  for (const fraction of [Number.NaN, 0, -1]) assert.deepEqual(planReduction(1, fraction, {}), skipped('invalid_fraction'));
});

test('si lo que quedara no llegase a la orden mínima, se cierra todo', () => {
  const limits = { szDecimals: 2, minOrderUsd: 10, price: 100 };
  assert.deepEqual(planReduction(0.12, 0.9, limits), { type: 'close', qty: 0.12, remaining: 0 });
  // Ni la parte ni el resto llegan: tampoco se deja algo que no se pueda cerrar.
  assert.deepEqual(planReduction(0.15, 0.5, limits), { type: 'close', qty: 0.15, remaining: 0 });
  assert.deepEqual(planReduction(0.2, 0.5, limits), { type: 'reduce', qty: 0.1, remaining: 0.1 });
  assert.deepEqual(planReduction(0.12, 0.9, { ...limits, szDecimals: undefined }), { type: 'close', qty: 0.12, remaining: 0 });
  assert.equal(typeof MESSAGES.close_rejected, 'string');
});

// La pantalla manda null si el campo está vacío.
test('de resolveExecution al reductor: sin stop ni take profit configurados se puede abrir', () => {
  for (const contract of ['legacy', 'v2']) {
    for (const empty of [null, undefined, '', '  ', 0, '0']) {
      const { stopLossPct, takeProfitPct, ...execution } = resolveExecution({ stopLossPct: empty, takeProfitPct: empty }, {});
      assert.deepEqual([stopLossPct, takeProfitPct], [null, null]);
      const { actions, rejected } = reduce(null, [open('long')], { ...SIZING, ...execution, contract, stopLossPct, takeProfitPct });
      assert.deepEqual(rejected, []);
      assert.deepEqual([actions[0].stop, actions[0].takeProfit], [null, null]);
    }
    const execution = resolveExecution({ stopLossPct: '2', takeProfitPct: 4 }, {});
    const [action] = reduce(null, [open('long')], { ...SIZING, ...execution, contract }).actions;
    assert.deepEqual([action.stop, action.takeProfit], [{ pct: 2 }, { pct: 4 }]);
    // Uno negativo no es «sin stop»: impide abrir.
    const negative = resolveExecution({ stopLossPct: -2 }, {});
    assert.deepEqual(codes(reduce(null, [open('long')], { ...SIZING, ...negative, contract })), ['invalid_stop_config']);
  }
});

test('propiedad: con límites, las reducciones conservan la cantidad y nunca la aumentan', () => {
  const random = seededRandom(11);
  for (let run = 0; run < 20_000; run += 1) {
    const szDecimals = Math.floor(random() * 9);
    const limits = { szDecimals, minOrderUsd: run % 3 ? 10 : 0, price: 10 ** ((random() * 10) - 4) };
    let qty = Number((random() * (10 ** (Math.floor(random() * 6) - 2))).toFixed(szDecimals));
    for (let step = 0; step < 6 && qty > 0; step += 1) {
      const plan = planReduction(qty, random() || 1, limits);
      const steps = (value) => Math.round(value * (10 ** szDecimals));
      assert.ok(plan.remaining >= 0 && plan.remaining <= qty);
      assert.equal(steps(plan.qty) + steps(plan.remaining), steps(qty));
      assert.equal(Number(plan.remaining.toFixed(szDecimals)), plan.remaining);
      assert.ok(plan.type !== 'reduce' || plan.remaining * limits.price >= limits.minOrderUsd * (1 - 1e-9));
      qty = plan.remaining;
    }
  }
});

test('una posición con cantidad 0 cuenta como no tener posición', () => {
  assert.deepEqual(codes(reduce({ side: 'long', qty: 0 }, [close()])), ['no_position']);
  assert.deepEqual(types(reduce({ side: 'long', qty: 0 }, [open('long')])), ['open']);
});

test('cada acción se comprueba contra la posición real y un fallo no bloquea una salida', () => {
  const flat = { position: null, isConfirmed: true };
  const held = (side, isConfirmed = true) => ({ position: { side, qty: 1 }, isConfirmed });
  const [closing, opening] = reduce(LONG, [reverse('short')]).actions;
  assert.equal(checkAction(closing, held('long')), null);
  assert.equal(checkAction(closing, held('long', false)), null);
  assert.equal(checkAction(closing, flat), 'position_mismatch');
  assert.equal(checkAction(opening, flat), null);
  assert.equal(checkAction(opening, { position: { side: 'long', qty: 0 }, isConfirmed: true }), null);
  assert.equal(checkAction(opening, { position: null, isConfirmed: false }), 'position_unconfirmed');
  // El cierre de la inversión se quedó a medias: no se abre la contraria.
  assert.equal(checkAction(opening, held('long')), 'not_flat');
  assert.equal(checkAction(opening, held('short')), 'not_flat');

  // [reducir (falla), cerrar]: la salida total sigue adelante.
  const [, exit] = reduce(LONG, [close({ fraction: 0.5 }), close()]).actions;
  assert.equal(checkAction(exit, held('long')), null);
  // La protección del lado nuevo no se pone sobre el viejo.
  const [, , protection] = reduce(LONG, [reverse('short'), protect({ stop: 105 })]).actions;
  assert.equal(checkAction(protection, held('long')), 'position_mismatch');
});

test('intentIndex y type identifican la acción también tras reiniciar a mitad', () => {
  const id = ({ intentIndex, type }) => `${intentIndex}:${type}`;
  const intents = [close({ fraction: 0.5 }), reverse('short'), protect({ stop: 105 })];
  const all = reduce(LONG, intents).actions.map(id);
  assert.equal(new Set(all).size, all.length);
  const [, opening] = reduce(LONG, [reverse('short')]).actions;
  const [resumed] = reduce(null, [reverse('short')]).actions;
  assert.equal(id(resumed), id(opening));
});

test('un stop configurado que no vale impide abrir; solo null y undefined significan que no hay', () => {
  for (const stopLossPct of [Number.NaN, -2, 0, '', 'dos', '0x10', true, {}, [2]]) {
    const result = reduce(null, [open('long')], { ...SIZING, stopLossPct });
    assert.deepEqual([result.actions, codes(result)], [[], ['invalid_stop_config']], String(stopLossPct));
    // Con su propio stop, el configurado no se usa.
    assert.deepEqual(types(reduce(null, [open('long', { stop: 95 })], { ...SIZING, stopLossPct })), ['open']);
    // Y nunca impide salir.
    assert.deepEqual(types(reduce(LONG, [reverse('short')], { ...SIZING, stopLossPct })), ['close']);
  }
  assert.deepEqual(codes(reduce(null, [open('long')], { ...SIZING, takeProfitPct: -1 })), ['invalid_take_profit_config']);
  for (const none of [null, undefined]) {
    assert.equal(reduce(null, [open('long')], { ...SIZING, stopLossPct: none }).actions[0].stop, null);
  }
});

test('normalizeSizing convierte textos numéricos y reduceIntents ya pasa por él', () => {
  const raw = { ...SIZING, sizingMode: 'pct_equity', pctEquity: '10', stopLossPct: ' 2.50 ', price: '100', equity: '1000', szDecimals: '3' };
  const sizing = normalizeSizing(raw);
  assert.deepEqual([sizing.pctEquity, sizing.stopLossPct, sizing.price, sizing.equity, sizing.szDecimals], [10, 2.5, 100, 1000, 3]);
  assert.deepEqual(normalizeSizing(sizing), sizing);
  assert.deepEqual(reduce(null, [open('long')], raw), reduce(null, [open('long')], sizing));
  assert.deepEqual(reduce(null, [open('long')], raw).actions[0].stop, { pct: 2.5 });
  const bad = [{ pctEquity: undefined }, { pctEquity: 150 }, { sizingMode: 'qty' }, { sizingMode: 'otro' }];
  for (const change of bad) assert.deepEqual(codes(reduce(null, [open('long')], { ...raw, ...change })), ['invalid_size']);
});

test('un nivel configurado que daría un precio de 0 o menos no se acepta, salvo en legacy', () => {
  const at = (side, levels, contract = 'v2') => reduce(null, [open(side)], { ...SIZING, ...levels, contract });
  for (const pct of [100, 150]) {
    assert.deepEqual(codes(at('long', { stopLossPct: pct })), ['stop_unreachable']);
    const short = at('short', { stopLossPct: 5, takeProfitPct: pct });
    assert.deepEqual([types(short), short.actions[0].takeProfit, codes(short)], [['open'], null, ['take_profit_unreachable']]);
    assert.deepEqual(at('short', { stopLossPct: pct }).actions[0].stop, { pct });
    assert.deepEqual(at('long', { stopLossPct: pct }, 'legacy').actions[0].stop, { pct });
  }
});

test('un nivel que la ejecución ya pasó cuenta como tocado, y antes el stop', () => {
  const levels = { stop: 95, takeProfit: 110 };
  assert.deepEqual([94, 95, 96, 109, 110, 111].map((price) => findCrossedLevel(levels, 'long', price)), ['stop', 'stop', null, null, 'takeProfit', 'takeProfit']);
  const short = { stop: 105, takeProfit: 90 };
  assert.deepEqual([106, 105, 104, 91, 90, 89].map((price) => findCrossedLevel(short, 'short', price)), ['stop', 'stop', null, null, 'takeProfit', 'takeProfit']);
  assert.equal(findCrossedLevel({ stop: 100, takeProfit: 100 }, 'long', 100), 'stop');
  assert.equal(findCrossedLevel({ stop: null, takeProfit: undefined }, 'long', 1), null);
});

// --- Propiedades con secuencias al azar ------------------------------------------------

test('propiedades: ninguna secuencia aumenta, gira ni pierde una salida', () => {
  const random = seededRandom(20261217);
  const pick = (items) => items[Math.floor(random() * items.length)];
  const side = () => pick(['long', 'short']);
  const fraction = () => pick([random() || 1, 1 / 3, 0.1, 1, 1 - Number.EPSILON, Number.MIN_VALUE, 1e-12, 0.9999999995]);
  const makers = [
    () => open(side(), { size: pick([{ usd: 1 + (random() * 1e4) }, { equityPct: 1 + (random() * 99) }]) }),
    () => open(side(), { stop: 50 + (random() * 100) }),
    () => close(),
    () => close({ fraction: fraction() }),
    () => close({ fraction: fraction() }),
    () => reverse(side()),
    () => reverse(side(), { size: { usd: -1 } }),
    () => protect({ stop: 50 + (random() * 100) }),
    () => protect({ takeProfit: 50 + (random() * 100) }),
    () => pick([null, 3, { kind: 'nada' }, close({ fraction: 2 }), open('long', { size: { usd: Number.NaN } })]),
  ];

  for (let run = 0; run < 5_000; run += 1) {
    const position = pick([null, { side: side(), qty: pick([random() * 10 || 1, 1e-8, 0.1 + 0.2, 1e15]), entryPrice: 100 }]);
    const intents = Array.from({ length: Math.floor(random() * (MAX_INTENTS + 1)) }, () => pick(makers)());
    const result = reduce(position, intents);

    // Pasar por JSON, como al salir del ejecutor, no cambia nada.
    assert.deepEqual(reduce(position, JSON.parse(JSON.stringify(intents))), result);
    // Cada intención acaba en una acción, en un rechazo, o en ambos si es una inversión a medias.
    const answered = new Set([...result.actions.map((a) => a.intentIndex), ...result.rejected.map((r) => r.index)]);
    assert.equal(answered.size, intents.length);

    const { position: final, steps } = applyQuantity(position, result.actions);
    for (const { action, before, after } of steps) {
      if (action.type === 'open') {
        assert.equal(before, null);
        assert.ok(after.qty > 0);
        continue;
      }
      assert.ok(before, 'solo se actúa sobre una posición abierta');
      assert.equal(action.side, before.side);
      if (action.type === 'reduce') {
        assert.equal(after.side, before.side);
        assert.ok(after.qty >= 0 && after.qty <= before.qty);
      }
      if (action.type === 'set_protection' && action.stop) {
        assert.ok(before.side === 'long' ? action.stop.price < 100 : action.stop.price > 100);
      }
    }
    // Un cierre total válido deja la posición cerrada en ese punto, pase lo que pase antes.
    const last = intents[intents.length - 1];
    if (last?.kind === 'close' && last.fraction === undefined) assert.equal(final, null);
    // Quitar las intenciones rechazadas sin efecto no cambia las acciones.
    const acted = new Set(result.actions.map((action) => action.intentIndex));
    const strip = ({ intentIndex: _index, ...action }) => action;
    assert.deepEqual(
      reduce(position, intents.filter((_intent, index) => acted.has(index))).actions.map(strip),
      result.actions.map(strip),
    );
  }
});

test('splitQuantity nunca deja un resto negativo ni mayor', () => {
  const random = seededRandom(7);
  for (let run = 0; run < 20_000; run += 1) {
    const qty = random() * (10 ** (Math.floor(random() * 30) - 15));
    const fraction = run % 5 ? random() : 1;
    const { closed, remaining } = splitQuantity(qty, fraction);
    assert.ok(closed >= 0 && closed <= qty && remaining >= 0 && remaining <= qty);
    if (fraction === 1) assert.equal(remaining, 0);
  }
});

// --- Adaptador de evaluate(ctx) ------------------------------------------------------------

test('adaptador: tabla de señales', () => {
  const partial = (price, percent, breakEven) => ({ partial: { price, percent, breakEven } });
  const base = { kind: 'open', side: 'long', reason: 'signal_open' };
  const cases = [
    ['hold', { type: 'hold' }, null, []],
    ['sin señal', null, LONG, []],
    ['una lista', [{ type: 'long' }], null, []],
    ['tipo desconocido', { type: 'LONG' }, null, []],
    ['cerrar', { type: 'close' }, LONG, [{ kind: 'close', reason: 'signal_close' }]],
    ['cerrar sin posición', { type: 'close' }, null, [{ kind: 'close', reason: 'signal_close' }]],
    ['abrir', { type: 'long' }, null, [base]],
    ['mismo lado', { type: 'long' }, LONG, [base]],
    ['invertir', { type: 'short' }, LONG, [{ kind: 'reverse', side: 'short', reason: 'signal_reverse' }]],
    ['multiplicador', { type: 'long', sizeMultiplier: 1.5 }, null, [{ ...base, size: { multiplier: 1.5 } }]],
    ['multiplicador en texto', { type: 'long', sizeMultiplier: '2' }, null, [{ ...base, size: { multiplier: 2 } }]],
    ['multiplicador no válido', { type: 'long', sizeMultiplier: -2 }, null, [base]],
    ['multiplicador dentro de meta: no cuenta', { type: 'long', meta: { sizeMultiplier: 3 } }, null, [base]],
    ['parcial', { type: 'long', partialTarget: 105, partialPercent: 40 }, null, [{ ...base, ...partial(105, 40, true) }]],
    ['parcial en meta', { type: 'long', meta: { partialTarget: 105, partialPercent: 30, breakEvenAfterPartial: false } }, null,
      [{ ...base, ...partial(105, 30, false) }]],
    ['fuera gana a meta', { type: 'long', partialTarget: 106, meta: { partialTarget: 105, partialPercent: 30 } }, null,
      [{ ...base, ...partial(106, 30, true) }]],
    ['porcentaje fuera de rango', { type: 'long', partialTarget: 105, partialPercent: 100 }, null, [{ ...base, ...partial(105, 50, true) }]],
    ['solo false evita el break-even', { type: 'long', partialTarget: 105, breakEvenAfterPartial: 0 }, null, [{ ...base, ...partial(105, 50, true) }]],
    ['objetivo no válido', { type: 'long', partialTarget: -5, partialPercent: 40 }, null, [base]],
    ['invertir con todo', { type: 'short', sizeMultiplier: 2, partialTarget: 95 }, LONG,
      [{ kind: 'reverse', side: 'short', reason: 'signal_reverse', size: { multiplier: 2 }, ...partial(95, 50, true) }]],
  ];
  for (const [name, signal, position, expected] of cases) {
    assert.deepEqual(legacyToIntents(deepFreeze(signal), position), expected, name);
  }
});

test('los campos del adaptador solo existen para estrategias legacy', () => {
  const intents = legacyToIntents({ type: 'long', sizeMultiplier: 2, partialTarget: 105 }, null);
  assert.deepEqual(codes(reduce(null, intents, SIZING)), ['unknown_field']);
  assert.deepEqual(codes(reduce(null, [open('long', { size: { multiplier: 2 } })], SIZING)), ['invalid_size']);
  const [action] = reduce(null, intents, LEGACY).actions;
  assert.deepEqual(action.size, { usd: 1_000 });
  assert.deepEqual(action.partial, { price: 105, percent: 50, breakEven: true });
});

test('adaptador: no ejecuta código al leer la señal', () => {
  const fail = () => { throw new Error('no debe ejecutarse'); };
  const getter = Object.defineProperty({ type: 'long' }, 'sizeMultiplier', { enumerable: true, get: fail });
  assert.deepEqual(legacyToIntents(getter, null), []);
  assert.deepEqual(legacyToIntents(new Proxy({}, { get: fail, getPrototypeOf: fail, ownKeys: fail }), null), []);
  assert.deepEqual(legacyToIntents({ type: 'long', sizeMultiplier: { valueOf: fail } }, null), [{ kind: 'open', side: 'long', reason: 'signal_open' }]);
});

// --- Igualdad con el motor histórico --------------------------------------------------------

const ENGINE_ACTIONS = {
  none: 'hold', close: 'close', 'close,open': 'reverse',
};

/** Ejecutor mínimo: aplica las acciones al precio de cierre, como el motor. */
function replay(candles, signals, config) {
  const slip = (price, side, isOpen) => {
    if (!config.slippageBps) return price;
    const direction = (side === 'long') === isOpen ? 1 : -1;
    return Number((price * (1 + (direction * (config.slippageBps / 10_000)))).toFixed(8));
  };
  const round = (value, digits) => Number(value.toFixed(digits));
  const feeRate = config.feeBps / 10_000;
  const trades = [];
  const rows = [];
  let position = null;
  let realized = 0;

  const exit = (reason, rawPrice, percent = 100) => {
    const price = slip(rawPrice, position.side, false);
    const { closed, remaining } = percent === 100 ? { closed: position.qty, remaining: 0 } : splitQuantity(position.qty, percent / 100);
    const entryFee = position.entryFee * (percent / 100);
    const gross = (price - position.entryPrice) * (position.side === 'long' ? 1 : -1) * closed;
    const pnl = round(gross - (entryFee + (closed * price * feeRate)), 4) || 0;
    realized += pnl;
    trades.push({ side: position.side, reason, entryPrice: round(position.entryPrice, 6), exitPrice: round(price, 6), qty: round(closed, 8), pnl });
    position = percent === 100 ? null : { ...position, qty: round(remaining, 8), entryFee: round(position.entryFee - entryFee, 6) };
  };

  candles.forEach((candle, index) => {
    if (position && index > position.index) {
      const isLong = position.side === 'long';
      const { partial, takeProfit } = position;
      const [worst, best] = isLong ? [candle.low, candle.high] : [candle.high, candle.low];
      const isPast = (level, price) => level != null && (isLong ? price >= level : price <= level);
      const isStopped = (price) => position.stop != null && (isLong ? price <= position.stop : price >= position.stop);
      const takePartial = (price) => {
        exit('partial_atr', price, partial.percent);
        position.partial = null;
        if (partial.breakEven) position.stop = round(position.entryPrice, 8);
      };
      if (isStopped(candle.open)) exit('stop_loss', candle.open);
      else if (isPast(takeProfit, candle.open)) exit('take_profit', candle.open);
      else if (partial && isPast(partial.price, candle.open)) takePartial(candle.open);
      if (position?.partial && !isStopped(worst) && isPast(partial.price, best)) takePartial(partial.price);
      if (position && isStopped(worst)) exit('stop_loss', position.stop);
      else if (position && isPast(takeProfit, best)) exit('take_profit', takeProfit);
    }

    const result = reduceIntents(position, legacyToIntents(signals[index], position), {
      ...config, contract: 'legacy', price: candle.close, equity: config.sizeUsd + realized,
    });
    const intents = result.actions.map((action) => action.type).join() || result.rejected[0]?.code || 'none';
    rows.push(ENGINE_ACTIONS[intents]
      || { no_position: 'close_skip', same_side: 'skip_same_side', open: `open_${result.actions[0]?.side}` }[intents]
      || intents);
    for (const action of result.actions) {
      if (action.type === 'close') exit(action.reason, candle.close);
      if (action.type === 'open') {
        const entryPrice = slip(candle.close, action.side, true);
        const size = resolveOpenSize(action.size, { price: entryPrice, equity: config.sizeUsd + realized });
        position = {
          side: action.side,
          index,
          entryPrice,
          qty: round(size.qty, 8),
          entryFee: round(size.usd * feeRate, 6),
          stop: resolveLevel('stop', action.stop, action.side, entryPrice),
          takeProfit: resolveLevel('takeProfit', action.takeProfit, action.side, entryPrice),
          partial: action.partial && { ...action.partial },
        };
      }
    }
  });
  if (position) exit('end_of_range', candles[candles.length - 1].close);
  return { trades, rows };
}

test('adaptador y reductor dan las mismas operaciones que el motor histórico', async () => {
  const random = seededRandom(99);
  const pick = (items) => items[Math.floor(random() * items.length)];
  const covered = new Set();

  for (let run = 0; run < 40; run += 1) {
    let price = 100;
    const candles = Array.from({ length: 120 }, (_item, index) => {
      const openPrice = price;
      price = Math.max(5, price * (1 + ((random() - 0.5) * 0.04)));
      return {
        time: index * 60_000,
        closeTime: (index + 1) * 60_000,
        open: openPrice,
        high: Math.max(openPrice, price) * (1 + (random() * 0.01)),
        low: Math.min(openPrice, price) * (1 - (random() * 0.01)),
        close: price,
        volume: 1,
      };
    });
    const signals = candles.map((candle) => {
      const type = pick(['hold', 'hold', 'hold', 'hold', 'long', 'short', 'close', 'raro']);
      const plan = {
        partialTarget: pick([candle.close * (1 + ((random() - 0.5) * 0.04)), '101', null, -1, 1e-9]),
        partialPercent: pick([40, '25', 100, 0, null, 7]),
        breakEvenAfterPartial: pick([true, false, null, 0]),
      };
      return pick([
        { type },
        { type, sizeMultiplier: pick([0.5, 2, '1.5', 0, -1, null, 'x']) },
        { type, ...plan },
        { type, meta: plan },
        { type, partialTarget: plan.partialTarget, meta: plan },
        null,
      ]);
    });
    const config = {
      sizingMode: pick(['usd', 'qty', 'pct_equity']),
      sizeUsd: 500,
      tradeSize: 2,
      pctEquity: pick([10, 100]),
      stopLossPct: pick([null, 1.5]),
      takeProfitPct: pick([null, 2]),
      feeBps: 5,
      slippageBps: pick([0, 3]),
    };
    const engine = await runBacktest({
      ...config,
      source: 'module.exports.evaluate = async (ctx) => ctx.params.signals[ctx.market.candles().length - 1];',
      baseContext: { market: { candles }, params: { signals } },
      leverage: 1,
      timeout: 5_000,
    });
    const { trades, rows } = replay(candles, signals, config);

    assert.deepEqual(rows, engine.signals.map((row) => row.action));
    assert.deepEqual(trades, engine.trades.flatMap(({ side, entryPrice, fills, ...trade }) => (
      (fills ?? [{ ...trade, price: trade.exitPrice }]).map(({ reason, price, qty, pnl }) => ({
        side, reason, entryPrice, exitPrice: price, qty, pnl,
      })))));
    trades.forEach((trade) => covered.add(trade.reason));
    rows.forEach((row) => covered.add(row));
  }
  for (const name of ['partial_atr', 'stop_loss', 'take_profit', 'signal_close', 'signal_reverse', 'close_skip', 'skip_same_side']) {
    assert.ok(covered.has(name), `la prueba no cubre ${name}`);
  }
});

test('si el tope de tamaño no se puede calcular (sin capital), no se abre: falla cerrado', () => {
  const pct = { ...SIZING, sizingMode: 'pct_equity', pctEquity: 10 };
  for (const equity of [undefined, Number.NaN, 0, -5, Number.POSITIVE_INFINITY]) {
    for (const size of [{ usd: 50_000 }, { usd: 1 }, { equityPct: 5 }]) {
      const result = reduce(null, [open('long', { size })], { ...pct, equity });
      assert.deepEqual([types(result), codes(result)], [[], ['no_equity']], `${equity} ${JSON.stringify(size)}`);
    }
  }
  // Una inversión cierra igual y no abre.
  const reversed = reduce(LONG, [reverse('short', { size: { usd: 50_000 } })], { ...pct, equity: Number.NaN });
  assert.deepEqual([types(reversed), codes(reversed)], [['close'], ['no_equity']]);
  // En USD el tope no necesita el capital: sigue igual.
  assert.deepEqual(reduce(null, [open('long', { size: { usd: 50_000 } })], { ...SIZING, equity: Number.NaN }).actions[0].size, { usd: 500 });
});

test('el tamaño que elige la estrategia tiene como tope el configurado, en USD o en % del capital', () => {
  // Por debajo o igual: tal cual.
  assert.deepEqual(reduce(null, [open('long', { size: { usd: 500 } })]).actions[0].size, { usd: 500 });
  assert.deepEqual(reduce(null, [open('long', { size: { equityPct: 50 } })]).actions[0].size, { equityPct: 50 });
  // Por encima: el configurado, anotado.
  for (const size of [{ usd: 50_000 }, { equityPct: 100 }]) {
    const result = reduce(null, [open('long', { size })]);
    assert.deepEqual([result.actions[0].size, codes(result)], [{ usd: 500 }, ['size_above_bot_limit']], JSON.stringify(size));
  }
  const pct = { ...SIZING, sizingMode: 'pct_equity', pctEquity: 10 };
  const result = reduce(null, [open('long', { size: { usd: 300 } })], pct);
  assert.deepEqual([result.actions[0].size, codes(result)], [{ equityPct: 10 }, ['size_above_bot_limit']]);
  assert.deepEqual(reduce(null, [open('long', { size: { usd: 100 } })], pct).actions[0].size, { usd: 100 });
  // Invertir también.
  const reversed = reduce({ side: 'long' }, [{ kind: 'reverse', side: 'short', size: { usd: 9_999 }, reason: 'x' }]);
  assert.deepEqual([reversed.actions.map(({ type }) => type), reversed.actions[1].size], [['close', 'open'], { usd: 500 }]);
  // El multiplicador de legacy no es un tamaño elegido: sigue igual.
  const legacy = reduce(null, legacyToIntents({ type: 'long', sizeMultiplier: 3 }, null), LEGACY);
  assert.deepEqual([legacy.actions[0].size, codes(legacy)], [{ usd: 1_500 }, []]);
});

test('propiedad: ninguna apertura pasa del tamaño configurado, con semilla fija', () => {
  let seed = 4242;
  const random = () => { seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648; return seed / 2_147_483_648; };
  for (let i = 0; i < 1_000; i += 1) {
    const sizing = random() < 0.5
      ? { ...SIZING, sizeUsd: 10 + random() * 990 }
      : { ...SIZING, sizingMode: 'pct_equity', pctEquity: 1 + random() * 99 };
    const size = random() < 0.5 ? { usd: random() * 5_000 + 0.01 } : { equityPct: random() * 99.9 + 0.1 };
    const [action] = reduce(null, [open('long', { size })], sizing).actions;
    if (!action) continue;
    const usdOf = ({ usd, equityPct }) => usd ?? (sizing.equity * equityPct) / 100;
    const cap = sizing.sizingMode === 'usd' ? sizing.sizeUsd : (sizing.equity * sizing.pctEquity) / 100;
    assert.ok(usdOf(action.size) <= cap * (1 + 1e-9), `${JSON.stringify(size)} con ${JSON.stringify(sizing)}`);
  }
});

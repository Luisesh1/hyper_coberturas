/**
 * Intenciones que devuelve una estrategia en cada vela. Las escribe código de
 * usuario: aquí se validan y se copian sin ejecutar nada suyo (ni getters, ni
 * proxies, ni conversiones) y sin lanzar.
 *
 * La lista debe llegar como JSON de tamaño acotado, ya interpretado: aquí se
 * limita cuántas intenciones hay, no cuánto ocupa cada una.
 *
 *   { kind: 'open', side, size?: { usd } | { equityPct }, stop?, takeProfit?, reason }
 *   { kind: 'close', fraction?, reason }            fraction en (0, 1]; sin ella, todo
 *   { kind: 'reverse', side, size?, reason }
 *   { kind: 'protect', stop?, takeProfit?, reason }
 *
 * `equityPct` va de 0 a 100. `stop` y `takeProfit` son precios. Un campo
 * `undefined` es como si no estuviera; `null` no vale, porque es en lo que JSON
 * convierte un NaN. Con `contract: 'legacy'` se admiten además `size.multiplier`
 * y `partial`, que solo escribe legacy-adapter.js.
 */
const { types } = require('node:util');

const MAX_INTENTS = 10;
const MAX_REASON_LENGTH = 300;
const DEFAULT_REASON = 'sin_motivo';

const MESSAGES = {
  invalid_list: 'La estrategia debe devolver una lista de intenciones',
  too_many_intents: `Una vela admite ${MAX_INTENTS} intenciones como máximo: no se aplica ninguna`,
  invalid_intent: 'Cada intención debe ser un objeto simple',
  accessor_field: 'Los campos de una intención deben ser valores, no getters ni setters',
  unknown_kind: 'kind debe ser open, close, reverse o protect',
  unknown_field: 'La intención tiene campos que no corresponden a su tipo',
  invalid_side: 'side debe ser long o short',
  invalid_size: 'size debe ser { usd } mayor que 0 o { equityPct } entre 0 y 100, y dar una cantidad válida',
  invalid_fraction: 'fraction debe ser mayor que 0 y como máximo 1',
  invalid_stop: 'stop debe ser un precio mayor que 0',
  invalid_take_profit: 'takeProfit debe ser un precio mayor que 0',
  invalid_partial: 'La salida parcial no es válida',
  invalid_reason: `reason debe ser un texto de 1 a ${MAX_REASON_LENGTH} caracteres`,
  empty_protection: 'protect necesita stop, takeProfit o ambos',
  no_position: 'No hay una posición abierta sobre la que actuar',
  same_side: 'Ya hay una posición abierta de ese lado',
  opposite_side: 'Hay una posición abierta del lado contrario: usa reverse para invertir',
  invalid_price: 'No hay un precio válido para abrir o proteger',
  no_equity: 'No hay capital disponible para calcular el tamaño',
  stop_wrong_side: 'El stop debe quedar por debajo del precio en un long y por encima en un short',
  size_below_minimum: 'El tamaño no llega al mínimo que admite el mercado',
  size_above_bot_limit: 'La estrategia pidió más que el tamaño configurado: se abre con el configurado, que es el máximo por operación',
  invalid_market_limits: 'Los límites del mercado (decimales y orden mínima) no son válidos',
  invalid_stop_config: 'El stop configurado no es un porcentaje válido: no se abre sin él',
  invalid_take_profit_config: 'El take profit configurado no es un porcentaje válido',
  stop_unreachable: 'El stop configurado daría un precio de 0 o menos: no se abre sin un stop que pueda saltar',
  take_profit_unreachable: 'El take profit configurado daría un precio de 0 o menos',
  not_flat: 'No se abre: aún queda una posición abierta',
  position_unconfirmed: 'No se abre: no se ha podido confirmar que no haya posición',
  close_rejected: 'La bolsa rechazó el cierre: la posición sigue abierta y se vuelve a intentar',
  position_mismatch: 'La posición real no es del lado sobre el que actúa esta acción',
  take_profit_wrong_side: 'El take profit debe quedar por encima del precio en un long y por debajo en un short',
  // Solo del operador de Hyperliquid (live-operator.js).
  open_rejected: 'La bolsa rechazó la apertura: el bot queda sin posición',
  order_unconfirmed: 'No se pudo confirmar si la orden llegó a la bolsa: el bot no abrirá nada hasta saberlo, pero puede cerrar',
  order_unsaved: 'No se envía la orden porque no se pudo guardar su registro',
  bot_halted: 'No se abre: el bot se pausó o se paró mientras tanto',
  protection_failed: 'No se pudo poner el SL/TP en la bolsa: se sigue intentando',
  partial_abandoned: 'La salida parcial se rechazó varias veces y ya no se reintenta: la posición sigue con su SL/TP entero',
};

const FIELDS = {
  open: ['side', 'size', 'stop', 'takeProfit'],
  close: ['fraction'],
  reverse: ['side', 'size'],
  protect: ['stop', 'takeProfit'],
};

const isPositive = (value) => typeof value === 'number' && Number.isFinite(value) && value > 0;
const isSide = (value) => value === 'long' || value === 'short';
const isReason = (value) => typeof value === 'string' && value.length > 0 && value.length <= MAX_REASON_LENGTH;

/** Prototipo de un objeto `{}` de cualquier contexto de vm, o null. */
function isPlainPrototype(prototype) {
  return prototype === null || (!types.isProxy(prototype) && Object.getPrototypeOf(prototype) === null);
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !types.isProxy(value) && !Array.isArray(value)
    && !ArrayBuffer.isView(value) && !types.isAnyArrayBuffer(value) && !types.isBoxedPrimitive(value)
    && isPlainPrototype(Object.getPrototypeOf(value));
}

function isPlainArray(value) {
  if (types.isProxy(value) || !Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  // Array.prototype es a su vez una lista; el de una subclase no.
  return prototype !== null && !types.isProxy(prototype) && Array.isArray(prototype)
    && isPlainPrototype(Object.getPrototypeOf(prototype));
}

/** Campos propios con valor: { fields: Map } o { code } si no se puede leer. */
function readFields(value) {
  if (!isPlainObject(value)) return { code: 'invalid_intent' };
  const fields = new Map();
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!('value' in descriptor)) return { code: 'accessor_field' };
    if (descriptor.value !== undefined) fields.set(key, descriptor.value);
  }
  return { fields };
}

function readSize(value, isLegacy) {
  const { fields, code } = readFields(value);
  if (code) return { code: code === 'accessor_field' ? code : 'invalid_size' };
  const [[key, amount] = []] = fields;
  const isValid = fields.size === 1 && isPositive(amount)
    && (key === 'usd' || (key === 'equityPct' && amount <= 100) || (key === 'multiplier' && isLegacy));
  return isValid ? { value: { [key]: amount } } : { code: 'invalid_size' };
}

/** Plan de salida parcial del contrato legacy. Como en el motor, admite precio 0. */
function readPartial(value) {
  const { fields } = readFields(value);
  const price = fields?.get('price');
  const percent = fields?.get('percent');
  const breakEven = fields?.get('breakEven');
  const isValid = fields?.size === 3 && (isPositive(price) || price === 0)
    && isPositive(percent) && percent < 100 && typeof breakEven === 'boolean';
  return isValid ? { value: { price, percent, breakEven } } : { code: 'invalid_partial' };
}

const readNumber = (isValid, code) => (value) => (isValid(value) ? { value } : { code });

/**
 * Un nivel malo no arrastra al bueno: `protect` aplica el que valga, y `open`
 * puede abrir sin su take profit. Nunca sin el stop que pidió la estrategia.
 */
const isDroppableLevel = (kind, key) => (kind === 'protect' && key === 'stop') || key === 'takeProfit';

const READERS = {
  size: readSize,
  fraction: readNumber((value) => isPositive(value) && value <= 1, 'invalid_fraction'),
  stop: readNumber(isPositive, 'invalid_stop'),
  takeProfit: readNumber(isPositive, 'invalid_take_profit'),
  partial: readPartial,
};

/**
 * Copia en `intent` los campos opcionales. Devuelve el código del primer error
 * que la invalida. Un nivel que no vale y se puede descartar va a `levelCodes`.
 */
function readDetails(intent, fields, isLegacy, levelCodes) {
  const allowed = new Set(['kind', 'reason', ...FIELDS[intent.kind]]);
  const opens = intent.kind === 'open' || intent.kind === 'reverse';
  if (isLegacy && opens) allowed.add('partial');
  for (const key of fields.keys()) if (!allowed.has(key)) return 'unknown_field';

  for (const [key, read] of Object.entries(READERS)) {
    if (!fields.has(key)) continue;
    const { value, code } = read(fields.get(key), isLegacy);
    if (!code) intent[key] = value;
    else if (isDroppableLevel(intent.kind, key)) levelCodes.push(code);
    else return code;
  }
  if (intent.kind === 'protect' && !fields.has('stop') && !fields.has('takeProfit')) return 'empty_protection';
  // Un motivo mal escrito no debe impedir salir ni proteger.
  return opens && !isReason(fields.get('reason')) ? 'invalid_reason' : null;
}

function readIntent(value, isLegacy) {
  const { fields, code } = readFields(value);
  if (code) return { kind: null, intent: null, code };
  const kind = fields.get('kind');
  if (typeof kind !== 'string' || !Object.hasOwn(FIELDS, kind)) return { kind: null, intent: null, code: 'unknown_kind' };

  const reason = fields.get('reason');
  const intent = { kind, reason: isReason(reason) ? reason : DEFAULT_REASON };
  if (FIELDS[kind].includes('side')) {
    if (!isSide(fields.get('side'))) return { kind, intent: null, code: 'invalid_side' };
    intent.side = fields.get('side');
  }
  const levelCodes = [];
  const problem = readDetails(intent, fields, isLegacy, levelCodes);
  // De una inversión con la apertura mal escrita queda la salida: ver reducer.js.
  if (problem && kind !== 'reverse') return { kind, intent: null, code: problem };
  return { kind, intent, code: problem, levelCodes };
}

/**
 * Lee la lista que devolvió la estrategia. Una entrada por intención:
 * { index, kind, intent, code, levelCodes }. `code` null: es válida, salvo los
 * niveles descartados en `levelCodes`. Con `intent` y `code` a la vez es un
 * `reverse` cuya apertura no vale. Si la lista entera no vale hay una sola
 * entrada, con index null.
 */
function readIntents(list, { contract = 'v2' } = {}) {
  const wholeList = (code) => [{ index: null, kind: null, intent: null, code }];
  if (!isPlainArray(list)) return wholeList('invalid_list');
  if (list.length > MAX_INTENTS) return wholeList('too_many_intents');

  const entries = [];
  for (let index = 0; index < list.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(list, index);
    const isAccessor = descriptor && !('value' in descriptor);
    entries.push({
      index,
      ...(isAccessor
        ? { kind: null, intent: null, code: 'accessor_field' }
        : readIntent(descriptor?.value, contract === 'legacy')),
    });
  }
  return entries;
}

module.exports = {
  MAX_INTENTS,
  MAX_REASON_LENGTH,
  MESSAGES,
  isPositive,
  isSide,
  isDroppableLevel,
  readFields,
  readIntents,
};

/**
 * Traduce la señal de una estrategia `evaluate(ctx)` a intenciones, con lo que
 * hace hoy el motor histórico (strategy-engine.core.js). El resultado se reduce
 * con `sizing.contract: 'legacy'`.
 *
 * Recibe la señal ya copiada por JSON, como la deja el motor. No ejecuta código
 * de la estrategia: una señal con getters o que no sea un objeto simple es hold.
 */
const { isPositive, isSide, readFields } = require('./intents');

const DEFAULT_PARTIAL_PERCENT = 50;

/** Number() solo para valores simples: en un objeto llamaría a su valueOf. */
function toNumber(value) {
  return ['number', 'string', 'boolean'].includes(typeof value) ? Number(value) : Number.NaN;
}

function readPartialPlan(fields) {
  const meta = readFields(fields.get('meta')).fields ?? new Map();
  const read = (key) => fields.get(key) ?? meta.get(key);

  const target = toNumber(read('partialTarget'));
  if (!isPositive(target)) return null;
  const percent = toNumber(read('partialPercent'));
  return {
    price: Number(target.toFixed(6)),
    percent: isPositive(percent) && percent < 100 ? percent : DEFAULT_PARTIAL_PERCENT,
    breakEven: read('breakEvenAfterPartial') !== false,
  };
}

/**
 * `close` sin posición y abrir del mismo lado también se emiten: el reductor los
 * rechaza con no_position y same_side, que son los close_skip y skip_same_side
 * de hoy.
 */
function legacyToIntents(signal, position) {
  const { fields } = readFields(signal);
  const type = fields?.get('type');
  if (type === 'close') return [{ kind: 'close', reason: 'signal_close' }];
  if (!isSide(type)) return [];

  const isReverse = Boolean(position) && position.side !== type;
  const multiplier = toNumber(fields.get('sizeMultiplier'));
  const partial = readPartialPlan(fields);
  return [{
    kind: isReverse ? 'reverse' : 'open',
    side: type,
    reason: isReverse ? 'signal_reverse' : 'signal_open',
    ...(isPositive(multiplier) && multiplier !== 1 && { size: { multiplier } }),
    ...(partial && { partial }),
  }];
}

module.exports = { legacyToIntents };

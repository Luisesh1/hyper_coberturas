/**
 * Cuánto puede ocupar lo que devuelve una estrategia `v2` en una vela. Lo aplican
 * igual el histórico y los bots (createBarSession en strategy-engine.core.js); el
 * servidor lo vuelve a mirar con las mismas cifras (schemas.js).
 */
const { MAX_INTENTS } = require('./intents');

const FREEFORM_DEPTH = 8;
const INTENTS_BUDGET = { values: 500, characters: 32_000 };

/** Recorre un valor libre y se detiene al agotar el presupuesto. */
function fits(value, budget, depth = 0) {
  budget.values -= 1;
  if (typeof value === 'string') budget.characters -= value.length;
  if (budget.values < 0 || budget.characters < 0 || depth > FREEFORM_DEPTH) return false;
  if (!value || typeof value !== 'object') return true;
  for (const key in value) {
    budget.characters -= key.length;
    if (!fits(value[key], budget, depth + 1)) return false;
  }
  return true;
}

const fitsIntents = (intents) => fits(intents, { ...INTENTS_BUDGET });

/**
 * Las intenciones de una vela, para el reductor. De una lista demasiado larga basta con
 * que siga siéndolo: él la rechaza entera. Lanza si ocupan demasiado.
 */
function readAnswerIntents(value) {
  const intents = Array.isArray(value) && value.length > MAX_INTENTS + 1 ? value.slice(0, MAX_INTENTS + 1) : value;
  if (!fitsIntents(intents)) {
    const { values, characters } = INTENTS_BUDGET;
    throw new Error(`Las intenciones de una vela ocupan demasiado (máximo ${values} valores, ${characters} caracteres y ${FREEFORM_DEPTH} niveles)`);
  }
  return intents;
}

module.exports = { FREEFORM_DEPTH, fits, fitsIntents, readAnswerIntents };

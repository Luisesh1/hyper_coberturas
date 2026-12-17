import { safeJsonParse, stringifyJson } from '../../../utils/json';

/** El borrador de una estrategia: lo que se escribe, lo que se guarda y si coincide con una versión. */

export function draftFromApi(strategy) {
  return {
    id: strategy.id,
    name: strategy.name,
    description: strategy.description || '',
    assetUniverse: Array.isArray(strategy.assetUniverse) ? strategy.assetUniverse.join(', ') : 'BTC',
    timeframe: strategy.timeframe || '15m',
    defaultParams: stringifyJson(strategy.defaultParams || {}),
    scriptSource: strategy.scriptSource || '',
    isActiveDraft: strategy.isActiveDraft ?? true,
  };
}

export function draftToApi(form) {
  return {
    id: form.id,
    name: form.name.trim(),
    description: form.description,
    assetUniverse: form.assetUniverse.split(',').map((value) => value.trim()).filter(Boolean),
    timeframe: form.timeframe,
    defaultParams: safeJsonParse(form.defaultParams, {}),
    scriptSource: form.scriptSource,
    isActiveDraft: form.isActiveDraft,
  };
}

export function checkDraft(form) {
  const errors = {};
  if (!form.name.trim()) errors.name = 'Escribe un nombre';
  try { JSON.parse(form.defaultParams); } catch { errors.defaultParams = 'El JSON no es válido'; }
  if (!form.scriptSource.includes('module.exports')) errors.scriptSource = 'El código debe exportar una función con module.exports';
  return errors;
}

const sorted = (value) => {
  if (Array.isArray(value)) return value.map(sorted);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sorted(value[key])]));
  return value;
};
export const sameJson = (a, b) => JSON.stringify(sorted(a ?? {})) === JSON.stringify(sorted(b ?? {}));

/** Los indicadores propios de la versión que hoy tienen otro código, o ya no existen. */
export const changedIndicators = (version, indicators) => (version.indicators || [])
  .filter(({ slug, scriptSource }) => indicators.find((item) => item.slug === slug)?.scriptSource !== scriptSource)
  .map(({ slug }) => slug);

/** Si `form` ejecuta lo mismo que `version` (con su código completo). */
export function matchesVersion(form, version, indicators) {
  return form.scriptSource === version.scriptSource
    && sameJson(safeJsonParse(form.defaultParams, null), version.params)
    && changedIndicators(version, indicators).length === 0;
}

/** Lo que se ejecuta: cambiar el nombre o la descripción no invalida un cálculo. */
export const runKey = (form) => JSON.stringify([form.scriptSource, form.defaultParams, form.assetUniverse, form.timeframe]);

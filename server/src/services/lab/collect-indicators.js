const strategyEngine = require('../strategy-engine.service');

const MAX_SOURCE_LENGTH = 150_000; // una estrategia real ocupa unas decenas de miles

/**
 * Slugs literales que usa el código, o null si su propio texto no deja saberlo.
 * Lo analiza el ejecutor aislado. Si no puede, lanza: ver analyzeIndicatorUsage.
 */
async function findUsedSlugs(source) {
  return source.length > MAX_SOURCE_LENGTH ? null : strategyEngine.analyzeIndicatorUsage(source);
}

/** Copia de los indicadores de `used`, ordenados por slug; todos si `used` es null. */
function selectIndicators(used, userIndicators) {
  const slugs = used && new Set(used);
  return userIndicators
    .filter(({ slug }) => !slugs || slugs.has(slug))
    .map(({ slug, scriptSource }) => ({ slug, scriptSource }))
    .sort((a, b) => (a.slug < b.slug ? -1 : 1));
}

/**
 * Los indicadores que usa `source`; todos si hay duda. Los slugs que no están en
 * `userIndicators` se omiten: avisar de ellos es cosa de quien guarda.
 */
async function collectIndicators(source, userIndicators) {
  return selectIndicators(await findUsedSlugs(source), userIndicators);
}

module.exports = { collectIndicators, findUsedSlugs, selectIndicators };

/** Postgres no admite \0 en un texto, ni tampoco medio emoji (surrogate suelto) en un jsonb. */
function cleanText(value) {
  return typeof value === 'string' ? value.toWellFormed().replaceAll('\0', '') : value;
}

/** Como JSON.stringify, con los textos y las claves limpios. */
function toCleanJson(value) {
  return JSON.stringify(value, (_key, item) => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return cleanText(item);
    if (Object.keys(item).every((key) => cleanText(key) === key)) return item;
    return Object.fromEntries(Object.entries(item).map(([key, entry]) => [cleanText(key), entry]));
  });
}

module.exports = { cleanText, toCleanJson };

/** Postgres no admite \0 en un texto, ni tampoco medio emoji (surrogate suelto) en un jsonb. */
function cleanText(value) {
  return typeof value === 'string' ? value.toWellFormed().replaceAll('\0', '') : value;
}

function toCleanJson(value) {
  return JSON.stringify(value, (_key, item) => cleanText(item));
}

module.exports = { cleanText, toCleanJson };

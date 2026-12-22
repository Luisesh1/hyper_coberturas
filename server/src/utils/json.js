/**
 * Lee un valor JSON tal como llega de Postgres o de una entrada: si ya es un
 * objeto (columnas jsonb) se devuelve tal cual; si es texto se parsea; si falta
 * o no es JSON válido se devuelve `fallback`. Nunca lanza.
 *
 * Ojo: el texto 'null' es JSON válido y devuelve null, no `fallback`.
 */
function parseJson(value, fallback = null) {
  if (value == null) return fallback;
  if (typeof value === 'object') return value;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

module.exports = { parseJson };

/**
 * Tamaño de lo que se devuelve al agente. Todo resultado cabe en MAX_RESULT_BYTES: los
 * textos sueltos se recortan, y el código y las listas se leen por páginas.
 */
const MAX_RESULT_BYTES = 64 * 1024;
const PAGE_BYTES = 24 * 1024;

const sizeOf = (value) => Buffer.byteLength(JSON.stringify(value) ?? '');

/** Un texto corto, o su principio. */
function clip(text, max) {
  if (typeof text !== 'string' || text.length <= max) return text ?? null;
  return `${text.slice(0, max).toWellFormed()}…`;
}

/** El valor tal cual si cabe; si no, dice que falta y enseña el principio de su JSON. */
function fit(value, maxBytes) {
  const json = JSON.stringify(value) ?? 'null';
  const bytes = Buffer.byteLength(json);
  if (bytes <= maxBytes) return value ?? null;
  return { truncated: true, bytes, preview: clip(json, Math.min(500, Math.floor(maxBytes / 8))) };
}

/** Una página de un texto largo. `nextCursor`: por dónde seguir, o null. */
function pageText(text, cursor = 0) {
  let part = text.slice(cursor, cursor + PAGE_BYTES);
  while (sizeOf(part) > PAGE_BYTES) part = part.slice(0, Math.floor(part.length / 2));
  // No parte un emoji en dos.
  if (part.length > 1 && cursor + part.length < text.length && /[\uD800-\uDBFF]$/.test(part)) part = part.slice(0, -1);
  const end = cursor + part.length;
  return { text: part, totalChars: text.length, nextCursor: end < text.length ? end : null };
}

/** Las filas que caben desde `cursor`, siempre una por lo menos. `present` ha de acotar cada una. */
function pageItems(list, cursor = 0, present = (item) => item) {
  const items = [];
  let bytes = 0;
  let next = cursor;
  while (next < list.length) {
    const item = present(list[next]);
    bytes += sizeOf(item) + 1;
    if (items.length && bytes > PAGE_BYTES) break;
    items.push(item);
    next += 1;
  }
  return { items, total: list.length, nextCursor: next < list.length ? next : null };
}

/** Como pageItems para una página ya leída, de mayor a menor id: `nextCursor` es un id. */
function pageById(page, present) {
  const { items, nextCursor } = pageItems(page.items, 0, present);
  return { items, nextCursor: nextCursor === null ? page.nextCursor : page.items[nextCursor - 1].id };
}

module.exports = { MAX_RESULT_BYTES, clip, fit, pageById, pageItems, pageText };

/** Huella corta de un texto, para saber si dos son el mismo. No sirve para nada más. */
export function digest(text) {
  let hash = 5381;
  for (let i = 0; i < text.length; i += 1) hash = ((hash * 33) ^ text.charCodeAt(i)) >>> 0;
  return `${text.length}-${hash.toString(36)}`;
}

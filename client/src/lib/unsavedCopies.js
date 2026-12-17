import { readSession } from '../services/sessionStore';

/**
 * Copias en este navegador de lo que se escribe y aún no se ha guardado: la sesión
 * puede caducar en cualquier momento. Van por usuario y por sitio (`scope`:
 * «estrategia:7», «bot:nuevo»). Cada pestaña escribe la suya; las demás se ofrecen.
 */
const PREFIX = 'hl_unsaved:';
const MAX_COPIES = 3;
// Nada de esto debería estar en un código ni en unos parámetros. Si lo está, no se copia.
const SECRET = /(?:^|[^0-9a-z])(?:0x)?[0-9a-f]{64}(?![0-9a-z])|(?:private_?key|secret|mnemonic|seed_?phrase|password|api_?key)\\?["']?\s*[:=]\s*\\?["'`][^"'`\\]/i;

export const currentUserId = () => { const { user } = readSession(); return user?.id ?? user?.userId ?? null; };
const keyOf = (userId, scope) => `${PREFIX}${userId}:${scope}`;

export function readCopies(userId, scope) {
  if (userId === null) return [];
  try {
    const list = JSON.parse(localStorage.getItem(keyOf(userId, scope)));
    return Array.isArray(list) ? list.filter((copy) => copy?.id && copy.form && typeof copy.form === 'object') : [];
  } catch {
    return [];
  }
}

/** Devuelve si se ha podido guardar. `makeRoom()` libera sitio y dice si vale la pena reintentar. */
export function writeCopy(userId, scope, copy, makeRoom = () => false) {
  if (userId === null || SECRET.test(JSON.stringify(copy.form))) return false;
  const list = [copy, ...readCopies(userId, scope).filter(({ id }) => id !== copy.id)].slice(0, MAX_COPIES);
  for (;;) {
    try {
      localStorage.setItem(keyOf(userId, scope), JSON.stringify(list));
      return true;
    } catch {
      if (!makeRoom()) return false;
    }
  }
}

export function removeCopy(userId, scope, id) {
  if (userId === null) return;
  try {
    const rest = readCopies(userId, scope).filter((copy) => copy.id !== id);
    if (rest.length) localStorage.setItem(keyOf(userId, scope), JSON.stringify(rest));
    else localStorage.removeItem(keyOf(userId, scope));
  } catch { /* sin acceso al navegador no había nada que quitar */ }
}

// Pantallas con cambios sin guardar ahora mismo, para preguntar antes de cerrar la sesión.
const unsaved = new Set();
export function markUnsaved() {
  const mark = {};
  unsaved.add(mark);
  return () => unsaved.delete(mark);
}
export const hasUnsaved = () => unsaved.size > 0;

import { useCallback, useEffect, useState } from 'react';
import { currentUserId } from '../lib/unsavedCopies';

const PREFIX = 'draft:';

const keyFor = (userId, scope) => (userId == null || !scope ? null : `${PREFIX}${userId}:${scope}`);

function read(key, initial) {
  if (!key) return initial;
  try {
    const raw = sessionStorage.getItem(key);
    return raw == null ? initial : { ...initial, ...JSON.parse(raw) };
  } catch {
    return initial;
  }
}

/**
 * Un borrador de formulario en `sessionStorage`, de esta persona y esta pestaña: si la sesión
 * caduca a mitad (un 401 cierra la sesión) y vuelve a entrar, lo escrito sigue ahí. `clear()`
 * al terminar o al cancelar a propósito. Solo para textos sin secretos.
 *
 * Devuelve `[value, setValue, clear]`, como useState. `value` es un objeto.
 */
export function useSessionDraft(scope, initial) {
  const [key] = useState(() => keyFor(currentUserId(), scope));
  const [value, setValue] = useState(() => read(key, initial));
  useEffect(() => {
    if (!key) return;
    try { sessionStorage.setItem(key, JSON.stringify(value)); } catch { /* sin sitio: no pasa nada */ }
  }, [key, value]);
  const clear = useCallback(() => {
    if (!key) return;
    try { sessionStorage.removeItem(key); } catch { /* nada */ }
  }, [key]);
  return [value, setValue, clear];
}

import { useCallback, useEffect, useRef } from 'react';
import { useBlocker } from 'react-router-dom';
import { markUnsaved } from '../lib/unsavedCopies';

const ALLOW_MS = 1_000;

/**
 * Pregunta antes de salir con cambios sin guardar: enlaces, menú, botón «atrás»
 * y cierre de la pestaña. Solo puede haber uno montado a la vez (lo pide el router).
 *
 * `isInside(location)`: destinos en los que los cambios siguen vivos y no hay que preguntar.
 * `onLeave`: al confirmar que se descartan.
 * Devuelve las props de `ConfirmDialog` y `allow(fn)`, para navegar sin preguntar
 * cuando lo que hay en pantalla ya se ha guardado.
 */
export function useLeaveGuard({ when, message, isInside, onLeave }) {
  const isAllowed = useRef(false);
  const latest = useRef({});
  latest.current = { when, isInside, onLeave };

  const blocker = useBlocker(useCallback(({ nextLocation }) => {
    if (isAllowed.current) {
      isAllowed.current = false;
      return false;
    }
    return latest.current.when && !latest.current.isInside?.(nextLocation);
  }, []));

  useEffect(() => {
    if (!when) return undefined;
    const unmark = markUnsaved(); // para «Cerrar sesión»
    const warn = (event) => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    return () => { unmark(); window.removeEventListener('beforeunload', warn); };
  }, [when]);

  const allow = useCallback((navigate) => {
    // Volver atrás no es inmediato: el permiso dura hasta la siguiente navegación.
    isAllowed.current = true;
    setTimeout(() => { isAllowed.current = false; }, ALLOW_MS);
    navigate();
  }, []);

  const dialog = {
    open: blocker.state === 'blocked',
    title: 'Hay cambios sin guardar',
    message,
    confirmLabel: 'Descartar',
    cancelLabel: 'Seguir aquí',
    onConfirm: () => {
      latest.current.onLeave?.();
      blocker.proceed?.();
    },
    onCancel: () => blocker.reset?.(),
  };
  return { dialog, allow };
}

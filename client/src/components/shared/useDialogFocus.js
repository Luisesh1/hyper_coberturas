import { useCallback, useEffect } from 'react';

const FOCUSABLE = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

/**
 * Foco de un diálogo: al abrirse entra en él, Tab no sale y al cerrarse vuelve
 * al control que lo abrió. Devuelve el `onKeyDown` del contenedor (`ref`).
 */
export function useDialogFocus(ref, open = true) {
  useEffect(() => {
    if (!open) return undefined;
    const trigger = document.activeElement;
    const first = ref.current?.querySelector(FOCUSABLE);
    (first || ref.current)?.focus();

    return () => {
      if (trigger && typeof trigger.focus === 'function' && document.contains(trigger)) {
        trigger.focus();
      }
    };
  }, [ref, open]);

  return useCallback((event) => {
    if (event.key !== 'Tab') return;

    // Sin filtro de visibilidad a propósito: el selector ya descarta disabled y
    // type="hidden", y offsetParent es siempre null bajo jsdom, lo que dejaría
    // la lista en un único elemento y el trap girando sobre sí mismo.
    const focusables = Array.from(ref.current?.querySelectorAll(FOCUSABLE) || []);
    if (!focusables.length) return;

    const first = focusables[0];
    const last = focusables[focusables.length - 1];

    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }, [ref]);
}

import { useCallback, useEffect, useRef } from 'react';
import { useOptionalNotifications } from '../../../context/NotificationsContext';
import { useDialogFocus } from '../useDialogFocus';
import styles from './ModalShell.module.css';

// El de ModalShell.module.css: ahí la hoja pasa a ocupar el ancho desde abajo.
const PHONE = '(max-width: 640px)';

/**
 * Cáscara compartida de todos los diálogos del orquestador.
 *
 * Resuelve una sola vez lo que antes estaba copiado en cada modal: Escape,
 * click fuera, role/aria, focus trap, bloqueo del scroll del body y
 * devolución del foco al disparador.
 *
 * El lenguaje visual es el de UnifiedLpWizard; ver
 * docs/superpowers/specs/2026-08-05-modales-orquestador-design.md
 */
export default function ModalShell({
  eyebrow,
  title,
  desc,
  headerActions,
  footer,
  children,
  size = 'md',
  variant = 'center',
  stacked = false,
  onClose,
  closeDisabled = false,
  ariaLabel,
  className = '',
  bodyClassName = '',
}) {
  const dialogRef = useRef(null);

  const requestClose = useCallback(() => {
    if (closeDisabled) return;
    onClose?.();
  }, [closeDisabled, onClose]);

  // Escape cierra, salvo mientras una acción en curso lo bloquee.
  useEffect(() => {
    function handleKeyDown(event) {
      if (event.key === 'Escape') {
        event.stopPropagation();
        requestClose();
      }
    }
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [requestClose]);

  // Bloqueo del scroll del body. Guardamos el valor previo en vez de asumir
  // '' porque puede haber otro modal apilado que ya lo había fijado.
  useEffect(() => {
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.body.style.overflow = previous; };
  }, []);

  // Una hoja en el teléfono sube hasta arriba y los avisos de éxito que ya había le tapaban
  // el título: al abrirla se quitan. Los de error se quedan: pueden explicar por qué se
  // abre. Los demás diálogos (coberturas, LP, opciones) y la pantalla grande no los tocan.
  const notifications = useOptionalNotifications();
  const atOpen = useRef({ notifications, clears: variant === 'sheet' && window.matchMedia?.(PHONE).matches === true });
  useEffect(() => {
    const { notifications: api, clears } = atOpen.current;
    if (!clears || !api) return;
    const { notifications: shown = [], removeNotification } = api;
    shown.filter(({ type }) => type === 'success' || type === 'info').forEach(({ id }) => removeNotification(id));
  }, []);

  const handleDialogKeyDown = useDialogFocus(dialogRef);

  const isDrawer = variant === 'drawer';
  // 'sheet': en el teléfono sube desde abajo, a todo el ancho; en pantalla grande, como 'center'.
  const isSheet = variant === 'sheet';
  const overlayClass = [
    styles.overlay,
    isDrawer ? styles.overlayDrawer : '',
    isSheet ? styles.overlaySheet : '',
    stacked ? styles.overlayStacked : '',
  ].filter(Boolean).join(' ');
  const surfaceClass = [
    isDrawer ? styles.drawer : styles.modal,
    isDrawer ? '' : styles[`size_${size}`],
    isSheet ? styles.sheet : '',
    className,
  ].filter(Boolean).join(' ');

  return (
    <div
      className={overlayClass}
      onClick={requestClose}
      data-testid="modal-overlay"
    >
      <div
        ref={dialogRef}
        className={surfaceClass}
        onClick={(event) => event.stopPropagation()}
        onKeyDown={handleDialogKeyDown}
        role="dialog"
        aria-modal="true"
        aria-label={ariaLabel || (typeof title === 'string' ? title : undefined)}
        tabIndex={-1}
      >
        <header className={styles.header}>
          <div className={styles.headerText}>
            {eyebrow && <span className={styles.eyebrow}>{eyebrow}</span>}
            {title && <h2 className={styles.title}>{title}</h2>}
            {desc && <p className={styles.desc}>{desc}</p>}
          </div>
          <div className={styles.headerActions}>
            {headerActions}
            <button
              type="button"
              className={styles.closeBtn}
              onClick={requestClose}
              disabled={closeDisabled}
              // "Cerrar diálogo" y no "Cerrar": varios modales tienen además un
              // botón "Cerrar" en el pie, y dos controles con el mismo nombre
              // accesible dentro del mismo diálogo son indistinguibles con
              // lector de pantalla.
              aria-label="Cerrar diálogo"
            >
              ✕
            </button>
          </div>
        </header>

        <div className={`${styles.body} ${bodyClassName}`.trim()}>{children}</div>

        {footer && <footer className={styles.footer}>{footer}</footer>}
      </div>
    </div>
  );
}

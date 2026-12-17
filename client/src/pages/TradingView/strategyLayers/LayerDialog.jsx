import { useRef } from 'react';
import { useDialogFocus } from '../../../components/shared/useDialogFocus';
import { CloseIcon } from '../components/icons';
import sheet from '../components/MobileChrome.module.css';
import styles from './strategyLayers.module.css';

/** Diálogo en escritorio y hoja inferior en el teléfono. El foco entra, no sale con Tab y vuelve al cerrarse. */
export default function LayerDialog({ title, mobile = false, onClose, children }) {
  const ref = useRef(null);
  const trapTab = useDialogFocus(ref);
  const onKeyDown = (event) => {
    if (event.key === 'Escape') {
      event.stopPropagation(); // la tarjeta de una operación también se cierra con Esc
      onClose();
      return;
    }
    trapTab(event);
  };
  const dialog = { ref, role: 'dialog', 'aria-modal': true, 'aria-label': title, tabIndex: -1, onKeyDown };

  if (mobile) {
    return (
      <div className={sheet.sheetLayer}>
        <button type="button" className={sheet.scrim} onClick={onClose} aria-hidden="true" tabIndex={-1} />
        <section {...dialog} className={`${sheet.sheet} ${styles.focusable}`}>
          <div className={sheet.grabber} aria-hidden="true" />
          <header className={sheet.sheetHeader}>
            <h2 className={sheet.sheetTitle}>{title}</h2>
            <button type="button" className={sheet.sheetAction} onClick={onClose}>Listo</button>
          </header>
          <div className={`${sheet.sheetBody} ${styles.mobile}`}>{children}</div>
        </section>
      </div>
    );
  }
  return (
    <div className={styles.backdrop} onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <section {...dialog} className={`${styles.dialog} ${styles.focusable}`}>
        <header className={styles.header}>
          <h2 className={styles.title}>{title}</h2>
          <button type="button" className={styles.close} aria-label="Cerrar" onClick={onClose}><CloseIcon size={18} /></button>
        </header>
        <div className={styles.body}>{children}</div>
      </section>
    </div>
  );
}

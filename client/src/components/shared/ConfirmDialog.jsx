/**
 * ConfirmDialog.jsx — Reusable confirmation modal for destructive actions
 */
import { useEffect, useCallback, useRef } from 'react';
import { useDialogFocus } from './useDialogFocus';
import styles from './ConfirmDialog.module.css';

export function ConfirmDialog({ open, title, message, confirmLabel = 'Confirmar', cancelLabel = 'Cancelar', variant = 'danger', onConfirm, onCancel }) {
  const dialogRef = useRef(null);
  const trapFocus = useDialogFocus(dialogRef, Boolean(open));
  const handleKeyDown = useCallback((e) => {
    if (e.key === 'Escape') onCancel?.();
  }, [onCancel]);

  useEffect(() => {
    if (open) {
      document.addEventListener('keydown', handleKeyDown);
      return () => document.removeEventListener('keydown', handleKeyDown);
    }
  }, [open, handleKeyDown]);

  if (!open) return null;

  return (
    <div className={styles.overlay} onClick={onCancel} role="dialog" aria-modal="true" aria-label={title}>
      <div ref={dialogRef} className={styles.dialog} onClick={(e) => e.stopPropagation()} onKeyDown={trapFocus} tabIndex={-1}>
        <div className={styles.header}>
          <span className={styles.icon} aria-hidden="true">{variant === 'danger' ? '⚠' : 'ℹ'}</span>
          <span className={styles.title}>{title}</span>
        </div>
        {message && <p className={styles.message}>{message}</p>}
        <div className={styles.actions}>
          <button type="button" className={styles.cancelBtn} onClick={onCancel}>{cancelLabel}</button>
          <button type="button" className={`${styles.confirmBtn} ${styles[variant]}`} onClick={onConfirm}>{confirmLabel}</button>
        </div>
      </div>
    </div>
  );
}

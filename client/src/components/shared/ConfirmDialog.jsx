/**
 * ConfirmDialog.jsx — Reusable confirmation modal for destructive actions
 */
import { useEffect, useCallback, useRef, useState } from 'react';
import { useDialogFocus } from './useDialogFocus';
import { PasswordField } from './PasswordField';
import styles from './ConfirmDialog.module.css';

/**
 * `askPassword`: pide además la contraseña de la persona (lo que compromete dinero real);
 * `onConfirm(password)` y no se puede confirmar sin escribirla.
 */
export function ConfirmDialog({ open, title, message, confirmLabel = 'Confirmar', cancelLabel = 'Cancelar', variant = 'danger', askPassword = false, onConfirm, onCancel }) {
  const dialogRef = useRef(null);
  const [password, setPassword] = useState('');
  useEffect(() => { if (!open) setPassword(''); }, [open]);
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
        <form
          className={styles.form}
          onSubmit={(event) => { event.preventDefault(); if (!askPassword || password) onConfirm?.(askPassword ? password : undefined); }}
        >
          {askPassword && <PasswordField value={password} onChange={setPassword} />}
          <div className={styles.actions}>
            <button type="button" className={styles.cancelBtn} onClick={onCancel}>{cancelLabel}</button>
            <button type="submit" className={`${styles.confirmBtn} ${styles[variant]}`} disabled={askPassword && !password}>{confirmLabel}</button>
          </div>
        </form>
      </div>
    </div>
  );
}

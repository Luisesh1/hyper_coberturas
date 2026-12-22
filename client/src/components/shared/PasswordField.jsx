import { useId } from 'react';
import styles from './PasswordField.module.css';

export const PASSWORD_REQUIRED = 'Escribe tu contraseña para confirmarlo';

/**
 * La contraseña de la persona, otra vez, para lo que compromete dinero real (aprobar el
 * paso a real, activar un bot, escribir una excepción). Se envía en esa petición y no
 * se guarda en ningún sitio: nunca en un borrador.
 */
export function PasswordField({ value, onChange, error = null, label = 'Tu contraseña' }) {
  const id = useId();
  const note = `${id}-note`;
  return (
    <div className={styles.field}>
      <label htmlFor={id}>{label}</label>
      <input
        id={id} type="password" autoComplete="current-password" value={value}
        onChange={(event) => onChange(event.target.value)} aria-invalid={error ? true : undefined} aria-describedby={note}
      />
      <small id={note} className={error ? styles.error : styles.hint}>{error || 'Para confirmar que eres tú. No se guarda.'}</small>
    </div>
  );
}

/** Si el fallo es de la contraseña (falta, no es o demasiados intentos). */
export const isPasswordError = (error) => typeof error?.code === 'string' && error.code.startsWith('PASSWORD_');

import { useId } from 'react';
import styles from './ReasonedAction.module.css';

/**
 * Botón que, si no se puede usar, dice por qué debajo: en una pantalla táctil
 * no hay ratón con el que descubrir un `title`.
 */
export function ReasonedAction({ reason = null, disabled = false, className = '', children, ...rest }) {
  const id = useId();
  return (
    <span className={styles.wrapper}>
      <button type="button" className={`btn ${styles.button} ${className}`} disabled={disabled || Boolean(reason)} aria-describedby={reason ? id : undefined} {...rest}>
        {children}
      </button>
      {reason && <span id={id} className={styles.reason}>{reason}</span>}
    </span>
  );
}

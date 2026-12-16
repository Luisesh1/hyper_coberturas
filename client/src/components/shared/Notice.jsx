import styles from './Notice.module.css';

const ICONS = { warn: '⚠', error: '⚠', info: 'ℹ', ok: '✓' };

/** Aviso que se queda en la pantalla, con su motivo y lo que se puede hacer. */
export function Notice({ tone = 'info', role, actions, children }) {
  return (
    <div className={`${styles.notice} ${styles[tone]}`} role={role}>
      <span className={styles.icon} aria-hidden="true">{ICONS[tone]}</span>
      <div className={styles.body}>
        <div>{children}</div>
        {actions && <div className={styles.actions}>{actions}</div>}
      </div>
    </div>
  );
}

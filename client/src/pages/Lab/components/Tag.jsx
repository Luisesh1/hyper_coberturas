import styles from '../Lab.module.css';

/** `tone`: ok, warn, bad, info o real. La palabra dice siempre lo mismo que el color. */
export function Tag({ tone = 'idle', children }) {
  return <span className={`${styles.tag} ${styles[`tag_${tone}`] || ''}`}>{children}</span>;
}

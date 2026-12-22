import styles from './HedgePanel.module.css';

/** Selector Long / Short del formulario de cobertura. */
export function DirectionToggle({ isLong, onChange }) {
  return (
    <div className={styles.directionBar}>
      <button
        type="button"
        className={`${styles.dirBtn} ${isLong ? styles.dirBtnLongActive : styles.dirBtnInactive}`}
        onClick={() => onChange('long')}
      >
        ▲ Long
      </button>
      <button
        type="button"
        className={`${styles.dirBtn} ${!isLong ? styles.dirBtnShortActive : styles.dirBtnInactive}`}
        onClick={() => onChange('short')}
      >
        ▼ Short
      </button>
    </div>
  );
}

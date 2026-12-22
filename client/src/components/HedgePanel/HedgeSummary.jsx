import styles from './HedgePanel.module.css';

/** Resumen de la cobertura que se va a crear. */
export function HedgeSummary({ isLong, leverage, entryPrice, exitPrice, notional, margin }) {
  return (
    <div className={isLong ? styles.summaryLong : styles.summary}>
      <div className={styles.summaryTitle}>Resumen</div>
      <div className={styles.summaryGrid}>
        <div className={styles.summaryItem}>
          <span className={styles.summaryLabel}>Tipo</span>
          <span className={styles.summaryVal}>{isLong ? 'LONG' : 'SHORT'} Isolated {leverage}x</span>
        </div>
        <div className={styles.summaryItem}>
          <span className={styles.summaryLabel}>Activa cuando</span>
          <span className={`${styles.summaryVal} ${isLong ? styles.triggerUp : styles.triggerDown}`}>
            {isLong ? '≥' : '≤'} ${Number(entryPrice).toLocaleString()}
          </span>
        </div>
        <div className={styles.summaryItem}>
          <span className={styles.summaryLabel}>Cierra SL cuando</span>
          <span className={`${styles.summaryVal} ${isLong ? styles.triggerDown : styles.triggerUp}`}>
            {isLong ? '≤' : '≥'} ${Number(exitPrice).toLocaleString()}
          </span>
        </div>
        <div className={styles.summaryItem}>
          <span className={styles.summaryLabel}>Nocional</span>
          <span className={styles.summaryVal}>${notional.toLocaleString('en-US', { maximumFractionDigits: 2 })}</span>
        </div>
        <div className={styles.summaryItem}>
          <span className={styles.summaryLabel}>Margen</span>
          <span className={styles.summaryVal}>${margin.toLocaleString('en-US', { maximumFractionDigits: 2 })}</span>
        </div>
        <div className={styles.summaryItem}>
          <span className={styles.summaryLabel}>Rango</span>
          <span className={styles.summaryVal}>
            ${Number(isLong ? exitPrice : entryPrice).toLocaleString()} — ${Number(isLong ? entryPrice : exitPrice).toLocaleString()}
          </span>
        </div>
      </div>
    </div>
  );
}

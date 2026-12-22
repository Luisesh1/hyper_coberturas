import styles from './HedgePanel.module.css';

/** Cantidad de la cobertura, en USDC o en el activo, con su equivalente en el activo. */
export function SizeField({ asset, denomination, onDenominationChange, size, onSizeChange, sizeInAsset }) {
  const inUsdc = denomination === 'USDC';
  return (
    <div className={styles.field}>
      <label className={styles.label}>Cantidad ({denomination})</label>
      <div className={styles.segmented}>
        {['USDC', asset].map((d) => (
          <button key={d} type="button"
            className={`${styles.segBtn} ${denomination === d ? styles.segActive : ''}`}
            onClick={() => onDenominationChange(d)}>
            {d}
          </button>
        ))}
      </div>
      <input
        className={styles.input}
        type="number"
        step={inUsdc ? '0.01' : '0.0001'}
        min={inUsdc ? '0.01' : '0.0001'}
        placeholder={inUsdc ? 'ej: 500' : 'ej: 0.01'}
        value={size}
        onChange={(e) => onSizeChange(e.target.value)}
        required
      />
      {inUsdc && sizeInAsset > 0 && (
        <span className={styles.fieldHint}>≈ {sizeInAsset.toFixed(6)} {asset}</span>
      )}
    </div>
  );
}

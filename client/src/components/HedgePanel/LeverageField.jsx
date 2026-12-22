import styles from './HedgePanel.module.css';

const PRESETS = [1, 2, 5, 10, 20, 50];

/** Apalancamiento isolated: deslizador de 1x a 50x y atajos. */
export function LeverageField({ leverage, onChange, isLong }) {
  return (
    <div className={styles.field}>
      <div className={styles.labelRow}>
        <label className={styles.label}>Apalancamiento</label>
        <span className={isLong ? styles.leverageValLong : styles.leverageVal}>{leverage}x Isolated</span>
      </div>
      <input type="range" min="1" max="50" value={leverage}
        onChange={(e) => onChange(Number(e.target.value))}
        className={isLong ? styles.sliderLong : styles.slider} />
      <div className={styles.presets}>
        {PRESETS.map((v) => (
          <button key={v} type="button"
            className={`${styles.preset} ${leverage === v ? (isLong ? styles.presetActiveLong : styles.presetActive) : ''}`}
            onClick={() => onChange(v)}>{v}x</button>
        ))}
      </div>
    </div>
  );
}

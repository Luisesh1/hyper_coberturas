import styles from '../Lab.module.css';

/** Elegir qué se ve. `options`: `[{ id, label }]`. */
export function Segment({ label, options, value, onChange }) {
  return (
    <div className={styles.segment} role="group" aria-label={label}>
      {options.map((option) => (
        <button key={option.id} type="button" aria-pressed={option.id === value} onClick={() => onChange(option.id)}>{option.label}</button>
      ))}
    </div>
  );
}

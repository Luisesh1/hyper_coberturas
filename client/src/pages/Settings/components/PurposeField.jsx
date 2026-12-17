import { HEDGE_ACCOUNT_REASON, purposeLabel } from '../../../utils/accountPurpose';
import styles from './PurposeField.module.css';

const OPTIONS = [
  { value: 'bots', hint: 'Solo operan tus bots. A mano solo podrás cerrar o reducir. La cuenta no puede tener posiciones ni órdenes abiertas.' },
  { value: 'hedge', hint: 'Coberturas, protecciones y trading manual.' },
  { value: null, hint: 'Decídelo más tarde. Quedará asignada con lo primero que la use.' },
];

/** `value`: 'bots', 'hedge', null (sin asignar) o undefined (sin elegir). */
export function PurposeField({ value, onChange, disabled = false }) {
  return (
    <fieldset className={styles.fieldset} disabled={disabled}>
      <legend className={styles.legend}>¿Para qué la usarás?</legend>
      {OPTIONS.map((option) => (
        <label key={String(option.value)} className={`${styles.option} ${value === option.value ? styles.selected : ''}`}>
          <input type="radio" name="purpose" checked={value === option.value} onChange={() => onChange(option.value)} />
          <span className={styles.text}>
            <strong>{purposeLabel(option.value)}</strong>
            <small>{option.hint}</small>
          </span>
        </label>
      ))}
      <p className={styles.reason}>{HEDGE_ACCOUNT_REASON}</p>
    </fieldset>
  );
}

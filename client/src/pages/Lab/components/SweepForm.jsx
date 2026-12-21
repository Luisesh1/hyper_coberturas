import { Notice } from '../../../components/shared/Notice';
import { formatPeriod } from '../lib/labFormat';
import { countCombinations } from '../lib/sweep';
import ui from '../Lab.module.css';
import { Field } from './Field';
import { Option } from './Option';
import styles from './SweepForm.module.css';

const valueLabel = (value) => (value === true ? 'Sí' : value === false ? 'No' : String(value));

/**
 * Qué se varía en un barrido o walk-forward. `info`: lo que da getSweepParams.
 * `value`: el formulario de blankSweep. `split`: el periodo útil y el reservado
 * (reservedSplit), o null si aún no se sabe. `kind`: 'sweep' o 'walk_forward'.
 */
export function SweepForm({ info, kind, value, onChange, errors = {}, split, windows, trainPct, onWindows, onTrainPct }) {
  const schema = info.params || {};
  const names = Object.keys(schema);
  const set = (name, patch) => onChange({ ...value, [name]: { ...value[name], ...patch } });
  const toggleValue = (name, option) => {
    const { values } = value[name];
    set(name, { values: values.some((item) => item === option) ? values.filter((item) => item !== option) : [...values, option] });
  };
  const total = countCombinations(value);
  const runs = kind === 'walk_forward' && total ? total * (Number(windows) || 0) : total;

  if (!names.length) {
    return <Notice tone="info">Esta versión no tiene parámetros que se puedan variar{info.contract === 'legacy' ? ' (en una estrategia antigua, solo números y sí/no)' : ''}.</Notice>;
  }
  const what = kind === 'walk_forward' ? 'El walk-forward' : 'El barrido';
  return (
    <div className={ui.stack}>
      <Notice tone="info">
        <strong>El último {info.reservedPct} % del periodo queda reservado.</strong>{' '}
        {split ? `${what} usa ${formatPeriod(split.usable.from, split.usable.to)} y no toca ${formatPeriod(split.reserved.from, split.reserved.to)}.` : `${what} no lo usa.`}{' '}
        Así luego puedes comprobar la combinación que elijas con precios que no ha visto.
      </Notice>
      <fieldset className={ui.stack} style={{ border: 0, margin: 0, padding: 0, minWidth: 0 }}>
        <legend className={ui.legend}>Qué parámetros variar</legend>
        {names.map((name) => {
          const spec = schema[name];
          const item = value[name];
          const error = errors[`ranges.${name}`];
          const options = spec.type === 'boolean' ? [true, false] : spec.options;
          return (
            <div key={name} className={styles.param}>
              <Option type="checkbox" checked={item.on} onChange={(event) => set(name, { on: event.target.checked })} title={`Variar ${name}`} text={spec.label || describeSpec(spec)} />
              {item.on && (options ? (
                <div className={ui.stack}>
                  <div className={styles.chips} role="group" aria-label={`Valores de ${name}`}>
                    {options.map((option) => (
                      <button key={String(option)} type="button" className={styles.chip} aria-pressed={item.values.includes(option)} onClick={() => toggleValue(name, option)}>{valueLabel(option)}</button>
                    ))}
                  </div>
                  {error && <span className={ui.error} role="alert">{error}</span>}
                </div>
              ) : (
                <div className={ui.stack}>
                  <div className={styles.range}>
                    <Field label="Desde"><input type="number" inputMode="decimal" aria-label={`${name}: desde`} value={item.from} onChange={(event) => set(name, { from: event.target.value })} /></Field>
                    <Field label="Hasta"><input type="number" inputMode="decimal" aria-label={`${name}: hasta`} value={item.to} onChange={(event) => set(name, { to: event.target.value })} /></Field>
                    <Field label="Paso"><input type="number" inputMode="decimal" aria-label={`${name}: paso`} value={item.step} onChange={(event) => set(name, { step: event.target.value })} /></Field>
                  </div>
                  {error && <span className={ui.error} role="alert">{error}</span>}
                </div>
              ))}
            </div>
          );
        })}
      </fieldset>
      {kind === 'walk_forward' && (
        <div className={ui.stack}>
          <div className={styles.windows}>
            <Field label="Ventanas" error={errors.windows} hint="De 1 a 12">
              <input type="number" inputMode="numeric" min={1} max={12} value={windows} onChange={(event) => onWindows(event.target.value)} />
            </Field>
            <Field label="Entrenamiento (%)" error={errors.trainPct} hint="De 50 a 90">
              <input type="number" inputMode="numeric" min={50} max={90} value={trainPct} onChange={(event) => onTrainPct(event.target.value)} />
            </Field>
          </div>
          <p className={ui.muted}>Cada ventana elige la combinación con más beneficio neto en su entrenamiento y la prueba en el tramo siguiente. Solo se enseña el resultado de esas pruebas.</p>
        </div>
      )}
      <p role="status" className={errors.sweep ? ui.error : ui.muted}>
        {errors.sweep || (total === null ? 'Completa los valores para contar las combinaciones.' : (
          <><span className={styles.count}>{total} {total === 1 ? 'combinación' : 'combinaciones'}</span> de {info.maxCombinations} como máximo{kind === 'walk_forward' && runs ? ` · ${runs} pruebas de entrenamiento` : ''}.</>
        ))}
      </p>
    </div>
  );
}

function describeSpec(spec) {
  const limits = [spec.min !== undefined && `desde ${spec.min}`, spec.max !== undefined && `hasta ${spec.max}`].filter(Boolean).join(' ');
  const type = { integer: 'Número entero', number: 'Número', boolean: 'Sí o no', choice: 'Opción' }[spec.type] || spec.type;
  return [type, limits].filter(Boolean).join(', ');
}

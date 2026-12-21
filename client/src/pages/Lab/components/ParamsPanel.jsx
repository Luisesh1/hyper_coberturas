import { useEffect, useRef, useState } from 'react';
import { CodeEditor } from '../../../components/shared/CodeEditor';
import { parseJsonObject } from '../../../components/Backtesting/backtesting-utils';
import ui from '../Lab.module.css';
import styles from './ParamsPanel.module.css';
import { SchemaParams } from './SchemaParams';

const isEditable = (value) => ['number', 'string', 'boolean'].includes(typeof value);

/**
 * Los parámetros del código, uno a uno; los que no son un simple valor, en el JSON.
 * `value`: texto JSON. Con `schema` (los `params` que declara una estrategia v2), el
 * formulario sale de ahí: tipo, rango y valor inicial.
 */
export function ParamsPanel({ value, onChange, error, schema, title = 'Parámetros', hint = 'Los valores con los que trabaja el código.' }) {
  const params = parseJsonObject(value, {});
  const entries = schema ? [] : Object.entries(params).filter(([, item]) => isEditable(item));
  const write = (next) => onChange(JSON.stringify(next, null, 2));
  const set = (key, next) => write({ ...params, [key]: next });
  const drop = (names) => write(Object.fromEntries(Object.entries(params).filter(([key]) => !names.includes(key))));
  return (
    <section>
      <h2 className={ui.cardTitle}>{title}</h2>
      <p className={ui.muted}>{hint}</p>
      {schema && <SchemaParams schema={schema} values={params} onSet={set} onDrop={drop} />}
      {entries.map(([key, item]) => (
        <label key={key} className={styles.param}>
          <span>{key}</span>
          {typeof item === 'boolean'
            ? <input type="checkbox" checked={item} onChange={(event) => set(key, event.target.checked)} />
            : <ParamInput value={item} onCommit={(next) => set(key, next)} />}
        </label>
      ))}
      {!schema && !entries.length && !error && <p className={styles.none}>El código no tiene parámetros sueltos.</p>}
      {error && <p className={ui.error} role="alert">{error}</p>}
      <details className={ui.details} open={error ? true : undefined}>
        <summary>Editar como JSON</summary>
        <CodeEditor label={`${title} (JSON)`} value={value} onChange={onChange} minHeight="100px" maxHeight="260px" />
      </details>
    </section>
  );
}

/** Un número a medio escribir («1.», «-») no cambia el parámetro hasta que es un número. */
function ParamInput({ value, onCommit }) {
  const isNumber = typeof value === 'number';
  const [text, setText] = useState(String(value));
  const isSame = isNumber ? text.trim() !== '' && Number(text) === value : text === value;
  const isPartial = isNumber && (text.trim() === '' || !Number.isFinite(Number(text)));
  // El valor cambió por fuera (se abrió una versión, se editó el JSON).
  const last = useRef(value);
  useEffect(() => {
    if (last.current !== value && !isSame) setText(String(value));
    last.current = value;
  }, [value, isSame]);
  const handleChange = ({ target }) => {
    setText(target.value);
    if (!isNumber) onCommit(target.value);
    else if (target.value.trim() !== '' && Number.isFinite(Number(target.value))) onCommit(Number(target.value));
  };
  return (
    <input
      className={ui.input} inputMode={isNumber ? 'decimal' : undefined} aria-invalid={isPartial || undefined}
      value={text} onChange={handleChange} onBlur={() => { if (isPartial) setText(String(value)); }}
    />
  );
}

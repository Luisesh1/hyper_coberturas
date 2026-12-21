import { useEffect, useId, useRef, useState } from 'react';
import { Notice } from '../../../components/shared/Notice';
import styles from './ParamsPanel.module.css';
import ui from '../Lab.module.css';

const format = (value) => (typeof value === 'number' ? value.toLocaleString('es-ES', { maximumFractionDigits: 8 }) : String(value));
// Lo que se escribe en un campo no agrupa miles: «10.000» se volvería a leer como 10.
const toText = (value) => (typeof value === 'number' ? value.toLocaleString('es-ES', { maximumFractionDigits: 8, useGrouping: false }) : String(value));

/** El mismo motivo que da el motor (contract/params.js checkParam), o null. */
export function checkParam({ type, min, max, options }, value) {
  if (type === 'boolean') return typeof value === 'boolean' ? null : 'Debe ser sí o no';
  if (type === 'choice') return options.includes(value) ? null : `Debe ser una de: ${options.join(', ')}`;
  if (typeof value !== 'number' || !Number.isFinite(value)) return 'Debe ser un número';
  if (type === 'integer' && !Number.isInteger(value)) return 'Debe ser un número entero';
  if (min !== undefined && value < min) return `Debe ser ${format(min)} como mínimo`;
  if (max !== undefined && value > max) return `Debe ser ${format(max)} como máximo`;
  return null;
}

/** «Entero de 2 a 100 · inicial 9». */
function describeParam(definition) {
  const { type, min, max } = definition;
  const initial = `inicial ${type === 'boolean' ? (definition.default ? 'sí' : 'no') : format(definition.default)}`;
  if (type !== 'number' && type !== 'integer') return initial;
  const what = type === 'integer' ? 'Entero' : 'Número';
  let range = what;
  if (min !== undefined && max !== undefined) range = `${type === 'integer' ? 'Entero de' : 'De'} ${format(min)} a ${format(max)}`;
  else if (min !== undefined) range = `${what} desde ${format(min)}`;
  else if (max !== undefined) range = `${what} hasta ${format(max)}`;
  return `${range} · ${initial}`;
}

/**
 * Formulario de lo que declara el código en `params`. `values`: lo guardado;
 * lo que falta toma su `default`. `onSet(nombre, valor)` solo recibe valores que
 * valen; `onDrop(nombres)` quita los que el código ya no declara.
 */
export function SchemaParams({ schema, values, onSet, onDrop }) {
  const entries = Object.entries(schema);
  const stale = Object.keys(values).filter((name) => !Object.hasOwn(schema, name));
  return (
    <>
      {entries.map(([name, definition]) => (
        <SchemaParam key={name} name={name} definition={definition} value={values[name] === undefined ? definition.default : values[name]} onSet={(next) => onSet(name, next)} />
      ))}
      {!entries.length && <p className={styles.none}>El código no declara parámetros.</p>}
      {stale.length > 0 && (
        <Notice tone="warn" actions={<button type="button" className="btn btn-secondary" onClick={() => onDrop(stale)}>Quitarlos</button>}>
          El código ya no tiene estos parámetros: {stale.join(', ')}. Con ellos no se puede guardar una versión.
        </Notice>
      )}
    </>
  );
}

function SchemaParam({ name, definition, value, onSet }) {
  const noteId = useId();
  const [note, setNote] = useState(null); // lo que se escribió y no valía
  const saved = checkParam(definition, value);
  const message = note || (saved && `El valor guardado (${toText(value)}) no vale: ${saved.charAt(0).toLowerCase()}${saved.slice(1)}`);
  const label = (
    <span className={styles.name}>
      <b>{name}</b>
      <small>{describeParam(definition)}</small>
    </span>
  );
  const describedBy = message ? noteId : undefined;
  let control;
  if (definition.type === 'boolean') {
    control = <input type="checkbox" checked={value === true} aria-describedby={describedBy} onChange={(event) => onSet(event.target.checked)} />;
  } else if (definition.type === 'choice') {
    const index = definition.options.indexOf(value);
    control = (
      <select className={ui.input} value={index === -1 ? '' : String(definition.options[index])} aria-describedby={describedBy} aria-invalid={saved ? true : undefined}
        onChange={(event) => onSet(definition.options.find((option) => String(option) === event.target.value))}
      >
        {index === -1 && <option value="" disabled>{format(value)}</option>}
        {definition.options.map((option) => <option key={String(option)} value={String(option)}>{String(option)}</option>)}
      </select>
    );
  } else {
    control = <NumberInput definition={definition} value={value} describedBy={describedBy} isInvalid={Boolean(message)} onSet={onSet} onNote={setNote} />;
  }
  return (
    <div className={styles.item}>
      <label className={styles.param}>{label}{control}</label>
      {message && <p id={noteId} className={ui.error}>{message}</p>}
    </div>
  );
}

/** Un número a medio escribir no se guarda; al salir del campo vuelve al último que valía. */
function NumberInput({ definition, value, describedBy, isInvalid, onSet, onNote }) {
  const [text, setText] = useState(toText(value));
  const problem = useRef(null);
  // El valor cambió por fuera (se abrió una versión, se editó el JSON).
  const last = useRef(value);
  useEffect(() => {
    if (last.current !== value) setText(toText(value));
    last.current = value;
  }, [value]);
  const handleChange = ({ target }) => {
    setText(target.value);
    const raw = target.value.trim().replace(',', '.');
    const next = raw === '' || !/^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(raw) ? Number.NaN : Number(raw);
    problem.current = checkParam(definition, next);
    onNote(problem.current);
    if (!problem.current) {
      last.current = next;
      onSet(next);
    }
  };
  const handleBlur = () => {
    if (!problem.current) return;
    onNote(`${problem.current}: se queda en ${toText(value)}`);
    problem.current = null;
    setText(toText(value));
  };
  return (
    <input
      className={ui.input} inputMode={definition.type === 'integer' ? 'numeric' : 'decimal'} value={text}
      aria-invalid={isInvalid || undefined} aria-describedby={describedBy} onChange={handleChange} onBlur={handleBlur}
    />
  );
}

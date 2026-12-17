import { cloneElement, useId } from 'react';
import ui from '../Lab.module.css';

/** Un campo con su etiqueta y, si está mal, el motivo leído junto a él. */
export function Field({ label, hint, error, children }) {
  const id = useId();
  const note = error || hint;
  return (
    <label className={ui.field}>
      <span>{label}</span>
      {cloneElement(children, { className: ui.input, 'aria-invalid': error ? true : undefined, 'aria-describedby': note ? id : undefined })}
      {note && <span id={id} className={error ? ui.error : ui.muted}>{note}</span>}
    </label>
  );
}

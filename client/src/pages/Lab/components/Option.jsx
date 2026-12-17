import ui from '../Lab.module.css';

/** Una opción con explicación: casilla o botón de radio en una zona cómoda de tocar. */
export function Option({ title, text, checked, ...input }) {
  return (
    <label className={`${ui.option} ${checked ? ui.optionOn : ''}`}>
      <input checked={checked} {...input} />
      <span><b>{title}</b>{text && <small>{text}</small>}</span>
    </label>
  );
}

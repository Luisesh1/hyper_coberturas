import { Notice } from './Notice';

/** Lo guardado cambió desde otro sitio: se elige con qué quedarse. `title`: qué se guardó. */
export function SaveConflict({ title, disabled, onLoadSaved, onKeepMine }) {
  return (
    <Notice
      tone="warn" role="alert"
      actions={(
        <>
          <button type="button" className="btn btn-secondary" onClick={onLoadSaved} disabled={disabled}>Cargar lo guardado</button>
          <button type="button" className="btn btn-secondary" onClick={onKeepMine} disabled={disabled}>Guardar lo mío</button>
        </>
      )}
    >
      <strong>{title}</strong> después de abrirlo aquí, así que no se ha guardado lo tuyo. Si cargas lo guardado, lo que has escrito aquí se podrá recuperar.
    </Notice>
  );
}

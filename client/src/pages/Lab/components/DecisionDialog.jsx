import { useState } from 'react';
import ModalShell from '../../../components/shared/ModalShell/ModalShell';
import { Notice } from '../../../components/shared/Notice';
import { describeLabError, fieldErrors } from '../lib/labErrors';
import ui from '../Lab.module.css';
import { Field } from './Field';
import { Option } from './Option';

const CHOICES = [
  ['continuar', 'Seguir con esta versión', 'Merece más pruebas o ponerla a operar.'],
  ['descartar', 'Descartarla', 'No se borra: queda señalada en el árbol de versiones.'],
];

// Espacios y caracteres que no se ven no explican nada; el servidor tampoco los cuenta.
const UNSEEN = /[\s\p{C}\p{Z}\p{M}\p{Default_Ignorable_Code_Point}\u2800]/gu;

/** Deja escrito qué se decidió y por qué. `initial`: `{ versionId, experimentIds }`. */
export function DecisionDialog({ versions, experiments, initial, onSubmit, onClose }) {
  const [versionId, setVersionId] = useState(Number(initial.versionId));
  const [decision, setDecision] = useState(null);
  const [reason, setReason] = useState('');
  const [picked, setPicked] = useState(initial.experimentIds || []);
  const [errors, setErrors] = useState({});
  const [error, setError] = useState(null);
  const [isSending, setIsSending] = useState(false);
  const own = experiments.filter((item) => item.versionId === versionId && item.status === 'completed');

  const handleSubmit = async (event) => {
    event.preventDefault();
    const problems = {
      ...(!decision && { decision: 'Elige una de las dos' }),
      ...(reason.replace(UNSEEN, '').length < 3 && { reason: 'Explica por qué, aunque sea en pocas palabras' }),
    };
    setErrors(problems);
    if (Object.keys(problems).length) return;
    setIsSending(true);
    setError(null);
    try {
      await onSubmit({ versionId, decision, reason: reason.trim(), experimentIds: picked.filter((id) => own.some((item) => item.id === id)) });
    } catch (err) {
      setErrors(fieldErrors(err));
      setError(err);
      setIsSending(false);
    }
  };

  return (
    <ModalShell
      size="sm" title="Anotar decisión" onClose={onClose} closeDisabled={isSending}
      footer={(
        <>
          <button type="button" className="btn btn-ghost" onClick={onClose} disabled={isSending}>Cancelar</button>
          <button type="submit" form="decision" className="btn btn-primary" disabled={isSending}>{isSending ? 'Guardando…' : error ? 'Reintentar' : 'Guardar decisión'}</button>
        </>
      )}
    >
      <form id="decision" className={ui.stack} onSubmit={handleSubmit} noValidate>
        <p className={ui.muted}>Queda en el historial y no se puede cambiar después.</p>
        <Field label="Versión" error={errors.versionId}>
          <select value={versionId} onChange={(event) => setVersionId(Number(event.target.value))}>
            {versions.map(({ id, number, changeNote }) => <option key={id} value={id}>v{number}{changeNote ? ` · ${changeNote.slice(0, 60)}` : ''}</option>)}
          </select>
        </Field>
        <div className={ui.stack} role="radiogroup" aria-label="Qué decides">
          {CHOICES.map(([id, title, text]) => (
            <Option
              key={id} type="radio" name="decision" title={title} text={text} checked={decision === id}
              onChange={() => { setDecision(id); setErrors(({ decision: _removed, ...rest }) => rest); }}
            />
          ))}
          {errors.decision && <p className={ui.error} role="alert">{errors.decision}</p>}
        </div>
        <Field label="¿Por qué?" error={errors.reason}>
          <textarea rows={3} maxLength={2000} value={reason} onChange={(event) => setReason(event.target.value)} placeholder="Gana menos, pero cae la mitad" />
        </Field>
        {own.length > 0 && (
          <details className={ui.details} open={picked.length > 0}>
            <summary>Pruebas en las que te basas</summary>
            <div className={ui.detailsBody}>
              {own.slice(0, 50).map(({ id, hypothesis }) => (
                <Option
                  key={id} type="checkbox" title={`Prueba ${id}`} text={hypothesis} checked={picked.includes(id)}
                  onChange={() => setPicked((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]))}
                />
              ))}
            </div>
          </details>
        )}
        {error && <Notice tone="error" role="alert">No se ha guardado: {describeLabError(error)}<div>Lo que has escrito sigue aquí.</div></Notice>}
      </form>
    </ModalShell>
  );
}

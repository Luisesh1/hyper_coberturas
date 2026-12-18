import { useState } from 'react';
import ModalShell from '../../../components/shared/ModalShell/ModalShell';
import { Notice } from '../../../components/shared/Notice';
import { describeLabError } from '../lib/labErrors';
import ui from '../../../styles/modal-controls.module.css';
import styles from './SaveVersionDialog.module.css';

const MAX_NOTE = 500; // el mismo que el servidor

/** `onSubmit` guarda o lanza. La nota vive fuera: cerrar el diálogo no la pierde. */
export function SaveVersionDialog({ strategyName, isDirty, note, onNoteChange, onSubmit, onClose }) {
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState('');

  const handleSubmit = async (e) => {
    e.preventDefault();
    setIsSaving(true);
    setError('');
    try {
      await onSubmit();
    } catch (err) {
      setError(describeLabError(err));
      setIsSaving(false);
    }
  };

  return (
    <ModalShell
      size="sm"
      title="Guardar versión"
      onClose={onClose}
      closeDisabled={isSaving}
      footer={(
        <>
          <button type="button" className={`btn btn-ghost ${styles.action}`} onClick={onClose} disabled={isSaving}>Cancelar</button>
          <button type="submit" form="save-version" className={`btn btn-primary ${styles.action}`} disabled={isSaving}>
            {isSaving ? 'Comprobando y guardando…' : error ? 'Reintentar' : 'Guardar versión'}
          </button>
        </>
      )}
    >
      <form id="save-version" className={styles.form} onSubmit={handleSubmit}>
        <p className={styles.hint}>
          Se guardan el código, los parámetros y los indicadores de «{strategyName}» tal como están ahora. Una versión ya no se puede cambiar.
          {isDirty && ' Antes se guardarán los cambios que tienes sin guardar.'}
        </p>
        <label className={ui.field}>
          <span className={ui.fieldLabel}>¿Qué cambia? (opcional)</span>
          <textarea rows={3} maxLength={MAX_NOTE} value={note} onChange={(e) => onNoteChange(e.target.value)} placeholder="Stop más amplio" disabled={isSaving} />
        </label>
        {error && <Notice tone="error" role="alert">{error}<div>Tu texto sigue aquí.</div></Notice>}
      </form>
    </ModalShell>
  );
}

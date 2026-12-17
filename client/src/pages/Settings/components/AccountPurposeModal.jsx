import { useState } from 'react';
import ModalShell from '../../../components/shared/ModalShell/ModalShell';
import { Notice } from '../../../components/shared/Notice';
import { settingsApi } from '../../../services/api';
import { PurposeField } from './PurposeField';
import styles from './AccountFormModal.module.css';

/** Cambia el uso de una cuenta. Si el servidor se niega, el motivo queda en el diálogo. */
export function AccountPurposeModal({ account, onClose, onSaved, onFailed }) {
  const current = account.purpose ?? null;
  const [purpose, setPurpose] = useState(current);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  async function handleSave() {
    setSaving(true);
    setError('');
    try {
      await settingsApi.setHyperliquidAccountPurpose(account.id, purpose);
      await onSaved(purpose);
    } catch (err) {
      setError(err.message);
      setSaving(false);
      onFailed?.(); // sin respuesta, el cambio pudo quedar hecho
    }
  }

  return (
    <ModalShell
      size="sm"
      title={current ? `Uso de «${account.alias}»` : `¿Para qué es «${account.alias}»?`}
      onClose={onClose}
      closeDisabled={saving}
      footer={(
        <>
          <button type="button" className={`btn btn-ghost ${styles.action}`} onClick={onClose} disabled={saving}>Cancelar</button>
          <button type="button" className={`btn btn-primary ${styles.action}`} onClick={handleSave} disabled={saving || purpose === current}>
            {saving ? 'Comprobando…' : 'Guardar uso'}
          </button>
        </>
      )}
    >
      <PurposeField value={purpose} onChange={(value) => { setPurpose(value); setError(''); }} disabled={saving} />
      {current && (
        <p className={styles.hint}>
          Solo se puede cambiar si la cuenta no tiene coberturas, protecciones, orquestadores ni bots sin archivar,
          ni posiciones u órdenes abiertas.
        </p>
      )}
      {error && <Notice tone="error" role="alert">{error}</Notice>}
    </ModalShell>
  );
}

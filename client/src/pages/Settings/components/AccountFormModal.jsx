import { useState } from 'react';
import ModalShell from '../../../components/shared/ModalShell/ModalShell';
import { Notice } from '../../../components/shared/Notice';
import { settingsApi } from '../../../services/api';
import { useTradingContext } from '../../../context/TradingContext';
import ui from '../../../styles/modal-controls.module.css';
import { PurposeField } from './PurposeField';
import styles from './AccountFormModal.module.css';

const FORM_ID = 'hyperliquid-account-form';

export function AccountFormModal({ account, onClose, onSaved }) {
  const { addNotification } = useTradingContext();
  const isEdit = Boolean(account);
  const [initial] = useState(() => ({
    alias: account?.alias || '', address: account?.address || '', privateKey: '', isDefault: account?.isDefault || false, purpose: undefined,
  }));
  const [form, setForm] = useState(initial);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [askDiscard, setAskDiscard] = useState(false);

  const isDirty = Object.keys(initial).some((key) => form[key] !== initial[key]);

  function update(field, value) {
    setForm((prev) => ({ ...prev, [field]: value }));
    setError('');
  }

  // Cerrar sin querer (Escape, toque fuera) no debe perder lo escrito.
  function handleClose() {
    if (!isDirty) onClose();
    else setAskDiscard((asking) => !asking);
  }

  async function handleSubmit(e) {
    e.preventDefault();
    const alias = form.alias.trim();
    const address = form.address.trim();
    const privateKey = form.privateKey.trim();
    if (!alias || !address || (!isEdit && !privateKey)) {
      setError(isEdit ? 'Escribe el nombre y la wallet.' : 'Escribe el nombre, la wallet y la clave privada.');
      return;
    }
    if (!isEdit && form.purpose === undefined) {
      setError('Elige para qué usarás la cuenta.');
      return;
    }

    setSaving(true);
    setError('');
    try {
      if (isEdit) {
        await settingsApi.updateHyperliquidAccount(account.id, {
          alias, address, privateKey: privateKey || undefined, isDefault: form.isDefault,
        });
      } else {
        await settingsApi.createHyperliquidAccount({
          alias, address, privateKey, isDefault: form.isDefault, purpose: form.purpose,
        });
      }
      addNotification('success', isEdit ? 'Cuenta actualizada' : 'Cuenta creada');
      await onSaved();
    } catch (err) {
      setError(err.message);
      setSaving(false);
    }
  }

  return (
    <ModalShell
      size="sm"
      title={isEdit ? 'Editar cuenta' : 'Nueva cuenta'}
      onClose={handleClose}
      closeDisabled={saving}
      footer={askDiscard ? (
        <div className={styles.discard} role="alert">
          <span>¿Descartar lo que has escrito?</span>
          <button type="button" className={`btn btn-danger ${styles.action}`} onClick={onClose}>Descartar</button>
          <button type="button" className={`btn btn-secondary ${styles.action}`} onClick={() => setAskDiscard(false)}>Seguir editando</button>
        </div>
      ) : (
        <>
          <button type="button" className={`btn btn-ghost ${styles.action}`} onClick={handleClose} disabled={saving}>Cancelar</button>
          <button type="submit" form={FORM_ID} className={`btn btn-primary ${styles.action}`} disabled={saving}>
            {saving ? 'Guardando…' : isEdit ? 'Guardar' : 'Crear cuenta'}
          </button>
        </>
      )}
    >
      <form id={FORM_ID} className={styles.form} onSubmit={handleSubmit} noValidate>
        <label className={ui.field}>
          <span className={ui.fieldLabel}>Nombre</span>
          <input type="text" placeholder="Bots ETH" value={form.alias} onChange={(e) => update('alias', e.target.value)} autoComplete="off" />
        </label>
        <label className={ui.field}>
          <span className={ui.fieldLabel}>Wallet</span>
          <input type="text" placeholder="0x…" value={form.address} onChange={(e) => update('address', e.target.value)} autoComplete="off" autoCapitalize="off" spellCheck={false} />
        </label>
        <div className={ui.field}>
          <label className={ui.fieldLabel} htmlFor={`${FORM_ID}-key`}>Clave privada</label>
          <input
            id={`${FORM_ID}-key`}
            type="password"
            placeholder="0x…"
            value={form.privateKey}
            onChange={(e) => update('privateKey', e.target.value)}
            autoComplete="off"
          />
          {isEdit && <span className={styles.hint}>Déjala vacía para mantener la actual.</span>}
        </div>
        <label className={styles.checkboxRow}>
          <input type="checkbox" checked={form.isDefault} onChange={(e) => update('isDefault', e.target.checked)} />
          <span>Usar como cuenta predeterminada</span>
        </label>
        {!isEdit && <PurposeField value={form.purpose} onChange={(value) => update('purpose', value)} disabled={saving} />}
      </form>
      {error && <Notice tone="error" role="alert">{error}</Notice>}
    </ModalShell>
  );
}

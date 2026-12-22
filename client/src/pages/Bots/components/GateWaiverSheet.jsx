import { useState } from 'react';
import { useSessionDraft } from '../../../hooks/useSessionDraft';
import { Link } from 'react-router-dom';
import ModalShell from '../../../components/shared/ModalShell/ModalShell';
import { Notice } from '../../../components/shared/Notice';
import { PASSWORD_REQUIRED, PasswordField } from '../../../components/shared/PasswordField';
import { GateList } from '../../Lab/components/GateList';
import { MIN_WAIVER, failedAccount, visibleLength, waivableMissing, waiverProblem } from '../../Lab/lib/deploy';
import styles from './GateWaiverSheet.module.css';

const ACCOUNTS = '/config?section=accounts';

/**
 * Crear o activar un bot real que no cumple los requisitos para operar con dinero
 * real. Dice cuáles faltan y por qué. Si falla el de cuenta no hay excepción posible:
 * se dice cómo arreglarlo. Si solo faltan la prueba o la sombra, la persona puede
 * seguir escribiendo el motivo (al menos MIN_WAIVER caracteres), que queda anotado, y
 * su contraseña otra vez (no se guarda en el borrador). `onSubmit(reason, password)`
 * devuelve si se hizo; si no, se enseña `error` (el motivo del fallo) en la hoja.
 */
export function GateWaiverSheet({ block, asset, botId = null, error = '', onSubmit, onClose }) {
  // El motivo sobrevive a que caduque la sesión a mitad (un 401 la cierra).
  const [draft, setDraft, clearDraft] = useSessionDraft(`waiver:${block.kind}:${botId ?? 'nuevo'}:${asset}`, { reason: '' }); // de cada bot, el suyo
  const { reason } = draft;
  const setReason = (text) => setDraft({ reason: text });
  const close = () => { clearDraft(); onClose(); };
  const [problem, setProblem] = useState(null);
  const [password, setPassword] = useState('');
  const [passwordProblem, setPasswordProblem] = useState(null);
  const [failed, setFailed] = useState(false);
  const [isSending, setIsSending] = useState(false);
  const account = failedAccount(block.gates);
  const missing = waivableMissing(block.gates);
  const verb = block.kind === 'create' ? 'Crear' : 'Activar';
  const canWaive = !account && missing.length > 0;

  const submit = async (event) => {
    event.preventDefault();
    const issue = waiverProblem(reason);
    setProblem(issue);
    setPasswordProblem(password ? null : PASSWORD_REQUIRED);
    if (issue || !password) return;
    setIsSending(true);
    setFailed(false);
    const done = await onSubmit(reason.trim(), password);
    if (done) clearDraft();
    else {
      setPassword('');
      setFailed(true);
      setIsSending(false);
    }
  };

  return (
    <ModalShell
      size="sm" variant="sheet" title={`${verb} sin cumplir los requisitos`} onClose={close} closeDisabled={isSending}
      footer={canWaive ? (
        <>
          <button type="button" className="btn btn-ghost" onClick={close} disabled={isSending}>Cancelar</button>
          <button type="submit" form="gate-waiver" className="btn btn-primary" disabled={isSending}>{isSending ? 'Enviando…' : `${verb} con excepción`}</button>
        </>
      ) : <button type="button" className="btn btn-secondary" onClick={close}>Cerrar</button>}
    >
      <form id="gate-waiver" className={styles.stack} onSubmit={submit} noValidate>
        <p>Este bot operaría con dinero real. Antes tiene que haberse probado esta misma versión, en {asset}, con precios pasados y en sombra.</p>
        <GateList gates={block.gates} asset={asset} waived={canWaive && !waiverProblem(reason)} />
        {account && (
          <Notice tone="error">
            {account.detail} Este requisito no admite excepción.
            {account.detail?.includes('«Bots»') && <> Ve a <Link to={ACCOUNTS}>Cuentas</Link>.</>}
          </Notice>
        )}
        {canWaive && (
          <>
            <Notice tone="warn">Vas a saltarte requisitos que protegen tu dinero. Queda anotado con tu nombre y el motivo, para esta versión, activo y temporalidad.</Notice>
            <Notice tone="warn">
              Desde aquí no se fijan máximos: el bot podrá cambiar de tamaño y apalancamiento y no se parará por pérdidas del día.
              Para tener máximos, pásalo a real desde el Laboratorio, en Despliegue.
            </Notice>
            <label className={styles.field}>
              <span>Motivo (obligatorio)</span>
              <textarea rows={3} value={reason} onChange={(event) => { setReason(event.target.value); setProblem(null); }} aria-describedby="gate-waiver-count" />
              <small id="gate-waiver-count" className={problem ? styles.error : styles.hint}>
                {problem || `${visibleLength(reason)} de ${MIN_WAIVER} caracteres como mínimo. Por qué no esperas a cumplirlos.`}
              </small>
            </label>
            <PasswordField value={password} onChange={(text) => { setPassword(text); setPasswordProblem(null); }} error={passwordProblem} />
            {failed && error && <p className={styles.error} role="alert">⚠ {error}</p>}
          </>
        )}
      </form>
    </ModalShell>
  );
}

import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import ModalShell from '../../../components/shared/ModalShell/ModalShell';
import { Notice } from '../../../components/shared/Notice';
import { PasswordField, isPasswordError } from '../../../components/shared/PasswordField';
import { useSessionDraft } from '../../../hooks/useSessionDraft';
import { labApi } from '../../../services/api';
import { formatUsd } from '../../../utils/hyperliquidAccounts';
import ui from '../Lab.module.css';
import { approvalProblems, failedAccount, optionalPct, waivableMissing, waiverProblem } from '../lib/deploy';
import { describeLabError, fieldErrors } from '../lib/labErrors';
import { Field } from './Field';
import { GateList } from './GateList';
import { Option } from './Option';
import styles from './LiveRequestSheet.module.css';

const ACCOUNTS = '/config?section=accounts';
const MARGIN = { cross: 'Cruzado', isolated: 'Aislado' };
const pctText = (value) => (value == null ? '' : String(value));
export const LIMITS_NOTE = 'El tamaño, el apalancamiento y la pérdida diaria que apruebes quedan como máximos del bot: no se pueden poner más altos al editarlo. Para subirlos, «Pedir más» en Bots: es otra aprobación, con tu contraseña.';

/**
 * Pasar a real una versión desde su sombra. Solo lo aprueba la persona, aquí, con su
 * sesión: elige la cuenta, el tamaño, el apalancamiento, la pérdida máxima al día, el
 * margen, el stop loss y el take profit (de partida, los de la sombra al pedirlo), los
 * revisa y confirma. Sin stop loss hace falta marcarlo aparte. Crea un bot real en borrador, sin posición: activarlo es
 * otro paso, en Bots. Los requisitos se vuelven a comprobar en el servidor.
 *
 * `request`: una solicitud que ya existe (de una aplicación o de antes); sin ella se
 * pide ahora desde `shadow`. `onDone(bot)` al crearlo.
 */
export function LiveRequestSheet({ version, asset, timeframe, shadow, request = null, accounts = [], onClose, onDone }) {
  const usable = accounts.filter((account) => account.purpose === 'bots');
  const unassigned = accounts.filter((account) => !account.purpose);
  const hedges = accounts.filter((account) => account.purpose === 'hedge').length;
  const proposed = request?.config || {};
  // Lo que se enseña de partida es lo que guardó la solicitud de la sombra; el servidor
  // se niega a aprobar si la sombra cambió desde entonces.
  const fromShadow = request?.shadowValues || shadow || {};
  const [step, setStep] = useState(1);
  // Lo escrito sobrevive a que caduque la sesión a mitad (un 401 la cierra): ver useSessionDraft.
  const [form, setForm, clearDraft] = useSessionDraft(`live:${version.id}:${asset}:${timeframe}:${request?.id ?? 'nueva'}`, {
    accountId: String(proposed.accountId ?? usable[0]?.id ?? ''),
    sizeUsd: String(proposed.sizeUsd ?? shadow?.sizeUsd ?? ''),
    leverage: String(proposed.leverage ?? shadow?.leverage ?? 1),
    maxDailyLossUsd: String(proposed.maxDailyLossUsd ?? ''),
    marginMode: fromShadow.marginMode === 'isolated' ? 'isolated' : 'cross',
    stopLossPct: pctText(fromShadow.stopLossPct),
    takeProfitPct: pctText(fromShadow.takeProfitPct),
    waiverReason: '',
  });
  const [gates, setGates] = useState(null);
  const [gatesError, setGatesError] = useState(null);
  const [errors, setErrors] = useState({});
  const [error, setError] = useState(null);
  const [isSure, setIsSure] = useState(false);
  // Las casillas de aceptar no se guardan en el borrador: se marcan cada vez.
  const [acceptNoStopLoss, setAcceptNoStopLoss] = useState(false);
  // La contraseña, otra vez: solo en memoria, nunca en el borrador.
  const [password, setPassword] = useState('');
  const [isSending, setIsSending] = useState(false);
  const latest = useRef(0);

  // Los requisitos con la cuenta elegida, cada vez que cambia.
  useEffect(() => {
    const ticket = latest.current + 1;
    latest.current = ticket;
    setGatesError(null);
    labApi.getGates({ versionId: version.id, asset, timeframe, accountId: form.accountId || undefined })
      .then((data) => { if (latest.current === ticket) setGates(data.gates); })
      .catch((err) => { if (latest.current === ticket) setGatesError(err); });
  }, [version.id, asset, timeframe, form.accountId]);

  const set = (field) => (event) => {
    setForm((prev) => ({ ...prev, [field]: event.target.value }));
    setErrors(({ [field]: _gone, ...rest }) => rest);
  };
  const missing = waivableMissing(gates || []);
  const account = failedAccount(gates || []);
  const chosen = accounts.find(({ id }) => String(id) === form.accountId) || null;
  const values = {
    accountId: Number(form.accountId) || null, sizeUsd: Number(form.sizeUsd), leverage: Number(form.leverage), maxDailyLossUsd: Number(form.maxDailyLossUsd),
  };
  const stopLossPct = optionalPct(form.stopLossPct);
  const takeProfitPct = optionalPct(form.takeProfitPct);
  const protection = { marginMode: form.marginMode, stopLossPct, takeProfitPct, ...(stopLossPct === null && { acceptNoStopLoss: true }) };

  const review = (event) => {
    event.preventDefault();
    const problems = {
      ...approvalProblems({ ...form, ...values, accountId: form.accountId, acceptNoStopLoss }),
      ...(missing.length && waiverProblem(form.waiverReason) && { waiverReason: waiverProblem(form.waiverReason) }),
    };
    setErrors(problems);
    if (Object.keys(problems).length || !gates || account) return;
    setError(null);
    setIsSure(false);
    setPassword('');
    setStep(2);
  };

  const approve = async () => {
    setIsSending(true);
    setError(null);
    try {
      const target = request || (await labApi.proposeLive({ shadowId: shadow.id, config: values })).request;
      const bot = await labApi.approveLive(target.id, { ...values, ...protection, ...(missing.length && { waiverReason: form.waiverReason.trim() }), password });
      clearDraft();
      onDone(bot);
    } catch (err) {
      setPassword('');
      // La contraseña: se queda en la confirmación para volver a escribirla.
      if (isPasswordError(err)) {
        setError(err);
        setIsSending(false);
        return;
      }
      // Los requisitos cambiaron desde que se cargaron: se enseñan los de ahora, tal cual. Sin
      // mezclar con los de antes, o sus cifras contradirían el texto nuevo.
      if (Array.isArray(err?.details?.gates)) setGates(err.details.gates);
      setErrors(fieldErrors(err));
      setError(err);
      setStep(1);
      setIsSending(false);
    }
  };

  const close = () => { clearDraft(); onClose(); };

  const footer = step === 1 ? (
    <>
      <button type="button" className="btn btn-ghost" onClick={close}>Cancelar</button>
      <button type="submit" form="live-request" className="btn btn-primary" disabled={!gates || Boolean(account)}>Revisar</button>
    </>
  ) : (
    <>
      <button type="button" className="btn btn-ghost" onClick={() => setStep(1)} disabled={isSending}>Atrás</button>
      <button type="button" className={`btn ${styles.real}`} onClick={approve} disabled={!isSure || !password || isSending}>{isSending ? 'Creando…' : 'Crear el bot real'}</button>
    </>
  );

  return (
    <ModalShell
      size="sm" variant="sheet" title={step === 1 ? `Pasar la v${version.number} a real` : 'Confirmar paso a real'}
      onClose={close} closeDisabled={isSending} footer={footer}
    >
      {step === 1 ? (
        <form id="live-request" className={ui.stack} onSubmit={review} noValidate>
          {request && (
            <Notice tone="info">
              {request.createdByGrantId ? 'La pidió una aplicación conectada. ' : ''}Solo tú puedes aprobarla, aquí y con tu sesión.
              {request.note ? <> Nota: «{request.note}»</> : null}
            </Notice>
          )}
          <fieldset className={styles.accounts}>
            <legend className={ui.legend}>Cuenta</legend>
            {usable.map((item) => (
              <Option
                key={item.id} type="radio" name="account" title={item.alias} text={item.address ? `${item.address.slice(0, 6)}…${item.address.slice(-4)} · para bots` : 'Para bots'}
                checked={form.accountId === String(item.id)} value={item.id} onChange={set('accountId')}
              />
            ))}
            {!usable.length && <p className={ui.error}>No tienes ninguna cuenta para bots.</p>}
            {errors.accountId && <p className={ui.error}>{errors.accountId}</p>}
            {(unassigned.length > 0 || hedges > 0) && (
              <p className={ui.muted}>
                {unassigned.length > 0 && <>{unassigned.length === 1 ? `«${unassigned[0].alias}» no está marcada` : `${unassigned.length} cuentas no están marcadas`} para bots: márcalas con el uso «Bots» en <Link to={ACCOUNTS}>Cuentas</Link>. </>}
                {hedges > 0 && `${hedges === 1 ? 'Una cuenta de coberturas no aparece' : `${hedges} cuentas de coberturas no aparecen`}: un bot no puede usarlas.`}
              </p>
            )}
          </fieldset>
          <div className={ui.fields}>
            <Field label="Tamaño por operación, USD" error={errors.sizeUsd}>
              <input inputMode="decimal" value={form.sizeUsd} onChange={set('sizeUsd')} />
            </Field>
            <Field label="Apalancamiento" error={errors.leverage}>
              <input inputMode="numeric" value={form.leverage} onChange={set('leverage')} />
            </Field>
          </div>
          <Field label="Pérdida máxima al día, USD" hint="Cuenta comisiones, lo cerrado y lo abierto desde las 00:00 UTC; el funding no. Al llegar, deja de abrir hasta el día siguiente. Mantiene el SL/TP y puede cerrar." error={errors.maxDailyLossUsd}>
            <input inputMode="decimal" value={form.maxDailyLossUsd} onChange={set('maxDailyLossUsd')} />
          </Field>
          <div className={ui.fields}>
            <Field label="Margen" error={errors.marginMode}>
              <select value={form.marginMode} onChange={set('marginMode')}>
                <option value="cross">{MARGIN.cross}</option>
                <option value="isolated">{MARGIN.isolated}</option>
              </select>
            </Field>
            <Field label="Stop loss, %" hint="Vacío: sin stop loss." error={errors.stopLossPct}>
              <input inputMode="decimal" value={form.stopLossPct} onChange={set('stopLossPct')} />
            </Field>
            <Field label="Take profit, %" hint="Vacío: sin take profit." error={errors.takeProfitPct}>
              <input inputMode="decimal" value={form.takeProfitPct} onChange={set('takeProfitPct')} />
            </Field>
          </div>
          <p className={ui.muted}>De partida, los de la sombra. Lo que confirmes es lo que usará el bot real.</p>
          {stopLossPct === null && (
            <>
              <Notice tone="warn">Sin stop loss, nada cierra una posición que va en contra salvo la estrategia o tú. La pérdida máxima al día solo deja de abrir.</Notice>
              <Option
                type="checkbox" title="Entiendo que el bot no tendrá stop loss" text="Lo acepto con dinero real."
                checked={acceptNoStopLoss}
                onChange={(event) => { setAcceptNoStopLoss(event.target.checked); setErrors(({ acceptNoStopLoss: _gone, ...rest }) => rest); }}
              />
              {errors.acceptNoStopLoss && <p className={ui.error}>{errors.acceptNoStopLoss}</p>}
            </>
          )}
          <Notice tone="info">{LIMITS_NOTE}</Notice>
          <section className={ui.stack} aria-label="Requisitos">
            <h3 className={styles.heading}>Requisitos, con los datos de ahora</h3>
            {gatesError && <p className={ui.error} role="alert">No se han podido comprobar: {describeLabError(gatesError)}</p>}
            {!gates && !gatesError && <p className={ui.muted}>Comprobando…</p>}
            {gates && <GateList gates={gates} asset={asset} waived={missing.length > 0 && !waiverProblem(form.waiverReason)} />}
          </section>
          {account && <Notice tone="error">{account.detail} Este requisito no admite excepción.</Notice>}
          {!account && missing.length > 0 && (
            <>
              <Notice tone="warn">Vas a saltarte requisitos que protegen tu dinero ({missing.map(({ id }) => (id === 'backtest' ? 'la prueba' : 'la sombra')).join(' y ')}). Queda anotado con tu nombre y el motivo.</Notice>
              <Field label="Motivo (obligatorio)" hint="Mínimo 20 caracteres. Por qué no esperas a cumplirlos." error={errors.waiverReason}>
                <textarea value={form.waiverReason} onChange={set('waiverReason')} rows={3} />
              </Field>
            </>
          )}
          {error && <p className={ui.error} role="alert">⚠ {describeLabError(error)}</p>}
        </form>
      ) : (
        <div className={ui.stack}>
          <Notice tone="error"><strong>Este bot usará dinero real.</strong> Se crea en borrador, sin posición: no copia la de la sombra y no opera hasta que lo actives en Bots.</Notice>
          <dl className={styles.summary}>
            <div><dt>Cuenta</dt><dd>{chosen?.alias || `#${values.accountId}`}{chosen?.address && <small>{chosen.address}</small>}</dd></div>
            <div><dt>Activo</dt><dd>{asset}<small>Versión {version.number}, velas de {timeframe}</small></dd></div>
            <div><dt>Tamaño por operación</dt><dd>{formatUsd(values.sizeUsd)}<small>Máximo aprobado</small></dd></div>
            <div><dt>Apalancamiento</dt><dd>{values.leverage}x<small>Usa {formatUsd(values.sizeUsd / values.leverage)} de margen</small></dd></div>
            <div><dt>Pérdida máxima al día</dt><dd>{formatUsd(values.maxDailyLossUsd)}<small>Al llegar deja de abrir y te avisa</small></dd></div>
            <div><dt>Margen</dt><dd>{MARGIN[form.marginMode]}</dd></div>
            <div><dt>Stop loss</dt><dd>{stopLossPct === null ? 'Sin stop loss' : `${stopLossPct} %`}{stopLossPct === null && <small>Lo has aceptado aparte</small>}</dd></div>
            <div><dt>Take profit</dt><dd>{takeProfitPct === null ? 'Sin take profit' : `${takeProfitPct} %`}</dd></div>
          </dl>
          {missing.length > 0 && <p className={ui.muted}>Con excepción: «{form.waiverReason.trim()}»</p>}
          <p className={ui.muted}>{LIMITS_NOTE}</p>
          <Option type="checkbox" title="Entiendo que es dinero real" text="Puedo pausar el bot cuando quiera." checked={isSure} onChange={(event) => setIsSure(event.target.checked)} />
          <PasswordField value={password} onChange={(text) => { setPassword(text); setError(null); }} error={isPasswordError(error) ? describeLabError(error) : null} />
        </div>
      )}
    </ModalShell>
  );
}

const MIN_REJECT = 3;

/** Rechazar una solicitud de paso a real, con un motivo. No toca la sombra. */
export function RejectRequestSheet({ request, onClose, onDone }) {
  const [reason, setReason] = useState('');
  const [problem, setProblem] = useState(null);
  const [error, setError] = useState(null);
  const [isSending, setIsSending] = useState(false);
  const submit = async (event) => {
    event.preventDefault();
    if (reason.trim().length < MIN_REJECT) {
      setProblem(`Escribe el motivo (${MIN_REJECT} caracteres como mínimo)`);
      return;
    }
    setIsSending(true);
    setError(null);
    try {
      onDone(await labApi.rejectLive(request.id, reason.trim()));
    } catch (err) {
      setError(err);
      setIsSending(false);
    }
  };
  return (
    <ModalShell
      size="sm" variant="sheet" title={`Rechazar la solicitud #${request.id}`} onClose={onClose} closeDisabled={isSending}
      footer={(
        <>
          <button type="button" className="btn btn-ghost" onClick={onClose} disabled={isSending}>Cancelar</button>
          <button type="submit" form="reject-request" className="btn btn-primary" disabled={isSending}>{isSending ? 'Rechazando…' : 'Rechazar'}</button>
        </>
      )}
    >
      <form id="reject-request" className={ui.stack} onSubmit={submit} noValidate>
        <p>La sombra #{request.shadowId} sigue igual. Quien la pidió verá el motivo.</p>
        <Field label="Motivo (obligatorio)" error={problem}>
          <textarea rows={3} value={reason} onChange={(event) => { setReason(event.target.value); setProblem(null); }} />
        </Field>
        {error && <p className={ui.error} role="alert">⚠ {describeLabError(error)}</p>}
      </form>
    </ModalShell>
  );
}

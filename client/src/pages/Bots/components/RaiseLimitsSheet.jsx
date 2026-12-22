import { useState } from 'react';
import ModalShell from '../../../components/shared/ModalShell/ModalShell';
import { Notice } from '../../../components/shared/Notice';
import { PasswordField, isPasswordError } from '../../../components/shared/PasswordField';
import { labApi } from '../../../services/api';
import { formatUsd } from '../../../utils/hyperliquidAccounts';
import styles from './GateWaiverSheet.module.css';

/** Lo que está mal en los máximos pedidos: { field: motivo }. */
export function raiseProblems({ sizeUsd, leverage, maxDailyLossUsd }) {
  const problems = {};
  const size = Number(sizeUsd);
  const lev = Number(leverage);
  const loss = Number(maxDailyLossUsd);
  if (!(size > 0)) problems.sizeUsd = 'Tiene que ser mayor que 0';
  if (!(Number.isInteger(lev) && lev >= 1)) problems.leverage = 'Un número entero, 1 o más';
  if (!(loss > 0)) problems.maxDailyLossUsd = 'Tiene que ser mayor que 0';
  else if (size > 0 && loss > size) problems.maxDailyLossUsd = 'No puede ser mayor que el tamaño';
  return problems;
}

/**
 * «Pedir más»: subir los máximos aprobados de un bot real (tamaño, apalancamiento y
 * pérdida diaria). Es otra aprobación: se revisa, se marca que es dinero real y se
 * escribe la contraseña. El servidor vuelve a comprobar los requisitos del bot y pone
 * los máximos tal cual; el tamaño del bot no cambia (se sube después, en el formulario).
 * `onDone(bot)` al aprobarlo.
 */
export function RaiseLimitsSheet({ bot, onClose, onDone }) {
  const [step, setStep] = useState(1);
  const [form, setForm] = useState({
    sizeUsd: String(bot.maxSizeUsd ?? ''), leverage: String(bot.maxLeverage ?? ''), maxDailyLossUsd: String(bot.maxDailyLossUsd ?? ''),
  });
  const [problems, setProblems] = useState({});
  const [isSure, setIsSure] = useState(false);
  const [password, setPassword] = useState('');
  const [error, setError] = useState(null);
  const [isSending, setIsSending] = useState(false);
  const values = { sizeUsd: Number(form.sizeUsd), leverage: Number(form.leverage), maxDailyLossUsd: Number(form.maxDailyLossUsd) };
  const set = (field) => (event) => {
    setForm((prev) => ({ ...prev, [field]: event.target.value }));
    setProblems(({ [field]: _gone, ...rest }) => rest);
  };

  const review = (event) => {
    event.preventDefault();
    const found = raiseProblems(form);
    setProblems(found);
    if (Object.keys(found).length) return;
    setError(null);
    setIsSure(false);
    setPassword('');
    setStep(2);
  };

  const approve = async () => {
    setIsSending(true);
    setError(null);
    try {
      const request = await labApi.proposeRaise(bot.id, values);
      onDone(await labApi.approveRaise(request.id, password));
    } catch (err) {
      setPassword('');
      setError(err);
      setIsSending(false);
      // La contraseña se vuelve a escribir aquí; lo demás se revisa en el paso 1.
      if (!isPasswordError(err)) setStep(1);
    }
  };

  const rows = [
    ['Tamaño por operación', formatUsd(bot.maxSizeUsd), formatUsd(values.sizeUsd)],
    ['Apalancamiento', `x${bot.maxLeverage}`, `x${values.leverage}`],
    ['Pérdida máxima al día', formatUsd(bot.maxDailyLossUsd), formatUsd(values.maxDailyLossUsd)],
  ];

  return (
    <ModalShell
      size="sm" variant="sheet" title={step === 1 ? `Pedir más para el bot #${bot.id}` : 'Confirmar los máximos nuevos'}
      onClose={onClose} closeDisabled={isSending}
      footer={step === 1 ? (
        <>
          <button type="button" className="btn btn-ghost" onClick={onClose}>Cancelar</button>
          <button type="submit" form="raise-limits" className="btn btn-primary">Revisar</button>
        </>
      ) : (
        <>
          <button type="button" className="btn btn-ghost" onClick={() => setStep(1)} disabled={isSending}>Atrás</button>
          <button type="button" className="btn btn-primary" onClick={approve} disabled={!isSure || !password || isSending}>
            {isSending ? 'Aprobando…' : 'Aprobar los máximos'}
          </button>
        </>
      )}
    >
      {step === 1 ? (
        <form id="raise-limits" className={styles.stack} onSubmit={review} noValidate>
          <p>Ahora: {formatUsd(bot.maxSizeUsd)} por operación, x{bot.maxLeverage}, pérdida de {formatUsd(bot.maxDailyLossUsd)} al día. Es otra aprobación: se vuelven a comprobar los requisitos para operar en real.</p>
          {[
            ['sizeUsd', 'Tamaño máximo por operación, USD', 'decimal'],
            ['leverage', 'Apalancamiento máximo', 'numeric'],
            ['maxDailyLossUsd', 'Pérdida máxima al día, USD', 'decimal'],
          ].map(([field, label, mode]) => (
            <label key={field} className={styles.field}>
              <span>{label}</span>
              <input inputMode={mode} value={form[field]} onChange={set(field)} aria-invalid={problems[field] ? true : undefined} />
              {problems[field] && <small className={styles.error}>{problems[field]}</small>}
            </label>
          ))}
          <p className={styles.hint}>El tamaño del bot no cambia: súbelo después en su configuración, hasta el máximo nuevo.</p>
          {error && <p className={styles.error} role="alert">⚠ {error.message}</p>}
        </form>
      ) : (
        <div className={styles.stack}>
          <Notice tone="error"><strong>Este bot opera con dinero real.</strong> Con máximos más altos puede perder más.</Notice>
          <dl className={styles.summary}>
            {rows.map(([label, before, after]) => <div key={label}><dt>{label}</dt><dd>{after}<small>Antes: {before}</small></dd></div>)}
          </dl>
          <label className={styles.check}>
            <input type="checkbox" checked={isSure} onChange={(event) => setIsSure(event.target.checked)} />
            <span>Entiendo que es dinero real</span>
          </label>
          <PasswordField value={password} onChange={(text) => { setPassword(text); setError(null); }} error={isPasswordError(error) ? error.message : null} />
        </div>
      )}
    </ModalShell>
  );
}

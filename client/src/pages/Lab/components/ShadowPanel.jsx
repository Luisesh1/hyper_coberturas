import { useState } from 'react';
import { Link } from 'react-router-dom';
import { chartLink } from '../../../features/strategy-trades/chartLinks';
import ModalShell from '../../../components/shared/ModalShell/ModalShell';
import { Notice } from '../../../components/shared/Notice';
import { formatUsd } from '../../../utils/hyperliquidAccounts';
import ui from '../Lab.module.css';
import { describeDuration, gapsSummary, shadowStatus } from '../lib/deploy';
import { describeLabError, fieldErrors } from '../lib/labErrors';
import { Field } from './Field';
import { Tag } from './Tag';
import styles from './ShadowPanel.module.css';

const DAY = 86_400_000;

/**
 * Una sombra: sigue los precios en vivo con dinero simulado, sin cuenta ni órdenes.
 * Dice en qué está (al día, esperando velas, reintentando, parada), lo que cuenta
 * como evidencia y por qué algo no cuenta. `children`: más botones.
 */
export function ShadowCard({ shadow, now = Date.now(), onStop, onArchive, isBusy = false, children }) {
  const status = shadowStatus(shadow, now);
  const gaps = gapsSummary(shadow.shadow?.gaps);
  const evidence = shadow.evidence;
  const position = shadow.shadow?.position;
  return (
    <article className={styles.card} aria-label={`Sombra #${shadow.id}`}>
      <div className={ui.spread}>
        <span className={ui.row}>
          <Tag tone="shadow">Sombra</Tag>
          <strong>#{shadow.id} · v{shadow.version?.number}</strong>
        </span>
        <Tag tone={status.tone || undefined}>{status.label}</Tag>
      </div>
      <p className={ui.muted}>
        Sigue {shadow.asset} {shadow.timeframe} con precios en vivo y dinero simulado ({formatUsd(shadow.shadow?.equityUsd)}):
        {' '}{formatUsd(shadow.sizeUsd)} por operación a {shadow.leverage}x. No usa ninguna cuenta ni envía órdenes.
      </p>
      <p className={status.tone === 'bad' ? ui.error : ui.muted}>{status.text}</p>
      {shadow.status === 'stopped' && shadow.shadow?.stoppedBy && (
        <p className={ui.muted}>La detuvo «{shadow.shadow.stoppedBy.app || 'una aplicación conectada'}».</p>
      )}
      {shadow.shadow?.warning && <Notice tone="warn">{shadow.shadow.warning}</Notice>}
      {evidence && (
        <p>
          Cuenta como evidencia: <strong>{describeDuration(evidence.activeMs)}</strong> y{' '}
          <strong>{evidence.closedOperations} {evidence.closedOperations === 1 ? 'operación cerrada' : 'operaciones cerradas'}</strong>.
          {evidence.activeMs < DAY && ' Los días se cuentan hasta la última vela procesada.'}
        </p>
      )}
      {gaps && (
        <p className={ui.muted}>
          {gaps.count === 1 ? 'Un periodo' : `${gaps.count} periodos`} sin velas ({describeDuration(gaps.totalMs)}: {gaps.reasons.join(', ')}) no {gaps.count === 1 ? 'cuenta' : 'cuentan'}, ni lo que operó entonces.
        </p>
      )}
      {evidence && !evidence.fundingComplete && <p className={ui.error}>Le falta el funding de alguna hora: esta sombra no cuenta para pasar a real.</p>}
      <p className={ui.muted}>
        {position ? `Posición simulada: ${position.side === 'long' ? 'larga' : 'corta'}. ` : 'Sin posición simulada. '}
        Resultado cerrado: {signedUsd(shadow.shadow?.realizedPnl ?? 0)}.
      </p>
      <div className={ui.actions}>
        <Link className="btn btn-secondary" to={chartLink({ origin: 'shadow', botId: shadow.id })} aria-label={`Ver la sombra #${shadow.id} en la gráfica`}>Ver en gráfica</Link>
        {children}
        {shadow.status !== 'stopped' && onStop && (
          <button type="button" className="btn btn-secondary" disabled={isBusy} onClick={() => onStop(shadow)} aria-label={`Detener la sombra #${shadow.id}`}>Detener</button>
        )}
        {shadow.status === 'stopped' && onArchive && (
          <button type="button" className="btn btn-ghost" disabled={isBusy} onClick={() => onArchive(shadow)} aria-label={`Archivar la sombra #${shadow.id}`}>Archivar</button>
        )}
      </div>
    </article>
  );
}

/** «−$4.20», no «$-4.20». */
const signedUsd = (value) => `${Number(value) < 0 ? '−' : ''}${formatUsd(Math.abs(Number(value) || 0))}`;

/** Iniciar una sombra de `version`, con el activo y la temporalidad de la estrategia. */
export function StartShadowSheet({ version, asset, timeframe, onSubmit, onClose }) {
  const [form, setForm] = useState({ sizeUsd: '1000', leverage: '1', equityUsd: '10000' });
  const [errors, setErrors] = useState({});
  const [error, setError] = useState(null);
  const [isSending, setIsSending] = useState(false);
  const set = (field) => (event) => { setForm((prev) => ({ ...prev, [field]: event.target.value })); setErrors(({ [field]: _gone, ...rest }) => rest); };

  const handleSubmit = async (event) => {
    event.preventDefault();
    const size = Number(form.sizeUsd);
    const leverage = Number(form.leverage);
    const equity = Number(form.equityUsd);
    const problems = {
      ...(!(size > 0) && { sizeUsd: 'Tiene que ser mayor que 0' }),
      ...(!(Number.isInteger(leverage) && leverage >= 1 && leverage <= 100) && { leverage: 'Un número entero entre 1 y 100' }),
      ...(!(equity > 0) && { equityUsd: 'Tiene que ser mayor que 0' }),
    };
    setErrors(problems);
    if (Object.keys(problems).length) return;
    setIsSending(true);
    setError(null);
    try {
      await onSubmit({ versionId: version.id, config: { asset, timeframe, sizeUsd: size, leverage }, equityUsd: equity });
    } catch (err) {
      setErrors(fieldErrors(err));
      setError(err);
      setIsSending(false);
    }
  };

  return (
    <ModalShell
      size="sm" variant="sheet" title={`Iniciar sombra con la v${version.number}`} onClose={onClose} closeDisabled={isSending}
      footer={(
        <>
          <button type="button" className="btn btn-ghost" onClick={onClose} disabled={isSending}>Cancelar</button>
          <button type="submit" form="start-shadow" className="btn btn-primary" disabled={isSending}>{isSending ? 'Iniciando…' : 'Iniciar sombra'}</button>
        </>
      )}
    >
      <form id="start-shadow" className={ui.stack} onSubmit={handleSubmit} noValidate>
        <p>Seguirá {asset} {timeframe} con precios en vivo y dinero simulado. No usa ninguna cuenta ni envía órdenes.</p>
        <div className={ui.fields}>
          <Field label="Tamaño por operación, USD" error={errors.sizeUsd || errors['config.sizeUsd']}>
            <input inputMode="decimal" value={form.sizeUsd} onChange={set('sizeUsd')} />
          </Field>
          <Field label="Apalancamiento" error={errors.leverage || errors['config.leverage']}>
            <input inputMode="numeric" value={form.leverage} onChange={set('leverage')} />
          </Field>
        </div>
        <Field label="Capital simulado, USD" hint="Con él se calcula el tamaño en % y el resultado." error={errors.equityUsd}>
          <input inputMode="decimal" value={form.equityUsd} onChange={set('equityUsd')} />
        </Field>
        <p className={ui.muted}>Para pasar a real cuentan los días que siga al día y sus operaciones cerradas. Los costes son los del Laboratorio.</p>
        {error && <p className={ui.error} role="alert">⚠ {describeLabError(error)}</p>}
      </form>
    </ModalShell>
  );
}

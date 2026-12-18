import { useState } from 'react';
import ModalShell from '../../../components/shared/ModalShell/ModalShell';
import { Notice } from '../../../components/shared/Notice';
import { safeJsonParse, stringifyJson } from '../../../utils/json';
import { useRequest } from '../../../hooks/useRequest';
import { strategiesApi } from '../../../services/api';
import { sameJson } from '../lib/draft';
import { describeLabError, fieldErrors } from '../lib/labErrors';
import { checkRunForm, initialRunForm, rememberRunForm, toConfig } from '../lib/runConfig';
import ui from '../Lab.module.css';
import { Field } from './Field';
import { ParamsPanel } from './ParamsPanel';
import { PresetButtons, RunConfigFields } from './RunConfigFields';

export const DRAFT = 'draft';
const FORM_FIELDS = new Set(['versionId', 'strategyId', 'asset', 'timeframe', 'range', 'from', 'to', 'sizeUsd', 'pctEquity', 'leverage', 'stopLossPct', 'takeProfitPct', 'feeBps', 'slippageBps']);

/**
 * Una prueba nueva. `source`: el id de una versión, o `DRAFT` para guardar antes lo
 * que hay en el código como versión. `onLaunch` la pone en la cola o lanza.
 */
export function NewExperimentDialog({ strategy, versions, source: initialSource, canUseDraft, onLaunch, onClose }) {
  const [source, setSource] = useState(String(initialSource));
  const [hypothesis, setHypothesis] = useState('');
  const [note, setNote] = useState('');
  const [form, setForm] = useState(() => initialRunForm(strategy));
  const [params, setParams] = useState(null); // JSON cambiado solo para esta prueba, o null
  const [errors, setErrors] = useState({});
  const [error, setError] = useState(null);
  const [isSending, setIsSending] = useState(false);
  const isDraft = source === DRAFT;
  const [load, setLoad] = useState(() => loader(source));
  const version = useRequest(load);
  const original = version.data?.params;

  const change = (next) => { setForm(next); setErrors({}); };
  const chooseSource = (event) => {
    setSource(event.target.value);
    setLoad(() => loader(event.target.value));
    setParams(null);
  };

  const handleSubmit = async (event) => {
    event.preventDefault();
    const problems = checkRunForm(form);
    const typed = params === null ? null : safeJsonParse(params, null);
    if (params !== null && (typed === null || typeof typed !== 'object' || Array.isArray(typed))) problems.params = 'El JSON no es válido';
    setErrors(problems);
    if (Object.keys(problems).length) return;
    // Solo los que cambian respecto a la versión: así la comparación los señala.
    const changed = typed && Object.fromEntries(Object.entries(typed).filter(([key, value]) => !sameJson({ value }, { value: original?.[key] })));
    setIsSending(true);
    setError(null);
    try {
      rememberRunForm(form, strategy);
      await onLaunch({
        source: isDraft ? DRAFT : Number(source), note: note.trim() || undefined, hypothesis: hypothesis.trim() || undefined, config: toConfig(form),
        ...(changed && Object.keys(changed).length > 0 && { params: changed }),
      });
    } catch (err) {
      setErrors(placeErrors(fieldErrors(err), !isDraft && Boolean(version.data)));
      setError(err);
      setIsSending(false);
    }
  };
  // Los motivos de campos que no están en pantalla no se pueden callar.
  const unseen = Object.entries(errors).filter(([key]) => !FORM_FIELDS.has(key) && key !== 'params' && key !== 'hypothesis').map(([, message]) => message);

  return (
    <ModalShell
      title="Nueva prueba" onClose={onClose} closeDisabled={isSending}
      footer={(
        <>
          <button type="button" className="btn btn-ghost" onClick={onClose} disabled={isSending}>Cancelar</button>
          <button type="submit" form="new-experiment" className="btn btn-primary" disabled={isSending}>
            {isSending ? (isDraft ? 'Guardando la versión…' : 'Enviando…') : error ? 'Reintentar' : 'Probar'}
          </button>
        </>
      )}
    >
      <form id="new-experiment" className={ui.stack} onSubmit={handleSubmit} noValidate>
        <Field label="Qué se prueba" error={errors.versionId || errors.strategyId} hint={isDraft ? 'Antes se guardará como versión, para saber siempre qué código dio el resultado.' : undefined}>
          <select value={source} onChange={chooseSource}>
            {(canUseDraft || isDraft) && <option value={DRAFT}>Lo que hay ahora en el código</option>}
            {versions.map(({ id, number, changeNote }) => <option key={id} value={id}>v{number}{changeNote ? ` · ${changeNote.slice(0, 60)}` : ''}</option>)}
          </select>
        </Field>
        {isDraft && (
          <Field label="¿Qué cambia en esta versión? (opcional)"><input value={note} maxLength={500} onChange={(event) => setNote(event.target.value)} placeholder="Stop más amplio" /></Field>
        )}
        <Field label="¿Qué quieres comprobar? (opcional)" error={errors.hypothesis}>
          <textarea rows={2} maxLength={2000} value={hypothesis} onChange={(event) => setHypothesis(event.target.value)} placeholder="Un stop más amplio reduce la caída" />
        </Field>
        <PresetButtons form={form} onChange={change} />
        <RunConfigFields form={form} onChange={change} errors={errors} assets={strategy.assetUniverse} />
        {!isDraft && version.data && (
          <details className={ui.details} open={errors.params ? true : undefined}>
            <summary>Cambiar parámetros solo en esta prueba</summary>
            <div className={ui.detailsBody}>
              <ParamsPanel title="Parámetros de la prueba" hint="La versión no cambia." value={params ?? stringifyJson(original || {})} onChange={setParams} error={errors.params} />
            </div>
          </details>
        )}
        {error && (
          <Notice tone="error" role="alert">
            {Object.keys(errors).length && !unseen.length ? 'Revisa los datos marcados.' : `No se ha podido poner en la cola: ${unseen.join('. ') || describeLabError(error)}`}
          </Notice>
        )}
      </form>
    </ModalShell>
  );
}

/** Los de un parámetro (`params.sizeUsd`) van junto a su editor, si está a la vista. */
function placeErrors(fields, hasParams) {
  const own = Object.keys(fields).filter((key) => key.startsWith('params.'));
  if (!hasParams || !own.length) return Object.fromEntries(Object.entries(fields).map(([key, text]) => [key, own.includes(key) ? `${key.slice(7)}: ${text}` : text]));
  const rest = Object.fromEntries(Object.entries(fields).filter(([key]) => !own.includes(key)));
  return { ...rest, params: own.map((key) => `${key.slice(7)}: ${fields[key]}`).join('. ') };
}

const loader = (source) => (source === DRAFT ? null : () => strategiesApi.getVersion(Number(source)));

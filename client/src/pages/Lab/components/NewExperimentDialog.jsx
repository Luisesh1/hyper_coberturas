import { useEffect, useMemo, useState } from 'react';
import ModalShell from '../../../components/shared/ModalShell/ModalShell';
import { Notice } from '../../../components/shared/Notice';
import { safeJsonParse, stringifyJson } from '../../../utils/json';
import { useRequest } from '../../../hooks/useRequest';
import { labApi, strategiesApi } from '../../../services/api';
import { sameJson } from '../lib/draft';
import { describeLabError, fieldErrors } from '../lib/labErrors';
import { useStrategyDefinition } from '../hooks/useStrategyDefinition';
import { checkRunForm, initialRunForm, periodOf, rememberRunForm, toConfig } from '../lib/runConfig';
import { blankSweep, countCombinations, reservedSplit, sweepProblems, toRanges } from '../lib/sweep';
import ui from '../Lab.module.css';
import { Field } from './Field';
import { ParamsPanel } from './ParamsPanel';
import { PresetButtons, RunConfigFields } from './RunConfigFields';
import { Segment } from './Segment';
import { SweepForm } from './SweepForm';

export const DRAFT = 'draft';
const FORM_FIELDS = new Set(['versionId', 'strategyId', 'asset', 'timeframe', 'range', 'from', 'to', 'sizeUsd', 'pctEquity', 'leverage', 'stopLossPct', 'takeProfitPct', 'feeBps', 'slippageBps', 'windows', 'trainPct', 'sweep']);
const KINDS = [{ id: 'single', label: 'Una prueba' }, { id: 'sweep', label: 'Barrido' }, { id: 'walk_forward', label: 'Walk-forward' }];
const SUBMIT = { single: 'Probar', sweep: 'Lanzar el barrido', walk_forward: 'Lanzar el walk-forward' };

/**
 * Una prueba nueva. `source`: el id de una versión, o `DRAFT` para guardar antes lo
 * que hay en el código como versión. `onLaunch` la pone en la cola o lanza. También un
 * barrido o un walk-forward, siempre de una versión guardada: sus parámetros salen de ella.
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
  const [kind, setKind] = useState('single');
  const [sweep, setSweep] = useState(null); // el formulario de blankSweep, o null hasta saber los parámetros
  const [windows, setWindows] = useState('4');
  const [trainPct, setTrainPct] = useState('70');
  const isDraft = source === DRAFT;
  const isSweep = kind !== 'single';
  const [load, setLoad] = useState(() => loader(source));
  const version = useRequest(load);
  const original = version.data?.params;
  // Una versión v2 declara sus parámetros: el formulario sale de ahí, como en el código.
  const declared = useStrategyDefinition(isDraft ? null : version.data?.scriptSource, { delay: 0 });
  const loadSweep = useMemo(() => (isSweep && !isDraft ? () => labApi.getSweepParams(Number(source)) : null), [isSweep, isDraft, source]);
  const sweepInfo = useRequest(loadSweep);
  // Cada versión tiene sus parámetros: al cambiarla se empieza de nuevo.
  useEffect(() => { setSweep(sweepInfo.data ? blankSweep(sweepInfo.data.params, original) : null); }, [sweepInfo.data, original]);
  const period = periodOf(form);
  const split = sweepInfo.data && period ? reservedSplit(period, form.timeframe, sweepInfo.data.reservedPct) : null;

  const change = (next) => { setForm(next); setErrors({}); };
  const chooseSource = (event) => {
    setSource(event.target.value);
    setLoad(() => loader(event.target.value));
    setParams(null);
  };
  const chooseKind = (next) => {
    setKind(next);
    setErrors({});
    setError(null);
    // Un barrido necesita una versión guardada: sus parámetros salen de ella.
    if (next !== 'single' && isDraft && versions.length) chooseSource({ target: { value: String(versions[0].id) } });
  };
  const checkSweep = () => {
    if (isDraft) return { versionId: 'Para un barrido, elige una versión guardada' };
    if (!sweep || !sweepInfo.data) return { sweep: 'Espera a que se carguen los parámetros' };
    const { params: schema, maxCombinations: max } = sweepInfo.data;
    const problems = sweepProblems(sweep, { schema, max });
    if (kind !== 'walk_forward') return problems;
    const count = Number(windows);
    const pct = Number(trainPct);
    if (!Number.isInteger(count) || count < 1 || count > 12) problems.windows = 'De 1 a 12';
    if (!Number.isInteger(pct) || pct < 50 || pct > 90) problems.trainPct = 'Un número entero de 50 a 90';
    const total = countCombinations(sweep);
    if (!problems.sweep && !problems.windows && total * count > max) {
      problems.sweep = `${total} combinaciones en ${count} ventanas son ${total * count} pruebas: el máximo es ${max}.`;
    }
    return problems;
  };

  const handleSubmit = async (event) => {
    event.preventDefault();
    const problems = { ...checkRunForm(form), ...(isSweep && checkSweep()) };
    const typed = isSweep || params === null ? null : safeJsonParse(params, null);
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
        ...(isSweep && { kind, ranges: toRanges(sweep) }),
        ...(kind === 'walk_forward' && { windows: Number(windows), trainPct: Number(trainPct) }),
      });
    } catch (err) {
      setErrors(placeErrors(fieldErrors(err), !isDraft && Boolean(version.data)));
      setError(err);
      setIsSending(false);
    }
  };
  // Los motivos de campos que no están en pantalla no se pueden callar.
  const unseen = Object.entries(errors).filter(([key]) => !FORM_FIELDS.has(key) && key !== 'params' && key !== 'hypothesis' && !(isSweep && key.startsWith('ranges.'))).map(([, message]) => message);

  return (
    <ModalShell
      title="Nueva prueba" onClose={onClose} closeDisabled={isSending}
      footer={(
        <>
          <button type="button" className="btn btn-ghost" onClick={onClose} disabled={isSending}>Cancelar</button>
          <button type="submit" form="new-experiment" className="btn btn-primary" disabled={isSending}>
            {isSending ? (isDraft ? 'Guardando la versión…' : 'Enviando…') : error ? 'Reintentar' : SUBMIT[kind]}
          </button>
        </>
      )}
    >
      <form id="new-experiment" className={ui.stack} onSubmit={handleSubmit} noValidate>
        <Segment label="Qué tipo de prueba" options={KINDS} value={kind} onChange={chooseKind} />
        {kind === 'sweep' && <p className={ui.muted}>Prueba muchas combinaciones de parámetros (hasta 200) de una vez, en la cola y de una en una.</p>}
        {kind === 'walk_forward' && <p className={ui.muted}>Elige la mejor combinación en un tramo y la prueba en el siguiente, ventana a ventana, para ver si aguanta con precios que no ha visto.</p>}
        <Field label="Qué se prueba" error={errors.versionId || errors.strategyId} hint={isDraft && !isSweep ? 'Antes se guardará como versión, para saber siempre qué código dio el resultado.' : undefined}>
          <select value={source} onChange={chooseSource}>
            {(canUseDraft || isDraft) && (!isSweep || isDraft) && <option value={DRAFT}>Lo que hay ahora en el código</option>}
            {versions.map(({ id, number, changeNote }) => <option key={id} value={id}>v{number}{changeNote ? ` · ${changeNote.slice(0, 60)}` : ''}</option>)}
          </select>
        </Field>
        {/* Junto a la elección, que en un teléfono lo de abajo no se ve. */}
        {isSweep && isDraft && <Notice tone="warn">Un barrido necesita una versión guardada. Lanza antes una prueba normal de este código: se guarda como versión.</Notice>}
        {isDraft && !isSweep && (
          <Field label="¿Qué cambia en esta versión? (opcional)"><input value={note} maxLength={500} onChange={(event) => setNote(event.target.value)} placeholder="Stop más amplio" /></Field>
        )}
        <Field label="¿Qué quieres comprobar? (opcional)" error={errors.hypothesis}>
          <textarea rows={2} maxLength={2000} value={hypothesis} onChange={(event) => setHypothesis(event.target.value)} placeholder="Un stop más amplio reduce la caída" />
        </Field>
        <PresetButtons form={form} onChange={change} />
        <RunConfigFields form={form} onChange={change} errors={errors} assets={strategy.assetUniverse} />
        {isSweep && sweepInfo.error && <Notice tone="error" role="alert">No se han podido leer los parámetros de la versión: {describeLabError(sweepInfo.error)}</Notice>}
        {isSweep && !isDraft && !sweepInfo.error && (!sweep || !sweepInfo.data ? <p className={ui.muted} role="status">Leyendo los parámetros de la versión…</p> : (
          <SweepForm
            info={sweepInfo.data} kind={kind} value={sweep} onChange={(next) => { setSweep(next); setErrors({}); }} errors={errors} split={split}
            windows={windows} trainPct={trainPct} onWindows={setWindows} onTrainPct={setTrainPct}
          />
        ))}
        {!isSweep && !isDraft && version.data && (
          <details className={ui.details} open={errors.params ? true : undefined}>
            <summary>Cambiar parámetros solo en esta prueba</summary>
            <div className={ui.detailsBody}>
              <ParamsPanel title="Parámetros de la prueba" hint="La versión no cambia." schema={declared.definition?.params} value={params ?? stringifyJson(original || {})} onChange={setParams} error={errors.params} />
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

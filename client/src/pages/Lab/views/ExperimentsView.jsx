import { useCallback, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { EmptyState } from '../../../components/shared/EmptyState';
import { SkeletonCardList } from '../../../components/shared/Skeleton';
import { useTradingContext } from '../../../context/TradingContext';
import { useDetailParam } from '../../../hooks/useDetailParam';
import { useMediaQuery } from '../../../hooks/useMediaQuery';
import { useRequest } from '../../../hooks/useRequest';
import { labApi } from '../../../services/api';
import { CompareRuns } from '../components/CompareRuns';
import { DecisionDialog } from '../components/DecisionDialog';
import { ExperimentDetail } from '../components/ExperimentDetail';
import { ExperimentList, MAX_COMPARED } from '../components/ExperimentList';
import { LegacyRuns } from '../components/LegacyRuns';
import { LoadError } from '../components/LoadError';
import { describeWaiting } from '../lib/labErrors';
import ui from '../Lab.module.css';
import styles from './ExperimentsView.module.css';

/** La prueba de la dirección, aunque no esté entre las cargadas. */
function useSelected(experiments, strategyId, id) {
  const found = experiments.items.find((item) => item.id === id) || null;
  const isMissing = Boolean(id) && !found && experiments.isLoaded;
  const request = useRequest(useCallback(() => (isMissing ? labApi.getExperiment(id) : Promise.resolve(null)), [isMissing, id]));
  const other = request.data && Number(request.data.strategyId) !== Number(strategyId);
  return { selected: found || (other ? null : request.data), error: other ? { code: 'NOT_FOUND' } : request.error, retry: request.retry };
}

export function ExperimentsView({ strategy, versions, experiments, decisions, onNewExperiment, onTryDraft, onRelaunch }) {
  const { addNotification } = useTradingContext();
  const isNarrow = useMediaQuery('(max-width: 1000px)');
  const route = useDetailParam('prueba', { push: isNarrow });
  const [params, setParams] = useSearchParams();
  const compared = params.get('comparar') || '';
  const [picked, setPicked] = useState(() => compared.split(',').map(Number).filter(Boolean).slice(0, MAX_COMPARED));
  const [deciding, setDeciding] = useState(null);

  const { items } = experiments;
  const askedId = Number(route.value) || null;
  // En el ordenador siempre hay una abierta: la última terminada, o la primera que haya.
  // Elegida una vez, no cambia hasta que llegue a la dirección, aunque entretanto termine otra.
  // Se olvida solo tras pintarse: un render de una transición que React descarta (el
  // cambio de dirección lo es) no debe borrarla, o el siguiente elegiría otra.
  const first = useRef(null);
  useEffect(() => { if (isNarrow || askedId !== null) first.current = null; }, [isNarrow, askedId]);
  if (!isNarrow && askedId === null) first.current ??= (items.find(({ status }) => status === 'completed') || items[0])?.id ?? null;
  const fallback = isNarrow || askedId !== null ? null : first.current;
  const selectedId = askedId ?? fallback;
  // La elegida por defecto pasa a la dirección: si no, al terminar otra cambiaría lo que se está leyendo.
  useEffect(() => {
    if (fallback === null || askedId !== null || compared) return;
    setParams((prev) => { const next = new URLSearchParams(prev); next.set('prueba', String(fallback)); return next; }, { replace: true });
  }, [fallback, askedId, compared, setParams]);
  const { selected, error, retry } = useSelected(experiments, strategy.id, selectedId);
  const isDetailOnly = isNarrow && (askedId !== null || Boolean(compared));
  const versionName = (id) => {
    const number = versions.data?.find((version) => version.id === id)?.number;
    return number ? `v${number}` : 'versión desconocida';
  };

  // En el teléfono el detalle sustituye a la lista: se empieza a leer por arriba.
  const top = useRef(null);
  const isShown = experiments.isLoaded && (items.length > 0 || askedId !== null);
  useEffect(() => {
    if (!isDetailOnly || !isShown) return;
    const header = document.querySelector('header')?.offsetHeight || 0;
    window.scrollTo?.({ top: Math.max(0, top.current.getBoundingClientRect().top + window.scrollY - header - 60) });
  }, [isDetailOnly, isShown, askedId, compared]);

  const setCompared = (value) => setParams((prev) => {
    const next = new URLSearchParams(prev);
    if (value) next.set('comparar', value); else next.delete('comparar');
    return next;
  }, { replace: !value || Boolean(compared) });
  const pick = (runId) => {
    const next = picked.includes(runId) ? picked.filter((id) => id !== runId) : [...picked, runId].slice(0, MAX_COMPARED);
    setPicked(next);
    if (compared) setCompared(next.length > 1 ? next.join(',') : '');
  };
  const select = (id) => {
    if (compared) setCompared('');
    route.open(id);
  };
  const cancel = async (experiment) => {
    const result = await labApi.cancelExperiment(experiment.id);
    experiments.put(result);
    experiments.refresh(experiment.id);
    if (result.status !== 'cancelled') addNotification('info', `La prueba ${experiment.id} ya había terminado.`);
  };
  const decide = async (decision) => {
    await decisions.record(decision);
    addNotification('success', 'Decisión guardada');
    setDeciding(null);
  };
  const createVersion = async (run) => {
    const version = await labApi.createVersionFromRun(run.id);
    addNotification('success', `Combinación guardada como v${version.number}`);
    versions.retry();
    return version;
  };
  const start = () => (versions.data?.length ? onNewExperiment(versions.data[0].id) : onTryDraft());
  const isEmpty = experiments.isLoaded && !items.length;

  return (
    <>
      {!isDetailOnly && (
        <div className={ui.spread}>
          <p className={ui.muted}>Con precios pasados de Hyperliquid o de otra fuente, comisiones y deslizamiento.</p>
          {!isEmpty && <button type="button" className="btn btn-primary" onClick={start}>+ Nueva prueba</button>}
        </div>
      )}
      {experiments.error && <LoadError what={experiments.isLoaded ? 'No se han podido actualizar las pruebas' : 'No se han podido cargar las pruebas'} error={experiments.error} onRetry={experiments.reload} />}
      {versions.error && <LoadError what="No se han podido cargar las versiones" error={versions.error} onRetry={versions.retry} />}
      {experiments.isLoading && <SkeletonCardList count={3} height={96} />}
      {isEmpty && !askedId && (
        <EmptyState icon="▷" title="Todavía sin pruebas" description="Una prueba calcula cómo le habría ido a una versión con precios pasados. Se guarda para compararla y decidir." action="Nueva prueba" onAction={start} />
      )}
      {isShown && (
        <div ref={top} className={styles.grid}>
          {!isDetailOnly && (
            <div className={ui.stack}>
              <ExperimentList experiments={experiments} versionName={versionName} selectedId={compared ? null : selectedId} picked={picked} waiting={describeWaiting(experiments.waiting)} onSelect={select} onPick={pick} />
              {picked.length > 0 && !compared && (
                <div className={styles.compareBar} role="status">
                  <span>{picked.length === 1 ? '1 marcada. Marca otra para comparar.' : `${picked.length} marcadas`}</span>
                  <button type="button" className="btn btn-ghost" onClick={() => setPicked([])}>Quitar</button>
                  <button type="button" className="btn btn-primary" disabled={picked.length < 2} onClick={() => setCompared(picked.join(','))}>Comparar</button>
                </div>
              )}
            </div>
          )}
          {(!isNarrow || isDetailOnly) && (
            <div className={ui.stack}>
              {isDetailOnly && !compared && <button type="button" className={`btn btn-ghost ${styles.back}`} onClick={route.close}>‹ Todas las pruebas</button>}
              {compared ? <CompareRuns key={compared} ids={compared} versionName={versionName} onClose={() => { setCompared(''); setPicked([]); }} /> : (
                <>
                  {error && <LoadError what={`No se ha podido abrir la prueba ${selectedId}`} error={error} onRetry={error.code === 'NOT_FOUND' ? undefined : retry} />}
                  {selected && (
                    <ExperimentDetail
                      key={selected.id} experiment={selected} versionName={versionName} versionExists={Boolean(versions.data?.some(({ id }) => id === selected.versionId))}
                      decisions={decisions.items} onRelaunch={onRelaunch} onCancel={cancel} onDecide={setDeciding} onCreateVersion={createVersion} onFresh={experiments.put}
                    />
                  )}
                </>
              )}
            </div>
          )}
        </div>
      )}
      <LegacyRuns strategies={[strategy]} strategyId={strategy.id} />
      {deciding && <DecisionDialog versions={versions.data || []} experiments={items} initial={deciding} onSubmit={decide} onClose={() => setDeciding(null)} />}
    </>
  );
}

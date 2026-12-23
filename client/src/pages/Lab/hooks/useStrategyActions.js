import { useCallback, useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { labApi, strategiesApi } from '../../../services/api';
import { DRAFT } from '../components/NewExperimentDialog';
import { LAB, strategyPath } from '../labRoutes';
import { draftToApi } from '../lib/draft';
import { portfolioResult } from '../lib/portfolio';
import { repeatConfig } from '../lib/runConfig';

/** Guardar versiones, probar y archivar. Todas lanzan si fallan: el motivo se enseña donde se pidieron. */
export function useStrategyActions({ strategy, draft, base, versions, experiments, allowLeave, addNotification }) {
  const navigate = useNavigate();
  const isMounted = useRef(true);
  useEffect(() => { isMounted.current = true; return () => { isMounted.current = false; }; }, []);

  /** Guarda lo que hay en pantalla como versión, hija de la que parte. Si el contenido ya era una versión, devuelve esa. */
  const saveVersion = useCallback(async (note) => {
    if (draft.isDirty) await draft.persist();
    const known = versions.data || [];
    // Se envía lo que se ve: el borrador del servidor puede ser ya el de otra pestaña.
    const { scriptSource, defaultParams: params } = draftToApi(draft.form);
    const version = await strategiesApi.saveVersion(strategy.id, { content: { scriptSource, params }, parentVersionId: base.version?.id, changeNote: note || undefined });
    const isNew = !known.some(({ id }) => id === version.id);
    addNotification(isNew ? 'success' : 'info', isNew
      ? `Versión guardada: v${version.number}`
      : `No se ha creado otra versión: este contenido ya estaba guardado como v${version.number}.`);
    base.setBase(version.id);
    versions.retry();
    return version;
  }, [strategy.id, draft, base, versions, addNotification]);

  const open = useCallback((experiment) => {
    experiments.put(experiment);
    experiments.refresh(experiment.id);
    if (isMounted.current) allowLeave(() => navigate(strategyPath(strategy.id, 'experimentos', { prueba: experiment.id })));
  }, [experiments, allowLeave, navigate, strategy.id]);

  const launch = useCallback(async ({ source, note, ...payload }) => {
    const versionId = source === DRAFT ? (await saveVersion(note)).id : source;
    open(await labApi.createExperiment({ versionId, ...payload }));
  }, [saveVersion, open]);

  /**
   * La misma prueba otra vez. `repeat`: calcularla de nuevo aunque ya exista un resultado idéntico.
   * Una cartera nunca lleva `repeat`: con todos sus activos terminados se recombina (no repite
   * ninguna prueba); si falta alguno, se lanza otra vez y el servidor reutiliza las terminadas.
   */
  const relaunch = useCallback(async (experiment, { repeat }) => {
    const isPortfolio = experiment.kind === 'portfolio';
    const runs = experiment.runs || [];
    const canRecombine = isPortfolio && ['completed', 'failed'].includes(experiment.status)
      && runs.length > 0 && runs.every(({ status }) => status === 'completed');
    if (canRecombine) {
      try {
        const fresh = await labApi.recombineExperiment(experiment.id);
        open(fresh);
        // Con el mismo código sale lo mismo y la pantalla no cambia: se dice qué ha pasado.
        // Si falló, ya lo explica la propia prueba.
        if (portfolioResult(fresh)) {
          const isSame = JSON.stringify(portfolioResult(experiment)) === JSON.stringify(portfolioResult(fresh));
          addNotification(isSame ? 'info' : 'success', isSame ? 'Cartera combinada de nuevo: el resultado no cambia.' : 'Cartera combinada de nuevo, con un resultado distinto.');
        }
        return;
      } catch (error) {
        // Algún activo no terminó (o lo sabe el servidor y no la lista): se lanza otra vez.
        if (error?.code !== 'PORTFOLIO_LEGS_INCOMPLETE') throw error;
      }
    }
    const params = runs[0]?.params;
    open(await labApi.createExperiment({
      versionId: experiment.versionId, hypothesis: experiment.hypothesis || undefined, config: repeatConfig(experiment.config),
      ...(isPortfolio && { kind: 'portfolio' }),
      ...(params && Object.keys(params).length > 0 && { params }),
      ...(repeat && !isPortfolio && { repeat: true }),
    }));
  }, [open, addNotification]);

  const archive = useCallback(async () => {
    await strategiesApi.remove(strategy.id);
    draft.copy.forget();
    addNotification('info', `Estrategia archivada: ${strategy.name}`);
    if (isMounted.current) allowLeave(() => navigate(LAB));
  }, [strategy, draft, addNotification, allowLeave, navigate]);

  return { saveVersion, launch, relaunch, archive };
}

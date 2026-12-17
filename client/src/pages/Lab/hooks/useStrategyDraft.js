import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { strategiesApi } from '../../../services/api';
import { stringifyJson } from '../../../utils/json';
import { useUnsavedCopy } from '../../../hooks/useUnsavedCopy';
import { checkDraft, draftFromApi, draftToApi, runKey } from '../lib/draft';
import { dropOldestTrial } from '../lib/trialRuns';

/** Borrador de `strategy`. Se monta una vez por estrategia (con `key`). */
export function useStrategyDraft({ strategy, onSaved, addNotification }) {
  const [form, setForm] = useState(() => draftFromApi(strategy));
  const [saved, setSaved] = useState(form);
  const [errors, setErrors] = useState({});
  const [saveError, setSaveError] = useState(null);
  const [isSaving, setIsSaving] = useState(false);
  const [isValidating, setIsValidating] = useState(false);
  const [validation, setValidation] = useState(null); // { key, result, error, at }
  const current = useRef(form);
  current.current = form;
  const readAt = useRef(strategy.updatedAt); // el borrador guardado del que se parte
  const isMounted = useRef(true);
  const validating = useRef(null); // la única comprobación cuya respuesta cuenta
  useEffect(() => {
    isMounted.current = true;
    return () => { isMounted.current = false; validating.current = null; };
  }, []);

  const isDirty = useMemo(() => JSON.stringify(form) !== JSON.stringify(saved), [form, saved]);
  const key = runKey(form);
  const recover = useCallback((copy) => { setForm((prev) => ({ ...prev, ...copy.form, id: prev.id })); setErrors({}); setSaveError(null); }, []);
  const copy = useUnsavedCopy({ scope: `estrategia:${strategy.id}`, form, saved, isDirty, base: readAt.current, onRecover: recover, makeRoom: dropOldestTrial });

  const update = useCallback((field, value) => {
    setForm((prev) => ({ ...prev, [field]: value }));
    setErrors(({ [field]: _removed, ...rest }) => rest);
  }, []);

  const validate = useCallback(() => {
    const next = checkDraft(form);
    setErrors(next);
    return Object.keys(next).length === 0;
  }, [form]);

  /**
   * Guarda lo que hay en pantalla y lo devuelve; lanza si no se pudo. Lo escrito mientras
   * tanto se conserva. Con `overwrite`, aunque otra pestaña haya guardado después de leerlo.
   */
  const persist = useCallback(async ({ overwrite = false } = {}) => {
    setIsSaving(true);
    setSaveError(null);
    try {
      const { id, ...payload } = draftToApi(form);
      const result = await strategiesApi.update(id, { ...payload, ...(!overwrite && { expectedUpdatedAt: readAt.current }) });
      readAt.current = result.updatedAt;
      const stored = draftFromApi(result);
      if (isMounted.current) {
        setSaved(stored);
        setForm((prev) => (prev === form ? stored : prev));
        onSaved(result);
      }
      return result;
    } finally {
      if (isMounted.current) setIsSaving(false);
    }
  }, [form, onSaved]);

  /** Guarda el borrador. Devuelve si se pudo; el motivo queda en `saveError`. */
  const save = useCallback(async ({ overwrite = false } = {}) => {
    if (!validate()) return false;
    try {
      await persist({ overwrite });
      addNotification('success', 'Borrador guardado');
      return true;
    } catch (error) {
      if (isMounted.current) setSaveError(error);
      else addNotification('error', `No se ha guardado «${form.name}»: ${error.message}`);
      return false;
    }
  }, [form.name, validate, persist, addNotification]);

  /** Se queda con lo que guardó la otra pestaña. Lo de esta pasa a ser una copia que se puede recuperar. */
  const { setAside } = copy;
  const loadSaved = useCallback(async () => {
    setIsSaving(true);
    try {
      const result = await strategiesApi.getById(strategy.id);
      if (!isMounted.current) return;
      setAside();
      readAt.current = result.updatedAt;
      const stored = draftFromApi(result);
      setSaved(stored);
      setForm(stored);
      setErrors({});
      setSaveError(null);
      onSaved(result);
    } catch (error) {
      if (isMounted.current) setSaveError(error);
    } finally {
      if (isMounted.current) setIsSaving(false);
    }
  }, [strategy.id, setAside, onSaved]);

  /** Pone en pantalla el contenido de una versión. No guarda nada. */
  const loadVersion = useCallback((version) => {
    setForm((prev) => ({ ...prev, scriptSource: version.scriptSource, defaultParams: stringifyJson(version.params || {}) }));
    setErrors({});
  }, []);

  const runValidation = useCallback(async () => {
    const problems = checkDraft(form);
    delete problems.name;
    setErrors(problems);
    if (Object.keys(problems).length) return;
    const run = {};
    validating.current = run;
    setIsValidating(true);
    const draftStrategy = draftToApi(form);
    let outcome;
    try {
      outcome = { result: await strategiesApi.validateDraft({
        strategyId: form.id, draftStrategy, asset: draftStrategy.assetUniverse[0] || 'BTC',
        timeframe: draftStrategy.timeframe, params: draftStrategy.defaultParams, limit: 250,
      }) };
    } catch (error) {
      outcome = { error };
    }
    if (validating.current !== run) return;
    validating.current = null;
    setIsValidating(false);
    setValidation({ key: runKey(form), at: Date.now(), ...outcome });
  }, [form]);

  return {
    form, saved, errors, saveError, isDirty, isSaving, isValidating,
    validation: validation?.key === key ? validation : null, // de otro código no dice nada
    update, validate, persist, save, loadSaved, loadVersion, runValidation,
    copy, isCopyOlder: Boolean(copy.offer) && copy.offer.base !== readAt.current, // el borrador se guardó después de hacerla
  };
}

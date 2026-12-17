import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { strategiesApi } from '../../../services/api';
import { stringifyJson } from '../../../utils/json';
import { checkDraft, draftFromApi, draftToApi, runKey } from '../lib/draft';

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
  const isMounted = useRef(true);
  const validating = useRef(null); // la única comprobación cuya respuesta cuenta
  useEffect(() => {
    isMounted.current = true;
    return () => { isMounted.current = false; validating.current = null; };
  }, []);

  const isDirty = useMemo(() => JSON.stringify(form) !== JSON.stringify(saved), [form, saved]);
  const key = runKey(form);

  const update = useCallback((field, value) => {
    setForm((prev) => ({ ...prev, [field]: value }));
    setErrors(({ [field]: _removed, ...rest }) => rest);
  }, []);

  const validate = useCallback(() => {
    const next = checkDraft(form);
    setErrors(next);
    return Object.keys(next).length === 0;
  }, [form]);

  /** Guarda `next` (lo que hay en pantalla) y lo devuelve; lanza si no se pudo. Lo escrito mientras tanto se conserva. */
  const persist = useCallback(async (next = form) => {
    setIsSaving(true);
    setSaveError(null);
    try {
      const { id, ...payload } = draftToApi(next);
      const result = await strategiesApi.update(id, payload);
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
  const save = useCallback(async () => {
    if (!validate()) return false;
    try {
      await persist();
      addNotification('success', 'Borrador guardado');
      return true;
    } catch (error) {
      if (isMounted.current) setSaveError(error);
      else addNotification('error', `No se ha guardado «${form.name}»: ${error.message}`);
      return false;
    }
  }, [form.name, validate, persist, addNotification]);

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
    update, validate, persist, save, loadVersion, runValidation,
  };
}

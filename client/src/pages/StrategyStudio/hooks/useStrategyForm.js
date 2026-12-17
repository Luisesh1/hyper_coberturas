import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { backtestingApi, strategiesApi } from '../../../services/api';
import { describeBacktestError } from '../../../utils/backtestErrors';
import { safeJsonParse, stringifyJson } from '../../../utils/json';
import { describeDecision } from '../../../utils/strategyDecision';
import { STRATEGY_TEMPLATES } from '../strategy-templates';

const DEFAULT_TEMPLATE = STRATEGY_TEMPLATES[0];

function blank() {
  return {
    id: null,
    name: '',
    description: '',
    assetUniverse: 'BTC',
    timeframe: DEFAULT_TEMPLATE.timeframe,
    defaultParams: stringifyJson(DEFAULT_TEMPLATE.defaultParams),
    scriptSource: DEFAULT_TEMPLATE.scriptSource,
    isActiveDraft: true,
  };
}

function fromTemplate(tpl) {
  return {
    id: null,
    name: tpl.name,
    description: tpl.description,
    assetUniverse: 'BTC',
    timeframe: tpl.timeframe,
    defaultParams: stringifyJson(tpl.defaultParams),
    scriptSource: tpl.scriptSource,
    isActiveDraft: true,
  };
}

function fromApi(s) {
  return {
    id: s.id,
    name: s.name,
    description: s.description || '',
    assetUniverse: Array.isArray(s.assetUniverse) ? s.assetUniverse.join(', ') : 'BTC',
    timeframe: s.timeframe || '15m',
    defaultParams: stringifyJson(s.defaultParams),
    scriptSource: s.scriptSource || DEFAULT_TEMPLATE.scriptSource,
    isActiveDraft: s.isActiveDraft ?? true,
  };
}

function buildDraftStrategy(form) {
  return {
    id: form.id,
    name: form.name,
    description: form.description,
    assetUniverse: form.assetUniverse.split(',').map((value) => value.trim()).filter(Boolean),
    timeframe: form.timeframe,
    defaultParams: safeJsonParse(form.defaultParams, {}),
    scriptSource: form.scriptSource,
    isActiveDraft: form.isActiveDraft,
  };
}

function validateForm(form, { requireName }) {
  const nextErrors = {};
  if (requireName && !form.name.trim()) nextErrors.name = 'Escribe un nombre';
  try {
    JSON.parse(form.defaultParams);
  } catch {
    nextErrors.defaultParams = 'El JSON no es válido';
  }
  if (!form.scriptSource.includes('module.exports')) {
    nextErrors.scriptSource = 'El código debe exportar una función con module.exports';
  }
  return nextErrors;
}

// Lo que se ejecuta: cambiar el nombre o la descripción no invalida un resultado.
const RUN_FIELDS = new Set(['scriptSource', 'defaultParams', 'assetUniverse', 'timeframe']);

export function useStrategyForm({ strategies, onReload, addNotification }) {
  const [form, setForm] = useState(blank);
  const [saved, setSaved] = useState(null);
  const [selectedId, setSelectedId] = useState(null);
  const [errors, setErrors] = useState({});
  const [saveError, setSaveError] = useState('');
  const [isSaving, setIsSaving] = useState(false);
  const [isArchiving, setIsArchiving] = useState(false);
  const archiving = useRef(false);
  const [isValidating, setIsValidating] = useState(false);
  const [isBacktesting, setIsBacktesting] = useState(false);
  const [validationResult, setValidationResult] = useState(null);
  const [backtestResult, setBacktestResult] = useState(null);
  const [lastValidationAt, setLastValidationAt] = useState(null);
  const [lastBacktestAt, setLastBacktestAt] = useState(null);
  const currentBacktest = useRef(null); // el único cuya respuesta cuenta
  const currentValidation = useRef(null); // igual
  const currentForm = useRef(form);
  currentForm.current = form;
  const opened = useRef(0); // cambia al abrir otra estrategia o plantilla

  // Al salir de la pantalla, ninguna respuesta pendiente cuenta ya.
  useEffect(() => () => {
    currentBacktest.current = null;
    currentValidation.current = null;
  }, []);

  const selected = useMemo(
    () => strategies.find((s) => Number(s.id) === Number(selectedId)) || null,
    [selectedId, strategies],
  );

  const isDirty = useMemo(() => {
    if (!saved) return form.name.trim().length > 0 || form.scriptSource !== DEFAULT_TEMPLATE.scriptSource;
    return JSON.stringify(form) !== JSON.stringify(saved);
  }, [form, saved]);

  useEffect(() => {
    if (!isDirty) return;
    const handler = (e) => { e.preventDefault(); e.returnValue = ''; };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [isDirty]);

  const check = useCallback((options) => {
    const nextErrors = validateForm(form, options);
    setErrors(nextErrors);
    return Object.keys(nextErrors).length === 0;
  }, [form]);
  const validate = useCallback(() => check({ requireName: true }), [check]);

  const resetRuntimeResults = useCallback((reason) => {
    setValidationResult(null);
    setBacktestResult(null);
    setLastValidationAt(null);
    setLastBacktestAt(null);
    if (currentBacktest.current) {
      currentBacktest.current = null;
      setIsBacktesting(false);
      addNotification('info', `Backtest descartado: ${reason}`);
    }
    if (currentValidation.current) {
      currentValidation.current = null;
      setIsValidating(false);
      addNotification('info', `Validación descartada: ${reason}`);
    }
  }, [addNotification]);

  const show = useCallback((nextForm, nextSaved) => {
    opened.current += 1;
    setSelectedId(nextForm.id);
    setForm(nextForm);
    setSaved(nextSaved);
    setErrors({});
    setSaveError('');
    resetRuntimeResults('has abierto otra estrategia.');
  }, [resetRuntimeResults]);

  const select = useCallback((strategy) => {
    const nextForm = strategy ? fromApi(strategy) : blank();
    show(nextForm, strategy ? nextForm : null);
  }, [show]);

  const selectTemplate = useCallback((tpl) => show(fromTemplate(tpl), null), [show]);

  const update = useCallback((field, value) => {
    setForm((prev) => ({ ...prev, [field]: value }));
    setErrors((prev) => {
      if (!prev[field]) return prev;
      const next = { ...prev };
      delete next[field];
      return next;
    });
    if (RUN_FIELDS.has(field)) resetRuntimeResults('la estrategia cambió mientras se calculaba.');
  }, [resetRuntimeResults]);

  /**
   * Guarda el borrador y lo devuelve; lanza si no se pudo. Lo escrito mientras
   * tanto se conserva y los cálculos en marcha siguen: el código es el mismo.
   */
  const persist = useCallback(async () => {
    const screen = opened.current;
    setIsSaving(true);
    setSaveError('');
    try {
      const { id, ...payload } = buildDraftStrategy(form);
      const result = id ? await strategiesApi.update(id, payload) : await strategiesApi.create(payload);
      if (opened.current === screen) {
        const stored = fromApi(result);
        const edited = currentForm.current !== form;
        setSaved(stored);
        setSelectedId(stored.id);
        setForm((prev) => (edited ? { ...prev, id: stored.id } : stored));
      }
      return result;
    } finally {
      setIsSaving(false);
    }
  }, [form]);

  /** Guarda el borrador. Si falla, el motivo queda en `saveError` y devuelve null. */
  const save = useCallback(async () => {
    if (!validate()) return null;
    const screen = opened.current;
    try {
      const result = await persist();
      addNotification('success', `Estrategia guardada: ${result.name}`);
      await onReload();
      return result;
    } catch (err) {
      if (opened.current === screen) setSaveError(err.message);
      else addNotification('error', `No se ha guardado «${form.name}»: ${err.message}`);
      return null;
    }
  }, [form.name, validate, persist, onReload, addNotification]);

  const archive = useCallback(async () => {
    if (!selected || archiving.current) return;
    archiving.current = true;
    setIsArchiving(true);
    try {
      await strategiesApi.remove(selected.id);
      addNotification('info', `Estrategia archivada: ${selected.name}`);
      // Entretanto se pudo abrir otra: esa no se toca.
      if (Number(currentForm.current.id) === Number(selected.id)) select(null);
    } catch (err) {
      addNotification('error', `No se ha podido archivar «${selected.name}»: ${err.message}`);
    } finally {
      archiving.current = false;
      setIsArchiving(false);
    }
    await onReload();
  }, [selected, addNotification, select, onReload]);

  const runValidation = useCallback(async () => {
    if (!check({ requireName: false })) return;

    const run = {};
    const isCurrent = () => currentValidation.current === run;
    currentValidation.current = run;
    setIsValidating(true);
    try {
      const draftStrategy = buildDraftStrategy(form);
      const result = await strategiesApi.validateDraft({
        strategyId: form.id || undefined,
        draftStrategy,
        asset: draftStrategy.assetUniverse[0] || 'BTC',
        timeframe: draftStrategy.timeframe,
        params: draftStrategy.defaultParams,
        limit: 250,
      });
      if (!isCurrent()) return;
      setValidationResult(result);
      setLastValidationAt(Date.now());
      addNotification('success', `Código válido. Señal: ${describeDecision(result)}`);
    } catch (err) {
      if (isCurrent()) addNotification('error', `Error al validar: ${err.message}`);
    } finally {
      if (isCurrent()) {
        currentValidation.current = null;
        setIsValidating(false);
      }
    }
  }, [form, check, addNotification]);

  const runBacktest = useCallback(async () => {
    if (!check({ requireName: false })) return;

    const run = {};
    const isCurrent = () => currentBacktest.current === run;
    currentBacktest.current = run;
    setIsBacktesting(true);
    let isDone = false;
    try {
      const draftStrategy = buildDraftStrategy(form);
      const result = await backtestingApi.simulate({
        strategyId: form.id || undefined,
        draftStrategy,
        asset: draftStrategy.assetUniverse[0] || 'BTC',
        timeframe: draftStrategy.timeframe,
        params: draftStrategy.defaultParams,
        limit: 300,
      });
      if (!isCurrent()) return;
      isDone = true;
      setBacktestResult(result);
      setLastBacktestAt(Date.now());
      addNotification('success', `Backtest: ${result.metrics?.trades || 0} operaciones`);
    } catch (err) {
      if (isCurrent()) addNotification('error', `Error en backtest: ${describeBacktestError(err.message)}`);
    } finally {
      if (isCurrent()) {
        currentBacktest.current = null;
        setIsBacktesting(false);
      }
    }
    // El resultado ya está en pantalla: la lista se pone al día sin retener el botón.
    if (isDone && form.id) await onReload();
  }, [form, check, addNotification, onReload]);

  return {
    form,
    errors,
    saveError,
    isDirty,
    selected,
    selectedId,
    isSaving,
    isArchiving,
    isValidating,
    isBacktesting,
    validationResult,
    backtestResult,
    lastValidationAt,
    lastBacktestAt,
    select,
    selectTemplate,
    update,
    validate,
    persist,
    save,
    archive,
    runValidation,
    runBacktest,
  };
}

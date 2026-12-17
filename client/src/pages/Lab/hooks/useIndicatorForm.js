import { useCallback, useMemo, useState } from 'react';
import { useUnsavedCopy } from '../../../hooks/useUnsavedCopy';
import { indicatorsApi } from '../../../services/api';
import { safeJsonParse, stringifyJson } from '../../../utils/json';
import { dropOldestTrial } from '../lib/trialRuns';

const INDICATOR_TEMPLATE = `module.exports.compute = function compute(input, params = {}) {
  const period = Number(params.period || 7);
  if (!Array.isArray(input) || input.length < period) return [];
  const closes = input.map((item) => Number(item.close ?? item));
  return closes.map((value, index) => {
    if (index < period - 1) return null;
    const window = closes.slice(index - period + 1, index + 1);
    const sum = window.reduce((acc, current) => acc + current, 0);
    return Number((sum / period).toFixed(6));
  });
};`;

function blank() {
  return { id: null, name: '', slug: '', parameterSchema: stringifyJson({ defaults: { period: 7 } }), scriptSource: INDICATOR_TEMPLATE };
}

function fromApi(ind) {
  return { id: ind.id, name: ind.name, slug: ind.slug, parameterSchema: stringifyJson(ind.parameterSchema), scriptSource: ind.scriptSource || INDICATOR_TEMPLATE };
}

export function useIndicatorForm({ indicators, onReload, addNotification }) {
  const [form, setForm] = useState(blank);
  const [saved, setSaved] = useState(form);
  const [saveError, setSaveError] = useState(null);
  const [selectedId, setSelectedId] = useState(null);
  const [errors, setErrors] = useState({});
  const [isSaving, setIsSaving] = useState(false);

  const selected = useMemo(
    () => indicators.find((i) => Number(i.id) === Number(selectedId)) || null,
    [indicators, selectedId],
  );

  const validate = useCallback(() => {
    const e = {};
    if (!form.name.trim()) e.name = 'Escribe un nombre';
    if (!form.slug.trim()) e.slug = 'Escribe un nombre corto';
    try { JSON.parse(form.parameterSchema); } catch { e.parameterSchema = 'El JSON no es válido'; }
    setErrors(e);
    return Object.keys(e).length === 0;
  }, [form]);

  const select = useCallback((indicator) => {
    const next = indicator ? fromApi(indicator) : blank();
    setSelectedId(indicator?.id || null);
    setForm(next);
    setSaved(next);
    setErrors({});
    setSaveError(null);
  }, []);

  const update = useCallback((field, value) => {
    setForm((prev) => ({ ...prev, [field]: value }));
    setErrors((prev) => { if (!prev[field]) return prev; const n = { ...prev }; delete n[field]; return n; });
  }, []);

  const save = useCallback(async () => {
    if (!validate()) return null;
    setIsSaving(true);
    setSaveError(null);
    try {
      const payload = { name: form.name, slug: form.slug, parameterSchema: safeJsonParse(form.parameterSchema, {}), scriptSource: form.scriptSource };
      const result = form.id ? await indicatorsApi.update(form.id, payload) : await indicatorsApi.create(payload);
      await onReload();
      select(result);
      addNotification('success', `Indicador guardado: @${result.slug}`);
      return result;
    } catch (err) {
      setSaveError(err);
      return null;
    } finally {
      setIsSaving(false);
    }
  }, [form, validate, onReload, addNotification, select]);

  const remove = useCallback(async () => {
    if (!selected) return false;
    try {
      await indicatorsApi.remove(selected.id);
      addNotification('info', `Indicador eliminado: @${selected.slug}`);
      select(null);
      await onReload();
      return true;
    } catch (err) {
      addNotification('error', `No se ha podido eliminar @${selected.slug}: ${err.message}`);
      return false;
    }
  }, [selected, addNotification, select, onReload]);

  const isDirty = JSON.stringify(form) !== JSON.stringify(saved);
  const recover = useCallback((copy) => { setForm((prev) => ({ ...prev, ...copy.form, id: prev.id })); setErrors({}); }, []);
  const copy = useUnsavedCopy({ scope: `indicador:${form.id ?? 'nuevo'}`, form, saved, isDirty, onRecover: recover, makeRoom: dropOldestTrial });
  return { copy, form, errors, saveError, isDirty, selected, selectedId, isSaving, select, update, save, remove };
}

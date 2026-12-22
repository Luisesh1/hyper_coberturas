import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useUnsavedCopy } from '../../../hooks/useUnsavedCopy';
import { digest } from '../../../lib/digest';
import { botsApi } from '../../../services/api';
import { dropOldestTrial } from '../../Lab/lib/trialRuns';
import { UNSAVED_REASON } from '../botView';
import { safeJsonParse, stringifyJson } from '../../../utils/json';
import { formatUsd } from '../../../utils/hyperliquidAccounts';

const MORE = 'Para más, «Pedir más».';

/** `versionId`: solo en un bot nuevo, la versión que se eligió para él; null usa el borrador de la estrategia. */
function blank(asset = 'BTC', accountId = null) {
  return {
    id: null, strategyId: '', versionId: null, accountId, asset, timeframe: '15m',
    size: '100', sizingMode: 'usd', pctEquity: '', leverage: '10', marginMode: 'cross',
    stopLossPct: '', takeProfitPct: '', params: stringifyJson({}),
  };
}

function fromApi(bot) {
  return {
    id: bot.id, strategyId: String(bot.strategyId), versionId: null, accountId: bot.accountId,
    asset: bot.asset, timeframe: bot.timeframe || '15m',
    size: String(bot.sizeUsd ?? bot.size), leverage: String(bot.leverage),
    sizingMode: bot.sizingMode || 'usd', pctEquity: bot.pctEquity == null ? '' : String(bot.pctEquity),
    marginMode: bot.marginMode,
    stopLossPct: bot.stopLossPct == null ? '' : String(bot.stopLossPct),
    takeProfitPct: bot.takeProfitPct == null ? '' : String(bot.takeProfitPct),
    params: stringifyJson(bot.params),
  };
}

// `updatedAt` cambia con cada evaluación, pausa o arranque: si la configuración es otra se sabe comparándola.
const sameSettings = (bot, form) => JSON.stringify(fromApi(bot)) === JSON.stringify(form);

const ACTIONS = {
  // { waiverReason, password }: la contraseña siempre; el motivo, con excepción.
  activate: (id, updatedAt, { waiverReason, password } = {}) => botsApi.activate(id, updatedAt, { ...(waiverReason && { waiverReason }), password }),
  pause: (id) => botsApi.pause(id),
  stop: (id) => botsApi.stop(id),
  duplicate: (id) => botsApi.duplicate(id),
  updateVersion: (id, _updatedAt, options) => (options ? botsApi.updateVersion(id, options) : botsApi.updateVersion(id)),
  archive: (id) => botsApi.remove(id),
};

const DONE = {
  activate: (id) => `Bot #${id} activado`,
  pause: (id) => `Bot #${id} pausado`,
  stop: (id) => `Bot #${id} detenido`,
  duplicate: (id, copy) => `Copia creada: bot #${copy?.id}`,
  updateVersion: (id, bot) => `Bot #${id} actualizado a la v${bot?.version?.number}`,
  archive: (id) => `Bot #${id} archivado`,
};

/** `canUseAccount(id)`: si un bot puede usar esa cuenta. */
export function useBotForm({ bots, selectedAsset, defaultAccountId, canUseAccount, onArchived, onReload, addNotification }) {
  const [form, setForm] = useState(() => blank(selectedAsset, defaultAccountId));
  const [saved, setSaved] = useState(form);
  const [selectedId, setSelectedId] = useState(null);
  const [runs, setRuns] = useState([]);
  const [errors, setErrors] = useState({});
  const [actionError, setActionError] = useState('');
  const [isConflict, setIsConflict] = useState(false); // se guardó otra configuración desde otro sitio
  const [isSaving, setIsSaving] = useState(false);
  const [isActing, setIsActing] = useState(false);
  // Crear o activar un bot real que no cumple los requisitos (lab/live-gates en el servidor):
  // { kind: 'create' | 'activate', gates, message, updatedAt }. Con motivo se puede reintentar.
  const [gateBlock, setGateBlock] = useState(null);
  const clearGateBlock = useCallback(() => setGateBlock(null), []);

  const selected = useMemo(
    () => bots.find((b) => Number(b.id) === Number(selectedId)) || null,
    [bots, selectedId],
  );
  const isDirty = JSON.stringify(form) !== JSON.stringify(saved);

  // Lo que hay en pantalla ahora, para lo que termina más tarde.
  const current = useRef({});
  current.current = { form, isDirty, selectedId };

  useEffect(() => {
    const fill = (prev) => (prev.id ? prev : {
      ...prev,
      accountId: prev.accountId || defaultAccountId,
      asset: prev.asset || selectedAsset || 'BTC',
    });
    setForm(fill);
    setSaved(fill);
  }, [defaultAccountId, selectedAsset]);

  const validate = useCallback(() => {
    const e = {};
    if (!form.strategyId) e.strategyId = 'Selecciona una estrategia';
    if (!form.accountId) e.accountId = 'Selecciona una cuenta';
    else if (!canUseAccount(form.accountId)) e.accountId = 'Elige una cuenta para bots';
    if (!form.size || !(Number(form.size) > 0)) e.size = 'El monto debe ser mayor que 0';
    if (form.sizingMode === 'pct_equity' && !(Number(form.pctEquity) > 0 && Number(form.pctEquity) <= 100)) {
      e.pctEquity = 'Entre 0 y 100';
    }
    if (!form.leverage || !(Number(form.leverage) >= 1)) e.leverage = 'El apalancamiento debe ser 1 o más';
    // Con máximos aprobados (pasó a real desde el Laboratorio), no por encima: como en el servidor.
    const limits = form.id && selected && Number(selected.id) === Number(form.id) ? selected : null;
    if (limits?.maxSizeUsd != null && form.sizingMode === 'pct_equity') e.pctEquity = 'Con máximos aprobados, el tamaño va en USD';
    else if (limits?.maxSizeUsd != null && Number(form.size) > limits.maxSizeUsd) e.size = `Máximo aprobado: ${formatUsd(limits.maxSizeUsd)}. ${MORE}`;
    if (limits?.maxLeverage != null && Number(form.leverage) > limits.maxLeverage) e.leverage = `Máximo aprobado: x${limits.maxLeverage}. ${MORE}`;
    if (form.stopLossPct && !(Number(form.stopLossPct) > 0)) e.stopLossPct = 'Debe ser positivo';
    if (form.takeProfitPct && !(Number(form.takeProfitPct) > 0)) e.takeProfitPct = 'Debe ser positivo';
    try { JSON.parse(form.params); } catch { e.params = 'El JSON no es válido'; }
    setErrors(e);
    return Object.keys(e).length === 0;
  }, [form, canUseAccount, selected]);

  const loadRuns = useCallback(async (botId, onError) => {
    try {
      const list = await botsApi.getRuns(botId);
      if (Number(current.current.selectedId) === Number(botId)) setRuns(list);
    } catch (err) {
      onError?.(err);
    }
  }, []);

  const select = useCallback((bot) => {
    const next = bot ? fromApi(bot) : blank(selectedAsset, defaultAccountId);
    setSelectedId(bot?.id || null);
    setErrors({});
    setActionError('');
    setIsConflict(false);
    setGateBlock(null);
    setForm(next);
    setSaved(next);
    setRuns([]);
    current.current.selectedId = bot?.id || null;
    if (bot) loadRuns(bot.id);
  }, [selectedAsset, defaultAccountId, loadRuns]);

  const update = useCallback((field, value) => {
    setForm((prev) => ({ ...prev, [field]: value }));
    setErrors((prev) => { if (!prev[field]) return prev; const n = { ...prev }; delete n[field]; return n; });
  }, []);

  /** `versionId`: la que se eligió para esa estrategia, o null. */
  const chooseStrategy = useCallback((strategyId, versionId = null) => {
    update('strategyId', strategyId);
    setForm((prev) => ({ ...prev, versionId: prev.id ? null : versionId }));
  }, [update]);

  /** Un bot nuevo para `strategy` y esa versión: se puede cambiar, y por sí solo no cuenta como un cambio sin guardar. */
  const prefill = useCallback((strategy, versionId = null) => {
    const fill = (prev) => (prev.id || prev.strategyId ? prev : {
      ...prev, strategyId: String(strategy.id), versionId,
      asset: strategy.assetUniverse?.find((asset) => asset !== '*') || prev.asset, // «*»: vale para cualquiera
      timeframe: strategy.timeframe || prev.timeframe,
    });
    setForm(fill);
    setSaved(fill);
  }, []);

  /**
   * Devuelve el id guardado, o null. Con `overwrite`, aunque se haya guardado otra cosa desde otro sitio.
   * `acceptParity`: la persona aceptó pasarlo a la ejecución nueva. `waiverReason`: al
   * crearlo, el motivo para saltarse los requisitos de prueba y sombra, con `password`
   * (la de la persona, otra vez).
   */
  const save = useCallback(async ({ overwrite = false, acceptParity = false, waiverReason = null, password = null } = {}) => {
    if (!validate()) return null;
    setIsSaving(true);
    setActionError('');
    setIsConflict(false);
    try {
      const latest = form.id && !overwrite ? await botsApi.getById(form.id) : null;
      if (latest && !sameSettings(latest, saved)) {
        if (current.current.selectedId === form.id) setIsConflict(true);
        return null;
      }
      const payload = {
        strategyId: Number(form.strategyId), accountId: form.accountId,
        asset: form.asset, timeframe: form.timeframe,
        sizeUsd: Number(form.size), leverage: Number(form.leverage),
        sizingMode: form.sizingMode,
        pctEquity: form.sizingMode === 'pct_equity' ? Number(form.pctEquity) : null,
        marginMode: form.marginMode,
        stopLossPct: form.stopLossPct === '' ? null : Number(form.stopLossPct),
        takeProfitPct: form.takeProfitPct === '' ? null : Number(form.takeProfitPct),
        params: safeJsonParse(form.params, {}),
        ...(acceptParity && { acceptParity: true }),
        ...(!form.id && form.versionId && { strategyVersionId: form.versionId }),
        ...(!form.id && waiverReason && { waiverReason, password }),
        ...(latest && { expectedUpdatedAt: latest.updatedAt }),
      };
      const result = form.id ? await botsApi.update(form.id, payload) : await botsApi.create(payload);
      await onReload();
      // Si entretanto siguió escribiendo o abrió otro bot, no se le pisa.
      const unchanged = current.current.form === form;
      if (unchanged) select(result);
      addNotification('success', `Bot #${result.id} guardado`);
      setGateBlock(null);
      return unchanged ? result.id : null;
    } catch (err) {
      setActionError(err.message);
      if (!form.id && Array.isArray(err?.details?.gates)) setGateBlock({ kind: 'create', gates: err.details.gates, message: err.message });
      return null;
    } finally {
      setIsSaving(false);
    }
  }, [form, saved, validate, onReload, addNotification, select]);

  /**
   * Devuelve si se hizo. Un fallo se queda en la ficha: suele explicar qué hacer antes.
   * `updatedAt`: al activar, el del bot que se enseñó para confirmar.
   */
  const action = useCallback(async (act, updatedAt, options) => {
    if (!selected) return false;
    const { id } = selected;
    const isOpen = () => Number(current.current.selectedId) === Number(id);
    // Activar usa lo guardado: nunca con otra cosa escrita en pantalla.
    if (act === 'activate' && current.current.isDirty) {
      setActionError(UNSAVED_REASON);
      return false;
    }
    setIsActing(true);
    setActionError('');
    try {
      const result = await ACTIONS[act](id, updatedAt, options);
      if (act === 'archive') onArchived(id);
      if (isOpen()) {
        if (act === 'archive') select(null);
        else if (act !== 'duplicate' && result?.id === id && !current.current.isDirty) select(result);
      }
      await onReload();
      addNotification('success', DONE[act](id, result));
      if (act === 'activate') setGateBlock(null);
      return true;
    } catch (err) {
      if (act === 'activate' && isOpen() && Array.isArray(err?.details?.gates)) {
        setGateBlock({ kind: 'activate', gates: err.details.gates, message: err.message, updatedAt });
      }
      if (isOpen()) setActionError(err.message);
      else addNotification('error', `Bot #${id}: ${err.message}`);
      await onReload(); // una pausa puede quedar pedida aunque falle
      return false;
    } finally {
      setIsActing(false);
    }
  }, [selected, onArchived, onReload, addNotification, select]);

  /** El bot tal como está guardado ahora, que pasa al formulario, o null (el motivo queda en la ficha). */
  const readSaved = useCallback(async () => {
    const { id } = selected;
    setIsActing(true);
    setActionError('');
    try {
      const bot = await botsApi.getById(id);
      if (Number(current.current.selectedId) !== Number(id)) return null;
      if (!current.current.isDirty) {
        setForm(fromApi(bot));
        setSaved(fromApi(bot));
      }
      return bot;
    } catch (err) {
      if (Number(current.current.selectedId) === Number(id)) setActionError(`No se ha podido comprobar lo guardado: ${err.message}`);
      return null;
    } finally {
      setIsActing(false);
    }
  }, [selected]);

  const recover = useCallback((copy) => { setForm((prev) => ({ ...prev, ...copy.form, id: prev.id })); setErrors({}); }, []);
  const copy = useUnsavedCopy({ scope: `bot:${form.id ?? 'nuevo'}`, form, saved, isDirty, base: form.id ? digest(JSON.stringify(saved)) : null, onRecover: recover, makeRoom: dropOldestTrial });

  /** Se queda con lo que se guardó desde otro sitio. Lo de aquí pasa a ser una copia que se puede recuperar. */
  const { setAside } = copy;
  const loadSaved = useCallback(async () => {
    setIsSaving(true);
    try {
      const bot = await botsApi.getById(form.id);
      if (current.current.selectedId !== form.id) return;
      setAside();
      select(bot);
      await onReload();
    } catch (err) {
      if (current.current.selectedId === form.id) setActionError(`No se ha podido cargar lo guardado: ${err.message}`);
    } finally {
      setIsSaving(false);
    }
  }, [form.id, setAside, select, onReload]);

  const discard = useCallback(() => {
    setForm(saved);
    setErrors({});
    setIsConflict(false);
  }, [saved]);

  const refreshRuns = useCallback(async () => {
    if (!selectedId) return;
    // Refresco de fondo (se dispara con cada evento WS del bot): no
    // notificamos para no molestar al usuario, pero lo dejamos en consola
    // para que un endpoint caído siga siendo diagnosticable.
    await loadRuns(selectedId, (err) => console.warn(`[bots] refreshRuns fallo para bot #${selectedId}:`, err.message));
  }, [selectedId, loadRuns]);

  return {
    form, errors, selected, selectedId, runs, isDirty, isSaving, isActing, actionError, isConflict,
    copy, select, prefill, chooseStrategy, update, discard, save, validate, loadSaved, action, readSaved, refreshRuns,
    gateBlock, clearGateBlock,
  };
}

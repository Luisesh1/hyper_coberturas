import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { readSession } from '../../../services/sessionStore';
import { describeError, loadBotLayer, loadLayer, loadLayerName, saveAsExperiment } from './layerApi';
import {
  addLayer, assetKeyOf, countCandles, hyperliquidAsset, isBotLayer, isSamePeriod, layerName, MAX_SIMULATED_CANDLES, plural,
} from './layerModel';
import { useBotLayerUpdates } from './useBotLayerUpdates';
import { formatTradeTime } from '../../../features/strategy-trades/tradeFormat';

// Las capas siguen al pasar del gráfico único a Multi‑TF y al volver. Solo en memoria y de quien las puso.
const memory = { owner: null, layers: [] };
let lastId = 0;

const currentUser = () => {
  const { user } = readSession();
  return user?.id ?? user?.userId ?? null;
};
/** Solo para pruebas. */
export function forgetLayers() { memory.owner = null; memory.layers = []; }

/** Las capas guardadas, solo si son de `user`. Sin saber quién es, no se guardan ni se leen. */
const layersOf = (user) => (user != null && memory.owner === user ? memory.layers : []);

/** Sin petición en marcha, una capa vuelve a lo último que tenía. */
const settled = (layer) => ({ ...layer, status: layer.operations ? 'ready' : 'stopped', isWaiting: false, pending: null });

/**
 * Capas de estrategias de una página y sus peticiones.
 *
 * El servidor admite una simulación a la vez y abrir las ejecuciones de una en una, así que cada
 * origen tiene su turno. Lo que esté en marcha se corta al quitar la capa, al salir y, si es una
 * simulación, al cambiar de activo. Mover la gráfica o cambiar de temporalidad no pide nada.
 *
 * `addSimulation`, `addExperiment`, `addBot` -> `{ layer, isNew }` o `{ error }`, y avisan del error. Una capa que ya
 * está se vuelve a pedir si falló o si cambia el periodo; si no, se avisa (salvo con `isQuiet`).
 *
 * Las de un bot (`addBot({ origin: 'shadow' | 'live', botId })`) se actualizan solas con los avisos del
 * WebSocket (useBotLayerUpdates): `refresh(id)` cambia sus operaciones sin pasar por «cargando» ni avisar,
 * y nunca mueve la gráfica.
 */
export function useStrategyLayers({ asset, notify }) {
  const [owner] = useState(() => ({ id: currentUser() })); // de quién son las capas de esta página
  const [layers, setLayers] = useState(() => layersOf(owner.id));
  const layersRef = useRef(layers);
  const jobs = useRef(new Map()); // id -> AbortController
  const turns = useRef({});
  const notifyRef = useRef(notify);
  notifyRef.current = notify;

  const isOpen = useRef(true);
  const tell = useCallback((type, text) => {
    if (currentUser() === owner.id) notifyRef.current?.(type, text);
  }, [owner]);

  // Una respuesta que llega tarde no escribe nada: ni tras cerrar la página ni para otro usuario.
  const commit = useCallback((change) => {
    if (!isOpen.current) return;
    const user = currentUser();
    const next = user === owner.id ? change : [];
    if (user !== owner.id) {
      owner.id = user;
      jobs.current.forEach((controller) => controller.abort());
      jobs.current.clear();
    } else if (user != null) {
      memory.owner = user;
      memory.layers = next;
    }
    layersRef.current = next;
    setLayers(next);
  }, [owner]);
  const find = (id) => layersRef.current.find((layer) => layer.id === id);
  const patch = useCallback((id, changes) => {
    commit(layersRef.current.map((layer) => (layer.id === id ? { ...layer, ...changes } : layer)));
  }, [commit]);

  // Una capa que llega por enlace solo trae ids. Sin nombre también se ve.
  const nameLayer = useCallback(async (id) => {
    const { versionId, number } = find(id) ?? {};
    if (!versionId || number) return;
    try {
      const named = await loadLayerName(versionId);
      if (find(id)) patch(id, named);
    } catch { /* se queda con «Estrategia 3» */ }
  }, [patch]);

  const stop = useCallback((id) => {
    jobs.current.get(id)?.abort();
    jobs.current.delete(id);
  }, []);

  /** `period`: otro inicio o final. Hasta que llegue el resultado se sigue viendo el anterior. */
  const start = useCallback((id, period) => {
    stop(id);
    const layer = find(id);
    if (!layer) return;
    const controller = new AbortController();
    const { signal } = controller;
    jobs.current.set(id, controller);
    // Con un resultado a la vista, el periodo nuevo no es el suyo hasta que termine.
    patch(id, { status: 'loading', isWaiting: false, error: null, ...(layer.operations ? { pending: period ?? null } : period) });

    const run = async () => {
      if (signal.aborted) return;
      try {
        const result = await loadLayer({ ...layer, ...period }, {
          signal, onWait: () => { if (!find(id)?.isWaiting) patch(id, { isWaiting: true }); },
        });
        if (signal.aborted) return;
        patch(id, { ...result, status: 'ready', isWaiting: false, pending: null });
        if (signal.aborted) return; // cambió la sesión
        if (!layer.versionId) nameLayer(id);
        if (layer.operations && !isBotLayer(layer)) {
          // Sin contar operaciones: en replay diría cuántas habrá.
          tell('success', `Calculada desde el ${formatTradeTime(result.actualFrom ?? result.from)}.`);
        }
      } catch (error) {
        if (signal.aborted) return;
        const text = describeError(error);
        if (layer.operations) {
          patch(id, settled(find(id)));
          if (signal.aborted) return;
          tell('error', `No se pudo calcular de nuevo. ${text} Se mantiene el resultado anterior.`);
        } else patch(id, { status: 'error', isWaiting: false, error: text });
      } finally {
        if (jobs.current.get(id) === controller) jobs.current.delete(id);
      }
    };
    turns.current[layer.origin] = (turns.current[layer.origin] ?? Promise.resolve()).then(run);

    if (layer.versionId) nameLayer(id);
  }, [nameLayer, patch, stop, tell]);

  const add = useCallback((spec, { isQuiet = false } = {}) => {
    const result = addLayer(layersRef.current, spec, lastId += 1);
    if (result.error) {
      tell('alert', result.error);
      return { error: result.error };
    }
    commit(result.layers);
    const { layer, isNew } = result;
    const hasFailed = layer.status === 'error' || layer.status === 'stopped';
    const period = layer.origin === 'simulation' ? { from: spec.from, to: spec.to } : undefined;
    if (isNew) start(layer.id);
    else if (hasFailed || (period && !isSamePeriod(layer, period))) start(layer.id, period);
    else if (!isQuiet) tell('alert', `${layerName(layer)} ya está en la gráfica con esos datos.`);
    return { layer, isNew };
  }, [commit, start, tell]);

  const addSimulation = useCallback((spec, options) => {
    const candles = countCandles(spec.from, spec.to, spec.timeframe);
    if (candles > MAX_SIMULATED_CANDLES) {
      const error = `Una simulación en pantalla admite ${plural(MAX_SIMULATED_CANDLES, 'vela', 'velas')} y ese periodo tiene ${plural(candles, 'vela', 'velas')}. Elige uno más corto o guárdala como prueba.`;
      tell('alert', error);
      return { error };
    }
    return add({ ...spec, origin: 'simulation' }, options);
  }, [add, tell]);
  const addExperiment = useCallback((spec, options) => add({ ...spec, origin: 'experiment' }, options), [add]);
  const addBot = useCallback((spec, options) => add(spec, options), [add]);

  /**
   * Vuelve a leer las operaciones de un bot. Si falla, se queda con las que tenía: ya llegará otro aviso.
   * Si ya se estaban leyendo, se vuelve a leer una vez al acabar: lo que estaba en marcha pudo leer
   * antes del fill que avisa.
   */
  const again = useRef(new Set());
  const refreshRef = useRef(null);
  const refresh = useCallback(async (id) => {
    const layer = find(id);
    if (!layer || !isBotLayer(layer)) return;
    if (jobs.current.has(id)) {
      again.current.add(id);
      return;
    }
    const controller = new AbortController();
    jobs.current.set(id, controller);
    try {
      const result = await loadBotLayer(layer, { signal: controller.signal });
      if (!controller.signal.aborted && find(id)) patch(id, { ...result, status: 'ready', error: null });
    } catch { /* se mantiene lo anterior */ } finally {
      if (jobs.current.get(id) === controller) jobs.current.delete(id);
      if (again.current.delete(id) && !controller.signal.aborted) refreshRef.current?.(id);
    }
  }, [patch]);
  refreshRef.current = refresh;

  const remove = useCallback((id) => {
    stop(id);
    commit(layersRef.current.filter((layer) => layer.id !== id));
  }, [commit, stop]);
  const toggleVisible = useCallback((id) => patch(id, { visible: !find(id)?.visible }), [patch]);
  const setOption = useCallback((id, option, value) => patch(id, { [option]: value }), [patch]);
  const retry = useCallback((id) => start(id), [start]);
  const extendRange = useCallback((id, from) => start(id, { from, to: find(id)?.to }), [start]);

  const save = useCallback(async (id) => {
    const layer = find(id);
    const target = hyperliquidAsset(layer);
    if (!target) return;
    try {
      const experiment = await saveAsExperiment(layer, target);
      tell('success', `${layerName(layer)}: prueba ${experiment.id} en la cola, sobre ${target} con datos de Hyperliquid.`);
    } catch (error) {
      tell('error', `No se pudo guardar como prueba. ${describeError(error)}`);
    }
  }, [tell]);

  // Al cambiar de activo, la simulación que esté en marcha ya no es para esta gráfica.
  const assetKey = assetKeyOf(asset);
  useEffect(() => {
    for (const layer of layersRef.current) {
      if (layer.origin !== 'simulation' || layer.status !== 'loading') continue;
      if (assetKeyOf({ symbol: layer.asset, datasource: layer.datasource }) === assetKey) continue;
      stop(layer.id);
      patch(layer.id, settled(layer));
    }
  }, [assetKey, patch, stop]);

  // Al salir se corta todo; lo que quedó a medias se vuelve a pedir al entrar en la otra vista.
  useEffect(() => {
    isOpen.current = true;
    const running = jobs.current;
    for (const layer of layersRef.current) {
      if (layer.status !== 'loading') nameLayer(layer.id); // solo pide el nombre si falta
      else if (!running.has(layer.id)) start(layer.id, layer.pending ?? undefined);
    }
    return () => {
      isOpen.current = false;
      running.forEach((controller) => controller.abort());
      running.clear();
    };
  }, [start, nameLayer]);

  useBotLayerUpdates({ layers, refresh });

  return useMemo(() => ({
    layers, addSimulation, addExperiment, addBot, refresh, remove, toggleVisible, setOption, retry, extendRange, save,
  }), [layers, addSimulation, addExperiment, addBot, refresh, remove, toggleVisible, setOption, retry, extendRange, save]);
}

export default useStrategyLayers;

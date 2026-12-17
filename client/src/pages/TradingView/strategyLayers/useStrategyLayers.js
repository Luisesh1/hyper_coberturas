import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { readSession } from '../../../services/sessionStore';
import { describeError, loadLayer, loadLayerName, saveAsExperiment } from './layerApi';
import {
  addLayer, assetKeyOf, countCandles, hyperliquidAsset, layerName, MAX_SIMULATED_CANDLES, plural,
} from './layerModel';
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

/** Sin petición en marcha, una capa vuelve a lo último que tenía. */
const settled = (layer) => ({ ...layer, status: layer.operations ? 'ready' : 'stopped', isWaiting: false });

/**
 * Capas de estrategias de una página y sus peticiones.
 *
 * El servidor admite una simulación a la vez y abrir las ejecuciones de una en una, así que cada
 * origen tiene su turno. Lo que esté en marcha se corta al quitar la capa, al salir y, si es una
 * simulación, al cambiar de activo. Mover la gráfica o cambiar de temporalidad no pide nada.
 *
 * `addSimulation`, `addExperiment` -> `{ layer, isNew }` o `{ error }`, y avisan del error.
 */
export function useStrategyLayers({ asset, notify }) {
  const [layers, setLayers] = useState(() => (memory.owner === currentUser() ? memory.layers : []));
  const layersRef = useRef(layers);
  const jobs = useRef(new Map()); // id -> AbortController
  const turns = useRef({});
  const notifyRef = useRef(notify);
  notifyRef.current = notify;

  const commit = useCallback((next) => {
    layersRef.current = next;
    memory.owner = currentUser();
    memory.layers = next;
    setLayers(next);
  }, []);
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
  const start = useCallback((id, period = {}) => {
    stop(id);
    const controller = new AbortController();
    const { signal } = controller;
    jobs.current.set(id, controller);
    const layer = find(id);
    patch(id, { status: 'loading', isWaiting: false, error: null });

    const run = async () => {
      if (signal.aborted) return;
      try {
        const result = await loadLayer({ ...layer, ...period }, {
          signal, onWait: () => { if (!find(id)?.isWaiting) patch(id, { isWaiting: true }); },
        });
        if (signal.aborted) return;
        patch(id, { ...result, status: 'ready', isWaiting: false });
        if (!layer.versionId) nameLayer(id);
        if (layer.operations) {
          notifyRef.current?.('success', `Calculada desde el ${formatTradeTime(result.actualFrom ?? result.from)}: de ${layer.operations.length} a ${plural(result.operations.length, 'operación', 'operaciones')}.`);
        }
      } catch (error) {
        if (signal.aborted) return;
        const text = describeError(error);
        if (layer.operations) {
          patch(id, settled(find(id)));
          notifyRef.current?.('error', `No se pudo calcular de nuevo. ${text} Se mantiene el resultado anterior.`);
        } else patch(id, { status: 'error', isWaiting: false, error: text });
      } finally {
        if (jobs.current.get(id) === controller) jobs.current.delete(id);
      }
    };
    turns.current[layer.origin] = (turns.current[layer.origin] ?? Promise.resolve()).then(run);

    if (layer.versionId) nameLayer(id);
  }, [nameLayer, patch, stop]);

  const add = useCallback((spec) => {
    const result = addLayer(layersRef.current, spec, lastId += 1);
    if (result.error) {
      notifyRef.current?.('alert', result.error);
      return { error: result.error };
    }
    commit(result.layers);
    if (result.isNew) start(result.layer.id);
    return { layer: result.layer, isNew: result.isNew };
  }, [commit, start]);

  const addSimulation = useCallback((spec) => {
    const candles = countCandles(spec.from, spec.to, spec.timeframe);
    if (candles > MAX_SIMULATED_CANDLES) {
      const error = `Una simulación en pantalla admite ${plural(MAX_SIMULATED_CANDLES, 'vela', 'velas')} y ese periodo tiene ${plural(candles, 'vela', 'velas')}. Elige uno más corto o guárdala como prueba.`;
      notifyRef.current?.('alert', error);
      return { error };
    }
    return add({ ...spec, origin: 'simulation' });
  }, [add]);
  const addExperiment = useCallback((spec) => add({ ...spec, origin: 'experiment' }), [add]);

  const remove = useCallback((id) => {
    stop(id);
    commit(layersRef.current.filter((layer) => layer.id !== id));
  }, [commit, stop]);
  const toggleVisible = useCallback((id) => patch(id, { visible: !find(id)?.visible }), [patch]);
  const setOption = useCallback((id, option, value) => patch(id, { [option]: value }), [patch]);
  const retry = useCallback((id) => start(id), [start]);
  const extendRange = useCallback((id, from) => start(id, { from }), [start]);

  const save = useCallback(async (id) => {
    const layer = find(id);
    const target = hyperliquidAsset(layer);
    if (!target) return;
    try {
      const experiment = await saveAsExperiment(layer, target);
      notifyRef.current?.('success', `${layerName(layer)}: prueba ${experiment.id} en la cola, sobre ${target} con datos de Hyperliquid.`);
    } catch (error) {
      notifyRef.current?.('error', `No se pudo guardar como prueba. ${describeError(error)}`);
    }
  }, []);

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
    const running = jobs.current;
    for (const layer of layersRef.current) if (layer.status === 'loading' && !running.has(layer.id)) start(layer.id);
    return () => {
      running.forEach((controller) => controller.abort());
      running.clear();
    };
  }, [start]);

  return useMemo(() => ({
    layers, addSimulation, addExperiment, remove, toggleVisible, setOption, retry, extendRange, save,
  }), [layers, addSimulation, addExperiment, remove, toggleVisible, setOption, retry, extendRange, save]);
}

export default useStrategyLayers;

import { useCallback, useEffect, useState } from 'react';
import { assetKeyOf, jumpToLayer, layerMismatch } from './layerModel';

/**
 * Lleva la gráfica hasta una capa recién añadida: espera a que tenga operaciones, carga las velas de su
 * época si hace falta y, si se pidió, abre una operación. `focusOn({ layerId, tradeId, openFrom })`:
 * con `openFrom` (clave del activo al pedirlo) abre además su activo, salvo que ya se haya cambiado a mano.
 *
 * En replay (`isReplay`, también mientras se prepara) la gráfica no se mueve: se olvida la petición y, si venía
 * de un enlace (`isLink`), se avisa.
 *
 * `loaded`: `{ id, assetKey, timeframe }` de la última carga de velas.
 */
export function useLayerFocus({ layers, asset, timeframe, loaded, candlesRef, isReplay, timeline, select, loadData, openLayer, notify }) {
  const [target, setTarget] = useState(null);
  const assetKey = assetKeyOf(asset);

  useEffect(() => {
    if (!target) return;
    const layer = layers.find(({ id }) => id === target.layerId);
    if (!layer || layer.status === 'error' || layer.status === 'stopped') { setTarget(null); return; }
    if (isReplay) {
      setTarget(null);
      if (target.isLink) notify?.('alert', 'El enlace no mueve la gráfica con el replay en marcha. Para ver esa estrategia, sal del replay y vuelve a abrir el enlace.');
      return;
    }
    if (!layer.operations) return;
    if (target.openFrom) {
      if (target.openFrom !== assetKey) { setTarget(null); return; }
      setTarget({ ...target, openFrom: null });
      openLayer(layer);
      return;
    }
    if (layerMismatch(layer, asset)) { setTarget(null); return; }
    if (loaded.assetKey !== assetKey || loaded.timeframe !== timeframe || loaded.isLoading || loaded.id === target.waitFrom) return;
    const jump = target.waitFrom == null && jumpToLayer(layer, target.tradeId, candlesRef.current, loaded.timeframe);
    if (jump) {
      setTarget({ ...target, waitFrom: loaded.id });
      loadData(jump);
      return;
    }
    if (target.tradeId != null && timeline.some((item) => item.layerId === layer.id && item.operation.id === target.tradeId)) {
      select(layer.id, target.tradeId);
    }
    setTarget(null);
  }, [target, layers, asset, assetKey, timeframe, loaded, candlesRef, isReplay, timeline, select, loadData, openLayer, notify]);

  return useCallback((request) => setTarget({ tradeId: null, openFrom: null, waitFrom: null, ...request }), []);
}

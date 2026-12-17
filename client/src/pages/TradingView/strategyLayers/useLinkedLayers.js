import { useCallback, useEffect, useRef, useState } from 'react';
import { assetKeyOf } from './layerModel';

/**
 * Pinta lo que pide la dirección, una vez por enlace. `link`: lo que devuelve parseChartLink, estable mientras no cambie.
 * La dirección se conserva para poder recargar; al quitar una capa, sale también de ella.
 */
export function useLinkedLayers({ link, searchParams, setSearchParams, asset, timeframe, loaded, rangeOf, strategies, focusOn, notify }) {
  const handled = useRef(new Set());
  const [pending, setPending] = useState([]); // simulaciones a la espera de las velas
  const assetKey = assetKeyOf(asset);
  const { addExperiment, addSimulation } = strategies;

  useEffect(() => {
    const problems = link.problems.filter((text) => !handled.current.has(text));
    problems.forEach((text) => { handled.current.add(text); notify?.('alert', text); });
    const isNew = ({ value }) => !handled.current.has(`${value}|${link.trade}`);
    const fresh = link.layers.filter(isNew);
    if (!fresh.length) return;
    fresh.forEach(({ value }) => handled.current.add(`${value}|${link.trade}`));
    const waiting = [];
    fresh.forEach((item, index) => {
      const tradeId = index === 0 ? link.trade : null;
      if (item.origin === 'simulation') {
        waiting.push({ versionId: item.id, from: link.from, to: link.to, tradeId, isFirst: index === 0, assetKey });
        return;
      }
      const { layer } = addExperiment({ runId: item.id });
      if (layer && index === 0) focusOn({ layerId: layer.id, tradeId, openFrom: assetKey });
    });
    if (waiting.length) setPending((list) => [...list, ...waiting]);
  }, [link, addExperiment, assetKey, focusOn, notify]);

  useEffect(() => {
    if (!pending.length || loaded.isLoading || loaded.assetKey !== assetKey || loaded.timeframe !== timeframe) return;
    setPending([]);
    const range = rangeOf(timeframe);
    for (const item of pending) {
      // Si entretanto se eligió otro activo, el enlace ya no manda.
      if (item.assetKey !== assetKey) continue;
      const { layer } = addSimulation({
        versionId: item.versionId, asset: asset.symbol, datasource: asset.datasource || 'hyperliquid', timeframe,
        from: item.from ?? range.from, to: item.to ?? range.to,
      });
      if (layer && item.isFirst) focusOn({ layerId: layer.id, tradeId: item.tradeId });
    }
  }, [pending, loaded, asset, assetKey, timeframe, rangeOf, addSimulation, focusOn]);

  /** Quita una capa de la dirección. */
  return useCallback((layer) => {
    const value = `${layer.origin}:${layer.origin === 'experiment' ? layer.runId : layer.versionId}`;
    const values = searchParams.getAll('layer');
    if (!values.includes(value)) return;
    for (const key of [...handled.current]) if (key.startsWith(`${value}|`)) handled.current.delete(key);
    const next = new URLSearchParams(searchParams);
    next.delete('layer');
    values.filter((item) => item !== value).forEach((item) => next.append('layer', item));
    if (values[0] === value) next.delete('trade');
    // Sin capas, el origen por defecto sería otro y la dirección volvería a mandar sobre el activo.
    if (next.has('symbol') && !next.has('datasource')) next.set('datasource', 'hyperliquid');
    // El resto del enlace ya está pintado: cambiar `trade` no es un enlace nuevo.
    for (const item of next.getAll('layer')) handled.current.add(`${item}|${next.get('trade')}`);
    setSearchParams(next, { replace: true });
  }, [searchParams, setSearchParams]);
}

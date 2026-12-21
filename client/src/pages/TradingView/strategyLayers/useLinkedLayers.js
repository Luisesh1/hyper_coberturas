import { useCallback, useEffect, useRef, useState } from 'react';
import { layerParam } from '../../../features/strategy-trades/chartLinks';
import { assetKeyOf, layerKey } from './layerModel';

/** Un mismo enlace se atiende una vez; si cambia el activo, el periodo o la operación, es otro. */
const linkKey = (value, params) => [value, ...['symbol', 'datasource', 'tf', 'from', 'to', 'trade'].map((name) => params.get(name))].join('|');

/**
 * Pinta lo que pide la dirección, una vez por enlace. `link`: lo que devuelve parseChartLink, estable mientras no cambie.
 * La dirección se conserva para poder recargar; al quitar una capa, sale también de ella.
 */
export function useLinkedLayers({ link, searchParams, setSearchParams, asset, timeframe, loaded, rangeOf, strategies, focusOn, notify }) {
  const handled = useRef(new Set());
  const [pending, setPending] = useState([]); // simulaciones a la espera de las velas
  const assetKey = assetKeyOf(asset);
  const { addBot, addExperiment, addSimulation } = strategies;
  // El activo que pide la dirección, que puede estar todavía cambiando.
  const symbol = searchParams.get('symbol');
  const linkedKey = symbol ? assetKeyOf({ symbol, datasource: searchParams.get('datasource') }) : assetKey;

  useEffect(() => {
    const problems = link.problems.filter((text) => !handled.current.has(text));
    problems.forEach((text) => { handled.current.add(text); notify?.('alert', text); });
    const keyOf = ({ value }) => linkKey(value, searchParams);
    const fresh = link.layers.filter((item) => !handled.current.has(keyOf(item)));
    if (!fresh.length) return;
    fresh.forEach((item) => handled.current.add(keyOf(item)));
    const waiting = [];
    fresh.forEach((item, index) => {
      const tradeId = index === 0 ? link.trade : null;
      if (item.origin === 'simulation') {
        waiting.push({ versionId: item.id, from: link.from, to: link.to, tradeId, isFirst: index === 0, assetKey: linkedKey });
        return;
      }
      const { layer } = item.origin === 'experiment'
        ? addExperiment({ runId: item.id }, { isQuiet: true })
        : addBot({ origin: item.origin, botId: item.id }, { isQuiet: true });
      if (layer && index === 0) focusOn({ layerId: layer.id, tradeId, openFrom: linkedKey, isLink: true });
    });
    if (waiting.length) setPending((list) => [...list, ...waiting]);
  }, [link, searchParams, addBot, addExperiment, linkedKey, focusOn, notify]);

  useEffect(() => {
    if (!pending.length || loaded.isLoading || loaded.assetKey !== assetKey || loaded.timeframe !== timeframe) return;
    setPending([]);
    const range = rangeOf(timeframe);
    for (const item of pending) {
      // Si entretanto se eligió otro activo, el enlace ya no manda.
      if (item.assetKey !== assetKey) continue;
      const spec = { versionId: item.versionId, asset: asset.symbol, datasource: asset.datasource || 'hyperliquid', timeframe };
      // Sin periodo en el enlace vale el que ya tenga la capa, si está.
      const key = layerKey({ ...spec, origin: 'simulation' });
      const known = strategies.layers.find((layer) => layerKey(layer) === key);
      const period = known?.pending ?? known ?? range;
      const { layer } = addSimulation({ ...spec, from: item.from ?? period.from, to: item.to ?? period.to }, { isQuiet: true });
      if (layer && item.isFirst) focusOn({ layerId: layer.id, tradeId: item.tradeId, isLink: true });
    }
  }, [pending, loaded, asset, assetKey, timeframe, rangeOf, strategies.layers, addSimulation, focusOn]);

  /** Quita una capa de la dirección. */
  return useCallback((layer) => {
    const value = layerParam(layer);
    const values = searchParams.getAll('layer');
    if (!values.includes(value)) return;
    for (const key of [...handled.current]) if (key.startsWith(`${value}|`)) handled.current.delete(key);
    const next = new URLSearchParams(searchParams);
    next.delete('layer');
    values.filter((item) => item !== value).forEach((item) => next.append('layer', item));
    if (values[0] === value) next.delete('trade');
    // Sin capas, el origen por defecto sería otro y la dirección volvería a mandar sobre el activo.
    if (next.has('symbol') && !next.has('datasource')) next.set('datasource', 'hyperliquid');
    // El resto del enlace ya está pintado: cambiar la dirección aquí no es un enlace nuevo.
    for (const item of next.getAll('layer')) handled.current.add(linkKey(item, next));
    setSearchParams(next, { replace: true });
  }, [searchParams, setSearchParams]);
}

import { useCallback, useEffect, useRef } from 'react';
import { useOptionalMarket } from '../../../context/MarketContext';
import { isPageActive, subscribePageActivity } from '../../../lib/pageActivity';

/** Avisos seguidos de un mismo bot se juntan en una sola petición. */
export const REFRESH_DELAY_MS = 1_500;

/** La capa de un bot a la que se refiere un aviso del WebSocket, o null. */
function botOf(message) {
  if (message?.type === 'bot_operations') return { origin: 'live', botId: message.botId };
  if (message?.type === 'shadow_event' && message.shadow) return { origin: 'shadow', botId: message.shadow.id };
  return null;
}

/**
 * Mantiene al día las capas de bots sin sondear: el servidor avisa a su dueño cuando un bot real
 * guarda fills (`bot_operations`) o una sombra cuenta velas (`shadow_event`), y solo entonces se
 * piden sus operaciones. Sin nadie mirando la página no se pide nada: se apunta y se pide al volver.
 * Al reconectar el WebSocket se pide todo una vez, por si se perdió algún aviso. Cada petición
 * reemplaza las operaciones, así que nada se duplica.
 */
export function useBotLayerUpdates({ layers, refresh }) {
  const market = useOptionalMarket();
  const addWsListener = market?.addWsListener;
  const wsReady = market?.wsReady ?? false;
  const layersRef = useRef(layers);
  layersRef.current = layers;
  const dirty = useRef(new Set());
  const timer = useRef(null);

  const flush = useCallback(() => {
    clearTimeout(timer.current);
    timer.current = null;
    if (!isPageActive()) return;
    const ids = [...dirty.current];
    dirty.current.clear();
    ids.forEach((id) => refresh(id));
  }, [refresh]);

  const mark = useCallback((ids) => {
    if (!ids.length) return;
    ids.forEach((id) => dirty.current.add(id));
    timer.current ??= setTimeout(flush, REFRESH_DELAY_MS);
  }, [flush]);

  const readyBotLayers = (match = () => true) => layersRef.current
    .filter((layer) => (layer.origin === 'shadow' || layer.origin === 'live') && layer.status === 'ready' && match(layer))
    .map(({ id }) => id);

  useEffect(() => addWsListener?.((message) => {
    const bot = botOf(message);
    if (bot) mark(readyBotLayers((layer) => layer.origin === bot.origin && layer.botId === bot.botId));
  }), [addWsListener, mark]); // eslint-disable-line react-hooks/exhaustive-deps

  // Solo al reconectar: la primera conexión llega con las capas recién pedidas.
  const connection = useRef({ wasReady: wsReady, hasBeenReady: wsReady });
  useEffect(() => {
    const { wasReady, hasBeenReady } = connection.current;
    if (wsReady && !wasReady && hasBeenReady) mark(readyBotLayers());
    connection.current = { wasReady: wsReady, hasBeenReady: hasBeenReady || wsReady };
  }, [wsReady, mark]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => subscribePageActivity((active) => {
    if (active && dirty.current.size) flush();
  }), [flush]);

  useEffect(() => () => clearTimeout(timer.current), []);
}

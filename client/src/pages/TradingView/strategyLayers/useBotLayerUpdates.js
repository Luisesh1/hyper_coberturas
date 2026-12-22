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
 * Lo que de una sombra cambia sus operaciones: la posición (con su SL/TP), lo realizado y
 * cuántas lleva cerradas. Si es igual que en el aviso anterior, no hay nada nuevo que pedir.
 * Un aviso sin `closedTrades` (servidor anterior) siempre pide.
 */
function shadowFingerprint(shadow) {
  if (shadow.closedTrades == null) return null;
  return JSON.stringify([shadow.status, shadow.position ?? null, shadow.realizedPnl ?? null, shadow.closedTrades, shadow.versionId ?? null, shadow.asset ?? null]);
}

/**
 * Mantiene al día las capas de bots sin sondear: el servidor avisa a su dueño cuando un bot real
 * guarda fills (`bot_operations`) o una sombra cuenta velas (`shadow_event`), y solo entonces se
 * piden sus operaciones. Sin nadie mirando la página no se pide nada: se apunta y se pide al volver.
 * Al reconectar el WebSocket se pide todo una vez, por si se perdió algún aviso. Cada petición
 * reemplaza las operaciones, así que nada se duplica.
 *
 * Un aviso para una capa que aún se está cargando no se pierde: queda apuntado y se pide en
 * cuanto termina, porque esa carga pudo leer antes del fill. Uno de una sombra cuyo resumen
 * no ha cambiado (shadowFingerprint) no pide nada.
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
    for (const id of [...dirty.current]) {
      const layer = layersRef.current.find((item) => item.id === id);
      if (!layer) dirty.current.delete(id);
      else if (layer.status === 'ready') {
        dirty.current.delete(id);
        refresh(id);
      } // cargando: sigue apuntada hasta que acabe
    }
  }, [refresh]);

  const mark = useCallback((ids) => {
    if (!ids.length) return;
    ids.forEach((id) => dirty.current.add(id));
    timer.current ??= setTimeout(flush, REFRESH_DELAY_MS);
  }, [flush]);

  // Las que se están cargando también: su carga pudo leer antes del aviso.
  const botLayers = (match = () => true) => layersRef.current
    .filter((layer) => (layer.origin === 'shadow' || layer.origin === 'live') && (layer.status === 'ready' || layer.status === 'loading') && match(layer))
    .map(({ id }) => id);

  const fingerprints = useRef(new Map()); // botId de la sombra -> último resumen
  useEffect(() => addWsListener?.((message) => {
    const bot = botOf(message);
    if (!bot) return;
    if (bot.origin === 'shadow') {
      const print = shadowFingerprint(message.shadow);
      if (print != null && fingerprints.current.get(bot.botId) === print) return;
      fingerprints.current.set(bot.botId, print);
    }
    mark(botLayers((layer) => layer.origin === bot.origin && layer.botId === bot.botId));
  }), [addWsListener, mark]); // eslint-disable-line react-hooks/exhaustive-deps

  // Una apuntada que estaba cargando y ya terminó: se pide ahora.
  useEffect(() => {
    const isWaiting = [...dirty.current].some((id) => layers.find((layer) => layer.id === id)?.status === 'ready');
    if (isWaiting && !timer.current) flush();
  }, [layers, flush]);

  // Solo al reconectar: la primera conexión llega con las capas recién pedidas.
  const connection = useRef({ wasReady: wsReady, hasBeenReady: wsReady });
  useEffect(() => {
    const { wasReady, hasBeenReady } = connection.current;
    if (wsReady && !wasReady && hasBeenReady) {
      fingerprints.current.clear(); // pudo perderse alguno
      mark(botLayers());
    }
    connection.current = { wasReady: wsReady, hasBeenReady: hasBeenReady || wsReady };
  }, [wsReady, mark]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => subscribePageActivity((active) => {
    if (active && dirty.current.size) flush();
  }), [flush]);

  useEffect(() => () => clearTimeout(timer.current), []);
}

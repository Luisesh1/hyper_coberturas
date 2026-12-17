import { useRef } from 'react';
import { NO_CUTOFF } from '../../../features/strategy-trades/tradeModel';
import { timeframeMs } from './replayUtils';

/**
 * Último instante que el replay ya ha enseñado. Antes de la primera sub-vela es el final de la última
 * vela pintada, no el ancla, que suele caer a mitad de una vela. Excluye la apertura siguiente.
 */
export function replayInstant({ progress, subTf }) {
  const { ltfTime, htfBucket } = progress ?? {};
  if (ltfTime != null) return ltfTime + (timeframeMs(subTf) || 0) - 1;
  return htfBucket != null ? htfBucket - 1 : -Infinity;
}

/**
 * Corte para lo que no debe adelantar el futuro; NO_CUTOFF fuera de replay.
 *
 * Al volver al ancla, o al cambiar de temporalidad, el replay deja de estar activo mientras el gráfico
 * sigue con sus velas: hasta que se carguen las del presente (`liveLoad` cambia) se conserva el último corte.
 */
export function useReplayCutoff(replay, liveLoad) {
  const held = useRef(null);
  if (replay.active) held.current = { cutoffMs: replayInstant(replay), liveLoad };
  else if (held.current && held.current.liveLoad !== liveLoad) held.current = null;
  return held.current ? held.current.cutoffMs : NO_CUTOFF;
}

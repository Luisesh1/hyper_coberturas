import { useRef } from 'react';

const NONE = [];

/**
 * Marcas ajenas para `reserved`, con la misma lista mientras digan lo mismo. Las de alertas se rehacen
 * en cada paso del replay, y una lista nueva obliga a recolocar todas las operaciones.
 */
export function useStableMarkers(markers) {
  const ref = useRef(NONE);
  const next = markers?.length ? markers : NONE;
  const isSame = next.length === ref.current.length && next.every((marker, i) => {
    const known = ref.current[i];
    return known.time === marker.time && known.position === marker.position && known.text === marker.text;
  });
  if (!isSame) ref.current = next;
  return ref.current;
}

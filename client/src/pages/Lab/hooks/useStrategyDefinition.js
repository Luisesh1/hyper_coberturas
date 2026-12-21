import { useEffect, useMemo, useState } from 'react';
import { useRequest } from '../../../hooks/useRequest';
import { strategyGuideApi } from '../../../services/api';

export const DESCRIBE_DELAY_MS = 700;

// Sin onBar no puede ser v2: el servidor ni carga el módulo (strategy-definition.js).
const isV2Source = (source) => /\bonBar\b/.test(source || '');

/**
 * Lo que declara el código (`{ contract, data, params, plots }`) para dibujar el
 * formulario de parámetros. Se pregunta al servidor al abrir y cuando se deja de
 * escribir. Mientras tanto, y si el código nuevo no se puede leer, se conserva lo
 * último que se leyó. Legacy: `definition` null. `delay`: 0 para un código que no se
 * está escribiendo (el de una versión guardada).
 */
export function useStrategyDefinition(source, { delay = DESCRIBE_DELAY_MS } = {}) {
  const [settled, setSettled] = useState(source);
  useEffect(() => {
    if (settled === source) return undefined;
    const timer = setTimeout(() => setSettled(source), delay);
    return () => clearTimeout(timer);
  }, [source, settled, delay]);

  const isV2 = isV2Source(settled);
  const load = useMemo(() => (isV2 ? ({ signal }) => strategyGuideApi.describe(settled, { signal }) : null), [isV2, settled]);
  const request = useRequest(load);
  const [last, setLast] = useState(null);
  useEffect(() => {
    if (request.data) setLast(request.data);
  }, [request.data]);

  if (!isV2 && !isV2Source(source)) return { definition: null, error: null, isLoading: false };
  const definition = request.data ?? last;
  return {
    definition: definition?.contract === 'v2' ? definition : null,
    error: request.error,
    isLoading: settled !== source || request.isLoading,
  };
}

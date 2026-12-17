/** Direcciones del Laboratorio. Lo que se está viendo va en la URL: recargar lo conserva. */
export const LAB = '/laboratorio';
export const LAB_BOTS = `${LAB}/bots`;
export const LAB_INDICATORS = `${LAB}/indicadores`;
export const VIEWS = [
  { id: 'codigo', label: 'Código' },
  { id: 'versiones', label: 'Versiones' },
  { id: 'experimentos', label: 'Pruebas' },
  { id: 'despliegue', label: 'Despliegue' },
];
export const isView = (view) => VIEWS.some(({ id }) => id === view);

/** `query`: `{ prueba: 31 }`, `{ version: 6 }`, `{ comparar: '30,31' }`. */
export function strategyPath(strategyId, view = 'codigo', query = {}) {
  const params = new URLSearchParams(Object.entries(query).filter(([, value]) => value != null).map(([key, value]) => [key, String(value)]));
  return `${LAB}/${strategyId}/${view}${params.size ? `?${params}` : ''}`;
}
export const botPath = (id, query = {}) => `${LAB_BOTS}?${new URLSearchParams({ bot: String(id), ...query })}`;
export const isInsideStrategy = (strategyId) => (location) => location.pathname.startsWith(`${LAB}/${strategyId}/`);

/**
 * «Ver en gráfica»: TradingView con una prueba (`experiment` y el id de su ejecución) o una versión
 * (`simulation`) pintada encima. Los nombres los pone esa pantalla: features/strategy-trades/chartLinks.js.
 */
export function chartPath(origin, id, { symbol, timeframe } = {}) {
  const params = new URLSearchParams({ layer: `${origin}:${id}` });
  if (symbol) { params.set('symbol', symbol); params.set('datasource', 'hyperliquid'); }
  if (timeframe) params.set('tf', timeframe);
  return `/trading-view?${params}`;
}

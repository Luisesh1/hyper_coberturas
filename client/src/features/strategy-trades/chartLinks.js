/**
 * «Ver en gráfica»: direcciones que abren TradingView con estrategias pintadas.
 *
 * - `layer`: `experiment:<id de la ejecución>`, `simulation:<id de la versión>`, `shadow:<id de la sombra>` o
 *   `live:<id del bot real>`. Se puede repetir, hasta 3 veces. Un bot, como una ejecución, abre su activo.
 * - `symbol`, `datasource`, `tf`: los de siempre en /trading-view. Una ejecución no los necesita: abre
 *   su activo en Hyperliquid y su temporalidad. Una simulación usa esos o, si faltan, los de la gráfica.
 * - `from`, `to`: periodo (ms) de las simulaciones. Sin ellos, desde la primera vela cargada.
 * - `trade`: id de la operación que se abre al llegar, de la primera capa.
 */
export const CHART_PATH = '/trading-view';
const MAX_LINKED_LAYERS = 3;
const DATASOURCES = ['hyperliquid', 'binance', 'yahoo'];
const SYMBOL = /^[A-Za-z0-9:@_./^=-]{1,40}$/;
const LAYER = /^(simulation|experiment|shadow|live):([1-9]\d{0,14})$/;
const INSTANT = /^\d{1,15}$/;
const MAX_TRADE_ID = 200;

/** `layers`: `[{ origin: 'experiment', runId }]`, `[{ origin: 'simulation', versionId }]` o `[{ origin: 'shadow' | 'live', botId }]`. */
/** El valor de `layer` de una capa. */
export function layerParam(layer) {
  if (layer.origin === 'experiment') return `experiment:${layer.runId}`;
  if (layer.origin === 'shadow' || layer.origin === 'live') return `${layer.origin}:${layer.botId}`;
  return `simulation:${layer.versionId}`;
}

export function chartLink(layers, { symbol, datasource, timeframe, from, to, trade } = {}) {
  const params = new URLSearchParams();
  for (const layer of [layers].flat()) {
    params.append('layer', layerParam(layer));
  }
  for (const [name, value] of Object.entries({ symbol, datasource, tf: timeframe, from, to, trade })) {
    if (value != null) params.set(name, String(value));
  }
  return `${CHART_PATH}?${params}`;
}

/**
 * Lo que pide una dirección, ya comprobado: `{ layers: [{ value, origin, id }], from, to, trade, isAssetValid, problems }`.
 * `value` es el texto del parámetro. Lo que no vale se descarta y se explica en `problems`.
 */
export function parseChartLink(searchParams) {
  const problems = new Set();
  const values = [...new Set(searchParams.getAll('layer'))];
  const layers = [];
  for (const value of values) {
    const [, origin, id] = LAYER.exec(value) ?? [];
    if (!origin) problems.add('El enlace a la estrategia no es válido.');
    else if (layers.length === MAX_LINKED_LAYERS) problems.add(`El enlace trae más de ${MAX_LINKED_LAYERS} estrategias. Se abren las ${MAX_LINKED_LAYERS} primeras.`);
    else layers.push({ value, origin, id: Number(id) });
  }
  const symbol = searchParams.get('symbol');
  const datasource = searchParams.get('datasource');
  if (values.length && ((symbol && !SYMBOL.test(symbol)) || (datasource && !DATASOURCES.includes(datasource)))) {
    return { layers: [], from: null, to: null, trade: null, isAssetValid: false, problems: ['El enlace pide un activo que no es válido.'] };
  }

  const [fromText, toText] = [searchParams.get('from'), searchParams.get('to')];
  let [from, to] = [fromText, toText].map((text) => (INSTANT.test(text ?? '') ? Number(text) : null));
  if (layers.length && ((fromText && from == null) || (toText && to == null) || (from != null && to != null && from >= to))) {
    problems.add('El periodo del enlace no es válido. Se usa el de la gráfica.');
    [from, to] = [null, null];
  }
  const trade = searchParams.get('trade');
  return { layers, from, to, trade: trade && trade.length <= MAX_TRADE_ID ? trade : null, isAssetValid: true, problems: [...problems] };
}

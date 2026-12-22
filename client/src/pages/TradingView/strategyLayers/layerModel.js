import { formatTradeTime, toFinite } from '../../../features/strategy-trades/tradeFormat';
import { operationAt } from '../../../features/strategy-trades/tradeModel';
import { formatNumber } from '../../../utils/formatters';
import { OVERLAY_TF_MS } from '../overlays/useChartOverlays';

/**
 * Capas de estrategias de la gráfica. Funciones puras.
 *
 * Layer = { id, origin: 'simulation' | 'experiment' | 'shadow' | 'live', versionId, asset, datasource, timeframe,
 *   from, to, color, visible, status: 'loading' | 'ready' | 'error' | 'stopped', operations }
 *
 * Además: strategyId, name y number (estrategia y número de versión), runId y experimentId (experimentos),
 * actualFrom, actualTo, partial y coverage (lo que se pudo calcular), pending (periodo que se está recalculando), showLinks, showLevels, isWaiting y error.
 * `shadow` y `live`: las de un bot (botId), que se actualizan solas; además omitted (más antiguas que no se
 * piden), dropped (cerradas que la sombra ya no guarda) e isCapped (el servidor no leyó todos los fills).
 */
export const MAX_LAYERS = 3;
/** Límite del servidor para una simulación en pantalla. Una prueba guardada admite MAX_EXPERIMENT_CANDLES. */
export const MAX_SIMULATED_CANDLES = 4_000;
export const MAX_EXPERIMENT_CANDLES = 20_000;
export const LAYER_COLORS = ['#5ca3ff', '#ffbf5f', '#b09bff'];
export const ORIGIN_LABELS = { simulation: 'Simulación', experiment: 'Experimento', shadow: 'Sombra', live: 'Real' };
/** Las de un bot: se piden por su id y se actualizan solas. */
export const isBotLayer = (layer) => layer.origin === 'shadow' || layer.origin === 'live';
/**
 * Cómo se dibujan sus flechas, para distinguirlas sin depender del color: rellenas las calculadas,
 * huecas las de una sombra (dinero simulado) y rellenas con borde las reales.
 */
export const ORIGIN_MARKS = { simulation: 'solid', experiment: 'solid', shadow: 'hollow', live: 'ringed' };
export const FULL_REASON = `Ya hay ${MAX_LAYERS} estrategias en la gráfica. Quita una para añadir otra.`;
const SOURCE_LABELS = { hyperliquid: 'Hyperliquid', binance: 'Binance', yahoo: 'Yahoo' };
const DAY_MS = 86_400_000;

export const sourceLabel = (datasource) => SOURCE_LABELS[datasource] ?? datasource;
export const assetKeyOf = ({ symbol, datasource }) => `${datasource || 'hyperliquid'}:${symbol}`;
const layerAssetKey = (layer) => `${layer.datasource}:${layer.asset}`;
export const plural = (count, one, many) => `${formatNumber(count, 0)} ${count === 1 ? one : many}`;

/** Dos capas iguales no aportan nada: la segunda solo vuelve a mostrar la primera. */
export function layerKey(layer) {
  if (layer.origin === 'experiment') return `experiment:${layer.runId}`;
  if (isBotLayer(layer)) return `${layer.origin}:${layer.botId}`;
  return [layer.origin, layer.versionId, layer.datasource, layer.asset, layer.timeframe].join(':');
}

export function layerName({ name, strategyId, number }) {
  const strategy = name || (strategyId ? `Estrategia ${strategyId}` : 'Estrategia');
  return number ? `${strategy} v${number}` : strategy;
}

/** `{ layers, layer, isNew }`, o `{ error }` si no cabe. */
export function addLayer(layers, spec, id) {
  const key = layerKey(spec);
  const known = layers.find((layer) => layerKey(layer) === key);
  if (known) {
    const shown = { ...known, visible: true };
    return { layers: layers.map((layer) => (layer === known ? shown : layer)), layer: shown, isNew: false };
  }
  if (layers.length >= MAX_LAYERS) return { error: FULL_REASON };
  const used = layers.map(({ color }) => color);
  const layer = {
    id, color: LAYER_COLORS.find((color) => !used.includes(color)), visible: true, showLinks: true, showLevels: true,
    status: 'loading', isWaiting: false, error: null, operations: null, ...spec,
  };
  return { layers: [...layers, layer], layer, isNew: true };
}

/** Por qué una capa no se pinta en esta gráfica y cuál abrir, o null si se pinta. */
export function layerMismatch(layer, asset) {
  if (!layer.asset || layerAssetKey(layer) === assetKeyOf(asset)) return null;
  const source = sourceLabel(layer.datasource);
  const text = layer.asset !== asset.symbol
    ? `Opera ${layer.asset}: aquí no se pinta`
    : `Solo se pinta con datos de ${source}`;
  return { text, asset: { symbol: layer.asset, datasource: layer.datasource, name: layer.asset }, action: `Abrir ${layer.asset} en ${source}` };
}

/** Lo que recibe useTradeLayer. `asset`: el de las velas que hay cargadas. */
export function tradeLayers(layers, asset) {
  const shown = layers.filter((layer) => layer.visible && layer.operations && !layerMismatch(layer, asset));
  return shown.map(({ id, origin, color, number, operations, showLinks, showLevels }) => {
    const common = { id, color, operations, showLinks, showLevels, mark: ORIGIN_MARKS[origin] ?? 'solid' };
    if (!isBotLayer({ origin })) return { ...common, label: shown.length > 1 && number ? `v${number}` : undefined, isLabelled: false };
    // Las de un bot siempre dicen de dónde son, también solas: «Real» no se puede confundir con una
    // prueba. Y cada operación, su versión: la del bot cuando se hizo, no la de ahora.
    const origins = ORIGIN_LABELS[origin];
    const operationLabels = new Map(operations.map((operation) => [
      operation.id, operation.versionNumber ? `${origins} v${operation.versionNumber}` : origins,
    ]));
    return { ...common, label: origins, operationLabels, isLabelled: true };
  });
}

/** Operaciones empezadas hasta el corte. */
export function countOperations(layer, cutoffMs) {
  return (layer.operations ?? []).filter(({ entry }) => toFinite(entry?.time) != null && entry.time <= cutoffMs).length;
}

/** Operaciones, cerradas y resultado de las cerradas, tal y como se conocían en el corte. */
export function summarize(layer, cutoffMs) {
  const known = (layer.operations ?? []).map((operation) => operationAt(operation, cutoffMs)).filter(Boolean);
  const closed = known.filter(({ status, pnl }) => status !== 'open' && toFinite(pnl) != null);
  return { total: known.length, closed: closed.length, net: closed.reduce((sum, { pnl }) => sum + Number(pnl), 0) };
}

// ── Periodo ──────────────────────────────────────────────────────────────────

/** Velas que cuenta el servidor en un periodo: por tiempo, haya o no mercado. */
export const countCandles = (from, to, timeframe) => Math.floor((to - from) / OVERLAY_TF_MS[timeframe]);

/** ¿El periodo pedido da las mismas velas que el de la capa? El final avanza con el reloj dentro de la vela en curso. */
export function isSamePeriod(layer, { from, to }) {
  const step = OVERLAY_TF_MS[layer.timeframe];
  const current = layer.pending ?? layer;
  return [[current.from, from], [current.to, to]].every(([a, b]) => Math.floor(a / step) === Math.floor(b / step));
}

/**
 * Periodo por defecto de una simulación: desde la primera vela cargada (`from`) hasta la última (`to`, su cierre).
 * En replay sigue hasta hoy, para que haya operaciones al avanzar; el corte oculta las que aún no tocan.
 * `isLimited`: no cabía entero y hay que decirlo antes de calcular.
 */
export function simulationRange({ from, to, timeframe, isReplay = false, now = Date.now() }) {
  const span = MAX_SIMULATED_CANDLES * OVERLAY_TF_MS[timeframe];
  const end = isReplay ? now : Math.min(to, now);
  const asked = countCandles(from, end, timeframe);
  if (asked <= MAX_SIMULATED_CANDLES) return { from, to: end, candles: asked, isLimited: false };
  // Como mucho sobra un trozo de la vela en curso.
  const limited = isReplay ? { from, to: from + span } : { from: to - span, to: end };
  return { ...limited, candles: MAX_SIMULATED_CANDLES, isLimited: true };
}

/** Inicios anteriores al actual para «Ampliar rango». `start`: `{ label, from }`, el que propone la gráfica. */
export function rangeOptions(layer, start, now = Date.now()) {
  const options = [
    start && { id: 'chart', ...start },
    { id: 'recent', label: 'Últimos 60 días', from: now - 60 * DAY_MS },
    { id: 'max', label: `El máximo en pantalla: ${formatNumber(MAX_SIMULATED_CANDLES, 0)} velas`, from: layer.to - MAX_SIMULATED_CANDLES * OVERLAY_TF_MS[layer.timeframe] },
  ];
  return options
    .filter((option) => option && option.from < layer.from)
    .map((option) => {
      const candles = countCandles(option.from, layer.to, layer.timeframe);
      return { ...option, candles, isTooLong: candles > MAX_SIMULATED_CANDLES };
    });
}

// ── Avisos ───────────────────────────────────────────────────────────────────

/** Qué conviene saber del resultado. `[{ id, text }]` */
export function layerNotices(layer) {
  const { datasource, timeframe, from, actualFrom, coverage } = layer;
  const notices = [];
  const older = (layer.omitted ?? 0) + (layer.dropped ?? 0);
  if (older > 0 || layer.isCapped) {
    const count = older > 0 ? `${plural(older, 'operación más antigua', 'operaciones más antiguas')} no se ${older === 1 ? 'muestra' : 'muestran'}` : 'Las operaciones más antiguas no se muestran';
    const why = layer.dropped > 0
      ? ': la sombra solo guarda las más recientes. El resultado de aquí es solo el de las que se ven; el de la sombra, con todas, está en el Laboratorio'
      : ': se pintan solo las más recientes, y el resultado de aquí es solo el de esas';
    notices.push({ id: 'older', text: `${count}${why}.` });
  }
  const other = layer.otherAssets;
  if (other?.count > 0) {
    const assets = other.assets.join(', ');
    notices.push({
      id: 'asset',
      text: `${plural(other.count, 'operación es', 'operaciones son')} de cuando el bot operaba ${assets} y no se ${other.count === 1 ? 'pinta' : 'pintan'} aquí, sobre ${layer.asset}.`,
    });
  }
  if (datasource && datasource !== 'hyperliquid') {
    notices.push({ id: 'source', text: `Calculada con datos de ${sourceLabel(datasource)}. Los bots operan en Hyperliquid y allí el resultado puede ser otro.` });
  }
  if (actualFrom != null && from != null && actualFrom - from > OVERLAY_TF_MS[timeframe]) {
    notices.push({ id: 'start', text: `Se pidió desde el ${formatTradeTime(from)}, pero solo se pudo calcular desde el ${formatTradeTime(actualFrom)}.` });
  }
  if (coverage?.missingCandles > 0) {
    notices.push({ id: 'missing', text: `${coverage.missingCandles === 1 ? 'Falta 1 vela' : `Faltan ${formatNumber(coverage.missingCandles, 0)} velas`} del periodo: el resultado puede ser distinto con todos los datos.` });
  }
  // Con los cierres del mercado no se puede saber si faltan datos: nunca decir que están todos.
  const closures = coverage?.possibleClosures;
  if (closures?.count > 0) {
    const longest = closures.longest ? ` El más largo va del ${formatTradeTime(closures.longest.from)} al ${formatTradeTime(closures.longest.to)}.` : '';
    notices.push({ id: 'closures', text: `Hay ${plural(closures.count, 'tramo', 'tramos')} sin velas. Puede que el mercado estuviera cerrado o que falten datos.${longest}` });
  }
  return notices;
}

// ── Laboratorio ──────────────────────────────────────────────────────────────

/** Nombre del activo en Hyperliquid, o null si no se puede deducir. El servidor comprueba que exista. */
export function hyperliquidAsset({ asset, datasource }) {
  if (datasource === 'hyperliquid') return asset;
  if (datasource === 'binance') return /^([A-Z0-9]+?)(USDT|USDC|FDUSD|BUSD|USD)$/.exec(asset)?.[1] ?? null;
  return /^([A-Z0-9]+)-USD$/.exec(asset)?.[1] ?? null;
}

/** Dónde se ve esta capa en el Laboratorio, o null mientras no se conozca su estrategia. */
export function labPath({ origin, strategyId, versionId, experimentId }) {
  if (!strategyId) return null;
  if (origin === 'shadow' || origin === 'live') return `/laboratorio/${strategyId}/despliegue${versionId ? `?version=${versionId}` : ''}`;
  return origin === 'experiment'
    ? `/laboratorio/${strategyId}/experimentos?prueba=${experimentId}`
    : `/laboratorio/${strategyId}/versiones?version=${versionId}`;
}

// ── Encuadre ─────────────────────────────────────────────────────────────────

/**
 * Velas que hay que cargar para ver la capa: `{ endTime, range }` como los de `loadData`, o null si ya se
 * ve alguna de sus operaciones (o la pedida). `candles`: las cargadas.
 */
export function jumpToLayer(layer, operationId, candles, timeframe, now = Date.now()) {
  const operations = layer.operations ?? [];
  const target = operationId == null ? null : operations.find(({ id }) => id === operationId);
  const wanted = target ? [target] : operations;
  if (!wanted.length || !candles?.length) return null;
  const tf = OVERLAY_TF_MS[timeframe];
  const [first, end] = [candles[0].time, candles[candles.length - 1].time + tf];
  if (wanted.some(({ entry }) => entry.time >= first && entry.time < end)) return null;
  const { entry, exits } = wanted[wanted.length - 1];
  const exitTime = Math.max(entry.time, ...(exits ?? []).map(({ time }) => time));
  // En una operación muy larga manda la entrada: con 500 velas no cabe todo.
  const last = Math.min(exitTime, entry.time + 400 * tf);
  return { endTime: Math.min(last + 50 * tf, now), range: { from: entry.time - 60 * tf, to: last + 10 * tf } };
}

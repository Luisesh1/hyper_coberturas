import { loadStoredForm, parseJsonObject } from '../../../components/Backtesting/backtesting-utils';
import { looksSecret } from '../../../lib/secrets';
import { TIMEFRAME_VALUES } from '../../../config/timeframes';

/** Con qué se prueba: lo que se escribe en el formulario y lo que se envía. */

const STORAGE_KEY = 'hl_lab_run_config';
const MINUTE = 60_000;
const DURATION = { '1m': MINUTE, '5m': 5 * MINUTE, '15m': 15 * MINUTE, '1h': 60 * MINUTE, '4h': 240 * MINUTE, '1d': 1440 * MINUTE, '1w': 10080 * MINUTE };
// Hyperliquid guarda unas 5,000 velas de cada temporalidad y las primeras 300 preparan los indicadores.
const MAX_CANDLES = 4_650;
/** Más velas que estas no caben en un ensayo: van como prueba. */
export const MAX_TRIAL_CANDLES = 1_000;

export const RANGES = [
  { id: '250', label: '250 velas', candles: 250 },
  { id: '500', label: '500 velas', candles: 500 },
  { id: '1000', label: '1,000 velas', candles: 1000 },
  { id: 'max', label: 'Todo lo que hay', trialLabel: '4,650 velas', candles: MAX_CANDLES }, // Binance y Yahoo tienen más
  { id: 'custom', label: 'Elegir fechas', candles: null },
];
export const SOURCE_LABELS = { hyperliquid: 'Hyperliquid', binance: 'Binance Spot', yahoo: 'Yahoo' };
/** Cómo nombra cada fuente sus activos, para quien los escribe. */
export const SOURCE_EXAMPLES = { hyperliquid: 'BTC, ETH, xyz:SP500…', binance: 'BTCUSDT, ETHUSDT…', yahoo: 'BTC-USD, ^NDX, GC=F, NVDA…' };
/** La fuente de un formulario o de una configuración guardada: sin ella, Hyperliquid. */
export const sourceOf = ({ datasource } = {}) => (Object.hasOwn(SOURCE_LABELS, datasource) ? datasource : 'hyperliquid');
/** Solo se envía si no es la de siempre: una prueba con Hyperliquid se pide igual que antes. */
export const sourceField = (form) => (sourceOf(form) === 'hyperliquid' ? {} : { datasource: sourceOf(form) });
export const PRESETS = {
  rapido: { range: '250', stopLossPct: '', takeProfitPct: '' },
  completo: { range: 'max', stopLossPct: '1.5', takeProfitPct: '3', feeBps: '4.5', slippageBps: '2' },
};

// Lo que se recuerda entre estrategias. El activo, la temporalidad y el periodo, de cada una.
const SHARED = ['datasource', 'sizingMode', 'sizeUsd', 'pctEquity', 'leverage', 'marginMode', 'stopLossPct', 'takeProfitPct', 'feeBps', 'slippageBps', 'range', 'overlays'];
const OWN = ['asset', 'timeframe', 'range', 'from', 'to'];
const MAX_REMEMBERED = 50;
const pick = (source, keys) => Object.fromEntries(keys.filter((key) => source?.[key] !== undefined).map((key) => [key, source[key]]));

function readStorage() {
  try {
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY));
    return stored && typeof stored === 'object' ? stored : null;
  } catch {
    return null; // se empieza de nuevo
  }
}

/** Lo recordado de la pantalla anterior, salvo los costes: allí empezaban en cero. */
function readLegacy(strategy) {
  const form = loadStoredForm();
  const shared = pick(form, SHARED.filter((key) => !['feeBps', 'slippageBps', 'range'].includes(key)));
  if (!form || !strategy?.id || String(form.strategyId) !== String(strategy.id)) return shared;
  return { ...shared, ...pick({ ...form, range: form.rangeMode }, OWN) };
}

// Si la estrategia cambia de activo o de temporalidad, lo recordado deja de valer.
const basisOf = (strategy) => `${strategy?.assetUniverse}|${strategy?.timeframe}`;

// Una cartera admite la coma decimal y pudo guardar «4,5»: aquí vuelve como «4.5», o el campo
// lo rechazaría sin decir por qué. Solo la coma decimal clara; lo demás se deja como estaba.
const DECIMAL_COMMA = /^-?\d*,\d+$/;
const NUMERIC = ['sizeUsd', 'pctEquity', 'leverage', 'stopLossPct', 'takeProfitPct', 'feeBps', 'slippageBps'];
const withDecimalPoint = (form) => Object.fromEntries(Object.entries(form).map(([key, value]) => (
  [key, NUMERIC.includes(key) && typeof value === 'string' && DECIMAL_COMMA.test(value.trim()) ? value.trim().replace(',', '.') : value]
)));

function readStored(strategy) {
  const stored = readStorage();
  if (!stored) return readLegacy(strategy);
  const own = stored.byStrategy?.[strategy?.id];
  return withDecimalPoint({ ...pick(stored, SHARED), ...(own?.basis === basisOf(strategy) && pick(own, OWN)) });
}

export function initialRunForm(strategy) {
  const form = {
    datasource: 'hyperliquid', sizingMode: 'usd', sizeUsd: '100', pctEquity: '10', leverage: '10', marginMode: 'cross',
    stopLossPct: '', takeProfitPct: '', feeBps: '4.5', slippageBps: '2', range: '1000', overlays: [],
    asset: cleanAsset(strategy?.assetUniverse?.find((asset) => asset !== '*') || 'BTC'), // «*»: vale para cualquiera
    timeframe: TIMEFRAME_VALUES.includes(strategy?.timeframe) ? strategy.timeframe : '15m',
    from: '', to: '',
    ...readStored(strategy),
  };
  return { ...form, timeframe: TIMEFRAME_VALUES.includes(form.timeframe) ? form.timeframe : '15m' };
}
export function rememberRunForm(form, strategy) {
  try {
    const { range: previous, byStrategy = {} } = readStorage() || {};
    const shared = pick(form, SHARED);
    if (shared.overlays) shared.overlays = shared.overlays.filter((overlay) => !looksSecret(overlay));
    // Unas fechas concretas solo sirven en su estrategia.
    if (shared.range === 'custom') { if (previous) shared.range = previous; else delete shared.range; }
    const { [strategy?.id]: _replaced, ...others } = byStrategy;
    const own = strategy?.id ? { [strategy.id]: { ...pick(form, OWN), basis: basisOf(strategy), at: Date.now() } } : {};
    const recent = Object.entries(others).sort(([, a], [, b]) => (b.at || 0) - (a.at || 0)).slice(0, MAX_REMEMBERED - 1);
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...shared, byStrategy: { ...Object.fromEntries(recent), ...own } }));
  } catch { /* sin sitio en el navegador: solo se pierde la comodidad */ }
}

/** `{ from, to }` en ms, o null si faltan fechas. */
export function periodOf(form, now = Date.now()) {
  if (form.range !== 'custom') {
    const { candles } = RANGES.find(({ id }) => id === form.range) || RANGES[2];
    return { from: now - candles * DURATION[form.timeframe], to: now };
  }
  const [from, to] = [new Date(form.from).getTime(), new Date(form.to).getTime()];
  return Number.isFinite(from) && Number.isFinite(to) ? { from, to } : null;
}
export const candlesIn = ({ from, to }, timeframe) => Math.floor((to - from) / DURATION[timeframe]);

const NUMBERS = {
  sizeUsd: { when: (form) => form.sizingMode === 'usd', min: 1, text: 'Escribe un importe de 1 dólar o más' },
  pctEquity: { when: (form) => form.sizingMode === 'pct_equity', min: 0.1, max: 100, text: 'Entre 0.1 y 100' },
  leverage: { min: 1, max: 100, text: 'Entre 1 y 100' },
  feeBps: { min: 0, max: 1000, text: 'Entre 0 y 1,000' },
  slippageBps: { min: 0, max: 1000, text: 'Entre 0 y 1,000' },
  stopLossPct: { optional: true, min: 0.001, max: 100, text: 'Entre 0 y 100, o vacío' },
  takeProfitPct: { optional: true, min: 0.001, text: 'Más de 0, o vacío' },
};

/** Motivos por campo, con los mismos nombres que usa el servidor. */
export function checkRunForm(form, now = Date.now()) {
  const errors = {};
  if (!form.asset.trim()) errors.asset = 'Escribe un activo';
  for (const [key, rule] of Object.entries(NUMBERS)) {
    if (rule.when && !rule.when(form)) continue;
    const text = String(form[key] ?? '').trim();
    if (!text && rule.optional) continue;
    const value = Number(text);
    if (!text || !Number.isFinite(value) || value < rule.min || value > (rule.max ?? Infinity)) errors[key] = rule.text;
  }
  const period = periodOf(form, now);
  if (!period) errors.from = 'Elige las dos fechas';
  else if (period.from >= period.to) errors.to = 'Tiene que ser posterior al inicio';
  else if (period.to > now + MINUTE) errors.to = 'No puede estar en el futuro';
  return errors;
}

/** «btc» es BTC, pero en Hyperliquid «kPEPE» no es «KPEPE»: con mayúsculas escritas, se respetan. */
export const cleanAsset = (value) => {
  const text = String(value).trim();
  return text === text.toLowerCase() ? text.toUpperCase() : text;
};
const optional = (value) => (String(value ?? '').trim() === '' ? undefined : Number(value));
const money = (form) => ({
  sizingMode: form.sizingMode,
  ...(form.sizingMode === 'pct_equity' ? { pctEquity: Number(form.pctEquity) } : { sizeUsd: Number(form.sizeUsd) }),
  leverage: Number(form.leverage), marginMode: form.marginMode,
  feeBps: Number(form.feeBps), slippageBps: Number(form.slippageBps),
});
const defined = (object) => Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined));

/** `config` de una prueba. */
export function toConfig(form, now = Date.now()) {
  return defined({
    asset: cleanAsset(form.asset), timeframe: form.timeframe, ...sourceField(form), ...periodOf(form, now), ...money(form),
    stopLossPct: optional(form.stopLossPct), takeProfitPct: optional(form.takeProfitPct),
  });
}

/** Cuerpo de un ensayo con el código sin guardar. */
export function toTrial(form, draftStrategy, now = Date.now()) {
  const { candles } = RANGES.find(({ id }) => id === form.range) || {};
  const period = periodOf(form, now);
  return {
    strategyId: draftStrategy.id || undefined, draftStrategy,
    datasource: form.datasource, asset: cleanAsset(form.asset), timeframe: form.timeframe, params: draftStrategy.defaultParams,
    ...money(form), sizeUsd: Number(form.sizeUsd) || 100, pctEquity: Number(form.pctEquity) || 10,
    stopLossPct: optional(form.stopLossPct) ?? null, takeProfitPct: optional(form.takeProfitPct) ?? null,
    ...(candles && candles <= MAX_TRIAL_CANDLES
      ? { limit: candles, from: null, to: null }
      : { from: new Date(period.from).toISOString(), to: new Date(period.to).toISOString() }),
    overlayRequests: form.overlays.map(({ id, kind, slug, params, pane }) => ({ id, kind, slug, pane, params: parseJsonObject(params, {}) })),
  };
}

const CONFIG_KEYS = ['asset', 'timeframe', 'datasource', 'from', 'to', 'sizingMode', 'sizeUsd', 'pctEquity', 'leverage', 'marginMode', 'stopLossPct', 'takeProfitPct', 'feeBps', 'slippageBps'];
// Lo propio de una cartera: sus activos, el capital con valor fijo y los límites.
const PORTFOLIO_KEYS = ['assets', 'accountUsd', 'maxOpenTrades', 'maxRiskTrades'];
/** La `config` guardada de una prueba, tal como la acepta el alta de otra. */
export const repeatConfig = (config = {}) => Object.fromEntries(
  Object.entries(pick(config, Array.isArray(config.assets) ? [...CONFIG_KEYS, ...PORTFOLIO_KEYS] : CONFIG_KEYS)).filter(([, value]) => value !== null),
);

const LABELS = {
  asset: 'activo', timeframe: 'temporalidad', datasource: 'origen de los precios', from: 'inicio', to: 'final',
  sizingMode: 'forma de elegir el tamaño', sizeUsd: 'importe por operación', pctEquity: 'porcentaje por operación',
  leverage: 'apalancamiento', marginMode: 'margen', stopLossPct: 'stop loss', takeProfitPct: 'take profit', feeBps: 'comisión', slippageBps: 'deslizamiento',
};
export const configLabel = (key) => LABELS[key] || key;

export function describeConfig(config = {}) {
  return [
    `${config.asset} · ${config.timeframe}`,
    config.sizingMode === 'pct_equity' ? `${config.pctEquity}% por operación` : config.sizeUsd != null && `$${config.sizeUsd} por operación`,
    config.leverage != null && `${config.leverage}x ${config.marginMode === 'isolated' ? 'aislado' : 'cruzado'}`,
    config.stopLossPct != null && `stop ${config.stopLossPct}%`,
    config.takeProfitPct != null && `objetivo ${config.takeProfitPct}%`,
    `comisión ${Number(config.feeBps || 0) / 100}% y deslizamiento ${Number(config.slippageBps || 0) / 100}%`,
  ].filter(Boolean).join(' · ');
}

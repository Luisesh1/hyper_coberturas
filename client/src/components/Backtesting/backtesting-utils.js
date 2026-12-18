import { safeJsonParse, stringifyJson } from '../../utils/json';

const STORAGE_KEY = 'hl_backtesting_config';
export const BUILTIN_OVERLAYS = ['sma', 'ema', 'rsi', 'macd', 'atr', 'bollinger'];

export function parseJsonObject(value, fallback = {}) {
  const parsed = safeJsonParse(value, fallback);
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : fallback;
}

export function blankOverlay(kind = 'builtin') {
  return {
    id: `overlay-${Math.random().toString(36).slice(2, 8)}`,
    kind,
    slug: kind === 'builtin' ? 'ema' : '',
    params: stringifyJson(kind === 'builtin' ? { period: 9 } : {}),
    pane: 'price',
  };
}

/** Lo último que se configuró en la pantalla de Backtesting, ya retirada, o null. */
export function loadStoredForm() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export const INDICATOR_PARAM_SCHEMAS = {
  sma: [{ key: 'period', label: 'Periodo', type: 'number', default: 20 }],
  ema: [{ key: 'period', label: 'Periodo', type: 'number', default: 9 }],
  rsi: [{ key: 'period', label: 'Periodo', type: 'number', default: 14 }],
  macd: [
    { key: 'fastPeriod', label: 'Rápido', type: 'number', default: 12 },
    { key: 'slowPeriod', label: 'Lento', type: 'number', default: 26 },
    { key: 'signalPeriod', label: 'Señal', type: 'number', default: 9 },
  ],
  atr: [{ key: 'period', label: 'Periodo', type: 'number', default: 14 }],
  bollinger: [
    { key: 'period', label: 'Periodo', type: 'number', default: 20 },
    { key: 'multiplier', label: 'Multiplicador', type: 'number', default: 2 },
  ],
};

export function defaultOverlayParams(slug) {
  const schema = INDICATOR_PARAM_SCHEMAS[slug];
  if (!schema) return {};
  return Object.fromEntries(schema.map((f) => [f.key, f.default]));
}

/**
 * Cómo se leen las opciones de un backtest: tamaño, riesgo, costes e indicadores
 * en pantalla. Lo comparten la pantalla de backtesting y las simulaciones del
 * laboratorio, para que la misma petición signifique lo mismo en las dos.
 */

function parseJsonObject(value, fallback = {}) {
  if (value == null || value === '') return fallback;
  if (typeof value === 'object' && !Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function normalizeNumber(value, fallback = null) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

function normalizeOverlayRequests(value = []) {
  if (!Array.isArray(value)) return [];
  return value
    .map((item, index) => ({
      id: item?.id || `overlay-${index}`,
      kind: item?.kind === 'custom' ? 'custom' : 'builtin',
      slug: String(item?.slug || '').trim(),
      params: parseJsonObject(item?.params, {}),
      pane: item?.pane === 'separate' ? 'separate' : 'price',
    }))
    .filter((item) => item.slug);
}

/** Porcentaje de stop o take profit. Vacío o 0 es «ninguno»: null, porque el motor no abre con un 0. */
function optionalPercent(value) {
  if (value == null || String(value).trim() === '') return null;
  return normalizeNumber(value) || null;
}

/** `params`: los de la estrategia; mandan sobre el tamaño si piden todo el capital, y dan los costes que falten. */
function resolveExecution(input, params) {
  const usesFullEquity = params.useFullEquity === true;
  return {
    sizingMode: usesFullEquity
      ? 'pct_equity'
      : (['usd', 'qty', 'pct_equity'].includes(input.sizingMode) ? input.sizingMode : 'usd'),
    sizeUsd: Math.max(1, normalizeNumber(
      usesFullEquity ? params.sizeUsd : input.sizeUsd,
      params.sizeUsd || params.size || 100,
    )),
    pctEquity: usesFullEquity ? 100 : normalizeNumber(input.pctEquity, 10),
    leverage: Math.max(1, normalizeNumber(input.leverage, 10)),
    marginMode: input.marginMode === 'isolated' ? 'isolated' : 'cross',
    stopLossPct: optionalPercent(input.stopLossPct),
    takeProfitPct: optionalPercent(input.takeProfitPct),
    feeBps: Math.max(0, normalizeNumber(input.feeBps, normalizeNumber(params.feeBps, 0))),
    slippageBps: Math.max(0, normalizeNumber(input.slippageBps, normalizeNumber(params.slippageBps, 0))),
  };
}

module.exports = {
  normalizeNumber, normalizeOverlayRequests, parseJsonObject, resolveExecution,
};

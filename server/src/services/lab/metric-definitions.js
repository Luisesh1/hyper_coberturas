/**
 * Cómo se cuentan las métricas guardadas de una prueba. Lo comparten la simulación de
 * un activo (simulation.service.js) y la cartera (portfolio.js).
 */

// Medias y ratios sin nada que medir. Cuenta la primera razón que se cumpla.
const UNDEFINED_WHEN = [
  ['no_trades', ({ trades }) => trades === 0, [
    'profitFactor', 'winRate', 'winRateLong', 'winRateShort', 'expectancy', 'avgTrade', 'avgWin', 'avgLoss', 'bestTrade', 'worstTrade', 'avgBarsInTrade',
  ]],
  ['no_losses', ({ winRate, grossLoss }) => winRate === 100 || grossLoss === 0, ['profitFactor', 'avgLoss']],
  ['no_wins', ({ winRate }) => winRate === 0, ['avgWin']],
  ['no_long_trades', ({ longTrades }) => longTrades === 0, ['winRateLong']],
  ['no_short_trades', ({ shortTrades }) => shortTrades === 0, ['winRateShort']],
];

/**
 * Métricas de un resultado que se guarda y se compara. Las que no tienen valor van
 * a null, nunca a 0 ni a infinito (JSON no lo admite), y `undefinedMetrics` dice
 * por qué: 'no_trades' (no operó), 'no_losses' (operó y no perdió en ninguna) o
 * 'not_finite' (el cálculo no dio un número); también 'no_wins', 'no_long_trades' y
 * 'no_short_trades'. Vacío si todas tienen valor.
 *
 * El motor pone en profitFactor la ganancia bruta cuando no hay pérdidas: parece
 * un ratio y no lo es. La pantalla de backtesting lo sigue mostrando así.
 */
function describeMetrics(engineMetrics) {
  const metrics = { ...engineMetrics };
  const undefinedMetrics = {};
  for (const [key, value] of Object.entries(metrics)) {
    if (Number.isFinite(value)) continue;
    metrics[key] = null;
    undefinedMetrics[key] = 'not_finite';
  }
  for (const [reason, isTrue, keys] of UNDEFINED_WHEN) {
    if (!isTrue(metrics)) continue;
    for (const key of keys) {
      if (!(key in metrics) || undefinedMetrics[key]) continue;
      metrics[key] = null;
      undefinedMetrics[key] = reason;
    }
  }
  return { ...metrics, undefinedMetrics };
}

module.exports = { describeMetrics };

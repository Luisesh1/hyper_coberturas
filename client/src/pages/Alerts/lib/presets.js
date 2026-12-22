/**
 * Plantillas de alertas comunes. Cada preset construye un payload listo
 * para enviar a `alertsApi.create` o para pre-poblar el editor.
 *
 * `direction` es la dirección por defecto de la señal: sobreventa y cruces
 * alcistas → `bullish`; sobrecompra y cruces bajistas → `bearish`; el resto
 * → `neutral` (solo avisa, ningún bot la opera).
 */

const MACD_PARAMS = { fast: 12, slow: 26, signal: 9 };

const rsiCondition = (timeframe, operator, operand) => ({
  indicatorType: 'rsi', indicatorParams: { length: 14 },
  timeframe, operandSeries: 'line',
  operator, operand,
});

const macdCondition = (timeframe, operator) => ({
  indicatorType: 'macd', indicatorParams: { ...MACD_PARAMS },
  timeframe, operandSeries: 'macd',
  operator,
  operand: { kind: 'series', indicatorType: 'macd', indicatorParams: { ...MACD_PARAMS }, timeframe, operandSeries: 'signal' },
});

/**
 * Tabla de presets. Lo que cambia entre ellos es el nombre, el enfriamiento y la
 * condición; el resto del payload lo pone `buildPayload`. `fixedTimeframe` fija el
 * timeframe (y el preset ignora el que elija el usuario).
 */
const PRESET_SPECS = [
  {
    id: 'rsi_oversold',
    icon: '📉',
    title: 'RSI sobreventa',
    direction: 'bullish',
    description: 'Avisa cuando el RSI(14) baja de 30 en el timeframe elegido. Patrón clásico de rebote.',
    alertName: 'RSI sobreventa',
    cooldownSeconds: 900,
    condition: (timeframe) => rsiCondition(timeframe, '<', { kind: 'constant', value: 30 }),
  },
  {
    id: 'rsi_overbought',
    icon: '📈',
    title: 'RSI sobrecompra',
    direction: 'bearish',
    description: 'Avisa cuando el RSI(14) supera 70. Útil para tomar profits.',
    alertName: 'RSI sobrecompra',
    cooldownSeconds: 900,
    condition: (timeframe) => rsiCondition(timeframe, '>', { kind: 'constant', value: 70 }),
  },
  {
    id: 'macd_bull_cross',
    icon: '🟢',
    title: 'MACD cruce alcista',
    direction: 'bullish',
    description: 'La línea MACD cruza por encima de su señal. Posible inicio de tendencia alcista.',
    alertName: 'MACD ↑',
    cooldownSeconds: 1800,
    condition: (timeframe) => macdCondition(timeframe, 'cross_up'),
  },
  {
    id: 'macd_bear_cross',
    icon: '🔴',
    title: 'MACD cruce bajista',
    direction: 'bearish',
    description: 'La línea MACD cruza por debajo de su señal. Posible inicio de tendencia bajista.',
    alertName: 'MACD ↓',
    cooldownSeconds: 1800,
    condition: (timeframe) => macdCondition(timeframe, 'cross_down'),
  },
  {
    id: 'golden_cross',
    icon: '🌟',
    title: 'Golden Cross (EMA 50 ↑ EMA 200)',
    direction: 'bullish',
    description: 'EMA(50) cruza por encima de EMA(200) en 1h. Señal de largo plazo.',
    alertName: 'Golden Cross 1h',
    cooldownSeconds: 14400,
    fixedTimeframe: '1h',
    condition: (timeframe) => ({
      indicatorType: 'ema', indicatorParams: { length: 50 },
      timeframe, operandSeries: 'line',
      operator: 'cross_up',
      operand: { kind: 'series', indicatorType: 'ema', indicatorParams: { length: 200 }, timeframe, operandSeries: 'line' },
    }),
  },
  {
    id: 'squeeze_release',
    icon: '💥',
    title: 'Squeeze release',
    direction: 'neutral',
    description: 'El Squeeze Momentum acaba de soltarse: posible movimiento direccional.',
    alertName: 'Squeeze release',
    cooldownSeconds: 1800,
    condition: (timeframe) => ({
      indicatorType: 'sqzmom', indicatorParams: { length: 20, mult: 2, lengthKC: 20, multKC: 1.5, useTrueRange: true },
      timeframe, operandSeries: 'sqzMomentum',
      operator: 'squeeze_off', operand: { kind: 'none' },
    }),
  },
  {
    id: 'rsi_zone',
    icon: '🎯',
    title: 'RSI en zona neutra (40–60)',
    direction: 'neutral',
    description: 'RSI(14) entre 40 y 60. Útil para detectar rangos de acumulación.',
    alertName: 'RSI 40-60',
    cooldownSeconds: 3600,
    condition: (timeframe) => rsiCondition(timeframe, 'between', { kind: 'between', lower: 40, upper: 60 }),
  },
];

function buildPayload(spec, { asset = 'BTCUSDT', timeframe = '15m' } = {}) {
  return {
    name: `${asset} · ${spec.alertName}`,
    direction: spec.direction,
    thresholdPercent: 100,
    cooldownSeconds: spec.cooldownSeconds,
    telegramEnabled: true,
    datasource: 'binance',
    assetList: [asset],
    rules: [{
      weight: 1,
      conditions: [spec.condition(spec.fixedTimeframe || timeframe)],
      joiners: [],
    }],
  };
}

export const PRESETS = PRESET_SPECS.map((spec) => ({
  id: spec.id,
  icon: spec.icon,
  title: spec.title,
  direction: spec.direction,
  description: spec.description,
  build: (options) => buildPayload(spec, options),
}));

export function presetById(id) {
  return PRESETS.find((p) => p.id === id) || null;
}

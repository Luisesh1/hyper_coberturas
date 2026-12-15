const { z } = require('zod');
const { MAX_LIST_LENGTH: MAX_TRADES } = require('./run-job');

const MAX_CANDLES = 20_000;
const MAX_METRICS = 100;
const MAX_OVERLAYS = 50;
const MAX_SERIES = 50;

/**
 * Lista que se detiene en el primer elemento inválido. z.array() los recorre
 * todos y crea un aviso por cada uno: un script podía agotar con eso la
 * memoria del servidor.
 */
function list(item, max) {
  return z.custom(
    (value) => Array.isArray(value) && value.length <= max && value.every((entry) => item.safeParse(entry).success),
    { error: `debe ser una lista válida de ${max} elementos como máximo` },
  );
}

const nullableNumber = z.number().nullable();
const row = z.looseObject({});
const points = list(z.looseObject({ value: nullableNumber }), MAX_CANDLES);

const signalSchema = z.looseObject({
  type: z.enum(['hold', 'long', 'short', 'close'], { error: 'el tipo de señal debe ser hold, long, short o close' }),
});

function isMetrics(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const entries = Object.values(value);
  return entries.length <= MAX_METRICS && entries.every((entry) => nullableNumber.safeParse(entry).success);
}

/** Forma del resultado de cada tipo de trabajo. Lo escribe código de usuario. */
const resultSchemas = {
  validate: z.object({
    // Una estrategia que no devuelve nada equivale a hold para quien la llama.
    signal: signalSchema.nullish(),
    diagnostics: z.object({ candles: z.number(), positionSide: z.string().nullable() }),
  }),
  indicator: z.object({ sample: z.unknown() }),
  backtest: z.object({
    metrics: z.custom(isMetrics, { error: 'métricas no válidas' }),
    candles: list(row, MAX_CANDLES),
    trades: list(z.looseObject({ side: z.enum(['long', 'short']), pnl: nullableNumber }), MAX_TRADES),
    signals: list(signalSchema, MAX_CANDLES),
    positionSegments: list(row, MAX_TRADES),
    equitySeries: points,
    drawdownSeries: points,
    overlays: list(z.looseObject({
      series: list(z.looseObject({ points: list(row, MAX_CANDLES) }), MAX_SERIES),
    }), MAX_OVERLAYS),
    assumptions: row,
  }),
};

module.exports = { resultSchemas };

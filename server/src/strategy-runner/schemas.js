const { z } = require('zod');

const nullableNumber = z.number().nullable();
const rows = z.array(z.looseObject({}));
const points = z.array(z.looseObject({ value: nullableNumber }));

const signalSchema = z.looseObject({
  type: z.enum(['hold', 'long', 'short', 'close'], { error: 'el tipo de señal debe ser hold, long, short o close' }),
});

/** Forma del resultado de cada tipo de trabajo. Lo escribe código de usuario. */
const resultSchemas = {
  validate: z.object({
    // Una estrategia que no devuelve nada equivale a hold para quien la llama.
    signal: signalSchema.nullish(),
    diagnostics: z.looseObject({ candles: z.number(), positionSide: z.string().nullable() }),
  }),
  indicator: z.object({ sample: z.unknown() }),
  backtest: z.object({
    metrics: z.record(z.string(), nullableNumber),
    candles: rows,
    trades: z.array(z.looseObject({ side: z.enum(['long', 'short']), pnl: nullableNumber })),
    signals: z.array(signalSchema),
    positionSegments: rows,
    equitySeries: points,
    drawdownSeries: points,
    overlays: z.array(z.looseObject({ series: rows })),
    assumptions: z.looseObject({}),
  }),
};

module.exports = { resultSchemas };

const { z } = require('zod');
const { MAX_FILLS, MAX_RISK_SEGMENTS } = require('./simulator');
const { MAX_CANDLES, MAX_LIST_LENGTH: MAX_TRADES } = require('./safe-json');
const { MAX_PLOTS, readDefinition } = require('./contract/params');

const MAX_METRICS = 100;
const MAX_OVERLAYS = 50;
const MAX_SERIES = 50;
const FREEFORM_DEPTH = 8;

/** `undefined` si el valor es válido, o su primer problema. */
function firstIssue(schema, value) {
  const parsed = schema.safeParse(value);
  return parsed.success ? undefined : parsed.error.issues[0];
}

/**
 * Lista que se detiene en el primer elemento inválido. z.array() los recorre
 * todos y crea un aviso por cada uno: un script podía agotar con eso la
 * memoria del servidor.
 */
function list(item, max) {
  return z.unknown().superRefine((value, context) => {
    if (!Array.isArray(value) || value.length > max) {
      context.addIssue({ code: 'custom', message: `debe ser una lista de ${max} elementos como máximo` });
      return;
    }
    for (let i = 0; i < value.length; i += 1) {
      const issue = firstIssue(item, value[i]);
      if (issue) {
        context.addIssue({ code: 'custom', path: [i, ...issue.path], message: issue.message });
        return;
      }
    }
  });
}

/** Recorre un valor libre y se detiene al agotar el presupuesto. */
function fits(value, budget, depth = 0) {
  budget.values -= 1;
  if (typeof value === 'string') budget.characters -= value.length;
  if (budget.values < 0 || budget.characters < 0 || depth > FREEFORM_DEPTH) return false;
  if (!value || typeof value !== 'object') return true;
  for (const key in value) {
    budget.characters -= key.length;
    if (!fits(value[key], budget, depth + 1)) return false;
  }
  return true;
}

/** Datos que el script escribe con la forma que quiera, con presupuesto propio. */
function freeform(values, characters) {
  return [
    (value) => fits(value, { values, characters }),
    { error: `tiene demasiados datos (máximo ${values} valores, ${characters} caracteres y ${FREEFORM_DEPTH} niveles)` },
  ];
}

const number = z.number({ error: 'debe ser un número' }).nullish();
const text = z.string({ error: 'debe ser un texto' }).max(300, { error: 'es un texto demasiado largo' });
const side = z.enum(['long', 'short'], { error: 'debe ser long o short' });
const SIGNAL_TYPES = ['hold', 'long', 'short', 'close'];
const signalType = z.enum(SIGNAL_TYPES, { error: 'el tipo de señal debe ser hold, long, short o close' });
const meta = z.looseObject({}).refine(...freeform(500, 16_000)).nullish();

/** Objeto sin campos libres: rechaza los que no conoce. */
const strict = (shape) => z.strictObject(shape, {
  error: (issue) => (issue.code === 'unrecognized_keys' ? 'tiene campos desconocidos' : 'debe ser un objeto'),
});

// Los precios no tienen minimo: un stop o TP de mas del 100% da un precio negativo valido.
const instant = z.number({ error: 'debe ser un número' }).finite();
const level = z.number({ error: 'debe ser un número' }).finite().nullable();
const riskHistory = list(strict({
  from: instant, to: instant, stopPrice: level, takeProfitPrice: level,
}).refine((segment) => segment.to >= segment.from, { error: 'el tramo acaba antes de empezar' }), MAX_RISK_SEGMENTS);

/**
 * Lo que no es una señal conocida significa hold, igual que en el backtest y en
 * bot.service.js. Se descarta entero: no queda nada más que limitar.
 */
const toSignal = (value) => (value == null || SIGNAL_TYPES.includes(value.type) ? value : { type: 'hold' });

/** Lo que declara una estrategia: se vuelve a leer con las mismas reglas que en el motor. */
function isDefinition(value) {
  if (!value || typeof value !== 'object') return false;
  const isV2 = value.contract === 'v2';
  try {
    const again = readDefinition({ ...value, hasOnBar: isV2, hasEvaluate: !isV2 });
    return JSON.stringify(again) === JSON.stringify(value);
  } catch {
    return false;
  }
}

const points = list(strict({ time: number, value: number }), MAX_CANDLES);

function isMetrics(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const entries = Object.values(value);
  return entries.length <= MAX_METRICS && entries.every((entry) => entry === null || typeof entry === 'number');
}

/** Forma del resultado de cada tipo de trabajo. Lo escribe código de usuario. */
const resultSchemas = {
  validate: strict({
    // Una estrategia que no devuelve nada equivale a hold para quien la llama.
    signal: z.preprocess(toSignal, z.looseObject({ type: signalType }).refine(...freeform(5_000, 200_000)).nullish()),
    diagnostics: strict({ candles: z.number(), positionSide: text.nullish() }),
    // Solo con el contrato v2. Las intenciones van sin validar: las lee el reductor.
    contract: z.literal('v2').optional(),
    intents: z.unknown().refine(...freeform(500, 32_000)).optional(),
    // El motor ya lo limita a 16 KB. Holgura: aquí cuentan también los índices de las listas.
    state: z.looseObject({}).refine(...freeform(10_000, 64_000)).optional(),
    plots: z.record(z.string(), z.number()).optional(),
  }),
  describe: z.custom(isDefinition, { error: 'definición no válida' }),
  indicator: strict({ sample: z.unknown() }),
  analyze: strict({ slugs: list(z.string(), MAX_TRADES).nullable() }),
  backtest: strict({
    metrics: z.custom(isMetrics, { error: 'métricas no válidas' }),
    candles: list(strict({
      time: number, closeTime: number, open: number, high: number, low: number, close: number, volume: number, trades: number,
    }), MAX_CANDLES),
    trades: list(strict({
      side,
      entryPrice: number,
      exitPrice: number,
      entryTime: number,
      exitTime: number,
      openedAt: number,
      closedAt: number,
      qty: number,
      sizeUsd: number,
      marginUsed: number,
      leverage: number,
      marginMode: text.nullish(),
      reason: text.nullish(),
      fees: number,
      slippage: number,
      barsHeld: number,
      pnl: number,
      equity: number,
      equityAfter: number,
      meta,
      positionId: text.nullish(),
      riskHistory: riskHistory.nullish(),
      funding: number.optional(),
      fills: list(strict({
        time: number, price: number, qty: number, reason: text.nullish(), fees: number, slippage: number, funding: number, pnl: number,
      }), MAX_FILLS).optional(),
    }), MAX_TRADES),
    signals: list(strict({
      time: number, closeTime: number, type: signalType, meta, action: text.nullish(), price: number,
    }), MAX_CANDLES),
    positionSegments: list(strict({
      side, entryTime: number, exitTime: number, entryPrice: number, exitPrice: number, pnl: number, reason: text.nullish(),
    }), MAX_TRADES),
    equitySeries: points,
    drawdownSeries: points,
    overlays: list(strict({
      id: z.union([text, z.number()]).nullish(),
      kind: text,
      slug: text,
      pane: text.nullish(),
      params: meta,
      series: list(strict({ id: text, label: text.nullish(), points }), MAX_SERIES),
      error: z.string().max(500).nullish(),
    }), MAX_OVERLAYS),
    assumptions: strict({
      entryMode: text.nullish(), stopTpMode: text.nullish(), gapMode: text.nullish(), sameCandleConflictPolicy: text.nullish(),
    }),
    // Un ejecutor anterior no lo manda.
    funding: strict({ total: z.number(), complete: z.boolean() }).optional(),
    engineVersion: text.min(1).optional(),
    contract: z.literal('v2').optional(),
    plots: list(strict({ name: text, pane: text, color: text.optional(), points }), MAX_PLOTS).optional(),
  }),
};

module.exports = { resultSchemas };

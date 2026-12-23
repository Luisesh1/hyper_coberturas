/**
 * Cuerpos de /api/settings (routes/settings.routes.js), validados con
 * validate(). Aceptan y devuelven lo mismo que las comprobaciones que había
 * en cada ruta: los mismos valores recortados o convertidos con Number(), y
 * un cuerpo que es un arreglo se lee como uno sin campos, salvo en los
 * límites de opciones.
 */
const { z } = require('zod');

// Formato de bot token de Telegram: <bot_id>:<secret>
// Ej.: 1234567890:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw
const TELEGRAM_TOKEN_REGEX = /^\d{6,}:[A-Za-z0-9_-]{30,}$/;
// chatId: entero positivo o negativo (grupos/canales). Aceptamos "-100..."
const TELEGRAM_CHAT_ID_REGEX = /^-?\d{5,}$/;
const DRPC_API_KEY_REGEX = /^[A-Za-z0-9_-]{8,200}$/;
const INVALID_PURPOSE = "purpose debe ser 'hedge', 'bots' o null";
const DEFAULT_WALLET_ALIAS = 'Cuenta principal';

/** Un objeto con esos campos; un arreglo cuenta como un objeto sin ninguno. */
const body = (shape, object = z.object) => z.preprocess((value) => (Array.isArray(value) ? {} : value), object(shape));

/** Cualquier valor que no sea falsy, como texto recortado. */
const requiredText = (message) => z.unknown()
  .refine(Boolean, { message, abort: true })
  .transform((value) => String(value).trim());

/** Texto no vacío, recortado. Sin valor (o falsy): `requiredMessage`. */
const requiredString = (field, requiredMessage) => z
  .string({ error: (issue) => (issue.input ? `${field} debe ser texto` : requiredMessage) })
  .min(1, requiredMessage)
  .transform((value) => value.trim());

/** Texto, o nada: null y ausente quedan como undefined. */
const optionalString = (field) => z
  .string({ error: `${field} debe ser texto` })
  .nullish()
  .transform((value) => value ?? undefined);

const positiveNumber = (field) => {
  const message = `${field} debe ser un numero positivo`;
  return z.coerce.number({ error: message }).positive(message);
};

const nonNegativeNumber = (field) => {
  const message = `${field} debe ser un numero mayor o igual a cero`;
  return z.coerce.number({ error: message }).nonnegative(message);
};

const purpose = z.enum(['hedge', 'bots'], { error: INVALID_PURPOSE });
const passthrough = z.unknown().optional();
const arrayOf = (field) => z.array(z.unknown(), { error: `${field} debe ser un arreglo` });

const TELEGRAM_REQUIRED = 'token y chatId son requeridos';
const telegramSchema = body({
  token: requiredText(TELEGRAM_REQUIRED)
    .pipe(z.string().regex(TELEGRAM_TOKEN_REGEX, 'token de Telegram con formato inválido (esperado "<id>:<secret>")')),
  chatId: requiredText(TELEGRAM_REQUIRED)
    .pipe(z.string().regex(TELEGRAM_CHAT_ID_REGEX, 'chatId de Telegram inválido (debe ser entero numérico)')),
});

const WALLET_REQUIRED = 'privateKey y address son requeridos';
const walletSchema = body({
  privateKey: requiredString('privateKey', WALLET_REQUIRED),
  address: requiredString('address', WALLET_REQUIRED),
  alias: z.string({ error: 'alias debe ser texto' })
    .nullish()
    .transform((value) => value?.trim() || DEFAULT_WALLET_ALIAS),
});

/** El resto de campos los valida hyperliquid-accounts.service. */
const createHyperliquidAccountSchema = body({
  alias: passthrough,
  address: passthrough,
  privateKey: passthrough,
  isDefault: passthrough,
  purpose: purpose.nullish().transform((value) => value ?? null),
});

const hyperliquidAccountPurposeSchema = body({ purpose: purpose.nullable() });

const apiKeySchema = body({ apiKey: requiredText('apiKey es requerida') });

const drpcSchema = body({
  apiKey: z.unknown()
    .transform((value) => String(value || '').trim())
    .pipe(z.string()
      .min(1, { message: 'apiKey es requerida', abort: true })
      .regex(DRPC_API_KEY_REGEX, 'Formato de API key de dRPC inválido')),
});

/** Lo demás lo valida options-credentials.service. */
const binanceOptionsSchema = body({
  alias: optionalString('alias'),
  apiKey: optionalString('apiKey'),
  apiSecret: optionalString('apiSecret'),
});

/** El cuerpo entero va al servicio, que valida cada límite. */
const optionsLimitsSchema = z.looseObject({}, { error: 'Límites inválidos' });

const deltaNeutralRiskControlsSchema = body({
  riskPauseLiqDistancePct: positiveNumber('riskPauseLiqDistancePct'),
  marginTopUpLiqDistancePct: positiveNumber('marginTopUpLiqDistancePct'),
  maxAutoTopUpsPer24h: positiveNumber('maxAutoTopUpsPer24h'),
  minAutoTopUpCapUsd: positiveNumber('minAutoTopUpCapUsd'),
  autoTopUpCapPctOfInitial: positiveNumber('autoTopUpCapPctOfInitial'),
  minAutoTopUpFloorUsd: nonNegativeNumber('minAutoTopUpFloorUsd'),
}).refine((controls) => controls.marginTopUpLiqDistancePct > controls.riskPauseLiqDistancePct, {
  message: 'marginTopUpLiqDistancePct debe ser mayor que riskPauseLiqDistancePct',
  path: ['marginTopUpLiqDistancePct'],
});

// Estos tres guardan lo que normaliza settings.service; los dos primeros reciben el cuerpo entero.
const chartIndicatorsSchema = body({ indicators: arrayOf('indicators') }, z.looseObject);
const chartAlertMarkersSchema = body({ items: arrayOf('items') }, z.looseObject);
const chartDrawingsSchema = body({ drawings: arrayOf('drawings') });

module.exports = {
  telegramSchema,
  walletSchema,
  createHyperliquidAccountSchema,
  hyperliquidAccountPurposeSchema,
  apiKeySchema,
  drpcSchema,
  binanceOptionsSchema,
  optionsLimitsSchema,
  deltaNeutralRiskControlsSchema,
  chartIndicatorsSchema,
  chartAlertMarkersSchema,
  chartDrawingsSchema,
};

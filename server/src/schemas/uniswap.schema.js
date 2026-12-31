const { z } = require('zod');

const optionalStringField = z.preprocess((value) => (
  value == null || value === '' ? undefined : value
), z.string().min(1).optional());

const optionalPositiveIntField = z.preprocess((value) => (
  value == null || value === '' ? undefined : value
), z.number().int().positive().optional());

// Refinements compartidos para schemas con token pair + rango de precios
const refineRangeOrder = {
  fn: (data) => data.rangeLowerPrice < data.rangeUpperPrice,
  opts: { message: 'rangeLowerPrice debe ser menor que rangeUpperPrice' },
};
const refineDistinctTokens = {
  fn: (data) => data.token0Address.toLowerCase() !== data.token1Address.toLowerCase(),
  opts: { message: 'token0Address y token1Address deben ser distintos' },
};

const scannedPoolSchema = z.object({
  mode: z.string(),
  version: z.string(),
  network: z.string(),
  identifier: z.union([z.string(), z.number()]),
  owner: z.string().optional(),
  creator: z.string().optional(),
  poolAddress: z.string().nullable().optional(),
  token0Address: z.string().nullable().optional(),
  token1Address: z.string().nullable().optional(),
  rangeLowerPrice: z.number().positive(),
  rangeUpperPrice: z.number().positive(),
  priceCurrent: z.number().positive().nullable().optional(),
  currentValueUsd: z.number().positive(),
  inRange: z.boolean().optional(),
  token0: z.object({
    symbol: z.string().min(1),
  }),
  token1: z.object({
    symbol: z.string().min(1),
  }),
}).passthrough();

const createProtectedPoolSchema = z.object({
  pool: scannedPoolSchema,
  accountId: z.number().int().positive().optional(),
  leverage: z.number().int().positive(),
  configuredNotionalUsd: z.number().positive(),
  stopLossDifferencePct: z.number().positive().lt(100).optional(),
  protectionMode: z.enum(['static', 'dynamic', 'delta_neutral']).optional(),
  reentryBufferPct: z.number().positive().lt(1).optional(),
  flipCooldownSec: z.number().int().min(0).optional(),
  maxSequentialFlips: z.number().int().positive().optional(),
  breakoutConfirmDistancePct: z.number().min(0).lt(100).optional(),
  breakoutConfirmDurationSec: z.number().int().min(0).optional(),
  bandMode: z.enum(['adaptive', 'fixed']).optional(),
  baseRebalancePriceMovePct: z.number().positive().lt(100).optional(),
  rebalanceIntervalSec: z.number().int().min(60).optional(),
  targetHedgeRatio: z.number().positive().max(2).optional(),
  minRebalanceNotionalPct: z.number().positive().max(100).optional(),
  centerDeadZonePct: z.number().min(0).max(90).optional(),
  maxSlippageBps: z.number().int().min(1).max(500).optional(),
  twapMinNotionalUsd: z.number().positive().optional(),
  valueMultiplier: z.union([
    z.literal(1.25),
    z.literal(1.5),
    z.literal(2),
    z.literal(3),
    z.literal(4),
    z.null(),
  ]).optional(),
});

const scanPoolsSchema = z.object({
  wallet: z.string().min(1),
  network: z.string().min(1),
  version: z.string().min(1),
});

const claimFeesPrepareSchema = z.object({
  network: z.string().min(1),
  version: z.enum(['v3', 'v4']),
  positionIdentifier: z.union([z.string().min(1), z.number().int().positive()]),
  walletAddress: z.string().min(1),
});

const claimFeesFinalizeSchema = z.object({
  network: z.string().min(1),
  version: z.enum(['v3', 'v4']),
  positionIdentifier: z.union([z.string().min(1), z.number().int().positive()]),
  walletAddress: z.string().min(1),
  txHash: z.string().min(1),
});

// Mismo tope que los builders (MAX_SLIPPAGE_BPS en liquidity-amounts). Sin
// dato, los builders usan 100 bps.
const slippageBpsField = z.number().int().min(1).max(5000).optional();

const positionActionBaseSchema = z.object({
  network: z.string().min(1),
  version: z.enum(['v3', 'v4']),
  walletAddress: z.string().min(1),
  positionIdentifier: z.union([z.string().min(1), z.number().int().positive()]).optional(),
  slippageBps: slippageBpsField,
  poolId: optionalStringField,
  tickSpacing: optionalPositiveIntField,
  hooks: optionalStringField,
});

const increaseLiquidityPrepareSchema = positionActionBaseSchema
  .extend({
    positionIdentifier: z.union([z.string().min(1), z.number().int().positive()]),
    // Path legacy: amounts crudos en unidades del token
    amount0Desired: z.union([z.number().min(0), z.string().min(1)]).optional(),
    amount1Desired: z.union([z.number().min(0), z.string().min(1)]).optional(),
    // Path smart: monto en USD + selección de assets de la wallet
    totalUsdTarget: z.number().positive().optional(),
    maxSlippageBps: z.number().int().positive().max(1000).optional(),
    importTokenAddresses: z.array(z.string().min(1)).optional(),
    fundingSelections: z.array(z.object({
      assetId: z.string().min(1),
      amount: z.string().min(1).optional(),
      enabled: z.boolean().optional(),
    })).optional(),
  })
  .refine(
    (d) => d.totalUsdTarget != null || (d.amount0Desired != null && d.amount1Desired != null),
    { message: 'Debes especificar totalUsdTarget o amount0Desired+amount1Desired' },
  );

const increaseLiquidityFundingPlanSchema = positionActionBaseSchema.extend({
  positionIdentifier: z.union([z.string().min(1), z.number().int().positive()]),
  totalUsdTarget: z.number().positive(),
  maxSlippageBps: z.number().int().positive().max(1000).optional(),
  importTokenAddresses: z.array(z.string().min(1)).optional(),
  fundingSelections: z.array(z.object({
    assetId: z.string().min(1),
    amount: z.string().min(1).optional(),
    enabled: z.boolean().optional(),
  })).optional(),
});

const decreaseLiquidityPrepareSchema = positionActionBaseSchema.extend({
  positionIdentifier: z.union([z.string().min(1), z.number().int().positive()]),
  liquidityPercent: z.number().positive().max(100),
});

const collectFeesPrepareSchema = claimFeesPrepareSchema;

const reinvestFeesPrepareSchema = positionActionBaseSchema.extend({
  positionIdentifier: z.union([z.string().min(1), z.number().int().positive()]),
});

// Lo que libero el retiro de un intento anterior que se corto a la mitad: el
// prepare retoma desde el swap/mint en vez de volver a retirar.
const resumeFundingSchema = z.object({
  amount0Raw: z.string().regex(/^\d+$/),
  amount1Raw: z.string().regex(/^\d+$/),
}).optional();

const modifyRangePrepareSchema = positionActionBaseSchema.extend({
  positionIdentifier: z.union([z.string().min(1), z.number().int().positive()]),
  // El cliente que sabe hacer el redespliegue v3 en dos fases lo dice; sin esto
  // la ruta responde 409 (bundle viejo en caché).
  twoPhase: z.literal(true).optional(),
  rangeLowerPrice: z.number().positive(),
  rangeUpperPrice: z.number().positive(),
  resumeFunding: resumeFundingSchema,
});

const rebalancePrepareSchema = positionActionBaseSchema.extend({
  positionIdentifier: z.union([z.string().min(1), z.number().int().positive()]),
  // El cliente que sabe hacer el redespliegue v3 en dos fases lo dice; sin esto
  // la ruta responde 409 (bundle viejo en caché).
  twoPhase: z.literal(true).optional(),
  targetWeightToken0Pct: z.number().gt(0).lt(100),
  rangeLowerPrice: z.number().positive().optional(),
  rangeUpperPrice: z.number().positive().optional(),
  resumeFunding: resumeFundingSchema,
});

const createPositionPrepareSchema = positionActionBaseSchema.extend({
  token0Address: z.string().min(1),
  token1Address: z.string().min(1),
  fee: z.number().int().positive(),
  amount0Desired: z.union([z.number().min(0), z.string().min(1)]).optional(),
  amount1Desired: z.union([z.number().min(0), z.string().min(1)]).optional(),
  rangeLowerPrice: z.number().positive(),
  rangeUpperPrice: z.number().positive(),
  totalUsdTarget: z.number().positive().optional(),
  targetWeightToken0Pct: z.number().gt(0).lt(100).optional(),
  maxSlippageBps: z.number().int().positive().max(1000).optional(),
  tickSpacing: optionalPositiveIntField,
  hooks: optionalStringField,
  poolId: optionalStringField,
  v4DynamicFeeHookVersionId: optionalPositiveIntField,
  importTokenAddresses: z.array(z.string().min(1)).optional(),
  fundingSelections: z.array(z.object({
    assetId: z.string().min(1),
    amount: z.string().min(1).optional(),
    enabled: z.boolean().optional(),
  })).optional(),
}).refine(refineRangeOrder.fn, refineRangeOrder.opts)
  .refine(refineDistinctTokens.fn, refineDistinctTokens.opts);

const closeToUsdcPrepareSchema = positionActionBaseSchema.extend({
  positionIdentifier: z.union([z.string().min(1), z.number().int().positive()]),
  // Retiro ya minado (y, al reintentar, los swaps enviados): solo se convierte.
  withdrawTxHashes: z.array(z.string().regex(/^0x[0-9a-fA-F]{64}$/)).min(1).max(20).optional(),
});

// Igual que close-to-usdc: el decrease del cierre lleva mínimos de la banda
// ±slippageBps, así que la persona tiene que poder elegirlo.
const closeKeepAssetsPrepareSchema = positionActionBaseSchema.extend({
  positionIdentifier: z.union([z.string().min(1), z.number().int().positive()]),
});

// Redespliegue v3 en dos fases: la fase 1 (retiro y swap) ya se minó.
const redeployWithdrawnSchema = z.object({
  action: z.enum(['modify-range', 'rebalance']),
  network: z.string().min(1),
  version: z.literal('v3'),
  walletAddress: z.string().min(1),
  positionIdentifier: z.union([z.string().min(1), z.number().int().positive()]),
  tickLower: z.number().int(),
  tickUpper: z.number().int(),
  slippageBps: z.number().int().min(1).max(5000),
  txHashes: z.array(z.string().regex(/^0x[0-9a-fA-F]{64}$/)).min(1).max(10),
});

// Fase 2: el slippage es opcional (por defecto, el de la fase 1).
const redeployPrepareMintSchema = z.object({
  slippageBps: z.number().int().min(1).max(5000).optional(),
});

// Fase 2: el hash del mint se guarda en cuanto se envía, antes de minarse.
const redeployMintSentSchema = z.object({
  txHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
});

const positionActionFinalizeSchema = z.object({
  network: z.string().min(1),
  version: z.enum(['v3', 'v4']),
  walletAddress: z.string().min(1),
  positionIdentifier: z.union([z.string().min(1), z.number().int().positive()]).optional(),
  txHashes: z.array(z.string().min(1)).min(1),
});

const smartCreateSuggestSchema = z.object({
  network: z.string().min(1),
  version: z.enum(['v3', 'v4']),
  walletAddress: z.string().min(1),
  token0Address: z.string().min(1),
  token1Address: z.string().min(1),
  fee: z.number().int().positive(),
  totalUsdHint: z.number().positive().optional(),
  totalUsdTarget: z.number().positive().optional(),
  tickSpacing: optionalPositiveIntField,
  hooks: optionalStringField,
  poolId: optionalStringField,
  v4DynamicFeeHookVersionId: optionalPositiveIntField,
});

const smartCreateFundingPlanSchema = z.object({
  network: z.string().min(1),
  version: z.enum(['v3', 'v4']),
  walletAddress: z.string().min(1),
  token0Address: z.string().min(1),
  token1Address: z.string().min(1),
  fee: z.number().int().positive(),
  totalUsdTarget: z.number().positive(),
  targetWeightToken0Pct: z.number().gt(0).lt(100),
  rangeLowerPrice: z.number().positive(),
  rangeUpperPrice: z.number().positive(),
  maxSlippageBps: z.number().int().positive().max(1000).optional(),
  tickSpacing: optionalPositiveIntField,
  hooks: optionalStringField,
  poolId: optionalStringField,
  v4DynamicFeeHookVersionId: optionalPositiveIntField,
  importTokenAddresses: z.array(z.string().min(1)).optional(),
  fundingSelections: z.array(z.object({
    assetId: z.string().min(1),
    amount: z.string().min(1).optional(),
    enabled: z.boolean().optional(),
  })).optional(),
}).refine(refineRangeOrder.fn, refineRangeOrder.opts)
  .refine(refineDistinctTokens.fn, refineDistinctTokens.opts);

module.exports = {
  slippageBpsField,
  redeployWithdrawnSchema,
  redeployPrepareMintSchema,
  redeployMintSentSchema,
  createProtectedPoolSchema,
  scanPoolsSchema,
  claimFeesPrepareSchema,
  claimFeesFinalizeSchema,
  increaseLiquidityPrepareSchema,
  increaseLiquidityFundingPlanSchema,
  decreaseLiquidityPrepareSchema,
  collectFeesPrepareSchema,
  reinvestFeesPrepareSchema,
  modifyRangePrepareSchema,
  rebalancePrepareSchema,
  createPositionPrepareSchema,
  closeToUsdcPrepareSchema,
  closeKeepAssetsPrepareSchema,
  positionActionFinalizeSchema,
  smartCreateSuggestSchema,
  smartCreateFundingPlanSchema,
};

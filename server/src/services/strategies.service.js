const db = require('../db');
const strategiesRepository = require('../repositories/strategies.repository');
const agentActivity = require('../repositories/agent-activity.repository');
const indicatorsRepository = require('../repositories/strategy-indicators.repository');
const backtestsRepository = require('../repositories/strategy-backtests.repository');
const strategyEngine = require('./strategy-engine.service');
const { withBacktestBudget } = require('./backtest-budget');
const marketDataService = require('./market-data.service');
const { describeSource } = require('./lab/strategy-definition');
const { currentAgent } = require('./agent-work');
const { AppError, ValidationError, NotFoundError } = require('../errors/app-error');

const ANY_ASSET = '*';
// Capital que ve una estrategia v2 al validarla: no hay ninguna prueba ni bot detrás.
const VALIDATION_EQUITY = 1_000;
const MAX_EXTRA_LIMIT = 1_000; // velas de cada serie de data.extra al validar

const DEFAULT_STRATEGY_SOURCE = `module.exports.evaluate = async function evaluate(ctx) {
  const closes = ctx.market.candles({ limit: 100 });
  const fast = ctx.indicators.ema(closes, { period: 9 });
  const slow = ctx.indicators.ema(closes, { period: 21 });
  const fastLast = ctx.indicators.last(fast);
  const slowLast = ctx.indicators.last(slow);
  const position = ctx.account.position();

  if (fastLast == null || slowLast == null) return signal.hold();
  if (!position && fastLast > slowLast) return signal.long();
  if (!position && fastLast < slowLast) return signal.short();
  if (position?.side === 'long' && fastLast < slowLast) return signal.close();
  if (position?.side === 'short' && fastLast > slowLast) return signal.close();
  return signal.hold();
};`;

function parseJson(value, fallback) {
  if (value == null || value === '') return fallback;
  if (typeof value === 'object') return value;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function normalizeAssetUniverse(assetUniverse) {
  const values = Array.isArray(assetUniverse)
    ? assetUniverse
    : String(assetUniverse || 'BTC').split(',');
  const normalized = values
    .map((value) => String(value || '').trim().toUpperCase())
    .map((value) => (['*', 'ANY', 'ALL', 'TODOS'].includes(value) ? ANY_ASSET : value))
    .filter(Boolean);
  if (normalized.length === 0) return ['BTC'];
  if (normalized.includes(ANY_ASSET)) return [ANY_ASSET];
  return [...new Set(normalized)];
}

function resolveStrategyAsset(assetUniverse, requestedAsset) {
  if (requestedAsset) return marketDataService.normalizeAsset(requestedAsset);
  const normalized = normalizeAssetUniverse(assetUniverse);
  const firstConcreteAsset = normalized.find((asset) => asset !== ANY_ASSET);
  return marketDataService.normalizeAsset(firstConcreteAsset || 'BTC');
}

/** Id de la URL o del cuerpo como entero de Postgres, o null si no lo es. */
function parseId(value) {
  if (!/^[1-9]\d{0,9}$/.test(String(value))) return null;
  return Number(value) <= 2_147_483_647 ? Number(value) : null;
}

function normalizeDefaultParams(value) {
  const parsed = parseJson(value, {});
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
}

function normalizeRuntimeStrategyInput(input = {}, { requireName = false } = {}) {
  const name = String(input.name || '').trim();
  if (requireName && !name) throw new ValidationError('name es requerido');

  const timeframe = marketDataService.normalizeTimeframe(input.timeframe || '15m');
  const assetUniverse = normalizeAssetUniverse(input.assetUniverse);
  const scriptSource = String(input.scriptSource || '').trim() || DEFAULT_STRATEGY_SOURCE;
  if (!scriptSource) throw new ValidationError('scriptSource es requerido');

  return {
    id: input.id != null ? Number(input.id) : null,
    name: name || 'Draft strategy',
    description: String(input.description || '').trim(),
    assetUniverse,
    timeframe,
    scriptSource,
    defaultParams: normalizeDefaultParams(input.defaultParams),
    isActiveDraft: input.isActiveDraft !== undefined ? !!input.isActiveDraft : true,
  };
}

function mapStrategy(row) {
  if (!row) return null;
  return {
    id: row.id,
    userId: row.user_id,
    name: row.name,
    description: row.description || '',
    assetUniverse: parseJson(row.asset_universe_json, ['BTC']),
    timeframe: row.timeframe,
    scriptSource: row.script_source,
    defaultParams: parseJson(row.default_params_json, {}),
    isActiveDraft: !!row.is_active_draft,
    createdByApp: row.created_by_app ?? null,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    latestBacktest: row.backtest_summary_json
      ? {
          summary: parseJson(row.backtest_summary_json, {}),
          rangeStart: row.backtest_range_start ? Number(row.backtest_range_start) : null,
          rangeEnd: row.backtest_range_end ? Number(row.backtest_range_end) : null,
          updatedAt: row.backtest_updated_at ? Number(row.backtest_updated_at) : null,
        }
      : null,
  };
}

function normalizeStrategyInput(input = {}) {
  return normalizeRuntimeStrategyInput(input, { requireName: true });
}

async function resolveRuntimeStrategy(userId, { strategyId, draftStrategy } = {}) {
  const parsedId = Number(strategyId);
  const hasDraftStrategy = draftStrategy && typeof draftStrategy === 'object';
  let baseStrategy = null;

  if (Number.isFinite(parsedId) && parsedId > 0) {
    baseStrategy = await getStrategy(userId, parsedId);
  }

  if (!baseStrategy && !hasDraftStrategy) {
    throw new ValidationError('strategyId o draftStrategy es requerido');
  }

  if (!hasDraftStrategy) {
    return {
      strategy: baseStrategy,
      strategyId: baseStrategy?.id || null,
      mode: 'saved',
      shouldPersist: !!baseStrategy,
    };
  }

  const mergedDraft = normalizeRuntimeStrategyInput({
    ...baseStrategy,
    ...draftStrategy,
    assetUniverse: draftStrategy.assetUniverse ?? baseStrategy?.assetUniverse,
    timeframe: draftStrategy.timeframe ?? baseStrategy?.timeframe,
    scriptSource: draftStrategy.scriptSource ?? baseStrategy?.scriptSource,
    defaultParams: {
      ...(baseStrategy?.defaultParams || {}),
      ...normalizeDefaultParams(draftStrategy.defaultParams),
    },
    isActiveDraft: draftStrategy.isActiveDraft ?? baseStrategy?.isActiveDraft,
  });

  return {
    strategy: mergedDraft,
    strategyId: baseStrategy?.id || null,
    mode: 'draft',
    shouldPersist: false,
  };
}

const AGENT_CANDLES_WAIT_MS = 30_000;
const agentTurn = (userId) => currentAgent() && { lane: 'batch', userId, deadline: Date.now() + AGENT_CANDLES_WAIT_MS };

/** Lo que decidió en la última vela: `signal` en legacy; en v2, `intents` y `plots`. */
function describeValidation({ signal = null, diagnostics, contract, intents, plots }) {
  return { signal, diagnostics, ...(contract && { contract, intents, plots }) };
}

/**
 * Con qué se evalúa una vez el código. `indicators`: los que usará en vez de los del
 * usuario. En v2 lleva `contract`, y `context` es el de runV2Validation (strategy-engine.core.js).
 */
async function buildValidationContext(userId, strategy, overrides = {}) {
  const asset = resolveStrategyAsset(strategy.assetUniverse, overrides.asset);
  const timeframe = marketDataService.normalizeTimeframe(overrides.timeframe || strategy.timeframe);
  const customIndicators = overrides.indicators ?? (await indicatorsRepository.listByUser(userId)).map(mapIndicatorRow);
  const { contract, data } = await describeSource(strategy.scriptSource, customIndicators);
  const isV2 = contract === 'v2';
  const load = (seriesAsset, seriesTimeframe, limit) => marketDataService.getCandles(seriesAsset, seriesTimeframe, {
    datasource: overrides.datasource,
    limit,
    startTime: overrides.startTime || overrides.from,
    endTime: overrides.endTime || overrides.to,
    force: !!overrides.force,
    // Las de un agente esperan turno y cupo como un experimento: el de la gráfica es de la persona.
    turn: overrides.turn ?? agentTurn(userId),
  });
  const candles = await load(asset, timeframe, overrides.limit || 250);
  const position = overrides.position && typeof overrides.position === 'object' ? overrides.position : null;
  const params = { ...strategy.defaultParams, ...normalizeDefaultParams(overrides.params) };
  const market = { candles };
  if (!isV2) return { asset, timeframe, candles, customIndicators, context: { market, account: { position }, params } };

  const extraSeries = [];
  for (const series of data.extra) {
    extraSeries.push({ ...series, candles: await load(series.asset ?? asset, series.timeframe, Math.min(data.warmup, MAX_EXTRA_LIMIT)) });
  }
  return {
    asset, timeframe, candles, customIndicators, contract, context: { market, position, params, extraSeries, equity: VALIDATION_EQUITY },
  };
}

function mapIndicatorRow(row) {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    scriptSource: row.script_source,
    parameterSchema: parseJson(row.parameter_schema_json, {}),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

async function listStrategies(userId) {
  const rows = await strategiesRepository.listByUser(userId);
  return rows.map(mapStrategy);
}

/** Una estrategia en uso. Una archivada da 404: solo se leen sus versiones. */
async function getStrategy(userId, strategyId) {
  const id = parseId(strategyId);
  const row = id && await strategiesRepository.getById(userId, id);
  if (!row) throw new NotFoundError('Estrategia no encontrada');
  if (row.archived_at != null) throw new NotFoundError('La estrategia está archivada');
  return mapStrategy(row);
}

/** `grantId`: la crea un agente, que firma la estrategia y su borrador; no se guarda si lo desconectan a la vez. */
async function createStrategy(userId, input, { grantId = null } = {}) {
  const strategy = normalizeStrategyInput(input);
  const validationContext = await buildValidationContext(userId, strategy, {
    asset: resolveStrategyAsset(strategy.assetUniverse),
    timeframe: strategy.timeframe,
  });
  await strategyEngine.validateStrategy({
    source: strategy.scriptSource,
    context: validationContext.context,
    customIndicators: validationContext.customIndicators,
    contract: validationContext.contract,
  });

  const payload = {
    ...strategy,
    assetUniverseJson: JSON.stringify(strategy.assetUniverse),
    defaultParamsJson: JSON.stringify(strategy.defaultParams),
    now: Date.now(),
    grantId,
  };
  const row = grantId === null
    ? await strategiesRepository.create(userId, payload)
    : await db.transaction(async (client) => {
      await agentActivity.lockLiveGrant(client, grantId);
      return strategiesRepository.create(userId, payload, client);
    });
  return getStrategy(userId, row.id);
}

const changedElsewhere = () => new AppError('El borrador se guardó desde otro sitio después de abrirlo aquí.', { status: 409, code: 'STRATEGY_CHANGED' });

/** `input.expectedUpdatedAt`: el `updatedAt` que se leyó; si ya es otro, 409 en vez de pisar lo guardado. */
async function updateStrategy(userId, strategyId, { expectedUpdatedAt = null, ...input } = {}) {
  if (expectedUpdatedAt !== null && !Number.isSafeInteger(expectedUpdatedAt)) throw new ValidationError('expectedUpdatedAt debe ser un entero');
  const current = await getStrategy(userId, strategyId);
  if (expectedUpdatedAt !== null && current.updatedAt !== expectedUpdatedAt) throw changedElsewhere();
  const strategy = normalizeStrategyInput({
    ...current,
    ...input,
  });
  const validationContext = await buildValidationContext(userId, strategy, {
    asset: resolveStrategyAsset(strategy.assetUniverse),
    timeframe: strategy.timeframe,
  });
  await strategyEngine.validateStrategy({
    source: strategy.scriptSource,
    context: validationContext.context,
    customIndicators: validationContext.customIndicators,
    contract: validationContext.contract,
  });

  const row = await strategiesRepository.update(userId, strategyId, {
    ...strategy,
    assetUniverseJson: JSON.stringify(strategy.assetUniverse),
    defaultParamsJson: JSON.stringify(strategy.defaultParams),
    now: Date.now(),
    expectedUpdatedAt,
  });
  if (!row) {
    await getStrategy(userId, strategyId); // 404 si se archivó entretanto
    throw expectedUpdatedAt === null ? new NotFoundError('Estrategia no encontrada') : changedElsewhere();
  }
  return getStrategy(userId, row.id);
}

/** Archiva, no borra: sus versiones, bots e historial se conservan. */
async function deleteStrategy(userId, strategyId) {
  const id = parseId(strategyId);
  const result = id && await strategiesRepository.archive(userId, id, Date.now());
  if (!result) throw new NotFoundError('Estrategia no encontrada');
  if (result.activeBots.length) {
    const names = result.activeBots.map((bot) => `${bot.asset} · ${bot.account_alias} (#${bot.id})`);
    throw new ValidationError(`No se puede archivar la estrategia: pausa o detén antes sus bots activos: ${names.join(', ')}`);
  }
  return { archived: true };
}

/** Evalúa una sola vez, con las últimas velas: no atiende a un periodo (`from`, `to`). */
async function validateStrategy(userId, strategyId, {
  asset, timeframe, datasource, params, limit, position, force,
} = {}) {
  const strategy = await getStrategy(userId, strategyId);
  const validationContext = await buildValidationContext(userId, strategy, {
    asset, timeframe, datasource, params, limit, position, force,
  });
  const result = await strategyEngine.validateStrategy({
    source: strategy.scriptSource,
    context: validationContext.context,
    customIndicators: validationContext.customIndicators,
    contract: validationContext.contract,
  });
  return {
    asset: validationContext.asset,
    timeframe: validationContext.timeframe,
    ...describeValidation(result),
  };
}

/** Como validateStrategy, con el código aún sin guardar. */
async function validateDraftStrategy(userId, input = {}) {
  const { strategy } = await resolveRuntimeStrategy(userId, {
    strategyId: input.strategyId,
    draftStrategy: input.draftStrategy || input,
  });
  const validationContext = await buildValidationContext(userId, strategy, {
    asset: input.asset,
    timeframe: input.timeframe,
    params: input.params,
    limit: input.limit,
    force: true,
  });
  const result = await strategyEngine.validateStrategy({
    source: strategy.scriptSource,
    context: validationContext.context,
    customIndicators: validationContext.customIndicators,
    contract: validationContext.contract,
  });
  return {
    asset: validationContext.asset,
    timeframe: validationContext.timeframe,
    ...describeValidation(result),
  };
}

async function backtestStrategy(userId, strategyId, options = {}) {
  const strategy = await getStrategy(userId, strategyId);
  const validationContext = await buildValidationContext(userId, strategy, {
    asset: options.asset,
    timeframe: options.timeframe,
    params: options.params,
    limit: options.limit || 300,
    force: true,
  });
  const { candles } = validationContext.context.market;
  return withBacktestBudget(candles, {}, async (lease) => {
    const result = await strategyEngine.backtestStrategy({
      source: strategy.scriptSource,
      baseContext: validationContext.context,
      customIndicators: validationContext.customIndicators,
      tradeSize: Number(options.tradeSize || validationContext.context.params.size || 1),
      lease,
    });

    await backtestsRepository.upsert(userId, strategyId, {
      summaryJson: JSON.stringify(result.metrics),
      rangeStart: candles[0]?.time || null,
      rangeEnd: candles[candles.length - 1]?.closeTime || null,
      now: Date.now(),
    });

    return {
      asset: validationContext.asset,
      timeframe: validationContext.timeframe,
      metrics: result.metrics,
      trades: result.trades,
    };
  });
}

module.exports = {
  DEFAULT_STRATEGY_SOURCE,
  backtestStrategy,
  buildValidationContext,
  createStrategy,
  deleteStrategy,
  getStrategy,
  listStrategies,
  mapIndicatorRow,
  mapStrategy,
  normalizeRuntimeStrategyInput,
  normalizeAssetUniverse,
  parseId,
  resolveStrategyAsset,
  resolveRuntimeStrategy,
  updateStrategy,
  validateDraftStrategy,
  validateStrategy,
};

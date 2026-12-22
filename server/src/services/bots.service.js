const { isDeepStrictEqual } = require('node:util');
const botsRepository = require('../repositories/bots.repository');
const strategiesRepository = require('../repositories/strategies.repository');
const strategyIndicatorsRepository = require('../repositories/strategy-indicators.repository');
const hyperliquidAccountsService = require('./hyperliquid-accounts.service');
const walletPurpose = require('./wallet-purpose/wallet-purpose.service');
const { parseId } = require('./strategies.service');
const strategyEngine = require('./strategy-engine.service');
const marketDataService = require('./market-data.service');
const versionsService = require('./lab/strategy-versions.service');
const botFills = require('./lab/bot-fills.service');
const botOperations = require('./lab/bot-operations.service');
const config = require('../config');
const { getActivationBlock } = require('./bot-activation');
const botRegistry = require('./bot.registry');
const { readPendingChanges } = require('./lab/pending-changes');
const liveGates = require('./lab/live-gates');
const riskLimits = require('./lab/risk-limits');
const { matchManagedPosition, publicManagedPosition, readPosition } = require('./bot-managed-position');
const { KNOWN_EXECUTION_PROFILES } = require('./bot-parity.mixin');
const { AppError, AuthError, ValidationError, NotFoundError } = require('../errors/app-error');
const { isWebPerson } = require('./session-actor');

const ANY_ASSET = '*';

/**
 * Lo que cambia para el usuario al pasar un bot a la ejecución nueva (`parity`).
 * La pantalla lo enseña antes de guardar; el servidor no cambia un bot `legacy`
 * sin que la persona lo haya aceptado (`acceptParity`).
 */
const PARITY_CHANGES = [
  'El SL/TP se calcula desde el precio medio al que se ejecuta la entrada, no desde el cierre de la vela.',
  'Las salidas parciales de la estrategia se ejecutan de verdad, con órdenes reduce-only redondeadas al paso del activo; una parte menor que la orden mínima no se envía y queda registrada.',
  'Al invertir, si el cierre se ejecuta solo en parte no se abre la contraria: lo que queda conserva su SL/TP y el cierre se reintenta en la vela siguiente.',
  'Si al ejecutarse la entrada el precio ya pasó su SL o TP, la posición se cierra en ese momento.',
  'Puede abrir con un tamaño en % del capital de la cuenta.',
  'Tras la salida parcial, el SL/TP pasa a lo que queda (y el stop a la entrada, si la estrategia lo pide) en cuanto el bot la ve ejecutada, en pocos segundos; el backtest lo hace en el mismo instante, así que con un movimiento muy rápido el resultado puede ser distinto.',
  'Hace lo mismo que el backtest y la sombra: las mismas acciones, en el mismo orden, salvo esos segundos de espera.',
];
const PARITY_REQUIRED = 'Este bot usa la ejecución anterior. Al guardarlo pasará a la nueva, que cambia cómo opera: revisa los cambios y confirma.';

function parseJson(value, fallback) {
  if (value == null || value === '') return fallback;
  if (typeof value === 'object') return value;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

/**
 * `hasPendingChanges`: si «Actualizar bot» cambiaría algo; null si no se ha podido saber.
 * `pendingStop`: 'paused' o 'stopped' si se pidió y aún no se ha podido guardar. `status`
 * sigue diciendo 'active', pero el bot ya no evalúa ni abre nada.
 * `activationBlock`: { code, message } si este servidor no deja activarlo, o null.
 */
function mapBot(row, hasPendingChanges = null) {
  if (!row) return null;
  const sizeUsd = Number(row.size);
  return {
    id: row.id,
    userId: row.user_id,
    strategyId: row.strategy_id,
    strategyName: row.strategy_name,
    // 'shadow': sin cuenta, con capital simulado (lab/shadow-runtime.js).
    mode: row.mode ?? 'live',
    accountId: row.hyperliquid_account_id,
    account: row.hyperliquid_account_id == null ? null : {
      id: row.hyperliquid_account_id,
      alias: row.account_alias,
      address: row.account_address,
      shortAddress: row.account_address
        ? `${row.account_address.slice(0, 6)}...${row.account_address.slice(-4)}`
        : '',
    },
    asset: row.asset,
    timeframe: row.timeframe || row.strategy_timeframe || '15m',
    params: parseJson(row.params_json, {}),
    leverage: Number(row.leverage),
    marginMode: row.margin_mode,
    size: sizeUsd,
    sizeUsd,
    sizingMode: row.sizing_mode === 'pct_equity' ? 'pct_equity' : 'usd',
    pctEquity: row.pct_equity != null ? Number(row.pct_equity) : null,
    executionProfile: row.execution_profile ?? 'legacy',
    sourceShadowId: row.source_shadow_id ?? null,
    // Por qué puede operar sin cumplir los requisitos con su versión de ahora: 'pre_lab'
    // (existía antes del Laboratorio) o 'excepcion' (con motivo). null: los cumple o no opera.
    gateExemptReason: row.gate_exemption ?? null,
    maxDailyLossUsd: row.max_daily_loss_usd != null ? Number(row.max_daily_loss_usd) : null,
    maxSizeUsd: row.max_size_usd != null ? Number(row.max_size_usd) : null,
    maxLeverage: row.max_leverage != null ? Number(row.max_leverage) : null,
    stopLossPct: row.stop_loss_pct != null ? Number(row.stop_loss_pct) : null,
    takeProfitPct: row.take_profit_pct != null ? Number(row.take_profit_pct) : null,
    status: row.status,
    activationBlock: getActivationBlock({ executionProfile: row.execution_profile ?? 'legacy' }),
    parityEnabled: config.bots.parityEnabled,
    pendingStop: botRegistry.getPendingStop(row.user_id, row.id),
    lastCandleAt: row.last_candle_at ? Number(row.last_candle_at) : null,
    lastSignalHash: row.last_signal_hash || null,
    lastError: row.last_error || null,
    lastEvaluatedAt: row.last_evaluated_at ? Number(row.last_evaluated_at) : null,
    lastSignal: parseJson(row.last_signal_json, null),
    runtime: {
      state: row.runtime_state || 'healthy',
      consecutiveFailures: Number(row.consecutive_failures || 0),
      nextRetryAt: row.next_retry_at ? Number(row.next_retry_at) : null,
      lastRecoveryAt: row.last_recovery_at ? Number(row.last_recovery_at) : null,
      lastRecoveryAction: row.last_recovery_action || null,
      systemPauseReason: row.system_pause_reason || null,
      context: parseJson(row.runtime_context_json, {}),
    },
    // `contract`: 'v2' o 'legacy'. El tope de tamaño solo vale con v2 (reducer capSize).
    version: row.strategy_version_id == null ? null : {
      id: row.strategy_version_id, number: row.strategy_version_number, contract: row.strategy_version_contract ?? null,
    },
    hasPendingChanges,
    managedPosition: publicManagedPosition(parseJson(row.managed_position_json, null)),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    strategy: {
      id: row.strategy_id,
      name: row.strategy_name,
      archived: row.strategy_archived_at != null,
      timeframe: row.strategy_timeframe,
      defaultParams: parseJson(row.strategy_default_params_json, {}),
      latestBacktest: row.backtest_summary_json ? parseJson(row.backtest_summary_json, {}) : null,
    },
  };
}

function mapRun(row) {
  return {
    id: row.id,
    botId: row.bot_instance_id,
    userId: row.user_id,
    status: row.status,
    action: row.action,
    signal: parseJson(row.signal_json, null),
    candleTime: row.candle_time ? Number(row.candle_time) : null,
    price: row.price != null ? Number(row.price) : null,
    details: parseJson(row.details_json, {}),
    createdAt: Number(row.created_at),
  };
}

async function getBotRow(userId, botId) {
  const id = parseId(botId);
  const row = id && await botsRepository.getById(userId, id);
  if (!row) throw new NotFoundError('Bot no encontrado');
  return row;
}

async function ensureStrategy(userId, strategyId) {
  const row = await strategiesRepository.getById(userId, strategyId);
  if (!row) throw new ValidationError('strategyId invalido');
  if (row.archived_at != null) throw new ValidationError('La estrategia está archivada: elige otra');
  return row;
}

function normalizeParams(value) {
  const parsed = parseJson(value, {});
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  throw new ValidationError('params debe ser un objeto JSON');
}

function resolveStrategyAsset(assetUniverse, requestedAsset, fallback = 'BTC') {
  if (requestedAsset) return marketDataService.normalizeAsset(requestedAsset);
  const values = Array.isArray(assetUniverse) ? assetUniverse : [];
  const firstConcreteAsset = values
    .map((value) => String(value || '').trim())
    .find((value) => value && value !== ANY_ASSET);
  return marketDataService.normalizeAsset(firstConcreteAsset || fallback);
}

/** Ajustes del bot validados y su estrategia. No ejecuta nada. */
async function normalizeInput(userId, input = {}, current = null) {
  const strategyId = Number(input.strategyId ?? current?.strategyId);
  if (!strategyId) throw new ValidationError('strategyId es requerido');
  const strategy = await ensureStrategy(userId, strategyId);
  const strategyAssets = parseJson(strategy.asset_universe_json, ['BTC']);

  const accountId = Number(input.accountId ?? current?.accountId);
  if (!accountId) throw new ValidationError('accountId es requerido');
  await hyperliquidAccountsService.getAccount(userId, accountId);

  const asset = resolveStrategyAsset(strategyAssets, input.asset || current?.asset);
  const timeframe = marketDataService.normalizeTimeframe(input.timeframe || current?.timeframe || strategy.timeframe || '15m');
  const leverage = Number(input.leverage ?? current?.leverage ?? 10);
  const sizeUsd = Number(input.sizeUsd ?? input.size ?? current?.sizeUsd ?? current?.size ?? 0);
  if (!Number.isFinite(leverage) || leverage <= 0) throw new ValidationError('leverage debe ser positivo');
  if (!Number.isFinite(sizeUsd) || sizeUsd <= 0) throw new ValidationError('sizeUsd debe ser positivo');
  const sizingMode = input.sizingMode ?? current?.sizingMode ?? 'usd';
  if (!['usd', 'pct_equity'].includes(sizingMode)) throw new ValidationError('sizingMode debe ser usd o pct_equity');
  const pctEquity = sizingMode === 'pct_equity' ? Number(input.pctEquity ?? current?.pctEquity) : null;
  if (sizingMode === 'pct_equity' && !(pctEquity > 0 && pctEquity <= 100)) {
    throw new ValidationError('pctEquity debe estar entre 0 y 100');
  }

  const params = normalizeParams(input.params ?? current?.params ?? {});
  const marginMode = String(input.marginMode ?? current?.marginMode ?? 'cross').trim() || 'cross';
  if (!['cross', 'isolated'].includes(marginMode)) {
    throw new ValidationError('marginMode debe ser cross o isolated');
  }

  // null o vacío lo quita; si no viene, se queda el que tenía.
  const { stopLossPct = current?.stopLossPct, takeProfitPct = current?.takeProfitPct } = input;
  const normalizedStopLoss = stopLossPct == null || stopLossPct === '' ? null : Number(stopLossPct);
  const normalizedTakeProfit = takeProfitPct == null || takeProfitPct === '' ? null : Number(takeProfitPct);
  if (normalizedStopLoss != null && (!Number.isFinite(normalizedStopLoss) || normalizedStopLoss <= 0)) {
    throw new ValidationError('stopLossPct debe ser positivo');
  }
  if (normalizedTakeProfit != null && (!Number.isFinite(normalizedTakeProfit) || normalizedTakeProfit <= 0)) {
    throw new ValidationError('takeProfitPct debe ser positivo');
  }

  return {
    strategy,
    strategyId,
    accountId,
    asset,
    timeframe,
    params,
    leverage,
    marginMode,
    size: sizeUsd,
    sizeUsd,
    sizingMode,
    pctEquity,
    stopLossPct: normalizedStopLoss,
    takeProfitPct: normalizedTakeProfit,
  };
}

/** Comprueba que el código corre con el activo, la temporalidad y los parámetros del bot. */
async function validateOnBot(bot, { scriptSource, params, indicators }) {
  const candles = await marketDataService.getCandles(bot.asset, bot.timeframe, { limit: 250 });
  await strategyEngine.validateStrategy({
    source: scriptSource,
    context: { market: { candles }, account: { position: null }, params },
    customIndicators: indicators,
  });
}

async function draftContent(userId, strategy, params) {
  const indicators = await strategyIndicatorsRepository.listByUser(userId);
  return {
    scriptSource: strategy.script_source,
    params: { ...parseJson(strategy.default_params_json, {}), ...params },
    indicators: indicators.map(({ slug, script_source: scriptSource }) => ({ slug, scriptSource })),
  };
}

/** Congela el borrador de la estrategia con los ajustes de ese bot. */
async function pinDraft(userId, strategy, bot, parentVersionId = null) {
  await validateOnBot(bot, await draftContent(userId, strategy, bot.params));
  return versionsService.saveVersion(userId, strategy.id, { paramOverrides: bot.params, parentVersionId });
}

/** La versión que eligió el usuario, sin mirar el borrador. El mensaje no revela si existe y es de otro. */
async function getChosenVersion(userId, strategyId, versionId) {
  const id = ['number', 'string'].includes(typeof versionId) ? parseId(versionId) : null;
  const version = id && await versionsService.getVersion(userId, id).catch((error) => {
    if (error instanceof NotFoundError) return null;
    throw error;
  });
  if (version?.strategyId !== strategyId) throw new ValidationError('La versión elegida no es de esta estrategia');
  return version;
}

/** Fija esa versión para el bot. Con parámetros propios, una derivada de ella con el mismo código. */
async function pinVersion(userId, bot, version) {
  const params = { ...version.params, ...bot.params };
  await validateOnBot(bot, { ...version, params });
  return isDeepStrictEqual(params, version.params) ? version : versionsService.deriveVersion(userId, version.id, params);
}

/**
 * El código que ya tenía fijado con otros ajustes. La versión no distingue los
 * valores por defecto de los ajustes: al quitar uno, vuelve el valor por defecto
 * que tenga hoy la estrategia.
 */
function rebaseParams(version, strategy, before, after) {
  const defaults = parseJson(strategy.default_params_json, {});
  const params = { ...version.params };
  for (const key of Object.keys(before)) {
    if (Object.hasOwn(defaults, key)) params[key] = defaults[key];
    else delete params[key];
  }
  return { ...params, ...after };
}

/** Exige que no haya posición en el activo del bot, ni una orden recién enviada que aún no se vea. */
async function assertNoPosition(userId, row, action) {
  // Para que su última operación quede cerrada ya; si ahora no se puede, la recoge otro repaso.
  if (row.managed_position_json) await botFills.syncWithin({ userId, accountId: row.hyperliquid_account_id });
  const position = await readPosition(userId, row.hyperliquid_account_id, row.asset);
  if (position) {
    throw new ValidationError(`No se puede ${action} con una posición abierta en ${row.asset}. Ciérrala antes.`);
  }
  if (matchManagedPosition(parseJson(row.managed_position_json, null), null, Date.now())) {
    throw new ValidationError(`No se puede ${action} todavía: hay una entrada reciente en ${row.asset} que puede no verse aún en Hyperliquid. Espera un par de minutos.`);
  }
}

/**
 * Con qué ejecución queda el bot. Solo una persona lo pasa a `parity` (`person`: con
 * su sesión web, ver session-actor.js), y solo con BOTS_PARITY_ENABLED; un agente no lo
 * cambia y nunca vuelve a `legacy`.
 * Lanza si una persona va a cambiar un bot `legacy` sin haber aceptado los cambios.
 */
function resolveProfile(current, bot, { person, acceptParity }) {
  const profile = current?.executionProfile ?? 'legacy';
  // De una versión posterior del servidor: aquí no se sabe qué cambiaría.
  if (!KNOWN_EXECUTION_PROFILES.includes(profile)) {
    throw new AppError(`Este bot usa una ejecución que esta versión del servidor no conoce (${profile}): no se puede cambiar aquí`, { status: 409, code: 'EXECUTION_PROFILE_UNKNOWN' });
  }
  if (!person || !config.bots.parityEnabled) {
    if (bot.sizingMode === 'pct_equity' && profile !== 'parity') {
      throw new ValidationError(config.bots.parityEnabled
        ? 'El tamaño en % del capital solo funciona con la ejecución nueva'
        : 'El tamaño en % del capital necesita la ejecución nueva, que aún no está activada en este servidor');
    }
    // Sin el interruptor, como antes: nada pasa a la ejecución nueva.
    return current ? null : 'legacy';
  }
  if (profile === 'legacy' && current && acceptParity !== true) {
    throw new AppError(PARITY_REQUIRED, { status: 409, code: 'PARITY_CONFIRMATION_REQUIRED', details: { changes: PARITY_CHANGES } });
  }
  return 'parity';
}

/**
 * Con pérdida diaria máxima aprobada, una temporalidad de más de un día no se puede medir
 * y dejaría al bot sin abrir nunca: se rechaza al crearlo, cambiarlo o duplicarlo.
 */
function assertDailyLossFits(maxDailyLossUsd, timeframe) {
  const problem = maxDailyLossUsd != null && riskLimits.dailyLossTimeframeProblem(marketDataService.TIMEFRAME_TO_MS[timeframe]);
  if (problem) throw new ValidationError(problem, { fields: [{ field: 'timeframe', message: problem }] });
}

const toRow = (bot, extra) => ({
  ...bot, paramsJson: JSON.stringify(bot.params || {}), now: Date.now(), ...extra,
});

/** Comprueba que la cuenta se puede reservar para bots; la reserva se hace al guardar el bot. */
const checkWallet = (userId, accountId) => walletPurpose.prepareClaim({ userId, accountId, purpose: 'bots' });

/** El runtime cargado, si lo hay, debe conocer lo que se acaba de guardar. */
async function reloadRuntime(userId, botId, { withoutPosition }) {
  await botRegistry.get(userId, botId)?.reloadAfterEdit({ withoutPosition });
}

/** Un bot en marcha vuelve a leer lo guardado (p. ej. sus máximos nuevos, live-requests.service.js). */
async function reloadBot(userId, botId) {
  await reloadRuntime(userId, botId, { withoutPosition: false });
}

/**
 * Un bot con máximos aprobados (pasó a real desde el Laboratorio) no se cambia por
 * encima de ellos: no abriría nunca (risk-limits.js) y su confirmación diría otra
 * cosa. Tampoco a tamaño en % del capital. Subirlos es «Pedir más», otra aprobación.
 */
function assertWithinApproved(limits, bot) {
  const fields = [];
  if (limits.maxSizeUsd != null && bot.sizingMode === 'pct_equity') {
    fields.push({ field: 'sizingMode', message: 'Con máximos aprobados el tamaño va en USD, no en % del capital' });
  } else if (limits.maxSizeUsd != null && Number(bot.sizeUsd) > Number(limits.maxSizeUsd)) {
    fields.push({ field: 'sizeUsd', message: `El tamaño máximo aprobado es ${limits.maxSizeUsd} USD` });
  }
  if (limits.maxLeverage != null && Number(bot.leverage) > Number(limits.maxLeverage)) {
    fields.push({ field: 'leverage', message: `El apalancamiento máximo aprobado es x${limits.maxLeverage}` });
  }
  if (fields.length) {
    throw new ValidationError(`${fields.map(({ message }) => message).join('. ')}. Para subirlo, usa «Pedir más»: es otra aprobación.`, { fields });
  }
}

async function listBots(userId) {
  const [rows, pending] = await Promise.all([botsRepository.listByUser(userId), readPendingChanges(userId)]);
  return rows.map((row) => mapBot(row, pending.get(row.id) ?? null));
}

async function getBot(userId, botId) {
  const row = await getBotRow(userId, botId);
  const pending = await readPendingChanges(userId, row.id);
  return mapBot(row, pending.get(row.id) ?? null);
}

/**
 * Con `strategyVersionId`, el bot queda en esa versión; sin ella, en una del borrador actual.
 * `actor`: la persona con sesión web (la ruta de Bots, ver session-actor.js); queda con la
 * ejecución nueva. Esa ruta exige los requisitos para operar en real (live-gates.js),
 * como aprobar una solicitud; sin cumplirlos, `input.waiverReason` los exceptúa y
 * queda la decisión. Creado sin persona, el bot no se puede activar sin cumplirlos.
 */
async function createBot(userId, input, { actor = null } = {}) {
  const person = isWebPerson(actor, userId);
  const { strategy, ...bot } = await normalizeInput(userId, input);
  const executionProfile = resolveProfile(null, bot, { person });
  // El motivo de una excepción solo lo escribe una persona.
  if (!person && input.waiverReason != null && input.waiverReason !== '') {
    throw new AuthError('El motivo de una excepción solo lo puede escribir una persona con su sesión en la web');
  }
  if (person) liveGates.readWaiver(input.waiverReason);
  assertDailyLossFits(bot.maxDailyLossUsd, bot.timeframe);
  const chosen = input.strategyVersionId == null ? null : await getChosenVersion(userId, strategy.id, input.strategyVersionId);
  const emptyWallet = await checkWallet(userId, bot.accountId);
  // Si algo falla después, queda una versión sin bot, nunca un bot a medias.
  const version = chosen ? await pinVersion(userId, bot, chosen) : await pinDraft(userId, strategy, bot);
  const checked = person
    ? await liveGates.checkLiveGates(userId, {
      versionId: version.id, asset: bot.asset, timeframe: bot.timeframe, accountId: bot.accountId, waiverReason: input.waiverReason,
    })
    : null;
  const row = await botsRepository.create(userId, toRow(bot, {
    strategyVersionId: version.id,
    emptyWallet,
    executionProfile,
    status: 'draft', // nace siempre sin activar, pida lo que pida
  }));
  if (checked?.decision === 'excepcion') {
    await liveGates.recordWaiver({
      userId, botId: row.id, versionId: version.id, asset: bot.asset, timeframe: bot.timeframe, waiverReason: checked.waiverReason, gates: checked.gates,
    });
  }
  return getBot(userId, row.id);
}

/**
 * Cambiar de estrategia fija su borrador; cambiar los ajustes mantiene el código
 * ya fijado. El código nuevo solo entra con updateBotVersion, o al guardar un bot
 * que aún no tiene versión. `expectedUpdatedAt`: el `updatedAt` que se leyó; si ya es otro, 409.
 * `actor`: la persona con sesión web; un bot `legacy` pasa a `parity` solo si
 * `input.acceptParity` (ver resolveProfile). Al fijarle la primera versión, un bot
 * anterior al Laboratorio conserva su excepción si no cambia de estrategia, activo ni
 * temporalidad (live-gates.js, carryPreLab).
 */
async function updateBot(userId, botId, { expectedUpdatedAt = null, ...input }, { actor = null } = {}) {
  if (expectedUpdatedAt !== null && !Number.isSafeInteger(expectedUpdatedAt)) throw new ValidationError('expectedUpdatedAt debe ser un entero');
  const row = await getBotRow(userId, botId);
  if (expectedUpdatedAt !== null && Number(row.updated_at) !== expectedUpdatedAt) throw botsRepository.changedMeanwhile('guardaba');
  const current = mapBot(row);
  if (current.status === 'active') {
    throw new ValidationError('No se puede editar un bot activo. Paúsalo primero.');
  }
  const { strategy, ...bot } = await normalizeInput(userId, input, current);
  assertWithinApproved(current, bot);
  assertDailyLossFits(current.maxDailyLossUsd, bot.timeframe);
  const executionProfile = resolveProfile(current, bot, { person: isWebPerson(actor, userId), acceptParity: input.acceptParity });
  const usesDraft = !current.version || bot.strategyId !== current.strategyId;
  const changesParams = !isDeepStrictEqual(bot.params, current.params);
  // Las órdenes de SL/TP de una posición abierta ya están puestas: cambiarlo aquí no las tocaría.
  const changesProtection = bot.stopLossPct !== current.stopLossPct || bot.takeProfitPct !== current.takeProfitPct;
  // Pasar a la ejecución nueva, o cambiar cómo se calcula el tamaño, con una posición
  // abierta la dejaría con SL/TP y un registro de la ejecución anterior.
  const changesExecution = (executionProfile != null && executionProfile !== current.executionProfile)
    || bot.sizingMode !== current.sizingMode;
  const withoutPosition = usesDraft || changesParams || changesProtection || changesExecution
    || bot.accountId !== current.accountId || bot.asset !== current.asset;
  if (withoutPosition) {
    await assertNoPosition(userId, row, 'cambiar la versión, los parámetros, el SL/TP, la ejecución, el modo de tamaño, la cuenta o el activo');
  }

  const emptyWallet = bot.accountId === current.accountId ? null : await checkWallet(userId, bot.accountId);
  let strategyVersionId = current.version?.id;
  if (usesDraft) {
    strategyVersionId = (await pinDraft(userId, strategy, bot)).id;
  } else {
    const version = await versionsService.getVersion(userId, strategyVersionId);
    const params = changesParams ? rebaseParams(version, strategy, current.params, bot.params) : version.params;
    await validateOnBot(bot, { ...version, params });
    if (changesParams) strategyVersionId = (await versionsService.deriveVersion(userId, version.id, params)).id;
  }
  const saved = await botsRepository.update(userId, row.id, toRow(bot, {
    strategyVersionId, withoutPosition, emptyWallet, expectedUpdatedAt: row.updated_at, executionProfile,
  }));
  if (!saved) throw new NotFoundError('Bot no encontrado');
  // Solo con su misma estrategia: es el código que ya ejecutaba. Con otra, no.
  if (bot.strategyId === current.strategyId) {
    await liveGates.carryPreLab({ botId: row.id, hadVersion: current.version != null, versionId: strategyVersionId, asset: bot.asset, timeframe: bot.timeframe });
  }
  await reloadRuntime(userId, row.id, { withoutPosition });
  // La gráfica vuelve a pedir sus operaciones: su nombre, activo o versión pueden ser otros.
  botOperations.notifyChanged(userId, row.id);
  return getBot(userId, row.id);
}

/**
 * Le asigna `strategyVersionId`; sin ella («Actualizar bot»), guarda antes el borrador
 * actual como versión. `actor` y `acceptParity`: ver updateBot.
 */
async function updateBotVersion(userId, botId, { actor = null, acceptParity = false, strategyVersionId } = {}) {
  const row = await getBotRow(userId, botId);
  const bot = mapBot(row);
  if (bot.status === 'active') {
    throw new ValidationError('No se puede actualizar un bot activo. Paúsalo primero.');
  }
  const executionProfile = resolveProfile(bot, bot, { person: isWebPerson(actor, userId), acceptParity });
  const strategy = await ensureStrategy(userId, bot.strategyId);
  const chosen = strategyVersionId == null ? null : await getChosenVersion(userId, strategy.id, strategyVersionId);
  await assertNoPosition(userId, row, 'actualizar el bot');
  const version = chosen ? await pinVersion(userId, bot, chosen) : await pinDraft(userId, strategy, bot, bot.version?.id);
  const saved = await botsRepository.update(userId, row.id, toRow(bot, {
    strategyVersionId: version.id, withoutPosition: true, expectedUpdatedAt: row.updated_at, executionProfile,
  }));
  if (!saved) throw new NotFoundError('Bot no encontrado');
  await liveGates.carryPreLab({ botId: row.id, hadVersion: bot.version != null, versionId: version.id, asset: bot.asset, timeframe: bot.timeframe });
  await reloadRuntime(userId, row.id, { withoutPosition: true });
  botOperations.notifyChanged(userId, row.id);
  return getBot(userId, row.id);
}

/** Lo archiva: deja de verse y de poder activarse, pero se conserva su historial. */
async function deleteBot(userId, botId) {
  const row = await getBotRow(userId, botId);
  if (row.status === 'active') {
    throw new ValidationError('No se puede archivar un bot activo. Deténlo primero.');
  }
  await assertNoPosition(userId, row, 'archivar el bot');
  const archived = await botsRepository.archive(userId, row.id, { expectedUpdatedAt: row.updated_at, now: Date.now() });
  if (!archived) throw new NotFoundError('Bot no encontrado');
  return { removed: true };
}

/** La copia ejecuta lo mismo que el original: su misma versión. */
async function duplicateBot(userId, botId) {
  const current = mapBot(await getBotRow(userId, botId));
  // Copia los máximos aprobados: con ellos, la misma regla que al cambiarlo.
  assertWithinApproved(current, current);
  assertDailyLossFits(current.maxDailyLossUsd, current.timeframe);
  const strategy = await ensureStrategy(userId, current.strategyId);
  const emptyWallet = await checkWallet(userId, current.accountId);
  const strategyVersionId = current.version?.id ?? (await pinDraft(userId, strategy, current)).id;
  const row = await botsRepository.create(userId, toRow(current, { strategyVersionId, emptyWallet, status: 'draft' }));
  return getBot(userId, row.id);
}

async function listBotRuns(userId, botId) {
  const { id } = await getBotRow(userId, botId);
  const rows = await botsRepository.listRuns(userId, id);
  return rows.map(mapRun);
}

module.exports = {
  PARITY_CHANGES,
  createBot,
  deleteBot,
  duplicateBot,
  getBot,
  listBotRuns,
  listBots,
  mapBot,
  mapRun,
  reloadBot,
  updateBot,
  resolveProfile,
  updateBotVersion,
};

/**
 * Paso a real (fase 5, tarea 3): la única puerta por la que una estrategia llega a
 * una cuenta con dinero de verdad desde el Laboratorio.
 *
 * - proposeLive: se pide que una sombra pase a real (la persona o una aplicación,
 *   con propose_live del MCP). Vigente VALID_MS; una pendiente por sombra.
 * - approveLive: solo la persona con su sesión web (session-actor.js), confirmando
 *   cuenta, tamaño, apalancamiento y pérdida diaria máxima. En una transacción:
 *   bloquea la solicitud, vuelve a comprobar los requisitos con los datos de ahora
 *   (live-gates.js), reserva la cuenta, crea el bot real SIN posición y en borrador
 *   (activarlo es otro paso, que comprueba todo de nuevo y que por defecto bloquea
 *   BOTS_LIVE_ACTIVATION_ENABLED) y deja la decisión 'real' o 'excepcion'.
 *   Aprobar dos veces da el mismo bot.
 * - rejectLive: la rechaza con motivo.
 * - proposeRaise / approveRaise («Pedir más»): subir los máximos aprobados de un bot
 *   real es otra solicitud (kind 'raise'), solo de la persona en la web. Al aprobarla,
 *   con su contraseña (en la ruta), se vuelven a comprobar los requisitos del bot y
 *   se ponen los máximos que se pidieron, tal cual.
 */
const db = require('../../db');
const agentActivity = require('../../repositories/agent-activity.repository');
const botsRepository = require('../../repositories/bots.repository');
const decisionsRepository = require('../../repositories/strategy-decisions.repository');
const repository = require('../../repositories/live-requests.repository');
const botsService = require('../bots.service');
const runInputs = require('./run-inputs.service');
const liveGates = require('./live-gates');
const riskLimits = require('./risk-limits');
const marketDataService = require('../market-data.service');
const gatesService = require('./gates.service');
const { isWebPerson } = require('../session-actor');
const { getActivationBlock } = require('../bot-activation');
const {
  approveLiveSchema, approveRaiseSchema, pageSchema, parse, proposeLiveSchema, raiseRequestSchema, rejectLiveSchema,
} = require('../../schemas/lab.schema');
const { AppError, AuthError, NotFoundError, ValidationError } = require('../../errors/app-error');

const DAY = 86_400_000;
const VALID_MS = 7 * DAY;
const REJECTED_COOLDOWN_MS = DAY;
// Pendientes vigentes a la vez: de la persona en total y de cada aplicación. Y lo que
// espera una aplicación entre una petición nueva y la siguiente.
const MAX_PENDING = 10;
const MAX_PENDING_PER_APP = 3;
const PROPOSE_COOLDOWN_MS = 60_000;
// Los requisitos de una pendiente que se vuelve a pedir: los mismos durante un rato.
const EXISTING_GATES_TTL_MS = 60_000;
const MAX_CACHED_GATES = 500;
const existingGates = new Map(); // `${userId}:${requestId}` -> { at, value }
const NOT_FOUND = 'Solicitud no encontrada';
const WEB_ONLY = 'Aprobar que una estrategia opere con dinero real solo se puede hacer con tu sesión en la web';
const RAISE_WEB_ONLY = 'Subir los máximos de un bot real solo se puede hacer con tu sesión en la web';
const NOT_LIVE = 'Esta solicitud es para subir los máximos de un bot: apruébala desde Bots, con «Pedir más»';

const isExpired = (row, now) => row.status === 'pending' && Number(row.expires_at) <= now;

function mapRequest(row, now = Date.now()) {
  const isRaise = row.kind === 'raise';
  return {
    id: row.id,
    kind: isRaise ? 'raise' : 'live',
    shadowId: row.shadow_id,
    strategyId: row.strategy_id,
    versionId: row.strategy_version_id,
    asset: row.asset,
    timeframe: row.timeframe,
    config: row.config_json ?? {},
    note: row.note ?? null,
    createdByGrantId: row.created_by_grant_id ?? null,
    // Una pendiente que ya caducó se enseña caducada aunque aún no se haya cerrado.
    status: isExpired(row, now) ? 'expired' : row.status,
    createdAt: Number(row.created_at),
    expiresAt: Number(row.expires_at),
    decidedAt: row.decided_at != null ? Number(row.decided_at) : null,
    decidedByUserId: row.decided_by_user_id ?? null,
    decisionReason: row.decision_reason ?? null,
    botId: row.bot_id ?? null,
    decisionId: row.decision_id ?? null,
    // Lo que tenía la sombra al pedirlo, y lo que se aprobó (null en las de antes).
    shadowValues: isRaise ? null : row.shadow_values_json ?? null,
    approvedValues: row.approved_values_json ?? null,
    // De una de subir: los máximos que tenía el bot al pedirlo.
    currentLimits: isRaise ? row.shadow_values_json ?? null : null,
  };
}

const toNumberOrNull = (value) => (value == null ? null : Number(value));

/** Margen, stop loss, take profit, tamaño y apalancamiento de la sombra: lo que se enseña al aprobar. */
const shadowValuesOf = (shadow) => ({
  marginMode: shadow.margin_mode ?? 'cross',
  stopLossPct: toNumberOrNull(shadow.stop_loss_pct),
  takeProfitPct: toNumberOrNull(shadow.take_profit_pct),
  sizeUsd: toNumberOrNull(shadow.size),
  leverage: toNumberOrNull(shadow.leverage),
});

/** Lo que cambió en la sombra desde que se pidió (nombres de campo), o []. */
function shadowChanges(saved, current) {
  if (!saved) return [];
  return Object.keys(current).filter((key) => (saved[key] ?? null) !== (current[key] ?? null));
}

/** Lo que se cerró al caducar se guarda; el error sale después del COMMIT. */
const expiredError = () => new ValidationError('La solicitud caducó: pide de nuevo el paso a real');

/**
 * Pide que la sombra `shadowId` pase a real. Si ya tiene una pendiente, devuelve esa.
 * `agent`: { grantId } si la pide una aplicación (MCP propose_live), que solo deja la
 * solicitud: aprobarla es de la persona en la web. Devuelve { request, gates, existing }:
 * los requisitos son solo orientativos; se vuelven a comprobar al aprobar.
 */
async function proposeLive(userId, input, { now = Date.now(), agent = null } = {}) {
  const { shadowId, config, note } = parse(proposeLiveSchema, input);
  const shadow = await repository.getShadow(userId, shadowId);
  if (!shadow) throw new NotFoundError('Sombra no encontrada');
  if (shadow.strategy_version_id == null) throw new ValidationError('Esta sombra no tiene una versión fijada');
  const create = () => db.transaction(async (client) => {
    // Una revocación en curso se espera: lo que empezó antes no se guarda después.
    if (agent) await agentActivity.lockLiveGrant(client, agent.grantId);
    const pending = await repository.getPendingForShadow(client, userId, shadow.id);
    if (pending && !isExpired(pending, now)) return { row: pending, existing: true };
    if (pending) await repository.decide(client, userId, pending.id, { status: 'expired', now });
    if (agent) await assertNotRecentlyRejected(client, userId, shadow, now);
    await assertRoomForRequest(client, userId, { grantId: agent?.grantId ?? null, now });
    const row = await repository.insert(client, userId, {
      shadowId: shadow.id, strategyId: shadow.strategy_id, versionId: shadow.strategy_version_id,
      asset: shadow.asset, timeframe: shadow.timeframe, config, note, grantId: agent?.grantId ?? null,
      now, expiresAt: now + VALID_MS, shadowValues: shadowValuesOf(shadow),
    });
    return { row, existing: false };
  });
  let result;
  try {
    result = await create();
  } catch (error) {
    // Dos a la vez: la otra creó la pendiente (índice único); se devuelve esa.
    if (error.code !== '23505') throw error;
    result = await create();
  }
  const { gates, ready } = await gatesFor(userId, result, {
    versionId: shadow.strategy_version_id, asset: shadow.asset, timeframe: shadow.timeframe, accountId: config.accountId ?? null,
  }, { now });
  return { request: mapRequest(result.row, now), existing: result.existing, ready, gates };
}

/**
 * Los requisitos de ahora, orientativos. Los de una pendiente que ya existía, los de
 * hace menos de EXISTING_GATES_TTL_MS si los hay: repetir la petición no vuelve a leer
 * pruebas y sombras.
 */
async function gatesFor(userId, { row, existing }, input, { now }) {
  const key = `${userId}:${row.id}`;
  const known = existing ? existingGates.get(key) : null;
  if (known && now - known.at < EXISTING_GATES_TTL_MS) return known.value;
  const { gates, ready } = await gatesService.evaluateGates(userId, input, { now });
  if (existingGates.size >= MAX_CACHED_GATES) existingGates.delete(existingGates.keys().next().value);
  existingGates.set(key, { at: now, value: { gates, ready } });
  return { gates, ready };
}

/**
 * Como mucho MAX_PENDING pendientes vigentes de la persona y MAX_PENDING_PER_APP de
 * cada aplicación, que además espera PROPOSE_COOLDOWN_MS entre una nueva y la siguiente.
 */
async function assertRoomForRequest(client, userId, { grantId, now }) {
  const { pending, byApp, lastByApp } = await repository.countPending(client, userId, { grantId, now });
  if (pending >= MAX_PENDING) {
    throw new AppError(`Ya hay ${MAX_PENDING} solicitudes de paso a real pendientes: apruébalas o recházalas antes de pedir otra`, { status: 409, code: 'LIVE_REQUESTS_FULL' });
  }
  if (grantId == null) return;
  if (byApp >= MAX_PENDING_PER_APP) {
    throw new AppError(`Esta aplicación ya tiene ${MAX_PENDING_PER_APP} solicitudes pendientes: espera a que la persona las decida`, { status: 409, code: 'LIVE_REQUESTS_FULL' });
  }
  if (lastByApp != null && now - lastByApp < PROPOSE_COOLDOWN_MS) {
    const retryAt = lastByApp + PROPOSE_COOLDOWN_MS;
    throw new AppError(`Esta aplicación acaba de pedir un paso a real: espera hasta ${new Date(retryAt).toISOString()} para pedir otro`, {
      status: 429, code: 'LIVE_REQUEST_COOLDOWN', details: { retryAt },
    });
  }
}

/**
 * Una aplicación no vuelve a pedir lo que la persona acaba de rechazar: durante
 * REJECTED_COOLDOWN_MS, misma versión, activo y temporalidad, 409 con el motivo. La
 * persona, desde la web, sí puede.
 */
async function assertNotRecentlyRejected(client, userId, shadow, now) {
  const rejected = await repository.getLastRejected(client, userId, {
    versionId: shadow.strategy_version_id, asset: shadow.asset, timeframe: shadow.timeframe, since: now - REJECTED_COOLDOWN_MS,
  });
  if (!rejected) return;
  const retryAt = Number(rejected.decided_at) + REJECTED_COOLDOWN_MS;
  throw new AppError(
    `La persona rechazó hace menos de 24 h el paso a real de esta versión en ${shadow.asset} ${shadow.timeframe} (solicitud #${rejected.id}): «${rejected.decision_reason}». `
      + `Desde una aplicación no se puede volver a pedir hasta ${new Date(retryAt).toISOString()}.`,
    { status: 409, code: 'LIVE_REQUEST_RECENTLY_REJECTED', details: { requestId: rejected.id, reason: rejected.decision_reason, retryAt } }
  );
}

async function getRequest(userId, requestId, { now = Date.now() } = {}) {
  const row = await repository.getById(userId, parseRequestId(requestId));
  if (!row) throw new NotFoundError(NOT_FOUND);
  return mapRequest(row, now);
}

async function listRequests(userId, query = {}, { now = Date.now() } = {}) {
  const { cursor } = parse(pageSchema, query);
  const { rows, nextCursor } = await repository.listByUser(userId, { cursor: cursor ?? null });
  return { items: rows.map((row) => mapRequest(row, now)), nextCursor };
}

/** Un id que no es un entero de Postgres no existe: 404, como uno ajeno. */
function parseRequestId(value) {
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0 || id > 2_147_483_647 || String(value).trim() !== String(id)) throw new NotFoundError(NOT_FOUND);
  return id;
}

/** El bot ya creado por esta solicitud: el mismo si se pidió lo mismo; si no, 409. */
async function sameApproval(userId, row, input) {
  const bot = await botsService.getBot(userId, row.bot_id);
  const same = Number(bot.accountId) === Number(input.accountId)
    && Number(bot.sizeUsd) === input.sizeUsd
    && Number(bot.leverage) === input.leverage
    && Number(bot.maxDailyLossUsd) === input.maxDailyLossUsd
    && bot.marginMode === input.marginMode
    && toNumberOrNull(bot.stopLossPct) === input.stopLossPct
    && toNumberOrNull(bot.takeProfitPct) === input.takeProfitPct;
  if (!same) {
    throw new AppError(`Esta solicitud ya se aprobó con otros valores: es el bot #${bot.id}. Cámbialo desde Bots.`, {
      status: 409, code: 'LIVE_REQUEST_ALREADY_APPROVED', details: { botId: bot.id },
    });
  }
  return bot;
}

function approvalReason(request, bot, input) {
  const pct = (value) => (value == null ? 'sin' : `${value} %`);
  return `Aprobado el paso a real (solicitud #${request.id}): bot #${bot.id} en ${request.asset} ${request.timeframe}, `
    + `cuenta #${input.accountId}, ${input.sizeUsd} USD, x${input.leverage}, pérdida diaria máxima ${input.maxDailyLossUsd} USD, `
    + `margen ${input.marginMode}, stop loss ${pct(input.stopLossPct)}, take profit ${pct(input.takeProfitPct)}.`;
}

/**
 * Aprueba la solicitud y crea su bot real en borrador, sin posición. `actor`: el de la
 * sesión web (req.actor); cualquier otro, 401. Los requisitos se comprueban ahora, no
 * los de cuando se pidió. Sin cumplirlos, `waiverReason` (al menos 20 caracteres)
 * exceptúa los de backtest y sombra; el de cuenta, nunca.
 */
const PARITY_OFF = 'Este servidor aún no tiene activada la ejecución nueva, la de las sombras, así que no puede crear el bot real. La solicitud sigue pendiente: apruébala cuando esté activada.';

async function approveLive(userId, requestId, input, { actor = null, now = Date.now() } = {}) {
  if (!isWebPerson(actor, userId)) throw new AuthError(WEB_ONLY);
  const values = parse(approveLiveSchema, input);
  const id = parseRequestId(requestId);
  const seen = await repository.getById(userId, id);
  if (!seen) throw new NotFoundError(NOT_FOUND);
  if (seen.kind === 'raise') throw new ValidationError(NOT_LIVE);
  if (seen.status === 'approved') return sameApproval(userId, seen, values);
  // El bot nace con la ejecución nueva (la que probó la sombra). Si este servidor aún no
  // la deja activar, no se crea: quedaría un bot real que no se puede poner en marcha.
  // La solicitud sigue pendiente; las sombras y las solicitudes funcionan igual.
  const parityBlock = getActivationBlock({ executionProfile: 'parity' });
  if (parityBlock?.code === 'BOT_PARITY_DISABLED') {
    throw new AppError(PARITY_OFF, { status: 409, code: 'BOT_PARITY_DISABLED' });
  }
  liveGates.readWaiver(values.waiverReason);
  const timeframeProblem = riskLimits.dailyLossTimeframeProblem(marketDataService.TIMEFRAME_TO_MS[seen.timeframe]);
  if (timeframeProblem) throw new ValidationError(timeframeProblem, { fields: [{ field: 'maxDailyLossUsd', message: timeframeProblem }] });
  // Fuera de la transacción: lee Hyperliquid (sin claves).
  const maxLeverage = await runInputs.loadMaxLeverage(seen.asset, { lane: 'interactive', userId });
  if (values.leverage > maxLeverage) {
    throw new ValidationError(`El apalancamiento máximo de ${seen.asset} es x${maxLeverage}`, {
      fields: [{ field: 'leverage', message: `debe ser ${maxLeverage} como máximo` }],
    });
  }

  const outcome = await db.transaction(async (client) => {
    const row = await repository.getById(userId, id, client, { lock: true });
    if (!row) throw new NotFoundError(NOT_FOUND);
    if (row.kind === 'raise') throw new ValidationError(NOT_LIVE);
    if (row.status === 'approved') return { approved: row };
    if (row.status === 'rejected') throw new ValidationError('La solicitud ya se rechazó');
    if (row.status === 'expired') throw expiredError();
    if (isExpired(row, now)) {
      await repository.decide(client, userId, id, { status: 'expired', now });
      return { expired: true };
    }
    // Lo que se enseñó al pedirlo tiene que seguir siendo lo de la sombra: si cambió, no
    // se aprueba algo que la persona no ha visto.
    const { rows: [shadow] } = await client.query(
      'SELECT margin_mode, stop_loss_pct, take_profit_pct, size, leverage FROM bot_instances WHERE user_id = $1 AND id = $2 FOR SHARE',
      [userId, row.shadow_id]
    );
    const changed = shadow ? shadowChanges(row.shadow_values_json, shadowValuesOf(shadow)) : ['shadow'];
    if (changed.length) {
      throw new AppError('La sombra cambió desde que se pidió el paso a real: recházala y vuelve a pedirlo para revisar los valores de ahora', {
        status: 409, code: 'LIVE_REQUEST_SHADOW_CHANGED', details: { changed },
      });
    }
    const checked = await liveGates.checkLiveGates(userId, {
      versionId: row.strategy_version_id, asset: row.asset, timeframe: row.timeframe,
      accountId: values.accountId, waiverReason: values.waiverReason,
    }, { now });
    const bot = await botsRepository.insertBot(client, userId, {
      strategyId: row.strategy_id,
      strategyVersionId: row.strategy_version_id,
      accountId: values.accountId,
      asset: row.asset,
      timeframe: row.timeframe,
      paramsJson: '{}',
      leverage: values.leverage,
      // Los que confirma la persona, no los de la sombra.
      marginMode: values.marginMode,
      size: values.sizeUsd,
      sizingMode: 'usd',
      pctEquity: null,
      stopLossPct: values.stopLossPct,
      takeProfitPct: values.takeProfitPct,
      status: 'draft', // sin activar: activarlo es otro paso de la persona
      executionProfile: 'parity',
      sourceShadowId: row.shadow_id,
      // Lo que aprueba la persona es también el máximo (lab/risk-limits.js).
      maxDailyLossUsd: values.maxDailyLossUsd,
      maxSizeUsd: values.sizeUsd,
      maxLeverage: values.leverage,
      // Nace sin posición ni ejecuciones: hoy parte de 0.
      dayStartEquity: 0,
      dayStartAt: now,
      emptyWallet: null,
      now,
    });
    const decision = checked.decision === 'excepcion'
      ? await liveGates.recordWaiver({
        userId, botId: bot.id, versionId: row.strategy_version_id, asset: row.asset, timeframe: row.timeframe,
        waiverReason: checked.waiverReason, gates: checked.gates, now, client,
      })
      : await decisionsRepository.create({
        userId, versionId: row.strategy_version_id, decision: 'real', reason: approvalReason(row, bot, values), now,
      }, client);
    const decided = await repository.decide(client, userId, id, {
      status: 'approved', now, decidedBy: userId, reason: checked.waiverReason ?? null, botId: bot.id, decisionId: decision.id,
      approvedValues: approvedValuesOf(values),
    });
    return { created: decided };
  });
  if (outcome.expired) throw expiredError();
  if (outcome.approved) return sameApproval(userId, outcome.approved, values);
  return botsService.getBot(userId, outcome.created.bot_id);
}

/** Los máximos de un bot, como se guardan en una solicitud de subirlos. */
const limitsOf = (bot) => ({
  maxSizeUsd: toNumberOrNull(bot.max_size_usd),
  maxLeverage: toNumberOrNull(bot.max_leverage),
  maxDailyLossUsd: toNumberOrNull(bot.max_daily_loss_usd),
});

function parseBotId(value) {
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0 || id > 2_147_483_647 || String(value).trim() !== String(id)) throw new NotFoundError('Bot no encontrado');
  return id;
}

/**
 * «Pedir más»: pide subir los máximos aprobados del bot real `botId` a `input`
 * ({ sizeUsd, leverage, maxDailyLossUsd, note }). Solo la persona en la web; solo un
 * bot que pasó a real desde el Laboratorio (tiene máximos). Si ya había una pendiente
 * para ese bot, la deja caducada y pide la nueva. Guarda los máximos de ahora: si
 * cambian antes de aprobarla, aprobar se niega.
 */
async function proposeRaise(userId, botId, input, { actor = null, now = Date.now() } = {}) {
  if (!isWebPerson(actor, userId)) throw new AuthError(RAISE_WEB_ONLY);
  const { note, ...limits } = parse(raiseRequestSchema, input);
  const id = parseBotId(botId);
  const create = () => db.transaction(async (client) => {
    const bot = await repository.getLimitedBot(client, userId, id);
    if (!bot) throw new NotFoundError('Bot no encontrado');
    if (bot.max_size_usd == null || bot.source_shadow_id == null || bot.strategy_version_id == null) {
      throw new ValidationError('Este bot no tiene máximos aprobados: no hay nada que subir');
    }
    const pending = await repository.getPendingRaise(client, userId, bot.id);
    if (pending) await repository.decide(client, userId, pending.id, { status: 'expired', now });
    await assertRoomForRequest(client, userId, { grantId: null, now });
    return repository.insert(client, userId, {
      kind: 'raise', botId: bot.id, shadowId: bot.source_shadow_id, strategyId: bot.strategy_id, versionId: bot.strategy_version_id,
      asset: bot.asset, timeframe: bot.timeframe, config: limits, note, now, expiresAt: now + VALID_MS, shadowValues: limitsOf(bot),
    });
  });
  let row;
  try {
    row = await create();
  } catch (error) {
    // Dos a la vez (índice único): la segunda deja caducada la primera y pide la suya.
    if (error.code !== '23505') throw error;
    row = await create();
  }
  return mapRequest(row, now);
}

function raiseReason(request, before, after) {
  return `Subidos los máximos del bot #${request.bot_id} (solicitud #${request.id}) en ${request.asset} ${request.timeframe}: `
    + `tamaño ${before.maxSizeUsd} → ${after.sizeUsd} USD, apalancamiento x${before.maxLeverage} → x${after.leverage}, `
    + `pérdida diaria máxima ${before.maxDailyLossUsd} → ${after.maxDailyLossUsd} USD.`;
}

/**
 * Aprueba una solicitud de subir los máximos: pone los que se pidieron, tal cual. Solo
 * la persona en la web (y la ruta le pide la contraseña). En una transacción: los
 * máximos del bot tienen que seguir siendo los de cuando se pidió (si no, 409), y los
 * requisitos para operar en real se comprueban con los datos de ahora, sin excepción
 * nueva (la que ya tenga el bot vale). Aprobar dos veces devuelve el mismo bot.
 */
async function approveRaise(userId, requestId, input, { actor = null, now = Date.now() } = {}) {
  if (!isWebPerson(actor, userId)) throw new AuthError(RAISE_WEB_ONLY);
  parse(approveRaiseSchema, input);
  const id = parseRequestId(requestId);
  const seen = await repository.getById(userId, id);
  if (!seen || seen.kind !== 'raise') throw new NotFoundError(NOT_FOUND);
  if (seen.status === 'approved') return botsService.getBot(userId, seen.bot_id);
  const wanted = seen.config_json;
  // El activo y la temporalidad que tiene el bot ahora, no los de cuando se pidió: pausado
  // se pueden cambiar sin tocar sus máximos. Si cambian otra vez antes de aprobar, 409.
  const current = await botsService.getBot(userId, seen.bot_id);
  const timeframeProblem = riskLimits.dailyLossTimeframeProblem(marketDataService.TIMEFRAME_TO_MS[current.timeframe]);
  if (timeframeProblem) throw new ValidationError(timeframeProblem, { fields: [{ field: 'maxDailyLossUsd', message: timeframeProblem }] });
  // Fuera de la transacción: lee Hyperliquid (sin claves).
  const maxLeverage = await runInputs.loadMaxLeverage(current.asset, { lane: 'interactive', userId });
  if (wanted.leverage > maxLeverage) {
    throw new ValidationError(`El apalancamiento máximo de ${current.asset} es x${maxLeverage}`, {
      fields: [{ field: 'leverage', message: `debe ser ${maxLeverage} como máximo` }],
    });
  }
  const outcome = await db.transaction(async (client) => {
    const row = await repository.getById(userId, id, client, { lock: true });
    if (!row || row.kind !== 'raise') throw new NotFoundError(NOT_FOUND);
    if (row.status === 'approved') return { botId: row.bot_id };
    if (row.status === 'rejected') throw new ValidationError('La solicitud ya se rechazó');
    if (row.status === 'expired') throw new ValidationError('La solicitud caducó: vuelve a pedir más desde Bots');
    if (isExpired(row, now)) {
      await repository.decide(client, userId, id, { status: 'expired', now });
      return { expired: true };
    }
    const bot = await repository.getLimitedBot(client, userId, row.bot_id);
    if (!bot) throw new NotFoundError('Bot no encontrado');
    const before = limitsOf(bot);
    const changed = [
      ...shadowChanges(row.shadow_values_json, before),
      ...(bot.asset !== current.asset ? ['asset'] : []),
      ...(bot.timeframe !== current.timeframe ? ['timeframe'] : []),
    ];
    if (changed.length) {
      throw new AppError('El bot cambió (sus máximos, su activo o su temporalidad) desde que se pidió: vuelve a pedir más para revisarlo', {
        status: 409, code: 'LIVE_REQUEST_BOT_CHANGED', details: { changed },
      });
    }
    const checked = await liveGates.checkLiveGates(userId, {
      versionId: bot.strategy_version_id, asset: bot.asset, timeframe: bot.timeframe,
      accountId: bot.hyperliquid_account_id, botId: bot.id, waiverReason: null,
    }, { now });
    await repository.setBotLimits(client, userId, bot.id, {
      maxSizeUsd: wanted.sizeUsd, maxLeverage: wanted.leverage, maxDailyLossUsd: wanted.maxDailyLossUsd, now,
    });
    const decision = await decisionsRepository.create({
      userId, versionId: bot.strategy_version_id, decision: 'real',
      reason: `${raiseReason(row, before, wanted)}${checked.decision === 'exento' ? ' Con la excepción que ya tenía el bot.' : ''}`, now,
    }, client);
    await repository.decide(client, userId, id, {
      status: 'approved', now, decidedBy: userId, decisionId: decision.id,
      approvedValues: { sizeUsd: wanted.sizeUsd, leverage: wanted.leverage, maxDailyLossUsd: wanted.maxDailyLossUsd },
    });
    return { botId: bot.id, raised: true };
  });
  if (outcome.expired) throw new ValidationError('La solicitud caducó: vuelve a pedir más desde Bots');
  // Un bot en marcha vuelve a leer sus máximos (hasta entonces sigue con los de antes).
  if (outcome.raised) await botsService.reloadBot(userId, outcome.botId);
  return botsService.getBot(userId, outcome.botId);
}

/** Lo aprobado, tal cual se guarda en la solicitud. */
const approvedValuesOf = ({ accountId, sizeUsd, leverage, maxDailyLossUsd, marginMode, stopLossPct, takeProfitPct }) => ({
  accountId, sizeUsd, leverage, maxDailyLossUsd, marginMode, stopLossPct, takeProfitPct,
});

/** La rechaza con `reason`. Una ya decidida o caducada no se puede rechazar. */
async function rejectLive(userId, requestId, reason, { now = Date.now() } = {}) {
  const { reason: text } = parse(rejectLiveSchema, { reason });
  const id = parseRequestId(requestId);
  const outcome = await db.transaction(async (client) => {
    const row = await repository.getById(userId, id, client, { lock: true });
    if (!row) throw new NotFoundError(NOT_FOUND);
    if (row.status === 'expired') throw expiredError();
    if (row.status !== 'pending') throw new ValidationError(row.status === 'approved' ? 'La solicitud ya se aprobó' : 'La solicitud ya se rechazó');
    if (isExpired(row, now)) {
      await repository.decide(client, userId, id, { status: 'expired', now });
      return { expired: true };
    }
    return { row: await repository.decide(client, userId, id, { status: 'rejected', now, decidedBy: userId, reason: text }) };
  });
  if (outcome.expired) throw expiredError();
  return mapRequest(outcome.row, now);
}

module.exports = {
  MAX_PENDING, MAX_PENDING_PER_APP, PROPOSE_COOLDOWN_MS, VALID_MS,
  approveLive, approveRaise, getRequest, listRequests, proposeLive, proposeRaise, rejectLive,
  _forgetGates: () => existingGates.clear(),
};

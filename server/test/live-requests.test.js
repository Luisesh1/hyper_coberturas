/**
 * Paso a real (fase 5, tarea 3): pedirlo, aprobarlo una persona en la web y la
 * misma comprobación en las rutas de siempre de Bots. Nada aquí envía órdenes: el
 * exchange está simulado (helpers/bot-lab.js) y el bot nace en borrador.
 *
 * Contra Postgres real solo con BOTS_TEST_DATABASE_URL.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const express = require('express');
const { setupLab } = require('./helpers/bot-lab');

const DATABASE_URL = process.env.BOTS_TEST_DATABASE_URL;
const skip = !DATABASE_URL && 'BOTS_TEST_DATABASE_URL no definido';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
// Con el reloj de verdad: activar un bot (bot.registry) comprueba con la hora de ahora.
const NOW = Math.floor(Date.now() / HOUR) * HOUR;
const FROM = NOW - (80 * DAY);
const TO = FROM + (1_800 * HOUR);
const RESERVED_FROM = FROM + (1_260 * HOUR);
const COSTS = { feeBps: 4.5, slippageBps: 2 };
const VERSION = 10;
const APPROVAL = { accountId: 1, sizeUsd: 100, leverage: 3, maxDailyLossUsd: 20, marginMode: 'isolated', stopLossPct: 5, takeProfitPct: null, confirm: true };
const WAIVER = 'La sombra va bien y acepto el riesgo de probarla';

async function setup(t, { evidence = true } = {}) {
  const lab = await setupLab(t, DATABASE_URL, { gates: true });
  const { pool } = lab;
  await pool.query("INSERT INTO users(id,username,password_hash,name,role,created_at,updated_at) VALUES (3,'admin','x','A','superuser',1,1)");
  await pool.query(`INSERT INTO strategy_versions(id,strategy_id,number,script_source,params_json,contract,content_hash,created_by_user_id,created_at)
    VALUES ($1,1,1,(SELECT script_source FROM strategies WHERE id = 1),'{}','v2','h-live',1,1)`, [VERSION]);
  await pool.query(`INSERT INTO wallet_purposes(address,purpose,assigned_at) VALUES ('0x${'1'.repeat(40)}','bots',1)`);
  const runInputs = require('../src/services/lab/run-inputs.service');
  t.mock.method(runInputs, 'loadMaxLeverage', async () => 20);
  if (evidence) await backtest(pool);
  const shadowId = await shadow(pool, { closed: evidence ? 10 : 0 });
  const service = require('../src/services/lab/live-requests.service');
  const { mintWebPerson } = require('../src/services/session-actor');
  return { ...lab, service, shadowId, person: mintWebPerson(1), runInputs };
}

function operations(count) {
  return Array.from({ length: count }, (_, i) => {
    const isReserved = i >= count - 5;
    const entry = isReserved ? RESERVED_FROM + ((i - (count - 5)) * 10 * HOUR) : FROM + (i * 10 * HOUR);
    return {
      id: `pos-${i + 1}`, side: 'long', entry: { time: entry, price: 100, reason: null },
      exits: [{ time: entry + HOUR, price: 101, qty: 1, reason: 'signal', pnl: 1 }],
      qty: 1, stop: [], takeProfit: [], fees: 0.1, funding: 0, pnl: 1, status: 'closed',
    };
  });
}

let nextExperiment = 1;
async function backtest(pool) {
  const id = nextExperiment++;
  const config = { asset: 'BTC', timeframe: '1h', datasource: 'hyperliquid', from: FROM, to: TO, sizingMode: 'usd', sizeUsd: 100, leverage: 1, marginMode: 'cross', ...COSTS };
  const ops = operations(30);
  await pool.query(`INSERT INTO experiments(id,user_id,strategy_id,strategy_version_id,kind,config_json,status,created_at)
    VALUES ($1,1,1,$2,'single',$3,'completed',1)`, [id, VERSION, config]);
  const metrics = { trades: ops.length, netPnl: 30, funding: { total: 0, complete: true } };
  await pool.query(`INSERT INTO experiment_runs(experiment_id,user_id,ordinal,params_json,from_ms,to_ms,actual_from_ms,actual_to_ms,partial,status,metrics_json,operations_json,created_at,finished_at)
    VALUES ($1,1,1,'{}',$2,$3,$2,$3,false,'completed',$4,$5,1,1)`, [id, FROM, TO, metrics, JSON.stringify(ops)]);
}

/** Una sombra de 15 días, al día, con `closed` operaciones cerradas. */
async function shadow(pool, { closed = 10 } = {}) {
  const startedAt = NOW - (15 * DAY);
  const trades = Array.from({ length: closed }, (_, i) => ({
    side: 'long', entryPrice: 100, exitPrice: 101, entryTime: startedAt + ((i + 1) * HOUR), exitTime: startedAt + ((i + 1) * HOUR) + 1_000,
    qty: 1, fees: 0, funding: 0, pnl: 1, positionId: `pos-${i + 1}`, riskHistory: [],
  }));
  const state = {
    version: 1, startedAt, stoppedAt: null, cursor: NOW - HOUR, costs: COSTS, funding: { complete: true, incompleteFrom: null },
    simulator: null, trades, droppedTrades: 0, gaps: [],
  };
  const { rows: [row] } = await pool.query(`INSERT INTO bot_instances
    (user_id,strategy_id,strategy_version_id,mode,execution_profile,asset,timeframe,status,leverage,margin_mode,size,stop_loss_pct,
     shadow_equity_usd,shadow_state_json,created_at,updated_at)
    VALUES (1,1,$1,'shadow','parity','BTC','1h','active',2,'isolated',100,5,1000,$2,$3,$3) RETURNING id`,
  [VERSION, state, startedAt]);
  return row.id;
}

const liveBots = async (pool) => (await pool.query("SELECT * FROM bot_instances WHERE mode = 'live' ORDER BY id")).rows;

test('aprobar crea un bot real en borrador, sin posición, con la ejecución nueva y la decisión `real`', { skip }, async (t) => {
  const { pool, service, shadowId, person } = await setup(t);
  const { request, ready } = await service.proposeLive(1, { shadowId, note: 'lista' }, { now: NOW });
  assert.equal(ready, false, 'sin cuenta elegida, aún no');
  assert.equal(request.status, 'pending');
  assert.equal(request.expiresAt, NOW + (7 * DAY));
  const bot = await service.approveLive(1, request.id, APPROVAL, { actor: person, now: NOW });
  assert.equal(bot.status, 'draft');
  assert.equal(bot.mode, 'live');
  assert.equal(bot.executionProfile, 'parity');
  assert.equal(bot.sourceShadowId, shadowId);
  assert.equal(bot.versionId ?? bot.version?.id, VERSION);
  assert.deepEqual([bot.accountId, bot.sizeUsd, bot.leverage, bot.maxDailyLossUsd], [1, 100, 3, 20]);
  // Lo de la sombra: margen y stop.
  assert.equal(bot.marginMode, 'isolated');
  assert.equal(bot.stopLossPct, 5);
  assert.equal(bot.gateExemptReason, null);
  const [row] = await liveBots(pool);
  assert.equal(row.managed_position_json, null);
  // Lo aprobado es también el máximo (risk-limits.js); hoy parte de 0.
  assert.deepEqual([bot.maxSizeUsd, bot.maxLeverage], [100, 3]);
  assert.deepEqual([Number(row.max_size_usd), row.max_leverage, Number(row.day_start_equity), Number(row.day_start_at)], [100, 3, 0, NOW]);
  const { rows: [decision] } = await pool.query('SELECT decision, reason, strategy_version_id FROM strategy_decisions');
  assert.equal(decision.decision, 'real');
  assert.equal(decision.strategy_version_id, VERSION);
  assert.match(decision.reason, new RegExp(`bot #${bot.id}`));
  const stored = await service.getRequest(1, request.id, { now: NOW });
  assert.equal(stored.status, 'approved');
  assert.equal(stored.botId, bot.id);
  assert.equal(stored.decidedByUserId, 1);
});

test('con la ejecución nueva apagada (BOTS_PARITY_ENABLED), aprobar no crea el bot y lo dice; la sombra y la solicitud siguen', { skip }, async (t) => {
  const config = require('../src/config');
  const { pool, service, shadowId, person } = await setup(t);
  const original = config.bots.parityEnabled;
  t.after(() => { config.bots.parityEnabled = original; });
  config.bots.parityEnabled = false;
  // Pedirlo sí: la solicitud queda pendiente.
  const { request } = await service.proposeLive(1, { shadowId, note: 'lista' }, { now: NOW });
  assert.equal(request.status, 'pending');
  await assert.rejects(service.approveLive(1, request.id, APPROVAL, { actor: person, now: NOW }), (error) => (
    error.status === 409 && error.code === 'BOT_PARITY_DISABLED' && /aún no tiene activada la ejecución nueva/.test(error.message) && /sigue pendiente/.test(error.message)
  ));
  assert.deepEqual(await liveBots(pool), []);
  assert.equal((await service.getRequest(1, request.id, { now: NOW })).status, 'pending');
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM strategy_decisions')).rows[0].n, 0);
  // Encendida, la misma solicitud se aprueba.
  config.bots.parityEnabled = true;
  const bot = await service.approveLive(1, request.id, APPROVAL, { actor: person, now: NOW });
  assert.equal(bot.executionProfile, 'parity');
});

test('aprobar dos veces, también a la vez, da un solo bot; con otros valores, 409', { skip }, async (t) => {
  const { pool, service, shadowId, person } = await setup(t);
  const { request } = await service.proposeLive(1, { shadowId }, { now: NOW });
  const [a, b] = await Promise.all([
    service.approveLive(1, request.id, APPROVAL, { actor: person, now: NOW }),
    service.approveLive(1, request.id, APPROVAL, { actor: person, now: NOW }),
  ]);
  assert.equal(a.id, b.id);
  const again = await service.approveLive(1, request.id, APPROVAL, { actor: person, now: NOW + HOUR });
  assert.equal(again.id, a.id);
  await assert.rejects(
    service.approveLive(1, request.id, { ...APPROVAL, sizeUsd: 500, maxDailyLossUsd: 50 }, { actor: person, now: NOW }),
    (error) => error.status === 409 && error.code === 'LIVE_REQUEST_ALREADY_APPROVED' && error.details.botId === a.id,
  );
  assert.equal((await liveBots(pool)).length, 1);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM strategy_decisions')).rows[0].n, 1);
  // Pedirlo otra vez a la misma sombra abre otra; pedirlo con una pendiente devuelve esa.
  const first = await service.proposeLive(1, { shadowId }, { now: NOW });
  const second = await service.proposeLive(1, { shadowId }, { now: NOW });
  assert.equal(first.existing, false);
  assert.equal(second.existing, true);
  assert.equal(second.request.id, first.request.id);
});

test('sin requisitos ni motivo, 400; un motivo corto, 400; con motivo, decisión `excepcion`', { skip }, async (t) => {
  const { pool, service, shadowId, person } = await setup(t, { evidence: false });
  const { request } = await service.proposeLive(1, { shadowId }, { now: NOW });
  await assert.rejects(service.approveLive(1, request.id, APPROVAL, { actor: person, now: NOW }), (error) => {
    assert.equal(error.status, 400);
    assert.match(error.message, /No cumple los requisitos/);
    assert.deepEqual(error.details.gates.map(({ id, passed }) => [id, passed]), [['backtest', false], ['shadow', false], ['account', true]]);
    return true;
  });
  await assert.rejects(
    service.approveLive(1, request.id, { ...APPROVAL, waiverReason: 'porque sí, vale' }, { actor: person, now: NOW }),
    (error) => error.status === 400 && /al menos 20 caracteres/.test(error.message),
  );
  // Espacios y caracteres invisibles no cuentan.
  await assert.rejects(
    service.approveLive(1, request.id, { ...APPROVAL, waiverReason: `corto${' '.repeat(30)}\u200b\u200b` }, { actor: person, now: NOW }),
    (error) => error.status === 400,
  );
  assert.equal((await liveBots(pool)).length, 0);
  const bot = await service.approveLive(1, request.id, { ...APPROVAL, waiverReason: WAIVER }, { actor: person, now: NOW });
  assert.equal(bot.gateExemptReason, 'excepcion');
  const { rows: [decision] } = await pool.query('SELECT id, decision, reason FROM strategy_decisions');
  assert.equal(decision.decision, 'excepcion');
  assert.match(decision.reason, /acepto el riesgo/);
  assert.match(decision.reason, /backtest, shadow/);
  const stored = await service.getRequest(1, request.id);
  assert.equal(stored.decisionId, decision.id);
  assert.equal(stored.decisionReason, WAIVER);
  await assert.rejects(pool.query('DELETE FROM bot_gate_exemptions'), /solo se añaden/);
});

test('el requisito de cuenta no admite excepción', { skip }, async (t) => {
  const { pool, service, shadowId, person } = await setup(t);
  const { request } = await service.proposeLive(1, { shadowId }, { now: NOW });
  // La cuenta 2 no está asignada a bots.
  await assert.rejects(
    service.approveLive(1, request.id, { ...APPROVAL, accountId: 2, waiverReason: WAIVER }, { actor: person, now: NOW }),
    (error) => error.status === 400 && /no admite excepción/.test(error.message),
  );
  // Ni una cuenta de otra persona.
  await assert.rejects(
    service.approveLive(1, request.id, { ...APPROVAL, accountId: 3, waiverReason: WAIVER }, { actor: person, now: NOW }),
    (error) => error.status === 400 && /no existe o no es tuya/.test(error.message),
  );
  assert.equal((await liveBots(pool)).length, 0);
  assert.equal((await service.getRequest(1, request.id)).status, 'pending');
});

test('los requisitos se vuelven a comprobar al aprobar, con los datos de ahora', { skip }, async (t) => {
  const { pool, service, shadowId, person } = await setup(t);
  const { request, gates } = await service.proposeLive(1, { shadowId, config: { accountId: 1 } }, { now: NOW });
  assert.ok(gates.every(({ passed }) => passed), 'al pedirla los cumplía');
  // Después, un superuser sube los días de sombra.
  const policy = require('../src/services/lab/lab-policy.service');
  await policy.updatePolicy({ userId: 3, role: 'superuser' }, { shadowMinDays: 30 }, { now: NOW });
  await assert.rejects(
    service.approveLive(1, request.id, APPROVAL, { actor: person, now: NOW }),
    (error) => error.status === 400 && error.details.gates.find(({ id }) => id === 'shadow').passed === false,
  );
  assert.equal((await liveBots(pool)).length, 0);
});

test('caduca a los 7 días: no se puede aprobar ni rechazar, y se puede pedir otra', { skip }, async (t) => {
  const { pool, service, shadowId, person } = await setup(t);
  const { request } = await service.proposeLive(1, { shadowId }, { now: NOW });
  const later = NOW + (7 * DAY);
  assert.equal((await service.getRequest(1, request.id, { now: later - 1 })).status, 'pending');
  assert.equal((await service.getRequest(1, request.id, { now: later })).status, 'expired');
  await assert.rejects(service.approveLive(1, request.id, APPROVAL, { actor: person, now: later }), /caducó/);
  const { rows: [row] } = await pool.query('SELECT status, decided_at FROM live_requests WHERE id = $1', [request.id]);
  assert.deepEqual([row.status, Number(row.decided_at)], ['expired', later]);
  await assert.rejects(service.rejectLive(1, request.id, 'ya no hace falta', { now: later }), /caducó/);
  const next = await service.proposeLive(1, { shadowId }, { now: later });
  assert.notEqual(next.request.id, request.id);
  assert.equal(next.existing, false);
  assert.equal((await liveBots(pool)).length, 0);
});

test('rechazar pide motivo; rechazada, ya no se aprueba', { skip }, async (t) => {
  const { service, shadowId, person } = await setup(t);
  const { request } = await service.proposeLive(1, { shadowId }, { now: NOW });
  await assert.rejects(service.rejectLive(1, request.id, ' ', { now: NOW }), (error) => error.status === 400);
  const rejected = await service.rejectLive(1, request.id, 'Prefiero esperar', { now: NOW });
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.decisionReason, 'Prefiero esperar');
  await assert.rejects(service.approveLive(1, request.id, APPROVAL, { actor: person, now: NOW }), /ya se rechazó/);
  await assert.rejects(service.rejectLive(1, request.id, 'otra vez', { now: NOW }), /ya se rechazó/);
});

test('sin la sesión web de la persona, 401: un objeto con los mismos campos, otra persona o nada', { skip }, async (t) => {
  const { pool, service, shadowId, person } = await setup(t);
  const { request } = await service.proposeLive(1, { shadowId }, { now: NOW });
  const forged = { kind: 'person', via: 'web_session', userId: 1 };
  const { mintWebPerson } = require('../src/services/session-actor');
  for (const actor of [null, 'person', forged, mintWebPerson(2)]) {
    await assert.rejects(service.approveLive(1, request.id, APPROVAL, { actor, now: NOW }), (error) => error.status === 401);
  }
  assert.equal((await liveBots(pool)).length, 0);
  assert.ok(Object.isFrozen(person));
});

test('confirmar con `confirm: true` literal y límites dentro de rango', { skip }, async (t) => {
  const { pool, service, shadowId, person } = await setup(t);
  const { request } = await service.proposeLive(1, { shadowId }, { now: NOW });
  const reject = (input, pattern) => assert.rejects(
    service.approveLive(1, request.id, input, { actor: person, now: NOW }),
    (error) => error.status === 400 && pattern.test(error.message),
  );
  const { confirm: _confirm, ...unconfirmed } = APPROVAL;
  await reject(unconfirmed, /confirm/);
  await reject({ ...APPROVAL, confirm: 'true' }, /confirm/);
  await reject({ ...APPROVAL, confirm: 1 }, /confirm/);
  await reject({ ...APPROVAL, sizeUsd: 0 }, /sizeUsd/);
  await reject({ ...APPROVAL, sizeUsd: -5 }, /sizeUsd/);
  await reject({ ...APPROVAL, leverage: 0 }, /leverage/);
  await reject({ ...APPROVAL, leverage: 2.5 }, /leverage/);
  await reject({ ...APPROVAL, maxDailyLossUsd: 0 }, /maxDailyLossUsd/);
  await reject({ ...APPROVAL, maxDailyLossUsd: 101 }, /no puede ser mayor que el tamaño/);
  await reject({ ...APPROVAL, leverage: 25 }, /apalancamiento máximo de BTC es x20/);
  await reject({ ...APPROVAL, acceptParity: true }, /campos desconocidos/);
  // El margen, el stop loss y el take profit se confirman siempre; sin stop loss, aparte.
  const { marginMode: _margin, ...noMargin } = APPROVAL;
  await reject(noMargin, /marginMode/);
  await reject({ ...APPROVAL, marginMode: 'otro' }, /marginMode/);
  const { stopLossPct: _sl, ...noStopKey } = APPROVAL;
  await reject(noStopKey, /stopLossPct/);
  const { takeProfitPct: _tp, ...noTakeKey } = APPROVAL;
  await reject(noTakeKey, /takeProfitPct/);
  await reject({ ...APPROVAL, stopLossPct: 0 }, /stopLossPct/);
  await reject({ ...APPROVAL, stopLossPct: null }, /acceptNoStopLoss: debe ser true: confirma que el bot operará sin stop loss/);
  await reject({ ...APPROVAL, stopLossPct: null, acceptNoStopLoss: 'si' }, /acceptNoStopLoss/);
  assert.equal((await liveBots(pool)).length, 0);
  // El de una persona y la pérdida diaria igual al tamaño, sí.
  const bot = await service.approveLive(1, request.id, { ...APPROVAL, leverage: 20, maxDailyLossUsd: 100 }, { actor: person, now: NOW });
  assert.equal(bot.leverage, 20);
});

test('rutas: con una clave de aplicación aprobar da 401 sin mirar la contraseña; con la sesión web y la contraseña, el bot; lo ajeno, 404', { skip }, async (t) => {
  const { pool, shadowId } = await setup(t);
  const authService = require('../src/services/auth.service');
  const { errorHandler } = require('../src/middleware/errorHandler');
  const labRoutes = require('../src/routes/lab.routes');
  const { AuthError } = require('../src/errors/app-error');
  require('../src/middleware/confirm-password')._forgetFailures();
  // «t<n>»: la clave de una aplicación, que no es una sesión (como de verdad: las
  // aplicaciones entran por /mcp, mcp-shadow-live.test.js).
  t.mock.method(authService, 'validateSessionToken', async (token) => {
    if (token.startsWith('t')) throw new AuthError('Sesión inválida');
    return { userId: Number(token), role: 'user', active: true };
  });
  const checked = t.mock.method(authService, 'confirmPassword', async (_userId, password) => password === 'pw');
  const app = express();
  app.use(express.json());
  app.use('/api/lab', labRoutes);
  app.use(errorHandler);
  const server = http.createServer(app);
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => server.close());
  const api = async (user, method, url, body) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/lab${url}`, {
      method, headers: { authorization: `Bearer ${user}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  // Quién lo pide no lo dice el cuerpo; por la web, nunca queda una aplicación.
  assert.equal((await api(1, 'POST', '/live-requests', { shadowId, tokenId: 99 })).status, 400);
  assert.equal((await api(1, 'POST', '/shadows', { versionId: VERSION, config: { asset: 'BTC', timeframe: '1h', sizeUsd: 10 }, equityUsd: 100, tokenId: 99 })).status, 400);
  const proposed = await api(1, 'POST', '/live-requests', { shadowId });
  assert.equal(proposed.status, 201);
  const { id } = proposed.body.data.request;
  assert.equal(proposed.body.data.request.createdByGrantId, null);
  const byToken = await api('t1', 'POST', `/live-requests/${id}/approve`, { ...APPROVAL, password: 'pw' });
  assert.equal(byToken.status, 401);
  assert.equal(checked.mock.callCount(), 0, 'una clave de aplicación no llega a la contraseña');
  // Sin contraseña, 400; mal, 403 (no 401, que cerraría la sesión). Ninguna crea nada.
  const missing = await api(1, 'POST', `/live-requests/${id}/approve`, APPROVAL);
  assert.deepEqual([missing.status, missing.body.code], [400, 'PASSWORD_REQUIRED']);
  const wrong = await api(1, 'POST', `/live-requests/${id}/approve`, { ...APPROVAL, password: 'mala' });
  assert.deepEqual([wrong.status, wrong.body.code], [403, 'PASSWORD_WRONG']);
  assert.equal(JSON.stringify(wrong.body).includes('mala'), false);
  assert.equal((await liveBots(pool)).length, 0);
  assert.equal((await api(2, 'GET', `/live-requests/${id}`)).status, 404);
  assert.equal((await api(2, 'POST', `/live-requests/${id}/approve`, { ...APPROVAL, password: 'pw' })).status, 404);
  assert.equal((await api(2, 'POST', `/live-requests/${id}/reject`, { reason: 'no es mía' })).status, 404);
  assert.equal((await api(2, 'POST', '/live-requests', { shadowId })).status, 404);
  assert.deepEqual((await api(2, 'GET', '/live-requests')).body.data.items, []);
  const approved = await api(1, 'POST', `/live-requests/${id}/approve`, { ...APPROVAL, password: 'pw' });
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  assert.equal(approved.body.data.status, 'draft');
  assert.equal((await api(1, 'GET', '/live-requests')).body.data.items[0].status, 'approved');
});

// ── Las rutas de siempre de Bots ─────────────────────────────────────────────

const INPUT = { strategyId: 1, strategyVersionId: VERSION, accountId: 1, asset: 'BTC', timeframe: '1h', sizeUsd: 100, leverage: 1, params: {} };

test('crear un bot desde Bots exige los mismos requisitos; con motivo, queda la excepción', { skip }, async (t) => {
  const { pool, person } = await setup(t, { evidence: false });
  const botsService = require('../src/services/bots.service');
  await assert.rejects(botsService.createBot(1, INPUT, { actor: person }), (error) => error.status === 400 && /No cumple los requisitos/.test(error.message));
  await assert.rejects(botsService.createBot(1, { ...INPUT, waiverReason: 'corto' }, { actor: person }), /al menos 20/);
  assert.equal((await liveBots(pool)).length, 0);
  const bot = await botsService.createBot(1, { ...INPUT, waiverReason: WAIVER }, { actor: person });
  assert.equal(bot.gateExemptReason, 'excepcion');
  assert.equal((await pool.query("SELECT decision FROM strategy_decisions WHERE decision = 'excepcion'")).rowCount, 1);
});

test('activar desde Bots no se salta los requisitos: sin ellos ni motivo, 400; con motivo, se activa', { skip }, async (t) => {
  const { pool, person } = await setup(t, { evidence: false });
  const botsService = require('../src/services/bots.service');
  const botRegistry = require('../src/services/bot.registry');
  t.after(() => botRegistry.destroyAll());
  // Creado sin persona (p. ej. por un agente): nace sin excepción.
  const bot = await botsService.createBot(1, INPUT);
  await assert.rejects(botRegistry.activate(1, bot.id, { actor: person }), (error) => error.status === 400 && /No cumple los requisitos/.test(error.message));
  await assert.rejects(botRegistry.activate(1, bot.id, { waiverReason: 'corto', actor: person }), /al menos 20/);
  // El motivo lo escribe una persona con su sesión web: sin ella, 401 y nada queda.
  await assert.rejects(botRegistry.activate(1, bot.id, { waiverReason: WAIVER }), (error) => error.status === 401);
  await assert.rejects(botsService.createBot(1, { ...INPUT, waiverReason: WAIVER }), (error) => error.status === 401);
  assert.equal((await pool.query('SELECT 1 FROM strategy_decisions')).rowCount, 0);
  assert.equal((await pool.query('SELECT status FROM bot_instances WHERE id = $1', [bot.id])).rows[0].status, 'draft');
  await botRegistry.activate(1, bot.id, { waiverReason: WAIVER, actor: person });
  assert.equal((await pool.query('SELECT status FROM bot_instances WHERE id = $1', [bot.id])).rows[0].status, 'active');
  assert.equal((await botsService.getBot(1, bot.id)).gateExemptReason, 'excepcion');
});

test('activar exige también el requisito de cuenta, con o sin motivo', { skip }, async (t) => {
  const { pool, person } = await setup(t);
  const botsService = require('../src/services/bots.service');
  const botRegistry = require('../src/services/bot.registry');
  t.after(() => botRegistry.destroyAll());
  const bot = await botsService.createBot(1, INPUT);
  // La wallet pasa a coberturas por fuera (sin que el bot lo sepa).
  await pool.query(`UPDATE wallet_purposes SET purpose = 'hedge' WHERE address = '0x${'1'.repeat(40)}'`);
  await assert.rejects(botRegistry.activate(1, bot.id, { waiverReason: WAIVER, actor: person }), /no admite excepción/);
  assert.equal((await pool.query('SELECT status FROM bot_instances WHERE id = $1', [bot.id])).rows[0].status, 'draft');
});

test('la excepción es de la versión, el activo y la temporalidad: con otro activo o temporalidad, se pierde', { skip }, async (t) => {
  const { pool, person } = await setup(t, { evidence: false });
  const botsService = require('../src/services/bots.service');
  const botRegistry = require('../src/services/bot.registry');
  t.after(() => botRegistry.destroyAll());
  const bot = await botsService.createBot(1, { ...INPUT, waiverReason: WAIVER }, { actor: person });
  assert.equal(bot.gateExemptReason, 'excepcion');
  // Pasa a otra temporalidad con la misma versión: su motivo era para BTC 1h.
  const moved = await botsService.updateBot(1, bot.id, { ...INPUT, timeframe: '4h' }, { actor: person });
  assert.equal(moved.version.id, bot.version.id, 'misma versión');
  assert.equal(moved.gateExemptReason, null);
  await assert.rejects(botRegistry.activate(1, bot.id, { actor: person }), (error) => error.status === 400 && /No cumple los requisitos/.test(error.message));
  // De vuelta a lo que se exceptuó, vale otra vez.
  await botsService.updateBot(1, bot.id, INPUT, { actor: person });
  await botRegistry.activate(1, bot.id, { actor: person });
  assert.equal((await pool.query('SELECT status FROM bot_instances WHERE id = $1', [bot.id])).rows[0].status, 'active');
});

test('lo que se activa es lo que se comprobó: un cambio entre la comprobación y la activación da 409, sin excepción anotada', { skip }, async (t) => {
  const { pool, person } = await setup(t, { evidence: false });
  const botsService = require('../src/services/bots.service');
  const botRegistry = require('../src/services/bot.registry');
  const liveGates = require('../src/services/lab/live-gates');
  t.after(() => botRegistry.destroyAll());
  const bot = await botsService.createBot(1, INPUT);
  // Justo después de comprobar los requisitos (con motivo), se cambia la temporalidad.
  const check = liveGates.checkLiveGates;
  t.mock.method(liveGates, 'checkLiveGates', async (...args) => {
    const result = await check(...args);
    await pool.query("UPDATE bot_instances SET timeframe = '5m', updated_at = updated_at + 1 WHERE id = $1", [bot.id]);
    return result;
  });
  await assert.rejects(botRegistry.activate(1, bot.id, { waiverReason: WAIVER, actor: person }), (error) => error.status === 409);
  const { rows: [row] } = await pool.query('SELECT status, timeframe FROM bot_instances WHERE id = $1', [bot.id]);
  assert.deepEqual([row.status, row.timeframe], ['draft', '5m']);
  // No se activó: ni decisión `excepcion` ni excepción del bot.
  assert.equal((await pool.query('SELECT 1 FROM strategy_decisions')).rowCount, 0);
  assert.equal((await pool.query('SELECT 1 FROM bot_gate_exemptions WHERE bot_id = $1', [bot.id])).rowCount, 0);
});

test('aprobar lee los límites del mercado aunque no estén en caché (sin red: fetchUniverse simulado)', { skip }, async (t) => {
  const { pool, service, shadowId, person, runInputs } = await setup(t);
  runInputs.loadMaxLeverage.mock.restore();
  runInputs._resetUniverses();
  const hyperliquid = require('../src/services/marketdata-providers/hyperliquid.provider');
  const turns = [];
  t.mock.method(hyperliquid, 'fetchUniverse', async (_args, turn) => {
    turns.push(turn);
    return [{ name: 'BTC', szDecimals: 5, maxLeverage: 40 }];
  });
  const { request } = await service.proposeLive(1, { shadowId }, { now: NOW });
  await assert.rejects(service.approveLive(1, request.id, { ...APPROVAL, leverage: 41 }, { actor: person, now: NOW }), /máximo de BTC es x40/);
  const bot = await service.approveLive(1, request.id, APPROVAL, { actor: person, now: NOW });
  assert.equal(bot.status, 'draft');
  assert.equal((await liveBots(pool)).length, 1);
  assert.equal(turns[0].lane, 'interactive');
  assert.equal(turns[0].userId, 1);
  assert.ok(turns[0].deadline > Date.now() - 60_000, 'con un plazo');
});

test('con velas de más de un día no se aprueba una pérdida diaria máxima, ni se cambia un bot con ella a esas velas', { skip }, async (t) => {
  const { pool, service, shadowId, person } = await setup(t);
  const { request } = await service.proposeLive(1, { shadowId }, { now: NOW });
  await pool.query("UPDATE live_requests SET timeframe = '1w' WHERE id = $1", [request.id]);
  await assert.rejects(service.approveLive(1, request.id, APPROVAL, { actor: person, now: NOW }), (error) => error.status === 400 && /más de 1 día/.test(error.message));
  assert.equal((await liveBots(pool)).length, 0);
  await pool.query("UPDATE live_requests SET timeframe = '1h' WHERE id = $1", [request.id]);
  const bot = await service.approveLive(1, request.id, APPROVAL, { actor: person, now: NOW });
  const botsService = require('../src/services/bots.service');
  await assert.rejects(
    botsService.updateBot(1, bot.id, { ...INPUT, leverage: 3, timeframe: '1w' }, { actor: person }),
    (error) => error.status === 400 && /más de 1 día/.test(error.message),
  );
  assert.equal((await pool.query('SELECT timeframe FROM bot_instances WHERE id = $1', [bot.id])).rows[0].timeframe, '1h');
  // Duplicar copia los máximos: con unas velas así (de antes de la regla), tampoco.
  await pool.query("UPDATE bot_instances SET timeframe = '1w' WHERE id = $1", [bot.id]);
  const before = (await liveBots(pool)).length;
  await assert.rejects(botsService.duplicateBot(1, bot.id), (error) => error.status === 400 && /más de 1 día/.test(error.message));
  assert.equal((await liveBots(pool)).length, before);
});

test('rutas de Bots: con una clave de aplicación, crear, cambiar, duplicar y activar dan 401 sin mirar la contraseña; la persona activa con ella', { skip }, async (t) => {
  const { pool } = await setup(t, { evidence: false });
  const authService = require('../src/services/auth.service');
  const { errorHandler } = require('../src/middleware/errorHandler');
  const botsRoutes = require('../src/routes/bots.routes');
  const botsService = require('../src/services/bots.service');
  const botRegistry = require('../src/services/bot.registry');
  const { AuthError } = require('../src/errors/app-error');
  require('../src/middleware/confirm-password')._forgetFailures();
  t.after(() => botRegistry.destroyAll());
  // «t<n>»: la clave de una aplicación, que no es una sesión (entran por /mcp).
  t.mock.method(authService, 'validateSessionToken', async (token) => {
    if (token.startsWith('t')) throw new AuthError('Sesión inválida');
    return { userId: Number(token), role: 'user', active: true };
  });
  const checked = t.mock.method(authService, 'confirmPassword', async (_userId, password) => password === 'pw');
  const app = express();
  app.use(express.json());
  app.use('/api/bots', botsRoutes);
  app.use(errorHandler);
  const server = http.createServer(app);
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => server.close());
  const api = async (user, method, url, body) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/bots${url}`, {
      method, headers: { authorization: `Bearer ${user}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  const bot = await botsService.createBot(1, INPUT);
  const calls = [
    ['POST', '/', { ...INPUT, waiverReason: WAIVER, password: 'pw' }],
    ['PUT', `/${bot.id}`, { ...INPUT, sizeUsd: 90 }],
    ['POST', `/${bot.id}/duplicate`],
    ['POST', `/${bot.id}/update-version`, {}],
    ['POST', `/${bot.id}/activate`, { waiverReason: WAIVER, password: 'pw' }],
  ];
  for (const [method, url, body] of calls) {
    const response = await api('t1', method, url, body);
    assert.equal(response.status, 401, `${method} ${url}`);
  }
  assert.equal(checked.mock.callCount(), 0, 'una clave de aplicación no llega a la contraseña');
  assert.equal((await liveBots(pool)).length, 1, 'ni bot nuevo ni copia');
  assert.equal((await pool.query('SELECT 1 FROM strategy_decisions')).rowCount, 0, 'ni motivo anotado');
  const { rows: [row] } = await pool.query('SELECT status, size FROM bot_instances WHERE id = $1', [bot.id]);
  assert.deepEqual([row.status, Number(row.size)], ['draft', 100]);
  // La persona: crear con excepción y activar piden la contraseña; sin ella o mal, nada.
  assert.deepEqual((await api(1, 'POST', '/', { ...INPUT, waiverReason: WAIVER })).body.code, 'PASSWORD_REQUIRED');
  assert.deepEqual((await api(1, 'POST', `/${bot.id}/activate`, { waiverReason: WAIVER, password: 'mala' })).status, 403);
  assert.equal((await liveBots(pool)).length, 1);
  assert.equal((await pool.query('SELECT 1 FROM strategy_decisions')).rowCount, 0);
  const activated = await api(1, 'POST', `/${bot.id}/activate`, { waiverReason: WAIVER, password: 'pw' });
  assert.equal(activated.status, 200, JSON.stringify(activated.body));
  // Pausar solo reduce: no la pide.
  assert.equal((await api(1, 'POST', `/${bot.id}/pause`)).status, 200);
});

// ── Bots anteriores al Laboratorio ───────────────────────────────────────────

const MIGRATION = fs.readFileSync(path.join(__dirname, '../src/db/migrations/072_live_requests.sql'), 'utf8');

async function rerunMigration(pool) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(MIGRATION);
    await client.query('COMMIT');
  } finally {
    client.release();
  }
}

test('migración 072: los bots reales de antes quedan «pre_lab», sin tocar sus filas, y se puede repetir', { skip }, async (t) => {
  const { pool, shadowId } = await setup(t, { evidence: false });
  // Como antes de 072: sin la tabla y con un bot de siempre (y otro sin versión).
  await pool.query('DROP TABLE bot_gate_exemptions CASCADE');
  const { rows: [old] } = await pool.query(`INSERT INTO bot_instances (user_id,strategy_id,strategy_version_id,hyperliquid_account_id,asset,timeframe,status,created_at,updated_at)
    VALUES (1,1,$1,1,'BTC','1h','paused',1,7) RETURNING *`, [VERSION]);
  const { rows: [unpinned] } = await pool.query(`INSERT INTO bot_instances (user_id,strategy_id,hyperliquid_account_id,asset,timeframe,status,created_at,updated_at)
    VALUES (1,2,2,'ETH','1h','stopped',1,7) RETURNING id`);
  await rerunMigration(pool);
  await rerunMigration(pool);
  const { rows } = await pool.query('SELECT bot_id, version_id, reason FROM bot_gate_exemptions ORDER BY bot_id');
  assert.deepEqual(rows, [
    { bot_id: old.id, version_id: VERSION, reason: 'pre_lab' },
    { bot_id: unpinned.id, version_id: null, reason: 'pre_lab' },
  ], 'una vez cada uno, y la sombra no');
  assert.ok(!rows.some(({ bot_id: id }) => id === shadowId));
  const { rows: [after] } = await pool.query('SELECT * FROM bot_instances WHERE id = $1', [old.id]);
  assert.deepEqual({ ...after, max_daily_loss_usd: undefined }, { ...old, max_daily_loss_usd: undefined }, 'su fila no cambia');

  // Sin cumplir los requisitos, se sigue activando como siempre.
  const botsService = require('../src/services/bots.service');
  const botRegistry = require('../src/services/bot.registry');
  t.after(() => botRegistry.destroyAll());
  assert.equal((await botsService.getBot(1, old.id)).gateExemptReason, 'pre_lab');
  await botRegistry.activate(1, old.id);
  assert.equal((await pool.query('SELECT status FROM bot_instances WHERE id = $1', [old.id])).rows[0].status, 'active');
  await botRegistry.pause(1, old.id);

  // Al cambiar de versión pierde la excepción.
  await pool.query(`INSERT INTO strategy_versions(id,strategy_id,number,script_source,params_json,contract,content_hash,created_by_user_id,created_at)
    VALUES (11,1,2,(SELECT script_source FROM strategies WHERE id = 1),'{"period":5}','v2','h-live-2',1,1)`);
  await pool.query('UPDATE bot_instances SET strategy_version_id = 11 WHERE id = $1', [old.id]);
  assert.equal((await botsService.getBot(1, old.id)).gateExemptReason, null);
  await assert.rejects(botRegistry.activate(1, old.id), (error) => error.status === 400 && /No cumple los requisitos/.test(error.message));
  // Y al cambiar de activo con la misma versión, también.
  await pool.query("UPDATE bot_instances SET strategy_version_id = $2, asset = 'ETH' WHERE id = $1", [old.id, VERSION]);
  assert.equal((await botsService.getBot(1, old.id)).gateExemptReason, null);
  await assert.rejects(botRegistry.activate(1, old.id), (error) => error.status === 400 && /No cumple los requisitos/.test(error.message));
});

test('un bot anterior al Laboratorio sin versión conserva la excepción solo para la primera que se le fija, con el mismo activo y temporalidad', { skip }, async (t) => {
  const { pool, person } = await setup(t, { evidence: false });
  await pool.query('DROP TABLE bot_gate_exemptions CASCADE');
  const legacy = async (asset) => (await pool.query(`INSERT INTO bot_instances (user_id,strategy_id,hyperliquid_account_id,asset,timeframe,status,created_at,updated_at)
    VALUES (1,2,1,$1,'1h','paused',1,7) RETURNING id`, [asset])).rows[0].id;
  const kept = await legacy('BTC');
  const moved = await legacy('SOL');
  await rerunMigration(pool);
  const botsService = require('../src/services/bots.service');
  const botRegistry = require('../src/services/bot.registry');
  t.after(() => botRegistry.destroyAll());
  // Sin versión no se activa, y se dice qué hacer.
  await assert.rejects(botRegistry.activate(1, kept, { actor: person }), /no tiene una versión fijada/);
  // «Actualizar bot»: fija la primera versión con el mismo activo y temporalidad, y sigue exento.
  const pinned = await botsService.updateBotVersion(1, kept, { actor: person, acceptParity: true });
  assert.ok(pinned.version?.id);
  assert.equal(pinned.gateExemptReason, 'pre_lab');
  await botRegistry.activate(1, kept, { actor: person });
  assert.equal((await pool.query('SELECT status FROM bot_instances WHERE id = $1', [kept])).rows[0].status, 'active');
  await botRegistry.pause(1, kept);
  // Una segunda versión ya no la hereda.
  await pool.query(`UPDATE strategies SET default_params_json = '{"x":1}' WHERE id = 2`);
  const second = await botsService.updateBotVersion(1, kept, { actor: person, acceptParity: true });
  assert.notEqual(second.version.id, pinned.version.id);
  assert.equal(second.gateExemptReason, null);
  await assert.rejects(botRegistry.activate(1, kept, { actor: person }), /No cumple los requisitos/);

  // Con otra estrategia en el mismo guardado, tampoco: no es el código que ejecutaba.
  const switched = await legacy('ETH');
  await pool.query(`INSERT INTO bot_gate_exemptions (bot_id, version_id, asset, timeframe, reason, created_at) VALUES ($1, NULL, 'ETH', '1h', 'pre_lab', 1)`, [switched]);
  const other1 = await botsService.updateBot(1, switched, { strategyId: 1, accountId: 1, asset: 'ETH', timeframe: '1h', sizeUsd: 100, leverage: 1, params: {}, acceptParity: true }, { actor: person });
  assert.equal(other1.strategyId, 1);
  assert.ok(other1.version?.id);
  assert.equal(other1.gateExemptReason, null);
  await assert.rejects(botRegistry.activate(1, switched, { actor: person }), (error) => error.status === 400 && /No cumple los requisitos/.test(error.message));
  assert.equal((await pool.query('SELECT 1 FROM bot_gate_exemptions WHERE bot_id = $1', [switched])).rowCount, 1, 'solo la de sin versión');

  // Si cambia de activo antes de fijar la versión, tampoco.
  await pool.query("UPDATE bot_instances SET asset = 'ETH' WHERE id = $1", [moved]);
  const other = await botsService.updateBotVersion(1, moved, { actor: person, acceptParity: true });
  assert.equal(other.gateExemptReason, null);
  const { rows } = await pool.query('SELECT bot_id, version_id, asset, timeframe, reason FROM bot_gate_exemptions WHERE bot_id = ANY($1) ORDER BY id', [[kept, moved]]);
  assert.deepEqual(rows, [
    { bot_id: kept, version_id: null, asset: 'BTC', timeframe: '1h', reason: 'pre_lab' },
    { bot_id: moved, version_id: null, asset: 'SOL', timeframe: '1h', reason: 'pre_lab' },
    { bot_id: kept, version_id: pinned.version.id, asset: 'BTC', timeframe: '1h', reason: 'pre_lab' },
  ]);
});

// ── Contrato con el cliente ──────────────────────────────────────────────────

const { contractPaths } = require('../../e2e/fixtures/contract-paths');
const CONTRACT_FILE = path.join(__dirname, '../../e2e/fixtures/lab-deploy-contract.json');
/** Lo que el cliente lee de un bot real en Despliegue y en Bots (BotCard, limitsText, preLabText). */
const BOT_READS = ['id', 'status', 'asset', 'timeframe', 'sizeUsd', 'leverage', 'accountId', 'account.alias', 'version.id', 'version.number', 'version.contract',
  'maxSizeUsd', 'maxLeverage', 'maxDailyLossUsd', 'gateExemptReason', 'strategyId', 'mode'];
// Lo de dentro de las listas depende de los datos: se compara la lista, no sus elementos.
const shallow = (value) => contractPaths(value).filter((item) => !item.includes('[].'));

test('contrato: la forma de los requisitos, la sombra y el bot aprobado es la del fichero que usan las pruebas del cliente', { skip }, async (t) => {
  const { service, shadowId, person } = await setup(t);
  const gates = require('../src/services/lab/gates.service');
  const runtime = require('../src/services/lab/shadow-runtime');
  const policy = require('../src/services/lab/lab-policy.service');
  const evaluated = await gates.evaluateGates(1, { versionId: VERSION, asset: 'BTC', timeframe: '1h', accountId: 1 }, { now: NOW });
  const shadowView = runtime.presentShadow(await runtime.getShadow(1, shadowId));
  const { request } = await service.proposeLive(1, { shadowId }, { now: NOW });
  const bot = await service.approveLive(1, request.id, APPROVAL, { actor: person, now: NOW });
  const actual = {
    gates: Object.fromEntries(evaluated.gates.map((gate) => [gate.id, shallow(gate)])),
    shadow: shallow(shadowView),
    bot: { reads: BOT_READS, keys: Object.keys(bot).sort() },
    policy: Object.keys(await policy.getPolicy()).sort(),
    figures: (({ required }) => ({ minPeriodDays: required.minPeriodDays, reservedPct: required.reservedPct, maxAgeDays: required.maxAgeDays, trades: required.trades }))(evaluated.gates[0]),
  };
  for (const read of BOT_READS) assert.ok(contractPaths(bot).includes(read), `el bot aprobado no trae ${read}`);
  if (process.env.UPDATE_CONTRACTS) fs.writeFileSync(CONTRACT_FILE, `${JSON.stringify(actual, null, 2)}\n`);
  // Si cambia, hay que regenerarlo (UPDATE_CONTRACTS=1) y ajustar lo que finge e2e/strategy-lab-deploy.spec.js.
  assert.deepEqual(actual, JSON.parse(fs.readFileSync(CONTRACT_FILE, 'utf8')));
});

test('la nota, el motivo de rechazo y el de la excepción se guardan sin caracteres de dirección ni invisibles', { skip }, async (t) => {
  const { pool, service, shadowId, person } = await setup(t, { evidence: false });
  // U+202E da la vuelta a lo que sigue; U+200B y U+2066 no se ven; tantos acentos tapan el texto de alrededor.
  const { request } = await service.proposeLive(1, { shadowId, note: 'Lista\u202e laer ne\u200b\nsegunda\u2066 línea a\u0301\u0301\u0301\u0301' }, { now: NOW });
  assert.equal(request.note, 'Lista laer ne\nsegunda línea a\u0301\u0301');
  const rejected = await service.rejectLive(1, request.id, 'Prefiero\u202e esperar\u200d un poco', { now: NOW });
  assert.equal(rejected.decisionReason, 'Prefiero esperar un poco');
  const { request: again } = await service.proposeLive(1, { shadowId }, { now: NOW + (25 * HOUR) });
  // Sin los invisibles no llega a 20: no vale.
  await assert.rejects(
    service.approveLive(1, again.id, { ...APPROVAL, waiverReason: `corto\u202e${'\u2066'.repeat(30)}` }, { actor: person, now: NOW + (25 * HOUR) }),
    (error) => error.status === 400,
  );
  const bot = await service.approveLive(1, again.id, { ...APPROVAL, waiverReason: `\u202e${WAIVER}\u200b` }, { actor: person, now: NOW + (25 * HOUR) });
  assert.equal(bot.gateExemptReason, 'excepcion');
  assert.equal((await service.getRequest(1, again.id)).decisionReason, WAIVER);
  const { rows: [decision] } = await pool.query("SELECT reason FROM strategy_decisions WHERE decision = 'excepcion'");
  assert.ok(decision.reason.includes(WAIVER));
  assert.doesNotMatch(decision.reason, /[\u202e\u200b]/);
});

test('pendientes con tope: de la persona y de cada aplicación, que además espera entre una y otra', { skip }, async (t) => {
  const { pool, service } = await setup(t, { evidence: false });
  service._forgetGates();
  await pool.query("INSERT INTO oauth_clients VALUES ('c1','Agente','{http://localhost/callback}',1)");
  await pool.query(`INSERT INTO agent_grants(id,user_id,client_id,client_name,redirect_uri,scopes,resource,created_at)
    VALUES (7,1,'c1','Agente','http://localhost/callback','{propose}','http://localhost/mcp',1),
           (8,1,'c1','Agente','http://localhost/callback','{propose}','http://localhost/mcp',1)`);
  const shadows = [];
  for (let i = 0; i < service.MAX_PENDING + 1; i += 1) shadows.push(await shadow(pool, { closed: 0 }));
  const app = (grantId) => ({ agent: { grantId } });
  let now = NOW;
  for (let i = 0; i < service.MAX_PENDING_PER_APP; i += 1) {
    await service.proposeLive(1, { shadowId: shadows[i] }, { now, ...app(7) });
    now += service.PROPOSE_COOLDOWN_MS;
  }
  await assert.rejects(service.proposeLive(1, { shadowId: shadows[3] }, { now, ...app(7) }), { status: 409, code: 'LIVE_REQUESTS_FULL' });
  // Otra aplicación: la primera vale; la segunda enseguida, no.
  await service.proposeLive(1, { shadowId: shadows[3] }, { now, ...app(8) });
  await assert.rejects(service.proposeLive(1, { shadowId: shadows[4] }, { now: now + 1_000, ...app(8) }), (error) => {
    assert.equal(error.status, 429);
    assert.equal(error.code, 'LIVE_REQUEST_COOLDOWN');
    assert.equal(error.details.retryAt, now + service.PROPOSE_COOLDOWN_MS);
    return true;
  });
  // La misma otra vez no es nueva: devuelve la que hay, sin espera.
  assert.equal((await service.proposeLive(1, { shadowId: shadows[3] }, { now: now + 1_000, ...app(8) })).existing, true);
  // La persona, hasta MAX_PENDING en total.
  for (let i = 4; i < service.MAX_PENDING; i += 1) await service.proposeLive(1, { shadowId: shadows[i] }, { now });
  await assert.rejects(service.proposeLive(1, { shadowId: shadows[service.MAX_PENDING] }, { now }), { status: 409, code: 'LIVE_REQUESTS_FULL' });
  const { rows: [{ count }] } = await pool.query("SELECT count(*)::int AS count FROM live_requests WHERE status = 'pending'");
  assert.equal(count, service.MAX_PENDING);
});

test('repetir una petición pendiente no vuelve a comprobar los requisitos enseguida', { skip }, async (t) => {
  const { service, shadowId } = await setup(t);
  service._forgetGates();
  const gates = require('../src/services/lab/gates.service');
  const first = await service.proposeLive(1, { shadowId }, { now: NOW });
  const spy = t.mock.method(gates, 'evaluateGates');
  const again = await service.proposeLive(1, { shadowId }, { now: NOW + 1_000 });
  assert.equal(again.existing, true);
  assert.deepEqual(again.gates, first.gates);
  assert.equal(spy.mock.callCount(), 0);
  // Pasado un rato, sí.
  await service.proposeLive(1, { shadowId }, { now: NOW + 120_000 });
  assert.equal(spy.mock.callCount(), 1);
});

test('el margen, el SL y el TP son los que confirma la persona; se guarda lo que vio y lo que aprobó', { skip }, async (t) => {
  const { pool, service, shadowId, person } = await setup(t);
  const { request } = await service.proposeLive(1, { shadowId }, { now: NOW });
  // Lo que se enseña: lo de la sombra al pedirlo.
  assert.deepEqual(request.shadowValues, { marginMode: 'isolated', stopLossPct: 5, takeProfitPct: null, sizeUsd: 100, leverage: 2 });
  const approval = { ...APPROVAL, marginMode: 'cross', stopLossPct: null, takeProfitPct: 12, acceptNoStopLoss: true };
  const bot = await service.approveLive(1, request.id, approval, { actor: person, now: NOW });
  assert.deepEqual([bot.marginMode, bot.stopLossPct, bot.takeProfitPct], ['cross', null, 12]);
  const stored = await service.getRequest(1, request.id, { now: NOW });
  assert.deepEqual(stored.approvedValues, { accountId: 1, sizeUsd: 100, leverage: 3, maxDailyLossUsd: 20, marginMode: 'cross', stopLossPct: null, takeProfitPct: 12 });
  const { rows: [decision] } = await pool.query("SELECT reason FROM strategy_decisions WHERE decision = 'real'");
  assert.match(decision.reason, /margen cross, stop loss sin, take profit 12 %/);
  // Aprobar otra vez con otro SL: es otra cosa, 409; igual, el mismo bot.
  await assert.rejects(service.approveLive(1, request.id, { ...approval, stopLossPct: 3 }, { actor: person, now: NOW }), { status: 409, code: 'LIVE_REQUEST_ALREADY_APPROVED' });
  assert.equal((await service.approveLive(1, request.id, approval, { actor: person, now: NOW })).id, bot.id);
});

test('si la sombra cambió desde que se pidió, aprobar se niega y no crea nada', { skip }, async (t) => {
  const { pool, service, shadowId, person } = await setup(t);
  const { request } = await service.proposeLive(1, { shadowId }, { now: NOW });
  await pool.query('UPDATE bot_instances SET stop_loss_pct = 9 WHERE id = $1', [shadowId]);
  await assert.rejects(service.approveLive(1, request.id, APPROVAL, { actor: person, now: NOW }), (error) => {
    assert.equal(error.status, 409);
    assert.equal(error.code, 'LIVE_REQUEST_SHADOW_CHANGED');
    assert.deepEqual(error.details.changed, ['stopLossPct']);
    return true;
  });
  assert.equal((await liveBots(pool)).length, 0);
  assert.equal((await service.getRequest(1, request.id, { now: NOW })).status, 'pending');
  // Una de antes de guardar los valores se aprueba como hasta ahora.
  await pool.query('UPDATE live_requests SET shadow_values_json = NULL WHERE id = $1', [request.id]);
  assert.equal((await service.approveLive(1, request.id, APPROVAL, { actor: person, now: NOW })).stopLossPct, 5);
});

// ── Pedir más: subir los máximos de un bot real ──────────────────────────────

async function approvedBot(t) {
  const lab = await setup(t);
  const { request } = await lab.service.proposeLive(1, { shadowId: lab.shadowId }, { now: NOW });
  const bot = await lab.service.approveLive(1, request.id, APPROVAL, { actor: lab.person, now: NOW });
  return { ...lab, bot, liveRequest: request };
}

test('un bot con máximos aprobados no se cambia ni se duplica por encima de ellos', { skip }, async (t) => {
  const { pool, bot } = await approvedBot(t);
  const botsService = require('../src/services/bots.service');
  await assert.rejects(botsService.updateBot(1, bot.id, { sizeUsd: 150 }), (error) => {
    assert.equal(error.status, 400);
    assert.match(error.message, /El tamaño máximo aprobado es 100 USD\. Para subirlo, usa «Pedir más»/);
    assert.deepEqual(error.details.fields.map(({ field }) => field), ['sizeUsd']);
    return true;
  });
  await assert.rejects(botsService.updateBot(1, bot.id, { leverage: 4 }), /apalancamiento máximo aprobado es x3/);
  await assert.rejects(botsService.updateBot(1, bot.id, { sizingMode: 'pct_equity', pctEquity: 10 }), /no en % del capital/);
  // Por debajo, sí.
  assert.equal((await botsService.updateBot(1, bot.id, { sizeUsd: 80, leverage: 2 })).sizeUsd, 80);
  // Uno que ya estaba por encima (de antes de esta comprobación) no se copia así.
  await pool.query('UPDATE bot_instances SET size = 500 WHERE id = $1', [bot.id]);
  await assert.rejects(botsService.duplicateBot(1, bot.id), /tamaño máximo aprobado/);
  assert.equal((await liveBots(pool)).length, 1);
});

test('pedir más: solo la persona; al aprobarlo, los máximos que pidió, una decisión y la solicitud cerrada', { skip }, async (t) => {
  const { pool, service, person, bot } = await approvedBot(t);
  const raise = { sizeUsd: 250, leverage: 5, maxDailyLossUsd: 40 };
  await assert.rejects(service.proposeRaise(1, bot.id, raise), { status: 401 });
  await assert.rejects(service.proposeRaise(2, bot.id, raise, { actor: require('../src/services/session-actor').mintWebPerson(2) }), { status: 404 });
  await assert.rejects(service.proposeRaise(1, bot.id, { ...raise, maxDailyLossUsd: 300 }, { actor: person }), /no puede ser mayor que el tamaño/);
  const first = await service.proposeRaise(1, bot.id, { ...raise, sizeUsd: 200 }, { actor: person, now: NOW });
  const request = await service.proposeRaise(1, bot.id, raise, { actor: person, now: NOW + 1 });
  assert.equal(request.kind, 'raise');
  assert.equal(request.botId, bot.id);
  assert.deepEqual(request.config, raise);
  assert.deepEqual(request.currentLimits, { maxSizeUsd: 100, maxLeverage: 3, maxDailyLossUsd: 20 });
  // La de antes del mismo bot queda caducada; no salen en la lista de pasos a real.
  assert.equal((await service.getRequest(1, first.id, { now: NOW })).status, 'expired');
  assert.ok((await service.listRequests(1, {}, { now: NOW })).items.every(({ kind }) => kind === 'live'));
  // No se aprueba como un paso a real, ni un paso a real como una de subir.
  await assert.rejects(service.approveLive(1, request.id, APPROVAL, { actor: person, now: NOW }), /«Pedir más»/);
  await assert.rejects(service.approveRaise(1, request.id, { confirm: true }), { status: 401 });
  await assert.rejects(service.approveRaise(1, request.id, {}, { actor: person, now: NOW }), /confirm/);
  const raised = await service.approveRaise(1, request.id, { confirm: true }, { actor: person, now: NOW + 2 });
  assert.deepEqual([raised.maxSizeUsd, raised.maxLeverage, raised.maxDailyLossUsd, raised.sizeUsd], [250, 5, 40, 100]);
  const stored = await service.getRequest(1, request.id, { now: NOW });
  assert.equal(stored.status, 'approved');
  assert.deepEqual(stored.approvedValues, raise);
  const { rows: [decision] } = await pool.query('SELECT decision, reason FROM strategy_decisions WHERE id = $1', [stored.decisionId]);
  assert.equal(decision.decision, 'real');
  assert.match(decision.reason, /tamaño 100 → 250 USD, apalancamiento x3 → x5, pérdida diaria máxima 20 → 40 USD/);
  // Otra vez: el mismo bot, sin otra decisión.
  assert.equal((await service.approveRaise(1, request.id, { confirm: true }, { actor: person, now: NOW + 3 })).id, bot.id);
  assert.equal((await pool.query("SELECT 1 FROM strategy_decisions WHERE decision = 'real'")).rowCount, 2);
  // Ahora sí cabe subir el tamaño.
  const botsService = require('../src/services/bots.service');
  assert.equal((await botsService.updateBot(1, bot.id, { sizeUsd: 250, leverage: 5 })).sizeUsd, 250);
});

test('pedir más se niega si los máximos cambiaron o si ya no cumple los requisitos; un bot sin máximos no pide', { skip }, async (t) => {
  const { pool, service, person, bot } = await approvedBot(t);
  const raise = { sizeUsd: 250, leverage: 5, maxDailyLossUsd: 40 };
  const request = await service.proposeRaise(1, bot.id, raise, { actor: person, now: NOW });
  await pool.query('UPDATE bot_instances SET max_leverage = 2 WHERE id = $1', [bot.id]);
  await assert.rejects(service.approveRaise(1, request.id, { confirm: true }, { actor: person, now: NOW }), (error) => {
    assert.deepEqual([error.status, error.code, error.details.changed], [409, 'LIVE_REQUEST_BOT_CHANGED', ['maxLeverage']]);
    return true;
  });
  await pool.query('UPDATE bot_instances SET max_leverage = 3 WHERE id = $1', [bot.id]);
  // Sin la prueba con precios pasados ya no cumple: no sube, y no hay excepción nueva.
  await pool.query('DELETE FROM experiment_runs');
  await assert.rejects(service.approveRaise(1, request.id, { confirm: true }, { actor: person, now: NOW }), /No cumple los requisitos/);
  const { rows: [row] } = await pool.query('SELECT max_size_usd, max_leverage FROM bot_instances WHERE id = $1', [bot.id]);
  assert.deepEqual([Number(row.max_size_usd), Number(row.max_leverage)], [100, 3]);
  assert.equal((await service.getRequest(1, request.id, { now: NOW })).status, 'pending');
  // Rechazarla, como cualquier otra.
  assert.equal((await service.rejectLive(1, request.id, 'ahora no')).status, 'rejected');
  // Un bot de Bots, sin máximos: no hay nada que subir.
  const botsService = require('../src/services/bots.service');
  const plain = await botsService.createBot(1, { strategyId: 1, strategyVersionId: VERSION, accountId: 1, asset: 'ETH', timeframe: '1h', sizeUsd: 100, leverage: 1, params: {} });
  await assert.rejects(service.proposeRaise(1, plain.id, raise, { actor: person, now: NOW }), /no tiene máximos aprobados/);
});

test('rutas de pedir más: con una clave de aplicación, 401 sin mirar la contraseña; aprobar sin ella o mal no sube nada', { skip }, async (t) => {
  const { pool, bot } = await approvedBot(t);
  const authService = require('../src/services/auth.service');
  const { AuthError } = require('../src/errors/app-error');
  const { errorHandler } = require('../src/middleware/errorHandler');
  require('../src/middleware/confirm-password')._forgetFailures();
  t.mock.method(authService, 'validateSessionToken', async (token) => {
    if (token.startsWith('t')) throw new AuthError('Sesión inválida');
    return { userId: Number(token), role: 'user', active: true };
  });
  const checked = t.mock.method(authService, 'confirmPassword', async (_userId, password) => password === 'pw');
  const app = express();
  app.use(express.json());
  app.use('/api/lab', require('../src/routes/lab.routes'));
  app.use(errorHandler);
  const server = http.createServer(app);
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => server.close());
  const api = async (user, url, body) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/lab${url}`, {
      method: 'POST', headers: { authorization: `Bearer ${user}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  const raise = { sizeUsd: 250, leverage: 5, maxDailyLossUsd: 40 };
  assert.equal((await api('t1', `/bots/${bot.id}/raise-requests`, raise)).status, 401);
  const created = await api(1, `/bots/${bot.id}/raise-requests`, raise);
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const { id } = created.body.data;
  assert.equal((await api('t1', `/live-requests/${id}/approve-raise`, { confirm: true, password: 'pw' })).status, 401);
  assert.equal(checked.mock.callCount(), 0);
  assert.equal((await api(1, `/live-requests/${id}/approve-raise`, { confirm: true })).body.code, 'PASSWORD_REQUIRED');
  assert.equal((await api(1, `/live-requests/${id}/approve-raise`, { confirm: true, password: 'mala' })).status, 403);
  assert.equal(Number((await pool.query('SELECT max_size_usd FROM bot_instances WHERE id = $1', [bot.id])).rows[0].max_size_usd), 100);
  const approved = await api(1, `/live-requests/${id}/approve-raise`, { confirm: true, password: 'pw' });
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  assert.equal(approved.body.data.maxSizeUsd, 250);
});

test('pedir más: el apalancamiento máximo se mira con el activo que tiene el bot al aprobar, no al pedirlo', { skip }, async (t) => {
  const { pool, service, person, bot, runInputs } = await approvedBot(t);
  runInputs.loadMaxLeverage.mock.mockImplementation(async (asset) => (asset === 'ETH' ? 3 : 20));
  const request = await service.proposeRaise(1, bot.id, { sizeUsd: 250, leverage: 5, maxDailyLossUsd: 40 }, { actor: person, now: NOW });
  // Pausado, se cambia de activo sin tocar sus máximos.
  await pool.query("UPDATE bot_instances SET asset = 'ETH' WHERE id = $1", [bot.id]);
  await assert.rejects(service.approveRaise(1, request.id, { confirm: true }, { actor: person, now: NOW }), /apalancamiento máximo de ETH es x3/);
  assert.deepEqual(runInputs.loadMaxLeverage.mock.calls.at(-1).arguments[0], 'ETH');
  const { rows: [row] } = await pool.query('SELECT max_leverage FROM bot_instances WHERE id = $1', [bot.id]);
  assert.equal(Number(row.max_leverage), 3);
  assert.equal((await service.getRequest(1, request.id, { now: NOW })).status, 'pending');
});

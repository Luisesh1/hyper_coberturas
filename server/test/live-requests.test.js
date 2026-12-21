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
const APPROVAL = { accountId: 1, sizeUsd: 100, leverage: 3, maxDailyLossUsd: 20, confirm: true };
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
  assert.equal((await liveBots(pool)).length, 0);
  // El de una persona y la pérdida diaria igual al tamaño, sí.
  const bot = await service.approveLive(1, request.id, { ...APPROVAL, leverage: 20, maxDailyLossUsd: 100 }, { actor: person, now: NOW });
  assert.equal(bot.leverage, 20);
});

test('rutas: con una clave de aplicación aprobar da 401; con la sesión web, el bot; lo ajeno, 404', { skip }, async (t) => {
  const { pool, shadowId } = await setup(t);
  const authService = require('../src/services/auth.service');
  const { errorHandler } = require('../src/middleware/errorHandler');
  const labRoutes = require('../src/routes/lab.routes');
  // «t<n>»: la clave de una aplicación del usuario n (fase 3 la dará con tokenId).
  t.mock.method(authService, 'validateSessionToken', async (token) => (
    token.startsWith('t') ? { userId: Number(token.slice(1)), role: 'user', active: true, tokenId: 7 } : { userId: Number(token), role: 'user', active: true }
  ));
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
  // La aplicación puede pedirlo (queda quién) pero no aprobarlo.
  const proposed = await api('t1', 'POST', '/live-requests', { shadowId, tokenId: 99 });
  assert.equal(proposed.status, 201);
  const { id } = proposed.body.data.request;
  assert.equal(proposed.body.data.request.createdByGrantId, 7, 'el de la sesión, no el que dice el cuerpo');
  const byToken = await api('t1', 'POST', `/live-requests/${id}/approve`, APPROVAL);
  assert.equal(byToken.status, 401);
  assert.match(byToken.body.error, /sesión en la web/);
  assert.equal((await liveBots(pool)).length, 0);
  assert.equal((await api(2, 'GET', `/live-requests/${id}`)).status, 404);
  assert.equal((await api(2, 'POST', `/live-requests/${id}/approve`, APPROVAL)).status, 404);
  assert.equal((await api(2, 'POST', `/live-requests/${id}/reject`, { reason: 'no es mía' })).status, 404);
  assert.equal((await api(2, 'POST', '/live-requests', { shadowId })).status, 404);
  assert.deepEqual((await api(2, 'GET', '/live-requests')).body.data.items, []);
  const approved = await api(1, 'POST', `/live-requests/${id}/approve`, APPROVAL);
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  assert.equal(approved.body.data.status, 'draft');
  assert.equal((await api(1, 'GET', '/live-requests')).body.data.items[0].status, 'approved');
});

// ── Las rutas de siempre de Bots ─────────────────────────────────────────────

const INPUT = { strategyId: 1, strategyVersionId: VERSION, accountId: 1, asset: 'BTC', timeframe: '1h', sizeUsd: 100, leverage: 1, params: {} };

test('crear un bot desde Bots exige los mismos requisitos; con motivo, queda la excepción', { skip }, async (t) => {
  const { pool } = await setup(t, { evidence: false });
  const botsService = require('../src/services/bots.service');
  await assert.rejects(botsService.createBot(1, INPUT, { actor: 'person' }), (error) => error.status === 400 && /No cumple los requisitos/.test(error.message));
  await assert.rejects(botsService.createBot(1, { ...INPUT, waiverReason: 'corto' }, { actor: 'person' }), /al menos 20/);
  assert.equal((await liveBots(pool)).length, 0);
  const bot = await botsService.createBot(1, { ...INPUT, waiverReason: WAIVER }, { actor: 'person' });
  assert.equal(bot.gateExemptReason, 'excepcion');
  assert.equal((await pool.query("SELECT decision FROM strategy_decisions WHERE decision = 'excepcion'")).rowCount, 1);
});

test('activar desde Bots no se salta los requisitos: sin ellos ni motivo, 400; con motivo, se activa', { skip }, async (t) => {
  const { pool } = await setup(t, { evidence: false });
  const botsService = require('../src/services/bots.service');
  const botRegistry = require('../src/services/bot.registry');
  t.after(() => botRegistry.destroyAll());
  // Creado sin persona (p. ej. por un agente): nace sin excepción.
  const bot = await botsService.createBot(1, INPUT);
  await assert.rejects(botRegistry.activate(1, bot.id), (error) => error.status === 400 && /No cumple los requisitos/.test(error.message));
  await assert.rejects(botRegistry.activate(1, bot.id, { waiverReason: 'corto' }), /al menos 20/);
  assert.equal((await pool.query('SELECT status FROM bot_instances WHERE id = $1', [bot.id])).rows[0].status, 'draft');
  await botRegistry.activate(1, bot.id, { waiverReason: WAIVER });
  assert.equal((await pool.query('SELECT status FROM bot_instances WHERE id = $1', [bot.id])).rows[0].status, 'active');
});

test('activar exige también el requisito de cuenta, con o sin motivo', { skip }, async (t) => {
  const { pool } = await setup(t);
  const botsService = require('../src/services/bots.service');
  const botRegistry = require('../src/services/bot.registry');
  t.after(() => botRegistry.destroyAll());
  const bot = await botsService.createBot(1, INPUT);
  // La wallet pasa a coberturas por fuera (sin que el bot lo sepa).
  await pool.query(`UPDATE wallet_purposes SET purpose = 'hedge' WHERE address = '0x${'1'.repeat(40)}'`);
  await assert.rejects(botRegistry.activate(1, bot.id, { waiverReason: WAIVER }), /no admite excepción/);
  assert.equal((await pool.query('SELECT status FROM bot_instances WHERE id = $1', [bot.id])).rows[0].status, 'draft');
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
  // Exento de backtest y sombra, pero no de la cuenta: la 2 no es de bots, y se dice cómo arreglarlo.
  await assert.rejects(botRegistry.activate(1, unpinned.id), (error) => error.status === 400 && /Asígnale el uso «Bots» en Cuentas/.test(error.message));
  await botRegistry.activate(1, old.id);
  assert.equal((await pool.query('SELECT status FROM bot_instances WHERE id = $1', [old.id])).rows[0].status, 'active');
  await botRegistry.pause(1, old.id);

  // Al cambiar de versión pierde la excepción.
  await pool.query(`INSERT INTO strategy_versions(id,strategy_id,number,script_source,params_json,contract,content_hash,created_by_user_id,created_at)
    VALUES (11,1,2,(SELECT script_source FROM strategies WHERE id = 1),'{"period":5}','v2','h-live-2',1,1)`);
  await pool.query('UPDATE bot_instances SET strategy_version_id = 11 WHERE id = $1', [old.id]);
  assert.equal((await botsService.getBot(1, old.id)).gateExemptReason, null);
  await assert.rejects(botRegistry.activate(1, old.id), (error) => error.status === 400 && /No cumple los requisitos/.test(error.message));
});

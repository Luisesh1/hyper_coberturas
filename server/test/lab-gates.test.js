/**
 * Requisitos para pasar a real (fase 5, tarea 2): backtest, sombra y cuenta, con
 * las fronteras exactas. El reloj se pasa como `now`: nada depende de la hora real.
 *
 * Contra Postgres real solo con BOTS_TEST_DATABASE_URL.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const { createSchema } = require('./helpers/pg-schema');

const DATABASE_URL = process.env.BOTS_TEST_DATABASE_URL;
const skip = !DATABASE_URL && 'BOTS_TEST_DATABASE_URL no definido';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 11, 20);
const BASE = NOW - (80 * DAY);
// Periodo del backtest: 1.800 velas de 1h (75 días) que acaban 5 días antes de NOW.
// El 30 % reservado empieza en la 1.260.
const FROM = BASE;
const TO = BASE + (1_800 * HOUR);
const RESERVED_FROM = BASE + (1_260 * HOUR);
const WALLET = (n) => `0x${String(n).repeat(40)}`;
const COSTS = { feeBps: 4.5, slippageBps: 2 };

async function setup(t) {
  const pool = await createSchema(t, DATABASE_URL);
  await pool.query(`INSERT INTO users(id,username,password_hash,name,role,created_at,updated_at)
    VALUES (1,'u1','x','U1','user',1,1),(2,'u2','x','U2','user',1,1),(3,'admin','x','A','superuser',1,1)`);
  await pool.query(`INSERT INTO strategies(id,user_id,name,script_source,default_params_json,created_at,updated_at)
    VALUES (1,1,'Principal','x','{}',1,1),(2,2,'Ajena','x','{}',1,1)`);
  await pool.query(`INSERT INTO strategy_versions(id,strategy_id,number,script_source,params_json,contract,content_hash,created_by_user_id,created_at)
    VALUES (1,1,1,'x','{}','v2','h1',1,1),(2,1,2,'y','{}','v2','h2',1,1),(3,2,1,'x','{}','v2','h3',2,1)`);
  await pool.query(`INSERT INTO hyperliquid_accounts(id,user_id,alias,address,private_key_encrypted,created_at,updated_at)
    VALUES (1,1,'Bots','${WALLET(1)}','x',1,1),(2,1,'Cobertura','${WALLET(2)}','x',1,1),
           (3,1,'Libre','${WALLET(3)}','x',1,1),(4,2,'Ajena','${WALLET(4)}','x',1,1)`);
  await pool.query(`INSERT INTO wallet_purposes(address,purpose,assigned_at)
    VALUES ('${WALLET(1)}','bots',1),('${WALLET(2)}','hedge',1),('${WALLET(4)}','bots',1)`);
  const gates = require('../src/services/lab/gates.service');
  return { pool, gates };
}

/** `count` operaciones cerradas; las `reserved` últimas empiezan en el periodo reservado. */
function operations(count, { reserved = 5, reservedPnl = 1, pnl = -1 } = {}) {
  return Array.from({ length: count }, (_, i) => {
    const isReserved = i >= count - reserved;
    const entry = isReserved ? RESERVED_FROM + ((i - (count - reserved)) * 10 * HOUR) : FROM + (i * 10 * HOUR);
    return {
      id: `pos-${i + 1}`, side: 'long', entry: { time: entry, price: 100, reason: null },
      exits: [{ time: entry + HOUR, price: 101, qty: 1, reason: 'signal', pnl: isReserved ? reservedPnl : pnl }],
      qty: 1, stop: [], takeProfit: [], fees: 0.1, funding: 0, pnl: isReserved ? reservedPnl : pnl, status: 'closed',
    };
  });
}

let nextExperiment = 1;
async function backtest(pool, {
  userId = 1, versionId = 1, strategyId = 1, asset = 'BTC', timeframe = '1h', costs = COSTS, fundingComplete = true,
  ops = operations(30), kind = 'single', params = {}, partial = false, from = FROM, to = TO, createdAt = 1, datasource = 'hyperliquid', coverage = null,
} = {}) {
  const id = nextExperiment++;
  const config = { asset, timeframe, datasource, from, to, sizingMode: 'usd', sizeUsd: 100, leverage: 1, marginMode: 'cross', ...costs };
  await pool.query(`INSERT INTO experiments(id,user_id,strategy_id,strategy_version_id,kind,config_json,status,created_at)
    VALUES ($1,$2,$3,$4,$5,$6,'completed',1)`, [id, userId, strategyId, versionId, kind, config]);
  const metrics = { trades: ops.length, netPnl: ops.reduce((total, op) => total + op.pnl, 0), funding: { total: 0, complete: fundingComplete }, ...(coverage && { coverage }) };
  await pool.query(`INSERT INTO experiment_runs(experiment_id,user_id,ordinal,params_json,from_ms,to_ms,actual_from_ms,actual_to_ms,partial,status,metrics_json,operations_json,created_at,finished_at)
    VALUES ($1,$2,1,$3,$4,$5,$4,$5,$6,'completed',$7,$8,$9,$9)`, [id, userId, params, from, to, partial, metrics, JSON.stringify(ops), createdAt]);
  return id;
}

/** Una sombra guardada que empezó `ageMs` antes de NOW, con `closed` operaciones cerradas. */
async function shadow(pool, {
  userId = 1, versionId = 1, strategyId = 1, asset = 'BTC', timeframe = '1h', ageMs = 14 * DAY, closed = 10,
  costs = COSTS, fundingComplete = true, gaps = [], stoppedAt = null, status = 'active', lastCandleAt = stoppedAt ?? NOW,
} = {}) {
  const startedAt = NOW - ageMs;
  // La última vela contada acaba en `lastCandleAt`.
  const cursor = Math.floor((lastCandleAt - HOUR) / HOUR) * HOUR;
  const trades = Array.from({ length: closed }, (_, i) => ({
    side: 'long', entryPrice: 100, exitPrice: 101, entryTime: startedAt + ((i + 1) * HOUR), exitTime: startedAt + ((i + 1) * HOUR) + 1_000,
    qty: 1, fees: 0, funding: 0, pnl: 1, positionId: `pos-${i + 1}`, riskHistory: [],
  }));
  const state = {
    version: 1, startedAt, stoppedAt, cursor, costs, funding: { complete: fundingComplete, incompleteFrom: fundingComplete ? null : startedAt },
    simulator: null, trades, droppedTrades: 0, gaps,
  };
  const { rows: [row] } = await pool.query(`INSERT INTO bot_instances
    (user_id,strategy_id,strategy_version_id,mode,execution_profile,asset,timeframe,status,shadow_equity_usd,shadow_state_json,created_at,updated_at)
    VALUES ($1,$2,$3,'shadow','parity',$4,$5,$6,1000,$7,$8,$8) RETURNING id`,
  [userId, strategyId, versionId, asset, timeframe, status, state, startedAt]);
  return row.id;
}

const INPUT = { versionId: 1, asset: 'BTC', timeframe: '1h', accountId: 1 };
const gateOf = (result, id) => result.gates.find((gate) => gate.id === id);
const evaluate = (gates, input = {}, userId = 1) => gates.evaluateGates(userId, { ...INPUT, ...input }, { now: NOW });

test('cumpliendo los tres requisitos está listo; cada uno dice lo conseguido y lo que falta', { skip }, async (t) => {
  const { pool, gates } = await setup(t);
  await backtest(pool);
  await shadow(pool);
  const result = await evaluate(gates);
  assert.equal(result.ready, true);
  assert.deepEqual(result.gates.map(({ id, passed, waivable }) => [id, passed, waivable]), [
    ['backtest', true, true], ['shadow', true, true], ['account', true, false],
  ]);
  const backtestGate = gateOf(result, 'backtest');
  assert.deepEqual(backtestGate.required, { trades: 30, reservedPct: 30, reservedNetPnlAbove: 0, minPeriodDays: 60, maxAgeDays: 30 });
  assert.equal(backtestGate.current.trades, 30);
  assert.equal(backtestGate.current.reservedNetPnl, 5);
  assert.equal(typeof backtestGate.detail, 'string');
  assert.deepEqual(gateOf(result, 'shadow').required, { days: 14, closedOperations: 10 });
  assert.deepEqual(gateOf(result, 'shadow').current, { days: 14, closedOperations: 10, shadowId: gateOf(result, 'shadow').current.shadowId });
});

test('backtest: 29 operaciones no bastan y 30 sí', { skip }, async (t) => {
  const { pool, gates } = await setup(t);
  await backtest(pool, { ops: operations(29) });
  let gate = gateOf(await evaluate(gates), 'backtest');
  assert.equal(gate.passed, false);
  assert.equal(gate.current.trades, 29);
  assert.match(gate.detail, /29 de 30 operaciones/);
  await backtest(pool, { ops: operations(30) });
  gate = gateOf(await evaluate(gates), 'backtest');
  assert.equal(gate.passed, true);
  assert.equal(gate.current.trades, 30);
});

/** Un barrido (fase 4) de esa estrategia que marcó `reserved` como su tramo reservado. */
const sweepOf = (pool) => async ({ asset = 'BTC', versionId = 1, status = 'completed', reserved }) => {
  const id = nextExperiment++;
  await pool.query(
    `INSERT INTO experiments(id,user_id,strategy_id,strategy_version_id,kind,config_json,status,created_at)
     VALUES ($1,1,1,$2,'sweep',$3,$4,1)`,
    [id, versionId, { asset, timeframe: '1h', datasource: 'hyperliquid', from: FROM, to: TO, reserved }, status],
  );
  return id;
};

/** Una operación cerrada que entra a la hora `hour` del periodo con ese resultado. */
const tradeAt = (hour, pnl) => ({
  id: `extra-${hour}`, side: 'long', entry: { time: BASE + (hour * HOUR), price: 100, reason: null },
  exits: [{ time: BASE + ((hour + 1) * HOUR), price: 101, qty: 1, reason: 'signal', pnl }],
  qty: 1, stop: [], takeProfit: [], fees: 0.1, funding: 0, pnl, status: 'closed',
});

test('backtest: un barrido no elige el tramo reservado; uno corto o cancelado alrededor de una ganadora no lo aprueba', { skip }, async (t) => {
  const { pool, gates } = await setup(t);
  const sweep = sweepOf(pool);
  // Su último 30 % pierde 5; al principio, una sola operación gana 50.
  await backtest(pool, { ops: [tradeAt(100, 50), ...operations(40, { reservedPnl: -1, pnl: -1 })] });
  const before = gateOf(await evaluate(gates), 'backtest');
  assert.deepEqual([before.passed, before.current.reservedNetPnl], [false, -5]);
  // Un barrido de 4 velas alrededor de la ganadora, cancelado, y otro igual terminado.
  await sweep({ status: 'cancelled', reserved: { from: BASE + (99 * HOUR), to: BASE + (103 * HOUR) } });
  await sweep({ reserved: { from: BASE + (99 * HOUR), to: BASE + (103 * HOUR) } });
  // Al final de la prueba pero con menos del 30 %, o fallido: tampoco cuentan.
  await sweep({ reserved: { from: BASE + (1_700 * HOUR), to: TO } });
  await sweep({ status: 'failed', reserved: { from: BASE + (1_200 * HOUR), to: TO } });
  const gate = gateOf(await evaluate(gates), 'backtest');
  assert.deepEqual([gate.passed, gate.current.reservedNetPnl, gate.current.reservedMarked, gate.current.markedNetPnl], [false, -5, false, null]);
  assert.match(gate.detail, /en su último 30 % reservado el neto es -5 USD/);
  assert.doesNotMatch(gate.detail, /barrido/);
});

test('backtest: el tramo que reservó un barrido terminado al final de la prueba solo la hace más exigente', { skip }, async (t) => {
  const { pool, gates } = await setup(t);
  const sweep = sweepOf(pool);
  // El último 30 % (desde la vela 1.260) gana 5; justo antes, en la 1.210, una pierde 10.
  await backtest(pool, { ops: [...operations(40, { reservedPnl: 1, pnl: -1 }), tradeAt(1_210, -10)] });
  assert.equal(gateOf(await evaluate(gates), 'backtest').passed, true);
  // De otro activo, de otra versión, cancelado o fuera de la prueba: no cuentan.
  await sweep({ asset: 'ETH', reserved: { from: BASE + (1_200 * HOUR), to: TO } });
  await sweep({ versionId: 2, reserved: { from: BASE + (1_200 * HOUR), to: TO } });
  await sweep({ status: 'cancelled', reserved: { from: BASE + (1_200 * HOUR), to: TO } });
  await sweep({ reserved: { from: TO + HOUR, to: TO + (900 * HOUR) } });
  let gate = gateOf(await evaluate(gates), 'backtest');
  assert.deepEqual([gate.passed, gate.current.reservedMarked], [true, false]);
  // Terminado, de esta versión y activo, al final y con más del 30 %: también tiene que ganar.
  const id = await sweep({ reserved: { from: BASE + (1_200 * HOUR), to: TO } });
  gate = gateOf(await evaluate(gates), 'backtest');
  assert.deepEqual([gate.passed, gate.current.reservedNetPnl, gate.current.reservedMarked, gate.current.markedNetPnl], [false, 5, true, -5]);
  assert.match(gate.detail, new RegExp(`en el tramo que reservó el barrido #${id} el neto es -5 USD`));
  // Si ese tramo también gana, pasa, y dice que contaron los dos.
  await sweep({ reserved: { from: BASE + (1_240 * HOUR), to: TO } });
  gate = gateOf(await evaluate(gates), 'backtest');
  assert.deepEqual([gate.passed, gate.current.markedNetPnl], [true, 5]);
  assert.match(gate.detail, /gana 5 USD en su último 30 % reservado y 5 USD en el tramo que reservó el barrido #\d+/);
});

test('backtest: el neto del 30 % reservado tiene que ser positivo, no cero', { skip }, async (t) => {
  const { pool, gates } = await setup(t);
  // Neto total positivo, pero el reservado pierde: no vale.
  await backtest(pool, { ops: operations(40, { reservedPnl: -1, pnl: 5 }) });
  await backtest(pool, { ops: operations(40, { reservedPnl: 0, pnl: 5 }) });
  const gate = gateOf(await evaluate(gates), 'backtest');
  assert.equal(gate.passed, false);
  assert.equal(gate.current.reservedNetPnl, 0);
  assert.match(gate.detail, /reservado/);
});

test('backtest: otro activo, temporalidad o versión, sin costes, funding incompleto o un barrido no valen', { skip }, async (t) => {
  const { pool, gates } = await setup(t);
  await backtest(pool, { asset: 'ETH' });
  await backtest(pool, { timeframe: '4h' });
  await backtest(pool, { versionId: 2 });
  await backtest(pool, { params: { rapida: 5 } });
  await backtest(pool, { kind: 'sweep' });
  await backtest(pool, { partial: true });
  await backtest(pool, { fundingComplete: false });
  await backtest(pool, { userId: 2, strategyId: 2, versionId: 3 });
  let gate = gateOf(await evaluate(gates), 'backtest');
  assert.equal(gate.passed, false);
  assert.match(gate.detail, /funding/);
  await backtest(pool, { costs: { feeBps: 0, slippageBps: 2 } });
  await backtest(pool, { costs: { feeBps: 4.5, slippageBps: 0 } });
  // Mayores que 0, pero por debajo de los del Laboratorio: tampoco.
  await backtest(pool, { costs: { feeBps: 4.4, slippageBps: 2 } });
  await backtest(pool, { costs: { feeBps: 4.5, slippageBps: 1.9 } });
  gate = gateOf(await evaluate(gates), 'backtest');
  assert.equal(gate.passed, false);
  assert.equal(gate.current.trades, 0);
  assert.match(gate.detail, /costes por debajo de los del Laboratorio \(4,5 bps de comisión y 2 de deslizamiento\)/);
  // La de otro activo sí vale para ese activo.
  assert.equal(gateOf(await evaluate(gates, { asset: 'ETH' }), 'backtest').passed, true);
});

test('backtest: con velas de otra fuente no vale, ni pedidas así ni usadas porque a Hyperliquid le faltaba historia', { skip }, async (t) => {
  const { pool, gates } = await setup(t);
  await backtest(pool, { datasource: 'binance' });
  let gate = gateOf(await evaluate(gates), 'backtest');
  assert.equal(gate.passed, false);
  assert.match(gate.detail, /con velas que no son de Hyperliquid/);
  const source = { datasource: 'binance', asset: 'BTCUSDT', requested: { datasource: 'hyperliquid', asset: 'BTC' }, requestedMissing: 7_300 };
  await backtest(pool, { coverage: { missingCandles: 0, source } });
  gate = gateOf(await evaluate(gates), 'backtest');
  assert.equal(gate.passed, false);
  assert.match(gate.detail, /con velas que no son de Hyperliquid/);
  // La misma prueba con las velas pedidas sí vale: lo que la descarta es la fuente.
  await backtest(pool, { coverage: { missingCandles: 0 } });
  assert.equal(gateOf(await evaluate(gates), 'backtest').passed, true);
});

test('sombra: 13 días y 23 horas no bastan, 14 días sí; 9 operaciones cerradas no, 10 sí', { skip }, async (t) => {
  const { pool, gates } = await setup(t);
  await shadow(pool, { ageMs: (13 * DAY) + (23 * HOUR) });
  let gate = gateOf(await evaluate(gates), 'shadow');
  assert.equal(gate.passed, false);
  assert.equal(gate.current.days, 13.96);
  assert.match(gate.detail, /13 días y 23 h de 14 días/);
  await shadow(pool, { closed: 9 });
  gate = gateOf(await evaluate(gates), 'shadow');
  assert.equal(gate.passed, false);
  await shadow(pool, { ageMs: 14 * DAY, closed: 10, status: 'stopped', stoppedAt: NOW });
  gate = gateOf(await evaluate(gates), 'shadow');
  assert.equal(gate.passed, true);
  assert.deepEqual([gate.current.days, gate.current.closedOperations], [14, 10]);
});

test('sombra: los huecos no cuentan, ni otro activo, versión o temporalidad, ni sin costes o con funding incompleto', { skip }, async (t) => {
  const { pool, gates } = await setup(t);
  // 14 días con 1 h sin velas: 13 d 23 h.
  await shadow(pool, { gaps: [{ from: NOW - DAY, to: NOW - DAY + HOUR, missingCandles: 1, reason: 'missing_candles', detectedAt: NOW }] });
  // 10 cerradas, pero una estuvo abierta durante un hueco: 9.
  const start = NOW - (20 * DAY);
  await shadow(pool, { ageMs: 20 * DAY, gaps: [{ from: start + HOUR + 500, to: start + HOUR + 600, missingCandles: 1, reason: 'missing_candles', detectedAt: NOW }] });
  await shadow(pool, { asset: 'ETH' });
  await shadow(pool, { versionId: 2 });
  await shadow(pool, { timeframe: '15m' });
  await shadow(pool, { userId: 2, strategyId: 2, versionId: 3 });
  await shadow(pool, { fundingComplete: false });
  let gate = gateOf(await evaluate(gates), 'shadow');
  assert.equal(gate.passed, false);
  await shadow(pool, { costs: { feeBps: 0, slippageBps: 0 } });
  await shadow(pool, { costs: { feeBps: 1, slippageBps: 1 } });
  gate = gateOf(await evaluate(gates), 'shadow');
  assert.equal(gate.passed, false);
  assert.match(gate.detail, /2 sombras con costes por debajo de los del Laboratorio/);
});

test('cuenta: solo una de bots, propia y sin otro bot activo en el activo; nunca admite excepción', { skip }, async (t) => {
  const { pool, gates } = await setup(t);
  await backtest(pool);
  await shadow(pool);
  const accountGate = async (accountId, asset = 'BTC') => gateOf(await evaluate(gates, { accountId, asset }), 'account');
  for (const accountId of [2, 3, 4, 999, null]) {
    const gate = await accountGate(accountId);
    assert.equal(gate.passed, false, `cuenta ${accountId}`);
    assert.equal(gate.waivable, false);
    assert.equal(typeof gate.detail, 'string');
  }
  assert.match((await accountGate(2)).detail, /coberturas/);
  assert.equal((await accountGate(1)).passed, true);
  // Otro bot real activo en el mismo activo y cuenta.
  await pool.query(`INSERT INTO bot_instances (user_id,strategy_id,strategy_version_id,hyperliquid_account_id,asset,status,created_at,updated_at)
    VALUES (1,1,1,1,'BTC','active',1,1)`);
  const busy = await accountGate(1);
  assert.equal(busy.passed, false);
  assert.equal(busy.current.otherLiveBots, 1);
  assert.equal((await accountGate(1, 'ETH')).passed, true);
  const result = await evaluate(gates, { accountId: 2 });
  assert.equal(result.ready, false);
});

test('una versión ajena es como si no existiera', { skip }, async (t) => {
  const { gates } = await setup(t);
  await assert.rejects(evaluate(gates, { versionId: 3 }), { status: 404 });
  await assert.rejects(evaluate(gates, { versionId: 1 }, 2), { status: 404 });
});

test('los valores los cambia solo un superuser, queda quién y qué, y se aplican', { skip }, async (t) => {
  const { pool, gates } = await setup(t);
  const policy = require('../src/services/lab/lab-policy.service');
  assert.deepEqual(await policy.getPolicy(), {
    backtestMinTrades: 30, backtestReservedPct: 30, shadowMinDays: 14, shadowMinClosedOperations: 10, maxActiveShadows: 5,
    updatedAt: null, updatedByUserId: null,
  });
  await assert.rejects(policy.updatePolicy({ userId: 1, role: 'user' }, { backtestMinTrades: 29 }), { status: 403 });
  await assert.rejects(policy.updatePolicy({ userId: 3, role: 'superuser' }, { backtestMinTrades: 0 }), { status: 400 });
  await assert.rejects(policy.updatePolicy({ userId: 3, role: 'superuser' }, { inventado: 1 }), { status: 400 });
  const updated = await policy.updatePolicy({ userId: 3, role: 'superuser' }, { backtestMinTrades: 29 }, { now: NOW });
  assert.equal(updated.backtestMinTrades, 29);
  assert.equal(updated.updatedByUserId, 3);
  const { rows: changes } = await pool.query('SELECT user_id, before_json, after_json, created_at FROM lab_policy_changes');
  assert.equal(changes.length, 1);
  assert.deepEqual([changes[0].user_id, changes[0].before_json.backtestMinTrades, changes[0].after_json.backtestMinTrades, Number(changes[0].created_at)], [3, 30, 29, NOW]);
  await assert.rejects(pool.query('UPDATE lab_policy_changes SET user_id = 1'), /solo se añaden/);
  await backtest(pool, { ops: operations(29) });
  const gate = gateOf(await evaluate(gates), 'backtest');
  assert.equal(gate.passed, true);
  assert.equal(gate.required.trades, 29);
});

test('rutas: cualquiera lee los requisitos y los suyos; cambiarlos exige superuser', { skip }, async (t) => {
  const { pool } = await setup(t);
  await backtest(pool);
  const authService = require('../src/services/auth.service');
  const { errorHandler } = require('../src/middleware/errorHandler');
  const labRoutes = require('../src/routes/lab.routes');
  t.mock.method(authService, 'validateSessionToken', async (token) => ({ userId: Number(token), role: token === '3' ? 'superuser' : 'user', active: true }));
  const app = express();
  app.use(express.json());
  app.use('/api/lab', labRoutes);
  app.use(errorHandler);
  const server = http.createServer(app);
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => server.close());
  const api = async (user, method, path, body) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/lab${path}`, {
      method, headers: { authorization: `Bearer ${user}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  assert.equal((await api(1, 'GET', '/policy')).body.data.backtestMinTrades, 30);
  assert.equal((await api(1, 'PUT', '/policy', { backtestMinTrades: 31 })).status, 403);
  const changed = await api(3, 'PUT', '/policy', { shadowMinDays: 21 });
  assert.equal(changed.status, 200);
  assert.equal(changed.body.data.shadowMinDays, 21);
  const evaluated = await api(1, 'GET', '/gates?versionId=1&asset=BTC&timeframe=1h&accountId=1');
  assert.equal(evaluated.status, 200);
  assert.equal(evaluated.body.data.gates.find(({ id }) => id === 'backtest').passed, true);
  assert.equal((await api(2, 'GET', '/gates?versionId=1&asset=BTC&timeframe=1h&accountId=1')).status, 404);
  assert.equal((await api(1, 'GET', '/gates?versionId=1&asset=BTC')).status, 400);

  // Sombras: iniciar, ver (con lo que cuenta como evidencia, sin el estado entero) y detener.
  const started = await api(1, 'POST', '/shadows', { versionId: 1, config: { asset: 'BTC', timeframe: '1h', sizeUsd: 100, leverage: 1 }, equityUsd: 1_000 });
  assert.equal(started.status, 201, JSON.stringify(started.body));
  const shadowId = started.body.data.id;
  assert.equal(started.body.data.mode, 'shadow');
  assert.equal(started.body.data.shadowState, undefined);
  assert.deepEqual(Object.keys(started.body.data.evidence).sort(), ['activeMs', 'closedOperations', 'fundingComplete', 'gapMs']);
  const listed = await api(1, 'GET', '/shadows');
  assert.deepEqual(listed.body.data.items.map(({ id }) => id), [shadowId]);
  assert.deepEqual([listed.body.data.nextCursor, listed.body.data.activeCount], [null, 1]);
  assert.deepEqual((await api(2, 'GET', '/shadows')).body.data, { items: [], nextCursor: null, activeCount: 0 });
  assert.equal((await api(1, 'GET', '/shadows?limit=0')).status, 400);
  assert.equal((await api(1, 'GET', '/shadows?strategyId=x')).status, 400);
  assert.equal((await api(2, 'GET', `/shadows/${shadowId}`)).status, 404);
  assert.equal((await api(2, 'POST', `/shadows/${shadowId}/stop`)).status, 404);
  assert.equal((await api(1, 'GET', `/shadows/${shadowId}`)).body.data.status, 'active');
  // Archivar: solo detenida; con una clave de aplicación, no (requireWebSession).
  assert.equal((await api(1, 'POST', `/shadows/${shadowId}/archive`)).body.code, 'SHADOW_NOT_STOPPED');
  const stopped = await api(1, 'POST', `/shadows/${shadowId}/stop`);
  assert.equal(stopped.body.data.status, 'stopped');
  assert.equal((await api(2, 'POST', `/shadows/${shadowId}/archive`)).status, 404);
  assert.deepEqual((await api(1, 'POST', `/shadows/${shadowId}/archive`)).body.data, { id: shadowId, archived: true });
  assert.deepEqual((await api(1, 'GET', '/shadows')).body.data.items, []);
  assert.equal((await api(1, 'GET', `/shadows/${shadowId}`)).status, 404);
});

test('rutas: comprobar los requisitos tiene cupo por persona', { skip }, async (t) => {
  await setup(t);
  const authService = require('../src/services/auth.service');
  const { errorHandler } = require('../src/middleware/errorHandler');
  const labRoutes = require('../src/routes/lab.routes');
  const { GATE_CHECKS_PER_MINUTE, _store } = require('../src/middleware/lab-gates-limit');
  for (const user of [1, 2]) _store.resetKey(`gates:${user}`);
  t.after(() => { for (const user of [1, 2]) _store.resetKey(`gates:${user}`); });
  t.mock.method(authService, 'validateSessionToken', async (token) => ({ userId: Number(token), role: 'user', active: true }));
  const app = express();
  app.use(express.json());
  app.use('/api/lab', labRoutes);
  app.use(errorHandler);
  const server = http.createServer(app);
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => server.close());
  const gate = async (user) => (await fetch(`http://127.0.0.1:${server.address().port}/api/lab/gates?versionId=1&asset=BTC&timeframe=1h`, {
    headers: { authorization: `Bearer ${user}` },
  })).status;
  for (let i = 0; i < GATE_CHECKS_PER_MINUTE; i += 1) assert.equal(await gate(1), 200);
  assert.equal(await gate(1), 429);
  assert.equal(await gate(2), 404, 'el cupo es de cada persona');
});

test('la sombra toma los costes del laboratorio si no se indican, y el límite de la política', { skip }, async (t) => {
  const { pool } = await setup(t);
  const runtime = require('../src/services/lab/shadow-runtime');
  const policy = require('../src/services/lab/lab-policy.service');
  const config = { asset: 'BTC', timeframe: '1h', sizingMode: 'usd', sizeUsd: 100, leverage: 1 };
  const bot = await runtime.startShadow(1, { versionId: 1, config, equityUsd: 1_000 });
  assert.deepEqual(bot.shadow.costs, { feeBps: 4.5, slippageBps: 2 });
  await policy.updatePolicy({ userId: 3, role: 'superuser' }, { maxActiveShadows: 1 });
  await assert.rejects(runtime.startShadow(1, { versionId: 1, config, equityUsd: 1_000 }), (error) => error.status === 400 && /1 sombras/.test(error.message));
  await pool.query("UPDATE bot_instances SET status = 'stopped'");
  const free = await runtime.startShadow(1, { versionId: 1, config: { ...config, feeBps: 0, slippageBps: 0 }, equityUsd: 1_000 });
  assert.deepEqual(free.shadow.costs, { feeBps: 0, slippageBps: 0 });
});

// ── Revisión 1 ───────────────────────────────────────────────────────────────

test('backtest: cuenta solo la última prueba válida, de 60 días o más y acabada en los últimos 30', { skip }, async (t) => {
  const { pool, gates } = await setup(t);
  await backtest(pool);
  assert.equal(gateOf(await evaluate(gates), 'backtest').passed, true);
  // Una posterior que pierde en su tramo reservado: manda la última, no la mejor.
  await backtest(pool, { ops: operations(40, { reservedPnl: -1 }) });
  let gate = gateOf(await evaluate(gates), 'backtest');
  assert.equal(gate.passed, false);
  assert.match(gate.detail, /Cuenta solo la última prueba válida/);
  // Una más corta que 60 días.
  await backtest(pool, { from: TO - (59 * DAY) });
  gate = gateOf(await evaluate(gates), 'backtest');
  assert.equal(gate.passed, false);
  assert.equal(gate.current.periodDays, 59);
  assert.match(gate.detail, /dura 59 días y tiene que durar al menos 60/);
  // Una que acabó hace más de 30 días.
  await backtest(pool, { from: FROM - (30 * DAY), to: TO - (30 * DAY) });
  gate = gateOf(await evaluate(gates), 'backtest');
  assert.equal(gate.passed, false);
  assert.equal(gate.current.ageDays, 35);
  assert.match(gate.detail, /acaba hace 35 días/);
  // Una inválida después no cambia cuál es la última válida.
  await backtest(pool);
  await backtest(pool, { partial: true });
  assert.equal(gateOf(await evaluate(gates), 'backtest').passed, true);
});

test('backtest: el cierre forzado al final del periodo no cuenta', { skip }, async (t) => {
  const { pool, gates } = await setup(t);
  const ops = operations(30);
  ops.at(-1).exits[0].reason = 'end_of_range';
  await backtest(pool, { ops });
  const gate = gateOf(await evaluate(gates), 'backtest');
  assert.equal(gate.passed, false);
  assert.equal(gate.current.trades, 29);
  assert.equal(gate.current.reservedNetPnl, 4);
});

test('sombra: solo cuenta hasta su última vela; parada por error no sigue sumando días', { skip }, async (t) => {
  const { pool, gates } = await setup(t);
  const shadowRepository = require('../src/repositories/shadow-bots.repository');
  // Activa 14 días, pero la última vela que contó fue hace 3 (en espera o atrasada).
  await shadow(pool, { ageMs: 14 * DAY, lastCandleAt: NOW - (3 * DAY) });
  let gate = gateOf(await evaluate(gates), 'shadow');
  assert.equal(gate.passed, false);
  assert.equal(gate.current.days, 11);
  // Cumplió las operaciones el primer día y luego la estrategia la paró.
  const halted = await shadow(pool, { ageMs: 20 * DAY, lastCandleAt: NOW - (19 * DAY) });
  await shadowRepository.halt(1, halted, { error: 'falla', now: NOW - (19 * DAY) });
  const { rows: [row] } = await pool.query('SELECT status, shadow_state_json FROM bot_instances WHERE id = $1', [halted]);
  assert.equal(row.status, 'error');
  assert.equal(Number(row.shadow_state_json.stoppedAt), NOW - (19 * DAY));
  gate = gateOf(await evaluate(gates), 'shadow');
  assert.equal(gate.passed, false);
  assert.equal(gate.current.days, 11, 'la mejor sigue siendo la de 11 días');
});

test('cuenta: no vale si otro bot de esa wallet, parado, aún tiene posición en el activo', { skip }, async (t) => {
  const { pool, gates } = await setup(t);
  // La misma wallet, dada de alta por otra persona, con un bot pausado y su posición.
  await pool.query(`INSERT INTO strategies(id,user_id,name,script_source,default_params_json,created_at,updated_at)
    VALUES (5,2,'Otra','x','{}',1,1)`);
  await pool.query(`INSERT INTO hyperliquid_accounts(id,user_id,alias,address,private_key_encrypted,created_at,updated_at)
    VALUES (5,2,'Misma wallet','${WALLET(1)}','x',1,1)`);
  await pool.query(`INSERT INTO bot_instances (user_id,strategy_id,hyperliquid_account_id,asset,status,managed_position_json,created_at,updated_at)
    VALUES (2,5,5,'BTC','paused','{"side":"long"}',1,1)`);
  let gate = gateOf(await evaluate(gates), 'account');
  assert.equal(gate.passed, false);
  assert.equal(gate.current.heldElsewhere, 1);
  assert.match(gate.detail, /aunque esté parado, aún tiene una posición/);
  assert.match(gate.detail, /está activo en BTC/);
  assert.equal(gateOf(await evaluate(gates, { asset: 'ETH' }), 'account').passed, true);
  // El propio bot que se va a activar no cuenta como otro.
  await pool.query("UPDATE bot_instances SET managed_position_json = NULL WHERE user_id = 2");
  const { rows: [own] } = await pool.query(`INSERT INTO bot_instances (user_id,strategy_id,strategy_version_id,hyperliquid_account_id,asset,status,managed_position_json,created_at,updated_at)
    VALUES (1,1,1,1,'BTC','paused','{"side":"long"}',1,1) RETURNING id`);
  assert.equal(gateOf(await evaluate(gates), 'account').passed, false);
  gate = gateOf(await gates.evaluateGates(1, INPUT, { now: NOW, botId: own.id }), 'account');
  assert.equal(gate.passed, true);
});

// ── Revisión 2 ───────────────────────────────────────────────────────────────

test('backtest: los 60 y 30 días se miden exactos, sin redondear', { skip }, async (t) => {
  const { pool, gates } = await setup(t);
  // 60 días menos una hora: redondeado serían 59,96; menos 5 minutos, 60,00. Ninguna vale.
  await backtest(pool, { from: TO - (60 * DAY) + HOUR });
  let gate = gateOf(await evaluate(gates), 'backtest');
  assert.equal(gate.passed, false);
  assert.match(gate.detail, /tiene que durar al menos 60/);
  await backtest(pool, { from: TO - (60 * DAY) + (5 * 60_000) });
  gate = gateOf(await evaluate(gates), 'backtest');
  assert.equal(gate.current.periodDays, 60);
  assert.equal(gate.passed, false, '59,996 días no son 60');
  // Todas ganan, repartidas por el periodo: también las del tramo reservado.
  const spread = (from, to) => operations(30, { pnl: 1 }).map((op, i) => {
    const time = from + Math.floor(((to - from - HOUR) * i) / 30);
    return { ...op, entry: { ...op.entry, time }, exits: [{ ...op.exits[0], time: time + HOUR }] };
  });
  await backtest(pool, { from: TO - (60 * DAY), ops: spread(TO - (60 * DAY), TO) });
  assert.equal(gateOf(await evaluate(gates), 'backtest').passed, true);
  // Acabada hace 30 días y 5 minutos: redondeado serían 30,00, y no vale.
  const end = NOW - (30 * DAY) - (5 * 60_000);
  await backtest(pool, { from: end - (60 * DAY), to: end });
  gate = gateOf(await evaluate(gates), 'backtest');
  assert.equal(gate.current.ageDays, 30);
  assert.equal(gate.passed, false);
  assert.match(gate.detail, /tiene que acabar en los últimos 30/);
  await backtest(pool, { from: NOW - (90 * DAY), to: NOW - (30 * DAY), ops: spread(NOW - (90 * DAY), NOW - (30 * DAY)) });
  assert.equal(gateOf(await evaluate(gates), 'backtest').passed, true);
});

test('cuenta: no vale si otra persona tiene un bot real activo en esa wallet y activo, aún sin posición', { skip }, async (t) => {
  const { pool, gates } = await setup(t);
  await pool.query(`INSERT INTO strategies(id,user_id,name,script_source,default_params_json,created_at,updated_at)
    VALUES (5,2,'Otra','x','{}',1,1)`);
  // La misma wallet guardada con espacios y en mayúsculas: es la misma.
  await pool.query(`INSERT INTO hyperliquid_accounts(id,user_id,alias,address,private_key_encrypted,created_at,updated_at)
    VALUES (5,2,'Misma wallet','  ${WALLET(1).toUpperCase().replace('0X', '0x')}  ','x',1,1)`);
  await pool.query(`INSERT INTO bot_instances (user_id,strategy_id,hyperliquid_account_id,asset,status,created_at,updated_at)
    VALUES (2,5,5,'BTC','active',1,1)`);
  const gate = gateOf(await evaluate(gates), 'account');
  assert.equal(gate.passed, false);
  assert.equal(gate.current.heldElsewhere, 1);
  assert.match(gate.detail, /está activo en BTC/);
  assert.equal(gateOf(await evaluate(gates, { asset: 'ETH' }), 'account').passed, true);
  // Parado y sin posición ni órdenes, ya no cuenta.
  await pool.query("UPDATE bot_instances SET status = 'stopped' WHERE user_id = 2");
  assert.equal(gateOf(await evaluate(gates), 'account').passed, true);
});

test('borrar al superuser que cambió los requisitos no se impide y deja quién fue', { skip }, async (t) => {
  const { pool } = await setup(t);
  const policy = require('../src/services/lab/lab-policy.service');
  await policy.updatePolicy({ userId: 3, role: 'superuser' }, { shadowMinDays: 20 }, { now: NOW });
  await pool.query('DELETE FROM users WHERE id = 3');
  const { rows: [change] } = await pool.query('SELECT user_id, actor_user_id, actor_username FROM lab_policy_changes');
  assert.deepEqual(change, { user_id: null, actor_user_id: 3, actor_username: 'admin' });
  assert.equal((await policy.getPolicy()).updatedByUserId, null);
  await assert.rejects(pool.query('UPDATE lab_policy_changes SET actor_username = $1', ['otro']), /solo se añaden/);
});

test('backtest: dice cuántas pruebas válidas hay de la versión en ese activo y temporalidad, para ver si se ha repetido', { skip }, async (t) => {
  const { pool, gates } = await setup(t);
  await backtest(pool);
  let gate = gateOf(await evaluate(gates), 'backtest');
  assert.deepEqual([gate.current.validRuns, gate.current.validRunsLast7Days], [1, 0]);
  assert.doesNotMatch(gate.detail, /pruebas válidas de esta versión/);
  await backtest(pool, { createdAt: NOW - DAY });
  await backtest(pool, { createdAt: NOW - (2 * DAY) });
  // Las que no valen no cuentan: otro activo, parcial, sin operaciones guardadas o
  // demasiado corta para reservar el último tramo.
  await backtest(pool, { createdAt: NOW - DAY, asset: 'ETH' });
  await backtest(pool, { createdAt: NOW - DAY, partial: true });
  const pruned = await backtest(pool, { createdAt: NOW - DAY });
  await pool.query('UPDATE experiment_runs SET operations_json = NULL WHERE experiment_id = $1', [pruned]);
  await backtest(pool, { createdAt: NOW - DAY, from: TO - HOUR });
  gate = gateOf(await evaluate(gates), 'backtest');
  assert.deepEqual([gate.current.validRuns, gate.current.validRunsLast7Days], [3, 2]);
  assert.match(gate.detail, /Hay 3 pruebas válidas de esta versión en BTC 1h, 2 de ellas en los últimos 7 días: cuenta solo la última/);
});

test('backtest: los barridos más recientes no tapan la última prueba simple válida', { skip }, async (t) => {
  const { pool, gates } = await setup(t);
  const single = await backtest(pool);
  // Más pruebas de barrido que las que se miran: ninguna cuenta ni desplaza a la simple.
  for (let i = 0; i < 55; i += 1) await backtest(pool, { kind: 'sweep', params: { rapida: i } });
  const gate = gateOf(await evaluate(gates), 'backtest');
  assert.equal(gate.passed, true);
  const { rows: [run] } = await pool.query('SELECT id FROM experiment_runs WHERE experiment_id = $1', [single]);
  assert.equal(gate.current.runId, run.id);
  assert.doesNotMatch(gate.detail, /barrido/);
});

test('backtest: una versión creada desde un barrido hereda el tramo que reservó, aunque ya existiera', { skip }, async (t) => {
  const { pool, gates } = await setup(t);
  // La combinación rapida=5 del barrido sobre la v1, como versión: una desde el barrido (con
  // padre) y otra igual guardada antes a mano (sin padre: «Crear versión» devuelve esa).
  await pool.query(`INSERT INTO strategy_versions(id,strategy_id,number,parent_version_id,script_source,params_json,contract,content_hash,created_by_user_id,created_at)
    VALUES (4,1,3,1,'x','{"rapida":5}','v2','h4',1,1),(5,1,4,NULL,'x','{"rapida":6}','v2','h5',1,1),
           (6,1,5,NULL,'x','{"rapida":7}','v2','h6',1,1),(7,1,6,1,'y','{"rapida":5}','v2','h7',1,1)`);
  const sweep = await sweepOf(pool)({ reserved: { from: BASE + (1_200 * HOUR), to: TO } });
  for (const [ordinal, rapida] of [[1, 5], [2, 6]]) {
    await pool.query(`INSERT INTO experiment_runs(experiment_id,user_id,ordinal,params_json,from_ms,to_ms,actual_from_ms,actual_to_ms,partial,status,metrics_json,created_at,finished_at)
      VALUES ($1,1,$2,$3,$4,$5,$4,$5,false,'completed','{}',1,1)`, [sweep, ordinal, { rapida }, FROM, TO]);
  }
  // El último 30 % gana 5; en el tramo del barrido, desde la vela 1.200, pierde 5.
  const ops = [...operations(40, { reservedPnl: 1, pnl: -1 }), tradeAt(1_210, -10)];
  for (const versionId of [4, 5, 6, 7]) await backtest(pool, { versionId, ops });
  const backtestOf = async (versionId) => gateOf(await evaluate(gates, { versionId }), 'backtest');
  for (const versionId of [4, 5]) {
    const gate = await backtestOf(versionId);
    assert.deepEqual([gate.passed, gate.current.reservedMarked, gate.current.markedNetPnl], [false, true, -5], `v${versionId}`);
    assert.match(gate.detail, new RegExp(`el tramo que reservó el barrido #${sweep}`));
  }
  // Otra combinación que el barrido no probó, u otro código: no la hereda.
  assert.deepEqual([(await backtestOf(6)).passed, (await backtestOf(6)).current.reservedMarked], [true, false]);
  assert.deepEqual([(await backtestOf(7)).passed, (await backtestOf(7)).current.reservedMarked], [true, false]);
});

test('sombra: archivar (a mano o solo, por pasar de 30 detenidas) solo la oculta; sigue contando para pasar a real', { skip }, async (t) => {
  const { pool, gates } = await setup(t);
  const repository = require('../src/repositories/shadow-bots.repository');
  // La que cumple es la más antigua; luego más de 30 detenidas sin operaciones.
  const evidence = await shadow(pool, { ageMs: 14 * DAY, closed: 10, status: 'stopped', stoppedAt: NOW });
  for (let i = 0; i < 31; i += 1) await shadow(pool, { closed: 0, status: 'stopped', stoppedAt: NOW });
  const last = await shadow(pool, { closed: 0 });
  await repository.stop(1, last, NOW);
  const { rows: [row] } = await pool.query('SELECT archived_at FROM bot_instances WHERE id = $1', [evidence]);
  assert.notEqual(row.archived_at, null, 'la más antigua se archivó sola');
  let gate = gateOf(await evaluate(gates), 'shadow');
  assert.equal(gate.passed, true);
  assert.equal(gate.current.shadowId, evidence);
  assert.deepEqual([gate.current.days, gate.current.closedOperations], [14, 10]);
  // Y archivada a mano, igual.
  await pool.query('UPDATE bot_instances SET archived_at = NULL WHERE id = $1', [evidence]);
  await repository.archive(1, evidence, NOW);
  gate = gateOf(await evaluate(gates), 'shadow');
  assert.equal(gate.passed, true);
});

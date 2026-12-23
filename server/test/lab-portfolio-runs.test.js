/**
 * Carteras de punta a punta: alta por la API, un tramo por activo en la cola (nunca dos
 * a la vez), combinado al terminar el último, recuperación tras un reinicio y fallos.
 * Contra Postgres real (TEST_DATABASE_URL, desechable) con el ejecutor, las velas y el
 * universo de Hyperliquid de mentira.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');

const authService = require('../src/services/auth.service');
const { errorHandler } = require('../src/middleware/errorHandler');
const { AuthError, ValidationError } = require('../src/errors/app-error');
const db = require('../src/db');
const repository = require('../src/repositories/experiments.repository');
const runInputs = require('../src/services/lab/run-inputs.service');
const { createPortfolioRuns } = require('../src/services/lab/portfolio-runs.service');
const labRoutes = require('../src/routes/lab.routes');
const { CONFIG, RESULT, at, fakeWorker, setup, until, untilStatus } = require('./helpers/experiments-lab');

const DATABASE_URL = process.env.TEST_DATABASE_URL;
const skip = !DATABASE_URL && 'TEST_DATABASE_URL no definido';
const PERIOD = { timeframe: '1h', from: CONFIG.from, to: CONFIG.to };
const PORTFOLIO = {
  versionId: 1001,
  kind: 'portfolio',
  config: { ...PERIOD, assets: ['BTC', 'ETH', 'SOL'], sizingMode: 'pct_equity', sizeUsd: 1_000, pctEquity: 50, leverage: 2 },
};

async function serve(t) {
  for (const userId of [1, 2]) labRoutes._createLimiter.resetKey(`lab:${userId}`);
  t.mock.method(authService, 'validateSessionToken', async (token) => {
    if (!/^\d$/.test(token)) throw new AuthError('Sesión inválida');
    return { userId: Number(token), username: `u${token}`, role: 'user', active: true };
  });
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use('/api/lab', labRoutes);
  app.use(errorHandler);
  const server = http.createServer(app);
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  return async (userId, method, path, body) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/lab${path}`, {
      method,
      headers: { authorization: `Bearer ${userId}`, 'content-type': 'application/json' },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    const payload = await response.json();
    return { status: response.status, data: payload.data, code: payload.code, message: payload.error };
  };
}

async function start(t) {
  const pool = await setup(t, DATABASE_URL);
  // El apalancamiento máximo sale del universo de Hyperliquid: aquí, sin red.
  t.mock.method(runInputs, 'loadMaxLeverage', async () => 20);
  return { pool, api: await serve(t) };
}

/**
 * Lo que daría el motor para un tramo: una operación larga de la vela 1 a la 3 que gana
 * `gain` por cada 100 USD, con su curva de PnL.
 */
function legResult(sizeUsd, gain) {
  const pnl = (gain * sizeUsd) / 100;
  return {
    ...RESULT,
    // Lo que guarda cada tramo al correr: el apalancamiento máximo con que se combinará.
    metrics: { netPnl: pnl, trades: 1, inputs: { maxLeverage: 20 } },
    operations: [{
      id: 'pos-1', side: 'long', entry: { time: at(1_001), price: 100, reason: null }, exits: [{ time: at(1_003), price: 100 + gain, qty: sizeUsd / 100, reason: 'signal', pnl }],
      qty: sizeUsd / 100, stop: [], takeProfit: [], fees: 0, funding: 0, pnl, status: 'closed',
    }],
    equitySeries: [0, 1, 2, 3, 4].map((i) => ({ time: at(1_000 + i), value: i >= 3 ? pnl : i === 2 ? pnl / 2 : 0 })),
  };
}
const GAINS = { BTC: 10, ETH: -5, SOL: 20 };

test('alta: un tramo por activo con su configuración y tamaño de referencia; cuenta como un experimento', { skip }, async (t) => {
  const { api } = await start(t);
  const created = await api(1, 'POST', '/experiments', { ...PORTFOLIO, config: { ...PORTFOLIO.config, maxOpenTrades: 3, maxRiskTrades: 2 } });
  assert.equal(created.status, 201, created.message);
  assert.equal(created.data.kind, 'portfolio');
  assert.deepEqual(created.data.config.assets, ['BTC', 'ETH', 'SOL']);
  assert.deepEqual(
    [created.data.config.sizingMode, created.data.config.marginMode, created.data.config.maxOpenTrades, created.data.config.maxRiskTrades],
    ['pct_equity', 'cross', 3, 2],
  );
  assert.equal(created.data.portfolio, null);
  const { data } = await api(1, 'GET', `/experiments/${created.data.id}`);
  assert.deepEqual(data.runs.map(({ asset, status }) => [asset, status]), [['BTC', 'pending'], ['ETH', 'pending'], ['SOL', 'pending']]);
  const run = await api(1, 'GET', `/runs/${data.runs[1].id}`);
  // 50 % de 1.000: cada tramo corre con 500 USD fijos.
  assert.deepEqual(
    [run.data.config.asset, run.data.config.sizingMode, run.data.config.sizeUsd, run.data.config.assets],
    ['ETH', 'usd', 500, undefined],
  );
  const { rows: [{ count }] } = await db.query("SELECT count(*)::int FROM experiments WHERE kind = 'portfolio'");
  assert.equal(count, 1);
});

test('rechaza lo que no vale, en español y diciendo qué cabe', { skip }, async (t) => {
  const { api } = await start(t);
  const ask = (config, extra = {}) => api(1, 'POST', '/experiments', { ...PORTFOLIO, ...extra, config: { ...PORTFOLIO.config, ...config } });
  const cases = [
    [{ assets: ['BTC'] }, /de 2 a 12 activos/],
    [{ assets: Array.from({ length: 13 }, (_, i) => `A${i}`) }, /12 activos como máximo/],
    [{ assets: ['BTC', 'BTC'] }, /BTC está repetido/],
    [{ marginMode: 'isolated' }, /solo admite cross/],
    [{ sizingMode: 'usd', sizeUsd: 100 }, /capital inicial de la cuenta/],
    [{ accountUsd: 1_000 }, /solo vale con valor fijo/],
    [{ maxOpenTrades: 2, maxRiskTrades: 3 }, /no puede ser mayor que maxOpenTrades/],
    [{ maxOpenTrades: 0 }, /entero entre 1 y 12/],
    [{ asset: 'BTC' }, /los activos van en assets/],
    [{ from: CONFIG.to - (10_000 * 3_600_000) }, /la cartera suma 30000 velas \(3 activos × 10000\) y el máximo es 20000: con este periodo caben 2 activos, o cada activo admite 6666 velas/],
  ];
  for (const [config, message] of cases) {
    const { status, code, message: text } = await ask(config);
    assert.deepEqual([status, code], [400, 'VALIDATION_ERROR'], JSON.stringify(config));
    assert.match(text, message);
  }
  const single = await api(1, 'POST', '/experiments', { versionId: 1001, config: { ...PERIOD, asset: 'BTC', assets: ['BTC', 'ETH'] } });
  assert.match(single.message, /assets: solo vale en una cartera/);
  const sweep = await ask({}, { ranges: { period: { values: [1, 2] } } });
  assert.match(sweep.message, /no admite ranges/);
  const { rows: [{ count }] } = await db.query('SELECT count(*)::int FROM experiments');
  assert.equal(count, 0);
});

test('los tramos van de uno en uno, y al terminar el último se guarda el combinado', { skip }, async (t) => {
  const { api } = await start(t);
  const { worker, sim } = fakeWorker(t); // con dos huecos: aun así, uno solo para la cartera
  let running = 0;
  let maxRunning = 0;
  sim.run = async ({ config }) => {
    running += 1;
    maxRunning = Math.max(maxRunning, running);
    await new Promise((resolve) => { setTimeout(resolve, 20); });
    running -= 1;
    return legResult(config.sizeUsd, GAINS[config.asset]);
  };
  const { data: { id } } = await api(1, 'POST', '/experiments', PORTFOLIO);
  worker.start();
  await untilStatus(1, id, 'completed');
  assert.equal(maxRunning, 1);
  assert.deepEqual(sim.calls.map(({ config }) => config.asset), ['BTC', 'ETH', 'SOL']);

  const { data } = await api(1, 'GET', `/experiments/${id}`);
  const { portfolio } = data;
  // Las tres a la vez, con el 50 % de 1.000 cada una: a 2x cabe todo (750 de margen).
  assert.deepEqual(portfolio.assets.map(({ asset, netPnl }) => [asset, netPnl]), [['BTC', 50], ['ETH', -25], ['SOL', 100]]);
  assert.equal(portfolio.account.finalUsd, 1_125);
  assert.equal(portfolio.metrics.trades, 3);
  assert.equal(portfolio.account.maxOpenPositions, 3);
  // El avance, ya contado: activos terminados de los que tiene.
  assert.deepEqual(data.progress, { done: 3, total: 3, failedAsset: null });
  const list = await api(1, 'GET', '/experiments');
  assert.deepEqual(list.data.items.find((item) => item.id === id).progress, { done: 3, total: 3, failedAsset: null });
  assert.doesNotMatch(JSON.stringify(data), /equitySeries/, 'la curva no va con el experimento');
  const detail = await api(1, 'GET', `/experiments/${id}/portfolio`);
  assert.equal(detail.status, 200);
  assert.deepEqual(detail.data.operations.map(({ asset }) => asset), ['BTC', 'ETH', 'SOL']);
  assert.equal(detail.data.equitySeries.at(-1).value, 1_125);
  assert.ok(sim.events.some(({ id: eventId, status }) => eventId === id && status === 'completed'));
  // A otro usuario no le existe.
  assert.equal((await api(2, 'GET', `/experiments/${id}/portfolio`)).status, 404);
});

test('si un tramo falla, la cartera falla con su activo y lo pendiente no se calcula', { skip }, async (t) => {
  const { api } = await start(t);
  const { worker, sim } = fakeWorker(t);
  sim.run = async ({ config }) => {
    if (config.asset === 'ETH') throw new ValidationError('La estrategia falló en la vela 3');
    return legResult(config.sizeUsd, 1);
  };
  const { data: { id } } = await api(1, 'POST', '/experiments', PORTFOLIO);
  worker.start();
  await untilStatus(1, id, 'failed');
  const { data } = await api(1, 'GET', `/experiments/${id}`);
  assert.deepEqual(data.runs.map(({ asset, status }) => [asset, status]), [['BTC', 'completed'], ['ETH', 'failed'], ['SOL', 'cancelled']]);
  assert.match(data.runs[1].error.message, /vela 3/);
  assert.equal(data.portfolio, null);
  assert.deepEqual(data.progress, { done: 1, total: 3, failedAsset: 'ETH' });
  assert.deepEqual(sim.calls.map(({ config }) => config.asset), ['BTC', 'ETH']);
});

test('tras un reinicio entre el último tramo y el combinado, se calcula al volver; repetirlo no cambia nada', { skip }, async (t) => {
  const { api, pool } = await start(t);
  const { data: { id } } = await api(1, 'POST', '/experiments', PORTFOLIO);
  // Los tramos terminan sin que nadie calcule el combinado: el proceso «se cayó».
  for (let i = 0; i < 3; i += 1) {
    const run = await repository.claimNextRun();
    const { rows: [{ id: candleSetId }] } = await pool.query(`INSERT INTO candle_sets(fingerprint,asset,timeframe,datasource,from_ms,to_ms,candle_count,created_at,last_used_at)
      VALUES ($1,$2,'1h','hyperliquid',1,2,1,1,1) RETURNING id`, [`h-${run.id}`, run.config.asset]);
    await repository.finishRun(run.id, run.leaseToken, {
      ...legResult(run.config.sizeUsd, GAINS[run.config.asset]), status: 'completed', candleSetId, actualFrom: run.from, actualTo: run.to, partial: false,
    });
  }
  assert.equal((await repository.getExperiment(1, id)).status, 'running', 'sin combinado no está terminada');
  const { worker } = fakeWorker(t);
  worker.start();
  await untilStatus(1, id, 'completed');
  const read = async () => (await pool.query('SELECT portfolio_json, portfolio_detail_json, finished_at FROM experiments WHERE id = $1', [id])).rows[0];
  const first = await read();
  // Calcularlo otra vez da lo mismo byte a byte, y no se vuelve a guardar.
  const portfolios = createPortfolioRuns({ logger: { warn() {}, info() {}, error() {} }, events: { publish() {} } });
  assert.equal(await portfolios.combine(id), 'waiting');
  assert.deepEqual(await read(), first);
  await pool.query("UPDATE experiments SET status = 'running', portfolio_json = NULL, portfolio_detail_json = NULL WHERE id = $1", [id]);
  assert.equal(await portfolios.combine(id), 'saved');
  const again = await read();
  assert.equal(JSON.stringify(again.portfolio_json), JSON.stringify(first.portfolio_json));
  assert.equal(JSON.stringify(again.portfolio_detail_json), JSON.stringify(first.portfolio_detail_json));
});

test('una cartera con velas de otra fuente: el tope es el del mismo par en Hyperliquid o, sin él, el apalancamiento pedido', { skip }, async (t) => {
  const { api } = await start(t);
  const caps = { BTC: 40, ETH: 25 };
  runInputs.loadMaxLeverage.mock.mockImplementation(async (asset) => caps[asset]);
  const { worker, sim } = fakeWorker(t);
  sim.run = async ({ config }) => legResult(config.sizeUsd, 10);
  worker.start();
  const launch = async (config) => {
    const { status, data, message } = await api(1, 'POST', '/experiments', { ...PORTFOLIO, config: { ...PORTFOLIO.config, ...config } });
    assert.equal(status, 201, message);
    await untilStatus(1, data.id, 'completed');
    return (await api(1, 'GET', `/experiments/${data.id}`)).data;
  };
  // Binance no distingue mayúsculas: se guardan siempre igual. Su tope, el del perpetuo del mismo par.
  const binance = await launch({ datasource: 'binance', assets: ['btcusdt', 'ETHUSDT'] });
  assert.equal(binance.config.datasource, 'binance');
  assert.deepEqual(binance.portfolio.assets.map(({ asset, maxLeverage }) => [asset, maxLeverage]), [['BTCUSDT', 40], ['ETHUSDT', 25]]);
  assert.deepEqual(binance.runs.map(({ asset }) => asset), ['BTCUSDT', 'ETHUSDT']);
  assert.deepEqual(runInputs.loadMaxLeverage.mock.calls.map(({ arguments: [asset] }) => asset), ['BTC', 'ETH']);
  // Un índice y un futuro de Yahoo no tienen perpetuo: no se pregunta a Hyperliquid y vale el apalancamiento pedido (2x).
  const yahoo = await launch({ datasource: 'yahoo', assets: ['^NDX', 'GC=F'] });
  assert.deepEqual(yahoo.portfolio.assets.map(({ asset, maxLeverage }) => [asset, maxLeverage]), [['^NDX', 2], ['GC=F', 2]]);
  assert.equal(runInputs.loadMaxLeverage.mock.callCount(), 2);
  assert.equal(yahoo.portfolio.notices.some(({ code }) => code === 'leverage_capped'), false);
});

test('cada tramo guarda su apalancamiento máximo y el combinado no llama a Hyperliquid', { skip }, async (t) => {
  const { api } = await start(t);
  const caps = { BTC: 40, ETH: 25, SOL: 10 };
  runInputs.loadMaxLeverage.mock.mockImplementation(async (asset) => caps[asset]);
  const { worker, sim } = fakeWorker(t);
  sim.run = async ({ config }) => legResult(config.sizeUsd, GAINS[config.asset]);
  const { data: { id } } = await api(1, 'POST', '/experiments', PORTFOLIO);
  worker.start();
  await untilStatus(1, id, 'completed');
  // Una vez por tramo, al correrlo; el combinado ya no pregunta (serían 6).
  assert.equal(runInputs.loadMaxLeverage.mock.callCount(), 3);
  assert.ok(runInputs.loadMaxLeverage.mock.calls.every(({ arguments: [, turn] }) => turn.lane === 'batch'));
  const { data } = await api(1, 'GET', `/experiments/${id}`);
  assert.deepEqual(data.portfolio.assets.map(({ asset, maxLeverage }) => [asset, maxLeverage]), [['BTC', 40], ['ETH', 25], ['SOL', 10]]);
  const run = await api(1, 'GET', `/runs/${data.runs[0].id}`);
  assert.equal(run.data.inputs.maxLeverage, 40);
});

test('un activo sin apalancamiento en Hyperliquid termina su prueba y la cartera falla diciendo cuál', { skip }, async (t) => {
  const { api } = await start(t);
  runInputs.loadMaxLeverage.mock.mockImplementation(async (asset) => {
    if (asset === 'SOL') throw new ValidationError('Hyperliquid no da el apalancamiento máximo de SOL');
    return 20;
  });
  const { worker, sim } = fakeWorker(t);
  sim.run = async ({ config }) => legResult(config.sizeUsd, 1);
  const { data: { id } } = await api(1, 'POST', '/experiments', PORTFOLIO);
  worker.start();
  await untilStatus(1, id, 'failed');
  const { data } = await api(1, 'GET', `/experiments/${id}`);
  assert.deepEqual(data.runs.map(({ status }) => status), ['completed', 'completed', 'completed']);
  assert.match(data.portfolio.error.message, /apalancamiento máximo de SOL/);
});

test('sin periodo común, el combinado falla con el activo y sin reintentos', { skip }, async (t) => {
  const { api, pool } = await start(t);
  const { data: { id } } = await api(1, 'POST', '/experiments', PORTFOLIO);
  for (let i = 0; i < 3; i += 1) {
    const run = await repository.claimNextRun();
    const result = legResult(run.config.sizeUsd, 1);
    // SOL solo tiene datos después de los demás.
    if (run.config.asset === 'SOL') result.equitySeries = [{ time: at(1_100), value: 0 }];
    await repository.finishRun(run.id, run.leaseToken, { ...result, status: 'completed', candleSetId: null, actualFrom: run.from, actualTo: run.to, partial: false });
  }
  const portfolios = createPortfolioRuns({ logger: { warn() {}, info() {}, error() {} }, events: { publish() {} } });
  assert.equal(await portfolios.combine(id), 'failed');
  const experiment = await repository.getExperiment(1, id);
  assert.equal(experiment.status, 'failed');
  assert.match(experiment.portfolio.error.message, /SOL/);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM experiments WHERE portfolio_detail_json IS NOT NULL')).rows[0].n, 0);
});

test('un fallo que se repite no se reintenta para siempre: tras los intentos, la cartera falla con el motivo', { skip }, async (t) => {
  const { api } = await start(t);
  const { data: { id } } = await api(1, 'POST', '/experiments', PORTFOLIO);
  for (let i = 0; i < 3; i += 1) {
    const run = await repository.claimNextRun();
    await repository.finishRun(run.id, run.leaseToken, { ...legResult(run.config.sizeUsd, 1), status: 'completed', candleSetId: null, actualFrom: run.from, actualTo: run.to, partial: false });
  }
  const { ExternalServiceError } = require('../src/errors/app-error');
  let failure = new ExternalServiceError('servicio caído');
  const versions = { getVersion: async () => { throw failure; } };
  const portfolios = createPortfolioRuns({ logger: { warn() {}, info() {}, error() {} }, events: { publish() {} }, versions, maxRetries: 3 });
  // Todo fallo pasajero cuenta, también uno conocido: como mucho 3 intentos.
  assert.equal(await portfolios.combine(id), 'retry');
  failure = new TypeError('datos rotos');
  assert.equal(await portfolios.combine(id), 'retry');
  assert.equal(await portfolios.combine(id), 'failed');
  const experiment = await repository.getExperiment(1, id);
  assert.equal(experiment.status, 'failed');
  assert.match(experiment.portfolio.error.message, /3 intentos.*datos rotos/);
});

test('«Calcular de nuevo» con todos sus activos terminados vuelve a combinar sin repetir ninguna prueba', { skip }, async (t) => {
  const { api } = await start(t);
  const { worker, sim } = fakeWorker(t);
  sim.run = async ({ config }) => legResult(config.sizeUsd, GAINS[config.asset]);
  const { data: { id } } = await api(1, 'POST', '/experiments', PORTFOLIO);
  worker.start();
  await untilStatus(1, id, 'completed');
  const runs = sim.calls.length;
  const { rows: [{ count: legs }] } = await db.query('SELECT count(*)::int FROM experiment_runs WHERE experiment_id = $1', [id]);
  // Como si el combinado hubiera fallado tras sus intentos.
  await db.query(`UPDATE experiments SET status = 'failed', portfolio_json = '{"error":{"code":"PORTFOLIO_FAILED","message":"x"}}'::jsonb, portfolio_detail_json = NULL WHERE id = $1`, [id]);
  const again = await api(1, 'POST', `/experiments/${id}/recombine`);
  assert.equal(again.status, 200, again.message);
  assert.equal(again.data.status, 'completed');
  assert.equal(again.data.portfolio.account.finalUsd, 1_125);
  assert.equal(sim.calls.length, runs, 'ninguna prueba por activo se repite');
  const { rows: [{ count: after }] } = await db.query('SELECT count(*)::int FROM experiment_runs WHERE experiment_id = $1', [id]);
  assert.equal(after, legs);
  assert.equal((await api(1, 'GET', `/experiments/${id}/portfolio`)).status, 200);
  // A otro usuario no le existe; repetirlo da lo mismo.
  assert.equal((await api(2, 'POST', `/experiments/${id}/recombine`)).status, 404);
  const twice = await api(1, 'POST', `/experiments/${id}/recombine`);
  assert.equal(JSON.stringify(twice.data.portfolio), JSON.stringify(again.data.portfolio));
});

test('«Calcular de nuevo» por la vía corta no vale si falta algún activo, ni en otra prueba', { skip }, async (t) => {
  const { api } = await start(t);
  const { worker, sim } = fakeWorker(t);
  sim.run = async ({ config }) => {
    if (config.asset === 'ETH') throw new ValidationError('La estrategia falló en la vela 3');
    return legResult(config.sizeUsd, 1);
  };
  const { data: { id } } = await api(1, 'POST', '/experiments', PORTFOLIO);
  worker.start();
  await untilStatus(1, id, 'failed');
  const refused = await api(1, 'POST', `/experiments/${id}/recombine`);
  assert.deepEqual([refused.status, refused.code], [409, 'PORTFOLIO_LEGS_INCOMPLETE']);
  assert.match(refused.message, /ETH/);
  assert.equal((await repository.getExperiment(1, id)).status, 'failed');
  const single = await api(1, 'POST', '/experiments', { versionId: 1001, config: { ...PERIOD, asset: 'BTC' } });
  const notPortfolio = await api(1, 'POST', `/experiments/${single.data.id}/recombine`);
  assert.equal(notPortfolio.status, 400);
});

test('«Calcular de nuevo» con un activo podado por la retención no toca el resultado, y relanzarla repite solo ese activo', { skip }, async (t) => {
  const { api } = await start(t);
  const { worker, sim } = fakeWorker(t);
  // Como el motor de verdad: sin `inputs` en las métricas (los pone el trabajador, con la huella que permite reutilizar).
  sim.run = async ({ config }) => {
    const { metrics: { inputs: _inputs, ...metrics }, ...result } = legResult(config.sizeUsd, GAINS[config.asset]);
    return { ...result, metrics };
  };
  const { data: { id } } = await api(1, 'POST', '/experiments', PORTFOLIO);
  worker.start();
  await untilStatus(1, id, 'completed');
  const read = async () => (await db.query('SELECT status, portfolio_json, portfolio_detail_json, finished_at FROM experiments WHERE id = $1', [id])).rows[0];
  const stored = await read();
  // La retención vacía las operaciones y la curva de BTC; la prueba sigue «completed».
  await db.query("UPDATE experiment_runs SET operations_json = NULL, equity_json = NULL WHERE experiment_id = $1 AND run_config_json->>'asset' = 'BTC'", [id]);
  const refused = await api(1, 'POST', `/experiments/${id}/recombine`);
  assert.deepEqual([refused.status, refused.code], [409, 'PORTFOLIO_LEGS_INCOMPLETE']);
  assert.match(refused.message, /BTC: su prueba ya no tiene detalle guardado/);
  assert.deepEqual(await read(), stored, 'el resultado guardado sigue intacto');
  // Lo que hace el cliente entonces: lanzarla otra vez sin repeat. BTC se repite (no se reutiliza vacía); los demás, no.
  const before = sim.calls.length;
  const { data: experiment } = await api(1, 'GET', `/experiments/${id}`);
  const again = await api(1, 'POST', '/experiments', { ...PORTFOLIO, params: experiment.runs[0].params });
  assert.equal(again.status, 201, again.message);
  await untilStatus(1, again.data.id, 'completed');
  assert.deepEqual(sim.calls.slice(before).map(({ config }) => config.asset), ['BTC']);
  const { data: relaunched } = await api(1, 'GET', `/experiments/${again.data.id}`);
  assert.equal(relaunched.portfolio.account.finalUsd, 1_125);
});

test('«Calcular de nuevo» que no puede combinar deja el resultado anterior como estaba', { skip }, async (t) => {
  const { api } = await start(t);
  const { worker, sim } = fakeWorker(t);
  sim.run = async ({ config }) => legResult(config.sizeUsd, GAINS[config.asset]);
  const { data: { id } } = await api(1, 'POST', '/experiments', PORTFOLIO);
  worker.start();
  await untilStatus(1, id, 'completed');
  const read = async () => (await db.query('SELECT status, portfolio_json, portfolio_detail_json, finished_at FROM experiments WHERE id = $1', [id])).rows[0];
  const stored = await read();
  // Un dato que hace fallar el combinado: falta el apalancamiento máximo guardado de SOL.
  await db.query("UPDATE experiment_runs SET metrics_json = metrics_json #- '{inputs,maxLeverage}' WHERE experiment_id = $1 AND run_config_json->>'asset' = 'SOL'", [id]);
  const failed = await api(1, 'POST', `/experiments/${id}/recombine`);
  assert.deepEqual([failed.status, failed.code], [400, 'VALIDATION_ERROR']);
  assert.match(failed.message, /apalancamiento máximo de SOL/);
  assert.deepEqual(await read(), stored);
  assert.equal((await api(1, 'GET', `/experiments/${id}/portfolio`)).status, 200);
});

test('una prueba de un activo sigue igual: termina sola y sin campos de cartera', { skip }, async (t) => {
  const { api } = await start(t);
  const { worker } = fakeWorker(t);
  const { data: { id } } = await api(1, 'POST', '/experiments', { versionId: 1001, config: { ...PERIOD, asset: 'BTC' } });
  worker.start();
  await untilStatus(1, id, 'completed');
  const { data } = await api(1, 'GET', `/experiments/${id}`);
  assert.equal('portfolio' in data, false);
  assert.equal('progress' in data, false);
  assert.equal('asset' in data.runs[0], false);
  await until(async () => true);
});

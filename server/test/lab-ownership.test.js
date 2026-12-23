/**
 * Nadie llega a las estrategias, versiones, pruebas ni bots de otro usuario, tampoco un
 * superuser: cada ruta responde 404, igual que con un id que no existe. Las rutas
 * salen de los routers: una nueva sin caso aquí hace fallar la prueba.
 * Contra Postgres desechable (BOTS_TEST_DATABASE_URL), con lo externo simulado.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const jwt = require('jsonwebtoken');

const app = require('../src/app');
const config = require('../src/config');
const authService = require('../src/services/auth.service');
const botRegistry = require('../src/services/bot.registry');
const botsService = require('../src/services/bots.service');
const candleSets = require('../src/services/lab/candle-sets.service');
const experimentsService = require('../src/services/lab/experiments.service');
const liveRequests = require('../src/services/lab/live-requests.service');
const runInputs = require('../src/services/lab/run-inputs.service');
const simulation = require('../src/services/lab/simulation.service');
const versionsService = require('../src/services/lab/strategy-versions.service');
const { SOURCE, setupLab } = require('./helpers/bot-lab');

const DATABASE_URL = process.env.BOTS_TEST_DATABASE_URL;
const skip = !DATABASE_URL && 'BOTS_TEST_DATABASE_URL no definido';

const ROUTERS = {
  '/strategies': require('../src/routes/strategies.routes'),
  '/bots': require('../src/routes/bots.routes'),
  '/backtesting': require('../src/routes/backtesting.routes'),
  '/indicators': require('../src/routes/indicators.routes'),
  '/lab': require('../src/routes/lab.routes'),
};

const BOT = { accountId: 1, asset: 'BTC', timeframe: '1h', sizeUsd: 100, leverage: 1, params: {} };
const RUN_CONFIG = { asset: 'BTC', timeframe: '1h', from: Date.UTC(2025, 0, 1), to: Date.UTC(2025, 0, 5) };
const decide = (versionId, experimentIds = []) => ({ versionId, decision: 'continuar', reason: 'porque sí', experimentIds });
const DRAFT = { name: 'Cambiada', scriptSource: SOURCE };

/**
 * Qué se pide en cada ruta, dados los ids de otro usuario. `status` distinto de 404:
 *   'list'  no lleva id; no debe salir nada ajeno
 *   'body'  el id ajeno va en el cuerpo: se rechaza igual que uno que no existe
 * Las del dueño se piden en este orden: archivar va al final.
 */
const CASES = {
  'GET /strategies/': { kind: 'list' },
  'GET /strategies/:id': { path: ({ strategy }) => `/strategies/${strategy}` },
  'GET /strategies/versions/:versionId': { path: ({ version }) => `/strategies/versions/${version}` },
  'GET /strategies/versions/:a/diff/:b': [
    { path: ({ version, version2 }) => `/strategies/versions/${version}/diff/${version2}` },
    { path: ({ version }) => `/strategies/versions/${version}/diff/OWN`, owner: false },
    { path: ({ version }) => `/strategies/versions/OWN/diff/${version}`, owner: false },
  ],
  'GET /strategies/:id/versions': { path: ({ strategy }) => `/strategies/${strategy}/versions` },
  'GET /bots/': { kind: 'list' },
  // Solo el interruptor de la ejecución nueva: no es de nadie.
  'GET /bots/config': { kind: 'list' },
  'GET /bots/:id': { path: ({ bot }) => `/bots/${bot}` },
  'GET /bots/:id/runs': { path: ({ bot }) => `/bots/${bot}/runs` },
  'GET /bots/:id/operations': [
    { path: ({ bot }) => `/bots/${bot}/operations` },
    { path: ({ shadow }) => `/bots/${shadow}/operations` },
  ],
  'GET /indicators/': { kind: 'list' },
  'GET /lab/experiments': { kind: 'list' },
  'GET /lab/experiments/:id': { path: ({ experiment }) => `/lab/experiments/${experiment}` },
  'GET /lab/experiments/:id/portfolio': { path: ({ portfolio }) => `/lab/experiments/${portfolio}/portfolio` },
  'GET /lab/runs/:id': { path: ({ run }) => `/lab/runs/${run}` },
  'POST /lab/runs/:id/version': { path: ({ run }) => `/lab/runs/${run}/version` },
  'GET /lab/versions/:id/sweep': { path: ({ version }) => `/lab/versions/${version}/sweep` },
  'GET /lab/strategies/:id/decisions': { path: ({ strategy }) => `/lab/strategies/${strategy}/decisions` },

  'POST /strategies/': { kind: 'own', body: () => DRAFT },
  'POST /strategies/validate-draft': { path: () => '/strategies/validate-draft', body: ({ strategy }) => ({ strategyId: strategy, draftStrategy: DRAFT }) },
  'POST /strategies/:id/versions': [
    { path: ({ strategy }) => `/strategies/${strategy}/versions`, body: () => ({ changeNote: 'ajena' }) },
    { kind: 'body', path: () => '/strategies/OWN_STRATEGY/versions', body: ({ version }) => ({ parentVersionId: version }) },
  ],
  'PUT /strategies/:id': { path: ({ strategy }) => `/strategies/${strategy}`, body: () => DRAFT },
  'POST /strategies/:id/validate': { path: ({ strategy }) => `/strategies/${strategy}/validate`, body: () => ({}) },
  'POST /strategies/:id/backtest': { path: ({ strategy }) => `/strategies/${strategy}/backtest`, body: () => ({}) },
  'POST /backtesting/simulate': { path: () => '/backtesting/simulate', body: ({ strategy }) => ({ strategyId: strategy }) },
  'POST /indicators/': { kind: 'own', body: () => ({ name: 'Nuevo', scriptSource: 'module.exports.compute = (x) => x;' }) },
  'PUT /indicators/:id': { path: ({ indicator }) => `/indicators/${indicator}`, body: () => ({ name: 'Cambiado' }) },
  'DELETE /indicators/:id': { path: ({ indicator }) => `/indicators/${indicator}` },

  'POST /lab/experiments': [
    { path: () => '/lab/experiments', body: ({ version }) => ({ versionId: version, config: RUN_CONFIG }) },
    { path: () => '/lab/experiments', body: ({ strategy }) => ({ strategyId: strategy, config: RUN_CONFIG }) },
  ],
  'POST /lab/runs/compare': [
    { path: () => '/lab/runs/compare', body: ({ run, run2 }) => ({ runIds: [run, run2] }) },
    { path: () => '/lab/runs/compare', body: ({ run, own }) => ({ runIds: [own.run, run] }), owner: false },
  ],
  'POST /lab/strategies/:id/decisions': [
    { path: ({ strategy }) => `/lab/strategies/${strategy}/decisions`, body: ({ version, experiment }) => decide(version, [experiment]) },
    { path: ({ strategy }) => `/lab/strategies/${strategy}/decisions`, body: ({ own }) => decide(own.version), owner: false },
    { path: () => '/lab/strategies/OWN_STRATEGY/decisions', body: ({ version }) => decide(version), owner: false },
    { path: () => '/lab/strategies/OWN_STRATEGY/decisions', body: ({ own, experiment }) => decide(own.version, [experiment]), owner: false },
  ],
  'POST /lab/simulate': { path: () => '/lab/simulate', body: ({ version }) => ({ versionId: version, config: { ...RUN_CONFIG, datasource: 'binance' } }) },
  'GET /lab/policy': { kind: 'list' },
  // Los requisitos no son de nadie: los cambia solo un superuser (lab-gates.test.js).
  'PUT /lab/policy': { kind: 'own', body: () => ({ shadowMinDays: 14 }) },
  'GET /lab/gates': { path: ({ version }) => `/lab/gates?versionId=${version}&asset=BTC&timeframe=1h` },
  'POST /lab/experiments/:id/cancel': { path: ({ experiment }) => `/lab/experiments/${experiment}/cancel` },
  'POST /lab/experiments/:id/recombine': { path: ({ portfolio }) => `/lab/experiments/${portfolio}/recombine` },
  'POST /lab/live-requests': { path: () => '/lab/live-requests', body: ({ shadow }) => ({ shadowId: shadow }) },
  'GET /lab/live-requests': { kind: 'list' },
  'GET /lab/shadows': { kind: 'list' },
  'POST /lab/shadows': {
    path: () => '/lab/shadows',
    body: ({ version }) => ({ versionId: version, config: { asset: 'BTC', timeframe: '1h', sizeUsd: 100 }, equityUsd: 1_000 }),
  },
  'GET /lab/shadows/:id': { path: ({ shadow }) => `/lab/shadows/${shadow}` },
  'POST /lab/shadows/:id/stop': { path: ({ shadow }) => `/lab/shadows/${shadow}/stop` },
  'POST /lab/shadows/:id/archive': { path: ({ shadow }) => `/lab/shadows/${shadow}/archive` },
  'GET /lab/live-requests/:id': { path: ({ liveRequest }) => `/lab/live-requests/${liveRequest}` },
  'POST /lab/live-requests/:id/approve': {
    path: ({ liveRequest }) => `/lab/live-requests/${liveRequest}/approve`,
    body: () => ({ accountId: 1, sizeUsd: 100, leverage: 1, maxDailyLossUsd: 10, marginMode: 'cross', stopLossPct: 5, takeProfitPct: null, confirm: true, password: 'pw' }),
  },
  'POST /lab/live-requests/:id/approve-raise': {
    path: ({ raiseRequest }) => `/lab/live-requests/${raiseRequest}/approve-raise`, body: () => ({ confirm: true, password: 'pw' }),
  },
  'POST /lab/bots/:id/raise-requests': { path: ({ bot }) => `/lab/bots/${bot}/raise-requests`, body: () => ({ sizeUsd: 100, leverage: 1, maxDailyLossUsd: 10 }) },
  'POST /lab/live-requests/:id/reject': { path: ({ liveRequest }) => `/lab/live-requests/${liveRequest}/reject`, body: () => ({ reason: 'no la quiero' }) },

  'POST /bots/': [
    { kind: 'body', path: () => '/bots/', body: ({ strategy, own }) => ({ ...BOT, accountId: own.account, strategyId: strategy }) },
    { kind: 'body', path: () => '/bots/', body: ({ account, own }) => ({ ...BOT, accountId: account, strategyId: own.strategy }) },
  ],
  'PUT /bots/:id': [
    { path: ({ bot }) => `/bots/${bot}`, body: () => ({ leverage: 2 }) },
    { kind: 'body', path: () => '/bots/OWN_BOT', body: ({ strategy }) => ({ strategyId: strategy }) },
    { kind: 'body', path: () => '/bots/OWN_BOT', body: ({ account }) => ({ accountId: account }) },
  ],
  'POST /bots/:id/duplicate': { path: ({ bot }) => `/bots/${bot}/duplicate` },
  'POST /bots/:id/update-version': { path: ({ bot }) => `/bots/${bot}/update-version` },
  'POST /bots/:id/activate': { path: ({ bot }) => `/bots/${bot}/activate`, body: () => ({ password: 'pw' }) },
  'POST /bots/:id/pause': { path: ({ bot }) => `/bots/${bot}/pause` },
  'POST /bots/:id/stop': { path: ({ bot }) => `/bots/${bot}/stop` },
  'DELETE /bots/:id': { path: ({ bot }) => `/bots/${bot}` },
  'DELETE /strategies/:id': { path: ({ strategy }) => `/strategies/${strategy}` },
};

/** Las rutas de un router como `MÉTODO /ruta`. Uno anidado no se ve desde aquí: hay que añadirlo a ROUTERS. */
function routesOf(mount, router) {
  return router.stack.flatMap((layer) => {
    assert.notEqual(layer.name, 'router', `${mount} monta otro router: añádelo a ROUTERS`);
    if (!layer.route) return [];
    return Object.keys(layer.route.methods).flatMap((method) => [layer.route.path].flat().map((path) => `${method.toUpperCase()} ${mount}${path}`));
  });
}

test('cada ruta de estrategias, versiones, backtests, indicadores, bots y laboratorio tiene su caso', () => {
  const routes = Object.entries(ROUTERS).flatMap(([mount, router]) => routesOf(mount, router));
  assert.deepEqual(routes.filter((route) => !CASES[route]), [], 'rutas sin caso de propiedad');
  assert.deepEqual(Object.keys(CASES).filter((route) => !routes.includes(route)), [], 'casos de rutas que ya no existen');
});

const TABLES = ['strategies', 'strategy_versions', 'strategy_indicators', 'strategy_backtests', 'bot_instances', 'bot_runs', 'hyperliquid_accounts', 'experiments', 'experiment_runs', 'strategy_decisions', 'live_requests'];
const FOREIGN_TEXT = /Principal|usado|Alfa|hipótesis secreta|"userId":1\b/;

async function setup(t, role) {
  const { pool } = await setupLab(t, DATABASE_URL);
  // Otro usuario por papel: el límite de peticiones de los bots es por usuario.
  const other = role === 'superuser' ? 4 : 2;
  const account = role === 'superuser' ? 4 : 3;
  const strategy = role === 'superuser' ? 4 : 3;
  await pool.query(`
    INSERT INTO users(id,username,password_hash,name,role,created_at,updated_at) VALUES (4,'u4','x','U4','superuser',1,1);
    INSERT INTO hyperliquid_accounts(id,user_id,alias,address,private_key_encrypted,created_at,updated_at)
      SELECT 4, 4, 'Otra', '0x${'4'.repeat(40)}', private_key_encrypted, 1, 1 FROM hyperliquid_accounts WHERE id = 3;
    INSERT INTO strategies(id,user_id,name,script_source,default_params_json,created_at,updated_at)
      SELECT 4, 4, 'Cuarta', script_source, '{}', 1, 1 FROM strategies WHERE id = 3;`);
  const validate = authService.validateSessionToken;
  authService.validateSessionToken = async (token) => {
    const { userId } = jwt.verify(token, config.jwt.secret);
    return { userId, username: `u${userId}`, role: userId === other ? role : 'user', active: true };
  };
  // La contraseña de quien aprueba o activa (middleware/confirm-password.js): «pw».
  t.mock.method(authService, 'confirmPassword', async (_userId, password) => password === 'pw');
  const server = http.createServer(app);
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  t.after(async () => {
    authService.validateSessionToken = validate;
    await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
    await botRegistry.destroyAll();
  });

  const bot = await botsService.createBot(1, { ...BOT, strategyId: 1 });
  await pool.query("INSERT INTO bot_runs(bot_instance_id,user_id,status,action,created_at) VALUES ($1,1,'success','hold',1)", [bot.id]);
  const version2 = await versionsService.saveVersion(1, 1, { paramOverrides: { period: 99 } });
  // Ni red ni ejecutor: aquí solo importa quién llega a pedirlos.
  t.mock.method(candleSets, 'loadCandleSet', async () => ({ id: null, candles: [], fingerprint: 'f' }));
  t.mock.method(simulation, 'simulate', async () => ({ metrics: {}, operations: [], equitySeries: [], overlays: [] }));
  const addTest = async (userId, versionId) => {
    const { id } = await experimentsService.createExperiment(userId, { versionId, config: RUN_CONFIG, hypothesis: userId === 1 ? 'hipótesis secreta' : null });
    return { experiment: id, run: (await experimentsService.getExperiment(userId, id)).runs[0].id };
  };
  const ownBot = await botsService.createBot(other, { ...BOT, accountId: account, strategyId: strategy });
  const { rows: [indicator] } = await pool.query('SELECT id FROM strategy_indicators WHERE user_id = 1 ORDER BY id LIMIT 1');
  const { experiment, run } = await addTest(1, bot.version.id);
  const { run: run2 } = await addTest(1, bot.version.id);
  const own = { account, strategy, version: ownBot.version.id, run: (await addTest(other, ownBot.version.id)).run };
  // Una sombra y su solicitud de paso a real. Aprobar lee el apalancamiento máximo: sin red.
  t.mock.method(runInputs, 'loadMaxLeverage', async () => 20);
  const { rows: [shadowRow] } = await pool.query(`INSERT INTO bot_instances
    (user_id,strategy_id,strategy_version_id,mode,execution_profile,asset,timeframe,status,shadow_equity_usd,shadow_state_json,created_at,updated_at)
    VALUES (1,1,$1,'shadow','parity','BTC','1h','active',1000,'{}',1,1) RETURNING id`, [bot.version.id]);
  const { request: liveRequest } = await liveRequests.proposeLive(1, { shadowId: shadowRow.id });
  // Una de subir los máximos de su bot («Pedir más»).
  const { rows: [raiseRow] } = await pool.query(`INSERT INTO live_requests
    (user_id,shadow_id,strategy_id,strategy_version_id,asset,timeframe,config_json,status,created_at,expires_at,kind,bot_id,shadow_values_json)
    VALUES (1,$1,1,$2,'BTC','1h','{"sizeUsd":100,"leverage":1,"maxDailyLossUsd":10}','pending',$3,$4,'raise',$5,'{}') RETURNING id`,
  [shadowRow.id, bot.version.id, Date.now(), Date.now() + 86_400_000, bot.id]);
  // Una cartera ya combinada (su alta y su cálculo se prueban en lab-portfolio-runs.test.js).
  const { rows: [portfolioRow] } = await pool.query(`INSERT INTO experiments
    (user_id,strategy_id,strategy_version_id,kind,config_json,status,created_at,portfolio_json,portfolio_detail_json)
    VALUES (1,1,$1,'portfolio','{"assets":["BTC","ETH"]}','completed',1,'{}','{"equitySeries":[],"operations":[]}') RETURNING id`, [bot.version.id]);
  const foreign = {
    portfolio: portfolioRow.id,
    strategy: 1, version: bot.version.id, version2: version2.id, bot: bot.id, indicator: indicator.id, account: 1, experiment, run, run2,
    shadow: shadowRow.id, liveRequest: liveRequest.id, raiseRequest: raiseRow.id, own,
  };
  const missing = {
    portfolio: 900013,
    strategy: 900001, version: 900002, version2: 900003, bot: 900004, indicator: 900005, account: 900006, experiment: 900007, run: 900008, run2: 900009,
    shadow: 900010, liveRequest: 900011, raiseRequest: 900012, own,
  };
  // El límite global (100 por minuto y usuario) no es lo que se prueba aquí: hay más
  // de 50 rutas y cada una se pide dos veces.
  const limiter = app._router.stack.find((layer) => typeof layer.handle.resetKey === 'function').handle;
  const request = async (userId, route, item, ids) => {
    limiter.resetKey(`user:${userId}`);
    const [method, pattern] = route.split(' ');
    const path = (item.path ? item.path(ids) : pattern)
      .replace('OWN_STRATEGY', strategy).replace('OWN_BOT', ownBot.id).replace('OWN', ownBot.version.id);
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api${path}`, {
      method,
      headers: { authorization: `Bearer ${jwt.sign({ userId }, config.jwt.secret)}`, 'content-type': 'application/json' },
      ...(item.body && { body: JSON.stringify(item.body(ids)) }),
    });
    const body = await response.json();
    // Fuera lo que cambia en cada petición, y la traza, que no sale en producción.
    delete body.requestId;
    delete body.errorInfo?.requestId;
    delete body.stack;
    return { status: response.status, body };
  };
  const owned = async () => JSON.stringify(await Promise.all(TABLES.map(async (table) => (
    (await pool.query(`SELECT * FROM ${table} WHERE ${table === 'strategy_versions' ? 'strategy_id' : 'user_id'} = 1 ORDER BY id`)).rows
  ))));
  return { other, foreign, missing, request, owned };
}

const entries = Object.entries(CASES).flatMap(([route, items]) => [items].flat().map((item) => [route, item]));

for (const role of ['user', 'superuser']) {
  test(`un ${role} recibe 404 en todo lo de otro usuario, y no cambia nada`, { skip }, async (t) => {
    const s = await setup(t, role);
    const before = await s.owned();
    for (const [route, item] of entries) {
      if (item.kind === 'own') continue;
      const seen = await s.request(s.other, route, item, s.foreign);
      const text = JSON.stringify(seen.body);
      assert.doesNotMatch(text, FOREIGN_TEXT, `${route} enseña algo ajeno`);
      if (item.kind === 'list') {
        assert.equal(seen.status, 200, route);
        continue;
      }
      assert.equal(seen.status, item.kind === 'body' ? 400 : 404, `${route}: ${text}`);
      // Ni siquiera se distingue de uno que no existe.
      assert.deepEqual(seen, await s.request(s.other, route, item, s.missing), route);
    }
    assert.equal(await s.owned(), before, 'las filas del dueño no cambian');
  });
}

test('con los mismos ids, su dueño no recibe 404 en ninguna', { skip }, async (t) => {
  const s = await setup(t, 'user');
  for (const [route, item] of entries) {
    if (item.kind || item.owner === false) continue;
    const { status, body } = await s.request(1, route, item, s.foreign);
    assert.ok(![401, 404, 429].includes(status), `${route}: ${JSON.stringify(body)}`);
    if (route.startsWith('GET')) assert.equal(status, 200, route);
  }
});

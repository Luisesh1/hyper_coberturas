/**
 * Bots fijados a una versión. Lo que toca la base corre solo con
 * BOTS_TEST_DATABASE_URL, contra un Postgres desechable.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const jwt = require('jsonwebtoken');

const config = require('../src/config');
const authService = require('../src/services/auth.service');
const botsService = require('../src/services/bots.service');
const botRegistry = require('../src/services/bot.registry');
const botsRepository = require('../src/repositories/bots.repository');
const indicatorsService = require('../src/services/indicators.service');
const strategiesService = require('../src/services/strategies.service');
const strategyEngine = require('../src/services/strategy-engine.service');
const versions = require('../src/services/lab/strategy-versions.service');
const { BotRuntime } = require('../src/services/bot.service');
const { assertOwnPosition, matchManagedPosition } = require('../src/services/bot-managed-position');
const { loadWalletUsage } = require('../src/services/wallet-purpose/usage');
const { RunnerUnavailableError } = require('../src/errors/app-error');
const { COMPUTE, SOURCE, evaluate, position, setupLab } = require('./helpers/bot-lab');
const { mintWebPerson } = require('../src/services/session-actor');

const DATABASE_URL = process.env.BOTS_TEST_DATABASE_URL;
const skip = !DATABASE_URL && 'BOTS_TEST_DATABASE_URL no definido';

const INPUT = { strategyId: 1, accountId: 1, asset: 'BTC', timeframe: '1h', sizeUsd: 100, leverage: 1, params: { period: 20 } };
const EDITED = evaluate("ctx.indicators.custom('usado', []); return signal.long();");
const rejects = (promise, status, pattern, label) => assert.rejects(promise, (err) => {
  assert.equal(err.status, status, `${label || ''} ${err.stack}`);
  if (pattern) assert.match(err.message, pattern, label);
  return true;
});

/** Runtime cargado de la base, como tras reiniciar el servidor. */
async function load(t, id) {
  const runtime = new BotRuntime(1, await botsRepository.getById(1, id), { tg: null });
  t.after(() => runtime.destroy());
  return runtime;
}

// ── Posición registrada (puro) ───────────────────────────────────────────────

const NOW = 10_000_000;
const OWN = { side: 'long', size: 2, openedAt: 1, entryPrice: 100 };
const at = (side, size, entryPrice = 100) => position(side, size, { entryPrice });

test('la posición registrada sigue a la del exchange y nunca crece ni cambia de dueño', () => {
  const cases = [
    ['sin registro no se adopta nada', null, at('long', 1), null],
    ['igual', OWN, at('long', 2), OWN],
    ['reducida', OWN, at('long', 0.5), { ...OWN, size: 0.5 }],
    ['ampliada a mano', OWN, at('long', 3), OWN],
    ['cerrada fuera', OWN, null, null],
    ['invertida fuera', OWN, at('short', 1), null],
    ['otro precio de entrada no la borra', OWN, at('long', 1, 105), { ...OWN, size: 1 }],
    ['toma el precio del exchange al verla', { ...OWN, entryPrice: null }, at('long', 2, 99.7), { ...OWN, entryPrice: 99.7 }],
    ['recién abierta y aún sin verse', { ...OWN, openedAt: NOW - 1_000 }, null, { ...OWN, openedAt: NOW - 1_000 }],
  ];
  for (const [name, record, seen, expected] of cases) assert.deepEqual(matchManagedPosition(record, seen, NOW), expected, name);
});

test('una entrada sin confirmar solo se convierte en registro si pudo abrir lo que se ve', () => {
  const pending = { side: 'long', size: 2, openedAt: NOW - 1_000, pending: true, requestedSize: 2, referencePrice: 100, midPrice: 100, previous: null };
  const old = { ...pending, openedAt: 1 };
  const own = (size, openedAt) => ({ side: 'long', size, openedAt, entryPrice: 100 });
  assert.deepEqual(matchManagedPosition(pending, at('long', 1.5), NOW), own(1.5, pending.openedAt), 'llenado parcial');
  assert.deepEqual(matchManagedPosition(old, at('long', 2), NOW), own(2, 1));
  assert.deepEqual(matchManagedPosition(pending, null, NOW), pending, 'puede ser una lectura atrasada');
  assert.deepEqual(matchManagedPosition(old, at('long', 2.01), NOW), own(2, 1), 'con un añadido de hasta el 1 %');
  for (const seen of [null, at('short', 1)]) assert.equal(matchManagedPosition(old, seen, NOW), null, JSON.stringify(seen));
  // Puede ser suya o no: ni se adopta ni se olvida.
  for (const seen of [at('long', 3), at('long', 1, 150)]) assert.deepEqual(matchManagedPosition(old, seen, NOW), old);
  const previous = { side: 'short', size: 1, openedAt: 1, entryPrice: 90 };
  assert.deepEqual(matchManagedPosition({ ...old, previous }, at('short', 1, 90), NOW), previous, 'queda la contraria cerrada a medias');
});

test('activar con posición exige la registrada: mismo lado y hasta el 101 %', () => {
  for (const seen of [null, at('long', 2), at('long', 2.02), at('long', 0.1)]) assertOwnPosition(OWN, seen, 'BTC');
  for (const [record, seen] of [
    [null, at('long', 1)], [OWN, at('long', 2.03)], [OWN, at('short', 1)],
    [{ ...OWN, pending: true, previous: null }, at('long', 1)],
  ]) {
    assert.throws(() => assertOwnPosition(record, seen, 'BTC'), { status: 400 });
  }
});

// ── Versión fijada ───────────────────────────────────────────────────────────

test('editar la estrategia o un indicador no cambia lo que ejecuta un bot activo', { skip }, async (t) => {
  const { pool, ex } = await setupLab(t, DATABASE_URL);
  const bot = await botsService.createBot(1, INPUT);
  assert.deepEqual([bot.version.number, bot.hasPendingChanges, bot.params, bot.managedPosition], [1, false, { period: 20 }, null]);
  const runtime = await load(t, bot.id);
  await runtime.activate();
  await runtime.evaluateLatest({ force: true });

  const draftNow = async () => (await botsService.listBots(1))[0].hasPendingChanges;
  await pool.query("UPDATE strategy_indicators SET script_source = 'roto(' WHERE slug = 'usado'");
  assert.equal(await draftNow(), true, 'cambió un indicador que usa');
  await pool.query('UPDATE strategy_indicators SET script_source = $1', [COMPUTE]);
  assert.equal(await draftNow(), false);
  await pool.query("UPDATE strategies SET script_source = $1, default_params_json = '{\"period\":1,\"nuevo\":1}' WHERE id = 1", [EDITED]);
  await pool.query("DELETE FROM strategy_indicators WHERE slug = 'usado'");
  assert.equal(await draftNow(), true);
  assert.equal((await botsService.getBot(1, bot.id)).hasPendingChanges, true);

  await runtime.evaluateLatest({ force: true });
  const restarted = await load(t, bot.id);
  await restarted.evaluateLatest({ force: true });
  assert.equal(ex.evaluated.length, 3);
  for (const call of ex.evaluated) {
    assert.equal(call.source, SOURCE);
    assert.deepEqual(call.context.params, { period: 20, fast: 3 });
    assert.deepEqual(call.customIndicators, [{ slug: 'usado', scriptSource: COMPUTE }]);
  }
});

test('updateBotVersion fija el borrador actual; con el bot activo, con posición o sin poder mirarla no cambia nada', { skip }, async (t) => {
  const { pool, ex } = await setupLab(t, DATABASE_URL);
  const bot = await botsService.createBot(1, INPUT);
  const runtime = await load(t, bot.id);
  await pool.query('UPDATE strategies SET script_source = $1 WHERE id = 1', [EDITED]);
  const update = () => botsService.updateBotVersion(1, bot.id);

  await runtime.activate();
  await rejects(update(), 400, /activo/);
  await runtime.pause();
  ex.positions = [position('long', 1)];
  await rejects(update(), 400, /posición/);
  ex.positions = [];
  ex.down = true;
  await rejects(update(), 409, /comprobar/);
  ex.down = false;
  ex.onValidate = async () => { throw new RunnerUnavailableError(); };
  await rejects(update(), 503);
  ex.onValidate = null;
  assert.equal((await botsService.getBot(1, bot.id)).version.id, bot.version.id);

  const updated = await update();
  assert.deepEqual([updated.version.number, updated.hasPendingChanges, updated.status], [2, false, 'paused']);
  const version = await versions.getVersion(1, updated.version.id);
  assert.deepEqual([version.scriptSource, version.params, version.parentVersionId], [EDITED, { period: 20, fast: 3 }, bot.version.id]);
  assert.equal((await update()).version.id, updated.version.id, 'repetirlo no crea otra');

  // El runtime que ya estaba cargado usa la nueva.
  await runtime.activate();
  await runtime.evaluateLatest({ force: true });
  assert.equal(ex.evaluated.at(-1).source, EDITED);
  await rejects(botsService.updateBotVersion(2, bot.id), 404);
});

test('crear con una versión elegida fija esa, aunque otra pestaña cambie el borrador, y no lo toca', { skip }, async (t) => {
  const { pool, ex } = await setupLab(t, DATABASE_URL);
  const v1 = await versions.saveVersion(1, 1, {});
  await pool.query('UPDATE strategies SET script_source = $1 WHERE id = 1', [EDITED]);
  const draft = async () => (await pool.query('SELECT script_source, default_params_json, updated_at FROM strategies WHERE id = 1')).rows[0];
  const before = await draft();
  // Otra pestaña guarda mientras se comprueba el código.
  ex.onValidate = async ({ source, customIndicators }) => {
    assert.equal(source, SOURCE);
    assert.deepEqual(customIndicators, v1.indicators);
    await pool.query("UPDATE strategy_indicators SET script_source = 'roto('");
  };
  const bot = await botsService.createBot(1, { ...INPUT, params: {}, strategyVersionId: v1.id });
  assert.deepEqual([bot.version, bot.status, bot.hasPendingChanges], [{ id: v1.id, number: 1, contract: 'legacy' }, 'draft', true]);
  assert.deepEqual(await draft(), before);
  assert.equal((await versions.listVersions(1, 1)).length, 1, 'el borrador no se guarda como versión');

  // Con parámetros propios se deriva de la elegida, nunca del borrador.
  ex.onValidate = null;
  const tuned = await botsService.createBot(1, { ...INPUT, params: { period: 20 }, strategyVersionId: String(v1.id) });
  const derived = await versions.getVersion(1, tuned.version.id);
  assert.deepEqual([derived.number, derived.parentVersionId, derived.scriptSource, derived.params], [2, v1.id, SOURCE, { period: 20, fast: 3 }]);
  assert.deepEqual(derived.indicators, v1.indicators);
  const same = await botsService.createBot(1, { ...INPUT, params: { period: 14 }, strategyVersionId: v1.id });
  assert.equal(same.version.id, v1.id, 'los mismos parámetros no crean otra');
});

test('el borrador de una estrategia que creó una aplicación se fija a su nombre, aunque ya no esté conectada', { skip }, async (t) => {
  const { pool } = await setupLab(t, DATABASE_URL);
  await pool.query("INSERT INTO oauth_clients VALUES ('c1','Agente','{http://localhost/callback}',1)");
  await pool.query(`INSERT INTO agent_grants(id,user_id,client_id,client_name,redirect_uri,scopes,resource,created_at,revoked_at,revoked_reason)
    VALUES (7,1,'c1','Agente','http://localhost/callback','{read,research}','http://localhost/mcp',1,2,'user')`);
  await pool.query('UPDATE strategies SET created_by_grant_id = 7 WHERE id = 1');
  assert.equal((await strategiesService.getStrategy(1, 1)).createdByApp, 'Agente');
  const bot = await botsService.createBot(1, { ...INPUT, params: {} });
  assert.equal((await versions.getVersion(1, bot.version.id)).createdByApp, 'Agente', 'el código es de la aplicación, no de quien crea el bot');
  const derived = await botsService.createBot(1, { ...INPUT, params: { period: 40 }, strategyVersionId: bot.version.id });
  assert.notEqual(derived.version.id, bot.version.id);
  assert.equal((await versions.getVersion(1, derived.version.id)).createdByApp, 'Agente', 'otros ajustes no cambian de quién es el código');
  // Lo que guarda la persona desde el Laboratorio sigue siendo suyo.
  await pool.query('UPDATE strategies SET created_by_grant_id = NULL WHERE id = 1');
  const own = await botsService.createBot(1, { ...INPUT, params: { period: 30 } });
  assert.equal((await versions.getVersion(1, own.version.id)).createdByApp, null);
});

test('una versión ajena, de otra estrategia o que no existe no crea ni cambia un bot', { skip }, async (t) => {
  const { pool } = await setupLab(t, DATABASE_URL);
  const [own, other, foreign] = [await versions.saveVersion(1, 1, {}), await versions.saveVersion(1, 2, {}), await versions.saveVersion(2, 3, {})];
  const bot = await botsService.createBot(1, { ...INPUT, params: {}, strategyVersionId: own.id });
  for (const strategyVersionId of [foreign.id, other.id, 999_999, '', 0, 'x', { id: own.id }, [own.id]]) {
    const label = JSON.stringify(strategyVersionId);
    await rejects(botsService.createBot(1, { ...INPUT, strategyVersionId }), 400, /^La versión elegida no es de esta estrategia$/, label);
    await rejects(botsService.updateBotVersion(1, bot.id, { strategyVersionId }), 400, /^La versión elegida no es de esta estrategia$/, label);
  }
  const { rows } = await pool.query('SELECT strategy_version_id FROM bot_instances');
  assert.deepEqual(rows, [{ strategy_version_id: own.id }]);
  // La última comprobación va en la misma transacción que el alta.
  const payload = { ...INPUT, paramsJson: '{}', marginMode: 'cross', size: 1, stopLossPct: null, takeProfitPct: null, status: 'draft', now: 1 };
  await rejects(botsRepository.create(1, { ...payload, strategyVersionId: foreign.id }), 400, /versión/);
});

test('cambiar un bot a una versión elegida no usa el borrador y exige estar parado y sin posición', { skip }, async (t) => {
  const { pool, ex } = await setupLab(t, DATABASE_URL);
  const v1 = await versions.saveVersion(1, 1, {});
  await pool.query('UPDATE strategies SET script_source = $1 WHERE id = 1', [EDITED]);
  const bot = await botsService.createBot(1, { ...INPUT, params: {} });
  assert.equal(bot.version.number, 2);
  const change = () => botsService.updateBotVersion(1, bot.id, { strategyVersionId: v1.id });
  const runtime = await load(t, bot.id);
  await runtime.activate();
  await rejects(change(), 400, /activo/);
  await runtime.pause();
  ex.positions = [position('long', 1)];
  await rejects(change(), 400, /posición/);
  ex.positions = [];
  const changed = await change();
  assert.deepEqual([changed.version, changed.status], [{ id: v1.id, number: 1, contract: 'legacy' }, 'paused']);
  assert.equal((await pool.query('SELECT script_source FROM strategies WHERE id = 1')).rows[0].script_source, EDITED);
  assert.equal((await versions.listVersions(1, 1)).length, 2);
});

test('guardar el borrador con la fecha que se leyó no pisa lo que guardó otra pestaña', { skip }, async (t) => {
  const { pool } = await setupLab(t, DATABASE_URL);
  const opened = await strategiesService.getStrategy(1, 1);
  const first = await strategiesService.updateStrategy(1, 1, { scriptSource: EDITED, expectedUpdatedAt: opened.updatedAt });
  const late = { name: 'Tarde', expectedUpdatedAt: opened.updatedAt };
  await assert.rejects(strategiesService.updateStrategy(1, 1, late), { status: 409, code: 'STRATEGY_CHANGED' });
  assert.equal((await strategiesService.getStrategy(1, 1)).name, 'Principal');
  // Dos a la vez con la misma fecha: solo entra una.
  const results = await Promise.allSettled(['a', 'b'].map((name) => strategiesService.updateStrategy(1, 1, { name, expectedUpdatedAt: first.updatedAt })));
  assert.deepEqual(results.map(({ status }) => status).sort(), ['fulfilled', 'rejected']);
  assert.equal((await strategiesService.updateStrategy(1, 1, { name: 'Sin fecha' })).name, 'Sin fecha');
  await pool.query('UPDATE strategies SET archived_at = 1 WHERE id = 1');
  await rejects(strategiesService.updateStrategy(1, 1, late), 404);
});

test('un indicador guardado con la fecha que se leyó no pisa lo que guardó otra pestaña', { skip }, async (t) => {
  await setupLab(t, DATABASE_URL);
  t.mock.method(strategyEngine, 'validateIndicator', async () => []);
  const read = async () => (await indicatorsService.listIndicators(1)).find(({ slug }) => slug === 'usado');
  const opened = await read();
  const save = (changes) => indicatorsService.updateIndicator(1, opened.id, changes);
  const first = await save({ name: 'Primera', expectedUpdatedAt: opened.updatedAt });
  assert.ok(first.updatedAt > opened.updatedAt);
  const late = { name: 'Tarde', expectedUpdatedAt: opened.updatedAt };
  await assert.rejects(save(late), { status: 409, code: 'INDICATOR_CHANGED' });
  assert.equal((await read()).name, 'Primera');
  // Dos a la vez con la misma fecha: solo entra una.
  const results = await Promise.allSettled(['a', 'b'].map((name) => save({ name, expectedUpdatedAt: first.updatedAt })));
  assert.deepEqual(results.map(({ status }) => status).sort(), ['fulfilled', 'rejected']);
  assert.equal(results.find(({ status }) => status === 'rejected').reason.code, 'INDICATOR_CHANGED');
  assert.equal((await save({ name: 'Sin fecha' })).name, 'Sin fecha');
  await rejects(save({ expectedUpdatedAt: 'ayer' }), 400, /expectedUpdatedAt/);
  await rejects(indicatorsService.updateIndicator(2, opened.id, late), 404);
});

test('un bot guardado con la fecha que se leyó no pisa lo que guardó otra pestaña', { skip }, async (t) => {
  const { botRow } = await setupLab(t, DATABASE_URL);
  const opened = await botsService.createBot(1, INPUT);
  const save = (changes) => botsService.updateBot(1, opened.id, changes);
  await save({ leverage: 3, expectedUpdatedAt: opened.updatedAt });
  await assert.rejects(save({ sizeUsd: 500, expectedUpdatedAt: opened.updatedAt }), { status: 409, code: 'BOT_CHANGED' });
  const row = await botRow(opened.id);
  assert.deepEqual([Number(row.leverage), Number(row.size)], [3, 100]);
  assert.equal((await save({ sizeUsd: 200 })).sizeUsd, 200);
  await rejects(save({ expectedUpdatedAt: 'ayer' }), 400, /expectedUpdatedAt/);
});

test('un bot nace siempre sin activar, pida lo que pida', { skip }, async (t) => {
  await setupLab(t, DATABASE_URL);
  for (const status of ['paused', 'stopped', 'active', 'error', undefined]) {
    assert.equal((await botsService.createBot(1, { ...INPUT, status })).status, 'draft', status);
  }
});

test('editar: los parámetros crean versión con el mismo código; el tamaño no toca la versión ni exige estar sin posición', { skip }, async (t) => {
  const { pool, ex } = await setupLab(t, DATABASE_URL);
  const bot = await botsService.createBot(1, INPUT);
  await pool.query('UPDATE strategies SET script_source = $1 WHERE id = 1', [EDITED]);
  await pool.query(`INSERT INTO strategy_indicators(user_id,name,slug,script_source,created_at,updated_at) VALUES (1,'X','nuevo','x',1,1)`);

  ex.positions = [position('long', 1)];
  const resized = await botsService.updateBot(1, bot.id, { ...INPUT, sizeUsd: 50, timeframe: '15m' });
  assert.deepEqual([resized.version.id, resized.sizeUsd, resized.hasPendingChanges], [bot.version.id, 50, true]);
  for (const change of [{ params: { period: 9 } }, { strategyId: 2 }, { accountId: 2 }, { asset: 'ETH' }, { stopLossPct: 2 }]) {
    await rejects(botsService.updateBot(1, bot.id, { ...INPUT, ...change }), 400, /posición/, JSON.stringify(change));
  }
  ex.positions = [];
  const tuned = await botsService.updateBot(1, bot.id, { ...INPUT, params: { fast: 9 } });
  const version = await versions.getVersion(1, tuned.version.id);
  assert.equal(version.number, 2);
  assert.equal(version.scriptSource, SOURCE, 'el borrador nuevo no entra sin pedirlo');
  assert.deepEqual(version.params, { period: 14, fast: 9 });
  assert.equal(tuned.hasPendingChanges, true);

  const moved = await botsService.updateBot(1, bot.id, { ...INPUT, strategyId: 2, params: {} });
  const other = await versions.getVersion(1, moved.version.id);
  assert.deepEqual([other.strategyId, other.number, moved.hasPendingChanges], [2, 1, false]);
});

test('editar sin posición retira el aviso de SL/TP de la que ya no existe', { skip }, async (t) => {
  const { pool, ex, botRow } = await setupLab(t, DATABASE_URL);
  const bot = await botsService.createBot(1, { ...INPUT, stopLossPct: 2 });
  const context = { stage: 'protection', pendingProtection: { asset: 'BTC', accountId: 1, side: 'long', referencePrice: 100, confirmed: true, since: 1 } };
  await pool.query("UPDATE bot_instances SET status = 'paused', last_error = 'La posición LONG de BTC está abierta sin SL/TP', runtime_context_json = $1, managed_position_json = $2",
    [JSON.stringify(context), JSON.stringify(OWN)]);
  const resized = await botsService.updateBot(1, bot.id, { ...INPUT, stopLossPct: 2, sizeUsd: 70 });
  assert.match(resized.lastError, /sin SL/, 'cambiar el tamaño no lo comprueba');
  assert.deepEqual((await botRow(bot.id)).managed_position_json, OWN);
  const moved = await botsService.updateBot(1, bot.id, { ...INPUT, asset: 'ETH' });
  assert.deepEqual([moved.lastError, moved.runtime.context, moved.managedPosition], [null, { stage: 'protection' }, null]);
  assert.deepEqual(ex.orders, []);
});

test('con posición no se puede poner, cambiar ni quitar el SL o el TP: sus órdenes ya están puestas', { skip }, async (t) => {
  const { pool, ex, botRow } = await setupLab(t, DATABASE_URL);
  const bot = await botsService.createBot(1, { ...INPUT, stopLossPct: 2 });
  const edit = (change) => botsService.updateBot(1, bot.id, { ...INPUT, stopLossPct: 2, takeProfitPct: null, ...change });
  await pool.query("UPDATE bot_instances SET status = 'paused', managed_position_json = $1", [JSON.stringify(OWN)]);
  ex.positions = [at('long', 2)];
  for (const change of [{ stopLossPct: 0.5 }, { stopLossPct: null }, { stopLossPct: '' }, { takeProfitPct: 4 }]) {
    await rejects(edit(change), 400, /SL\/TP.*posición abierta en BTC.*Ciérrala antes/, JSON.stringify(change));
  }
  const row = await botRow(bot.id);
  assert.deepEqual([Number(row.stop_loss_pct), row.take_profit_pct, row.managed_position_json], [2, null, OWN]);
  assert.equal((await edit({ sizeUsd: 70, stopLossPct: '2.0' })).sizeUsd, 70, 'sin tocar el SL se guarda');

  ex.positions = [];
  const changed = await edit({ stopLossPct: null, takeProfitPct: 4 });
  assert.deepEqual([changed.stopLossPct, changed.takeProfitPct, changed.managedPosition], [null, 4, null]);
});

test('lo que no se envía al editar se queda como estaba, también el SL', { skip }, async (t) => {
  await setupLab(t, DATABASE_URL);
  const bot = await botsService.createBot(1, { ...INPUT, stopLossPct: 2, takeProfitPct: 4 });
  const { stopLossPct, takeProfitPct } = await botsService.updateBot(1, bot.id, { leverage: 3 });
  assert.deepEqual([stopLossPct, takeProfitPct], [2, 4]);
});

test('duplicar conserva la versión del original, aunque el borrador haya cambiado', { skip }, async (t) => {
  const { pool } = await setupLab(t, DATABASE_URL);
  const bot = await botsService.createBot(1, INPUT);
  await pool.query('UPDATE strategies SET script_source = $1 WHERE id = 1', [EDITED]);
  const copy = await botsService.duplicateBot(1, bot.id);
  assert.notEqual(copy.id, bot.id);
  assert.deepEqual([copy.version.id, copy.status, copy.managedPosition], [bot.version.id, 'draft', null]);
});

test('una activación que se cuela al editar, o una edición al activar, no deja el bot a medias', { skip }, async (t) => {
  const { pool, ex, botRow } = await setupLab(t, DATABASE_URL);
  const bot = await botsService.createBot(1, INPUT);
  const runtime = await load(t, bot.id);
  await pool.query('UPDATE strategies SET script_source = $1 WHERE id = 1', [EDITED]);

  // Se activa mientras se valida y guarda la versión.
  ex.onValidate = async () => { ex.onValidate = null; await runtime.activate(); };
  await rejects(botsService.updateBotVersion(1, bot.id), 400, /activo/);
  assert.equal((await botRow(bot.id)).strategy_version_id, bot.version.id);

  // Se activa y se pausa: la comprobación de la posición ya no vale.
  await runtime.pause();
  ex.onValidate = async () => { ex.onValidate = null; await runtime.activate(); await runtime.pause(); };
  await rejects(botsService.updateBotVersion(1, bot.id), 409, /cambi/);
  assert.equal((await botRow(bot.id)).strategy_version_id, bot.version.id);

  // Cambia de activo entre la comprobación de la posición y la activación.
  ex.beforeRead = async () => {
    ex.beforeRead = null;
    await pool.query("UPDATE bot_instances SET asset = 'ETH' WHERE id = $1", [bot.id]);
  };
  await rejects(runtime.activate(), 409, /cambi/);
  assert.equal((await botRow(bot.id)).status, 'paused');
  assert.equal(runtime.timer, null);
});

test('un bot no puede apuntar a la versión de otra estrategia ni de otro usuario', { skip }, async (t) => {
  const { pool, botRow } = await setupLab(t, DATABASE_URL);
  const bot = await botsService.createBot(1, INPUT);
  const other = await versions.saveVersion(1, 2);
  const foreign = await versions.saveVersion(2, 3);
  const payload = {
    strategyId: 1, accountId: 1, asset: 'BTC', timeframe: '1h', paramsJson: '{}', leverage: 1, marginMode: 'cross',
    size: 1, stopLossPct: null, takeProfitPct: null, status: 'draft', now: 5,
  };
  for (const { id } of [other, foreign]) {
    await assert.rejects(pool.query('UPDATE bot_instances SET strategy_version_id = $1', [id]), { code: '23503' });
    await rejects(botsRepository.create(1, { ...payload, strategyVersionId: id }), 400, /versión/);
    await rejects(botsRepository.update(1, bot.id, { ...payload, strategyVersionId: id }), 400, /versión/);
  }
  await rejects(botsRepository.create(1, { ...payload, strategyId: 3, strategyVersionId: foreign.id }), 400);
  assert.equal((await botRow(bot.id)).strategy_version_id, bot.version.id);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM bot_instances')).rows[0].n, 1);
  await assert.rejects(pool.query("UPDATE bot_instances SET status = 'active', archived_at = 5"), { code: '23514' });
});

test('hasPendingChanges no analiza ni ejecuta nada, y no dice «sin cambios» si no lo sabe', { skip }, async (t) => {
  const { pool, ex } = await setupLab(t, DATABASE_URL);
  const doubtful = evaluate('return ctx.indicators[ctx.params.k]([]);');
  await pool.query('UPDATE strategies SET script_source = $1 WHERE id = 2', [doubtful]);
  const exact = await botsService.createBot(1, INPUT);
  const all = await botsService.createBot(1, { ...INPUT, strategyId: 2, asset: 'ETH' });
  const { analyzed, validated } = ex;
  const pending = async () => {
    const bots = await botsService.listBots(1);
    return [exact, all].map(({ id }) => bots.find((bot) => bot.id === id).hasPendingChanges);
  };
  assert.deepEqual(await pending(), [false, false]);
  await pool.query(`INSERT INTO strategy_indicators(user_id,name,slug,script_source,created_at,updated_at) VALUES (1,'X','nuevo','x',1,1)`);
  assert.deepEqual(await pending(), [false, true], 'uno nuevo solo cuenta si el código podría usarlo');
  await pool.query("UPDATE strategies SET default_params_json = '{\"fast\":3,\"period\":1}' WHERE id = 1");
  assert.deepEqual(await pending(), [false, true], 'un valor por defecto que el bot ya cambia');
  await pool.query("UPDATE strategies SET default_params_json = '{\"fast\":4,\"period\":1}' WHERE id = 1");
  assert.deepEqual(await pending(), [true, true]);

  // Con la estrategia archivada el bot se sigue viendo, con su versión.
  await strategiesService.deleteStrategy(1, 1);
  const archived = await botsService.getBot(1, exact.id);
  assert.deepEqual([archived.version.number, archived.hasPendingChanges, archived.strategy.archived], [1, true, true]);
  await rejects(botsService.updateBotVersion(1, exact.id), 400, /archivada/);

  await pool.query('UPDATE bot_instances SET strategy_version_id = NULL WHERE id = $1', [exact.id]);
  await pool.query("UPDATE strategies SET default_params_json = '[1]' WHERE id = 2");
  const original = botsRepository.listDraftStates;
  botsRepository.listDraftStates = async () => { throw new Error('DB down'); };
  t.after(() => { botsRepository.listDraftStates = original; });
  assert.deepEqual(await pending(), [null, null]);
  botsRepository.listDraftStates = original;
  const bare = await botsService.getBot(1, exact.id);
  assert.deepEqual([bare.version, bare.hasPendingChanges], [null, true], 'sin versión, todo está por aplicar');
  assert.deepEqual([ex.analyzed, ex.validated], [analyzed, validated]);
});

test('POST /api/bots/:id/update-version devuelve el bot y trata igual uno ajeno que uno inexistente', { skip }, async (t) => {
  await setupLab(t, DATABASE_URL);
  const bot = await botsService.createBot(1, INPUT);
  const original = authService.validateSessionToken;
  const server = http.createServer(require('../src/app'));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { authService.validateSessionToken = original; server.close(); });
  const call = async (userId, id, body = { acceptParity: true }) => {
    authService.validateSessionToken = async () => ({ id: userId, userId, username: 'x', role: 'superuser', active: true });
    const token = jwt.sign({ userId, username: 'x', role: 'superuser' }, config.jwt.secret);
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/bots/${id}/update-version`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };
  // Un bot `legacy` no pasa a la ejecución nueva sin que la persona acepte los cambios.
  assert.equal(bot.executionProfile, 'legacy');
  const refused = await call(1, bot.id, {});
  assert.deepEqual([refused.status, refused.body.code], [409, 'PARITY_CONFIRMATION_REQUIRED']);
  assert.ok(refused.body.details.changes.length > 0);
  assert.equal((await botsService.getBot(1, bot.id)).executionProfile, 'legacy');
  const { status, body } = await call(1, bot.id);
  assert.equal(status, 200, JSON.stringify(body));
  assert.deepEqual([body.data.version.number, body.data.hasPendingChanges], [1, false]);
  assert.equal(body.data.executionProfile, 'parity');
  for (const [userId, id] of [[2, bot.id], [1, 999]]) {
    const res = await call(userId, id);
    assert.deepEqual([res.status, res.body.error], [404, 'Bot no encontrado']);
  }
});

test('un bot activo sin versión no evalúa y queda en error; antes intenta proteger su posición', { skip }, async (t) => {
  const { pool, ex, botRow } = await setupLab(t, DATABASE_URL);
  const bot = await botsService.createBot(1, { ...INPUT, stopLossPct: 2 });
  const marker = {
    asset: 'BTC', accountId: 1, side: 'long', referencePrice: 100, requestedSize: 1, midPrice: 100, candleTime: 1,
    since: 1, filled: true, confirmed: true, entryPrice: 100, entrySize: 1, attempts: 1, missing: ['sl'],
  };
  await pool.query(`UPDATE bot_instances SET status = 'active', strategy_version_id = NULL, runtime_context_json = $1`,
    [JSON.stringify({ pendingProtection: marker })]);
  ex.positions = [position('long', 1)];
  ex.sltp = async () => { throw Object.assign(new Error('rechazado'), { exchangeRejected: true }); };
  const runtime = await load(t, bot.id);
  await runtime.evaluateLatest({ force: true });
  assert.equal((await botRow(bot.id)).status, 'active', 'sigue intentando colocar el SL');
  ex.sltp = null;
  await runtime.evaluateLatest({ force: true });
  const row = await botRow(bot.id);
  assert.equal(row.status, 'error');
  assert.match(row.last_error, /sin una versión|no tiene una versión/i);
  assert.deepEqual(ex.orders, ['sltp', 'sltp']);
  assert.equal(ex.evaluated.length, 0);
  ex.positions = [];
  await rejects(runtime.activate(), 400, /versión/);
});

// ── Posición gestionada ──────────────────────────────────────────────────────

const managed = async (botRow, id) => (await botRow(id)).managed_position_json;

async function activeBot(t, lab, extra = {}) {
  const bot = await botsService.createBot(1, { ...INPUT, ...extra });
  const runtime = await load(t, bot.id);
  await runtime.activate();
  runtime.stopLoop();
  const step = async (signal) => { lab.ex.signal = signal; return runtime.evaluateLatest({ force: true }); };
  return { id: bot.id, runtime, step };
}

test('abrir, invertir y cerrar dejan registrado lo que se ejecutó, no lo pedido', { skip }, async (t) => {
  const lab = await setupLab(t, DATABASE_URL);
  const { ex, botRow } = lab;
  const { id, step } = await activeBot(t, lab);
  ex.open = ({ side }) => { ex.positions = [position(side, 0.6)]; return { filledQty: 0.6, result: { avgPx: 100 } }; };
  await step('long');
  const opened = (await botsService.getBot(1, id)).managedPosition;
  assert.deepEqual([opened.side, opened.size, Object.keys(opened).sort()], ['long', 0.6, ['openedAt', 'side', 'size']]);
  assert.ok(opened.openedAt > 0);

  // Invierte, pero el cierre solo llena 0,4 de 0,6: lo que queda se descuenta de la entrada.
  ex.close = () => ({ action: 'close', closedSide: 'long', closedSize: 0.4, requestedSize: 0.6, partial: true });
  ex.open = () => { ex.positions = [position('short', 0.8)]; return { filledQty: 1, result: { avgPx: 100 } }; };
  await step('short');
  const flipped = await managed(botRow, id);
  assert.equal(flipped.side, 'short');
  assert.ok(Math.abs(flipped.size - 0.8) < 1e-9, String(flipped.size));

  ex.close = () => { ex.positions = [position('short', 0.3)]; return { action: 'close', closedSide: 'short', closedSize: 0.5, requestedSize: 0.8, partial: true }; };
  await step('close');
  assert.ok(Math.abs((await managed(botRow, id)).size - 0.3) < 1e-9);
  ex.close = null;
  await step('close');
  assert.equal(await managed(botRow, id), null);
  assert.equal((await botsService.getBot(1, id)).managedPosition, null);
});

test('un cierre por fuera o una reducción corrigen el registro en la siguiente evaluación', { skip }, async (t) => {
  const lab = await setupLab(t, DATABASE_URL);
  const { pool, ex, botRow } = lab;
  const { id, step } = await activeBot(t, lab);
  await step('long');
  const settle = () => pool.query("UPDATE bot_instances SET managed_position_json = jsonb_set(managed_position_json, '{openedAt}', '5')");
  await settle();
  ex.positions = [position('long', 0.25)];
  await step('hold');
  assert.equal((await managed(botRow, id)).size, 0.25);
  ex.down = true;
  await step('hold');
  assert.equal((await managed(botRow, id)).size, 0.25, 'sin poder leer la cuenta no se toca');
  ex.down = false;
  await pool.query('UPDATE bot_instances SET next_retry_at = NULL');
  ex.positions = [position('short', 0.25)];
  await step('hold');
  assert.equal(await managed(botRow, id), null);
});

for (const protectedBot of [false, true]) {
  test(`una caída entre la orden y su registro se recupera al volver (${protectedBot ? 'con' : 'sin'} SL)`, { skip }, async (t) => {
    const lab = await setupLab(t, DATABASE_URL);
    const { pool, ex, botRow } = lab;
    const { id, runtime, step } = await activeBot(t, lab, protectedBot ? { stopLossPct: 2 } : {});
    let during;
    ex.open = async ({ side, size }) => {
      ex.positions = [position(side, size * 0.9)];
      during = await botRow(id);
      return { filledQty: size * 0.9, result: { avgPx: 100 } };
    };
    await step('long');
    assert.equal(during.managed_position_json.pending, true, 'la intención se guarda antes de enviar');

    // El proceso murió con la orden ya llena: la base quedó como estaba al enviarla.
    runtime.destroy();
    const crash = () => pool.query('UPDATE bot_instances SET managed_position_json = $2, runtime_context_json = $3, last_candle_at = NULL WHERE id = $1',
      [id, JSON.stringify(during.managed_position_json), during.runtime_context_json]);
    await crash();
    assert.equal((await botsService.getBot(1, id)).managedPosition, null, 'sin confirmar no se afirma');
    const restarted = await load(t, id);
    await restarted.evaluateLatest({ force: true });
    const record = await managed(botRow, id);
    assert.deepEqual([record.side, record.pending], ['long', undefined]);
    assert.ok(Math.abs(record.size - 0.9) < 1e-9);
    assert.equal(ex.orders.filter((order) => order === 'open_long').length, 1);

    // Lo mismo si estaba pausado y se activa a mano.
    await restarted.pause();
    await crash();
    const again = await load(t, id);
    await again.activate();
    assert.equal((await managed(botRow, id)).size, record.size);
  });
}

test('una orden rechazada no deja registro; una dudosa espera a verse', { skip }, async (t) => {
  const lab = await setupLab(t, DATABASE_URL);
  const { pool, ex, botRow } = lab;
  const { id, step } = await activeBot(t, lab);
  ex.open = async () => { throw Object.assign(new Error('Margen insuficiente'), { exchangeRejected: true }); };
  await step('long');
  assert.equal(await managed(botRow, id), null);

  ex.open = async () => { throw new Error('timeout'); };
  await step('long');
  assert.equal((await managed(botRow, id)).pending, true);
  ex.positions = [position('long', 0.7)];
  await step('hold');
  const record = await managed(botRow, id);
  assert.deepEqual([record.size, record.pending], [0.7, undefined]);
  assert.equal((await pool.query('SELECT status FROM bot_instances')).rows[0].status, 'active');
});

test('si no se puede guardar la intención no se envía la orden; si falla el registro, se guarda después', { skip }, async (t) => {
  const lab = await setupLab(t, DATABASE_URL);
  const { ex, botRow } = lab;
  const { id, step, runtime } = await activeBot(t, lab);
  const original = botsRepository.updateManagedPosition;
  let down = true;
  botsRepository.updateManagedPosition = (...args) => (down ? Promise.reject(new Error('DB down')) : original(...args));
  t.after(() => { botsRepository.updateManagedPosition = original; });
  await step('long');
  assert.deepEqual(ex.orders, []);
  assert.match((await botRow(id)).last_error, /No se envía la entrada.*DB down/);

  down = false;
  ex.open = async ({ side, size }) => { down = true; ex.positions = [position(side, size)]; return { filledQty: size, result: { avgPx: 100 } }; };
  await step('long');
  assert.deepEqual(ex.orders, ['open_long']);
  assert.equal((await managed(botRow, id)).pending, true);
  assert.equal(runtime.bot.managedPosition.side, 'long', 'en memoria consta');
  down = false;
  await step('hold');
  assert.equal((await managed(botRow, id)).pending, undefined);
});

test('pausar durante la orden conserva el registro y bloquea editar o eliminar hasta verla', { skip }, async (t) => {
  const lab = await setupLab(t, DATABASE_URL);
  const { ex, botRow } = lab;
  const { id, runtime, step } = await activeBot(t, lab);
  ex.open = async ({ side, size }) => {
    await runtime.pause();
    // Orden en vuelo: pausado, sin posición a la vista y aún por llenar.
    await rejects(botsService.updateBotVersion(1, id), 400, /reciente/);
    await rejects(botsService.deleteBot(1, id), 400, /reciente/);
    ex.positions = [position(side, size)];
    return { filledQty: size, result: { avgPx: 100 } };
  };
  await step('long');
  const row = await botRow(id);
  assert.equal(row.status, 'paused');
  assert.equal(row.managed_position_json.side, 'long');
  await runtime.activate();
  assert.equal(runtime.bot.managedPosition.side, 'long', 'es la suya: puede seguir');
});

test('activar con una posición ajena en el activo, o sin poder mirar, se rechaza y no arranca', { skip }, async (t) => {
  const { pool, ex, botRow } = await setupLab(t, DATABASE_URL);
  const bot = await botsService.createBot(1, INPUT);
  const runtime = await load(t, bot.id);
  const record = (value) => pool.query('UPDATE bot_instances SET managed_position_json = $1', [value && JSON.stringify(value)]);
  const own = { side: 'long', size: 1, openedAt: 5, entryPrice: 100 };
  for (const [saved, seen] of [
    [null, position('long', 1)], [own, position('short', 1)], [own, position('long', 1.03)],
  ]) {
    await record(saved);
    ex.positions = [seen];
    await rejects(runtime.activate(), 400, /posición/, JSON.stringify(seen));
    assert.equal((await botRow(bot.id)).status, 'draft');
    assert.equal(runtime.timer, null);
  }
  ex.down = true;
  await rejects(runtime.activate(), 409, /comprobar/);
  ex.down = false;
  ex.positions = [position('long', 5, { asset: 'ETH' }), position('long', 5, { accountId: 2 })];
  await runtime.activate();
  await runtime.pause();
  await record(own);
  ex.positions = [position('long', 1.005)];
  await runtime.activate();
  assert.notEqual(runtime.timer, null);
});

test('dos activaciones a la vez en el mismo activo: gana una y la otra recibe el motivo', { skip }, async (t) => {
  const { pool, ex } = await setupLab(t, DATABASE_URL);
  t.after(() => botRegistry.destroyAll());
  const bots = [await botsService.createBot(1, INPUT), await botsService.createBot(1, INPUT)];
  // Ninguna sigue hasta que las dos han pasado la primera comprobación.
  let waiting = 0;
  let release;
  const both = new Promise((resolve) => { release = resolve; });
  ex.beforeRead = async () => { waiting += 1; if (waiting === 2) release(); await both; };
  const results = await Promise.allSettled(bots.map(({ id }) => botRegistry.activate(1, id)));
  const [lost] = results.filter(({ status }) => status === 'rejected');
  assert.equal(results.filter(({ status }) => status === 'fulfilled').length, 1);
  assert.deepEqual([lost.reason.status, lost.reason.message], [400, 'Ya existe otro bot activo para esa cuenta y asset']);
  assert.equal((await pool.query("SELECT 1 FROM bot_instances WHERE status = 'active'")).rows.length, 1);
});

test('activar con `updatedAt`: si el bot cambió después de leerlo, o al activarlo, se rechaza', { skip }, async (t) => {
  const { pool, ex, botRow } = await setupLab(t, DATABASE_URL);
  t.after(() => botRegistry.destroyAll());
  const bot = await botsService.createBot(1, INPUT);
  const isChanged = { status: 409, code: 'BOT_CHANGED' };
  await new Promise((resolve) => { setTimeout(resolve, 5); });
  const edited = await botsService.updateBot(1, bot.id, { ...INPUT, sizeUsd: 900 });
  await assert.rejects(botRegistry.activate(1, bot.id, { updatedAt: bot.updatedAt }), isChanged);
  await assert.rejects(botRegistry.activate(1, bot.id, { updatedAt: 'x' }), isChanged);

  // Otro lo edita mientras se comprueba la cuenta.
  ex.beforeRead = async () => {
    ex.beforeRead = null;
    await pool.query('UPDATE bot_instances SET size = 5000 WHERE id = $1', [bot.id]);
  };
  await assert.rejects(botRegistry.activate(1, bot.id, { updatedAt: edited.updatedAt }), isChanged);
  assert.equal((await botRow(bot.id)).status, 'draft');

  await botRegistry.activate(1, bot.id, { updatedAt: (await botsService.getBot(1, bot.id)).updatedAt });
  await botRegistry.pause(1, bot.id);
  await botRegistry.activate(1, bot.id);
  assert.equal((await botRow(bot.id)).status, 'active', 'sin `updatedAt` no se comprueba');
});

test('una activación rechazada no anula una pausa aún sin guardar', { skip }, async (t) => {
  const lab = await setupLab(t, DATABASE_URL);
  const { ex } = lab;
  const { runtime } = await activeBot(t, lab);
  const original = botsRepository.updateRuntime;
  botsRepository.updateRuntime = async () => { throw new Error('DB down'); };
  t.after(() => { botsRepository.updateRuntime = original; });
  runtime._stopRequest = { status: 'paused', action: 'manual_pause' };
  runtime._stopOwed = true;
  ex.positions = [position('long', 1)];
  await rejects(runtime.activate(), 400, /posición/);
  ex.positions = [];
  await assert.rejects(runtime.activate(), /DB down/);
  assert.equal(runtime.timer, null);
  assert.equal(runtime._stopOwed, true);
});

// ── Eliminar ─────────────────────────────────────────────────────────────────

test('eliminar un bot lo archiva, conserva su historial y deja libres la estrategia y la wallet', { skip }, async (t) => {
  const { pool, ex, botRow } = await setupLab(t, DATABASE_URL);
  const bot = await botsService.createBot(1, INPUT);
  await botRegistry.activate(1, bot.id);
  t.after(() => botRegistry.destroyAll());
  await botsRepository.appendRun(1, bot.id, { status: 'success', action: 'hold', signalJson: null, candleTime: 1, price: 1, detailsJson: '{}', createdAt: 1 });

  await rejects(botsService.deleteBot(1, bot.id), 400, /activo/);
  await botRegistry.pause(1, bot.id);
  ex.positions = [position('long', 1)];
  await rejects(botsService.deleteBot(1, bot.id), 400, /posición/);
  ex.positions = [];
  ex.down = true;
  await rejects(botsService.deleteBot(1, bot.id), 409, /comprobar/);
  ex.down = false;
  await rejects(botsService.deleteBot(2, bot.id), 404);
  assert.deepEqual(await botsService.deleteBot(1, bot.id), { removed: true });

  assert.ok(Number((await botRow(bot.id)).archived_at) > 0);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM bot_runs WHERE bot_instance_id = $1', [bot.id])).rows[0].n, 1);
  assert.deepEqual(await botsService.listBots(1), []);
  for (const run of [
    () => botsService.getBot(1, bot.id), () => botsService.updateBot(1, bot.id, INPUT), () => botsService.updateBotVersion(1, bot.id),
    () => botsService.duplicateBot(1, bot.id), () => botsService.deleteBot(1, bot.id), () => botRegistry.activate(1, bot.id),
  ]) await rejects(run(), 404);
  // Tampoco desde un runtime que siguiera en memoria.
  const cached = botRegistry.get(1, bot.id);
  await rejects(cached.activate(), 404);
  await rejects(cached.pause(), 404);
  assert.equal((await botRow(bot.id)).status, 'paused');
  assert.deepEqual(await botRegistry.getOrCreateActiveForUser(1), []);

  const wallet = (await loadWalletUsage(pool)).find((item) => item.accounts.some((account) => account.id === 1));
  assert.deepEqual([wallet.purpose, wallet.bots, wallet.mixed], [null, 0, false]);
  assert.deepEqual(await strategiesService.deleteStrategy(1, 1), { archived: true });
});

test('solo una persona pasa un bot a la ejecución nueva, y tras aceptar los cambios', { skip }, async (t) => {
  await setupLab(t, DATABASE_URL);
  const person = require('../src/services/session-actor').mintWebPerson(1);
  // Un agente (sin `actor`) crea y guarda bots como siempre.
  const old = await botsService.createBot(1, INPUT);
  assert.equal(old.executionProfile, 'legacy');
  const kept = await botsService.updateBot(1, old.id, { ...INPUT, sizeUsd: 80 });
  assert.equal(kept.executionProfile, 'legacy');
  await rejects(botsService.updateBot(1, old.id, { ...INPUT, sizingMode: 'pct_equity', pctEquity: 5 }), 400, /% del capital/);
  await botsService.updateBot(1, old.id, { ...INPUT, sizeUsd: 80, acceptParity: true });
  assert.equal((await botsService.getBot(1, old.id)).executionProfile, 'legacy', 'un agente no lo cambia aunque lo pida');

  // Una persona: sin aceptar, nada cambia; aceptando, pasa a parity.
  await rejects(botsService.updateBot(1, old.id, { ...INPUT, sizeUsd: 90 }, { actor: person }), 409, /ejecución anterior/);
  assert.equal((await botsService.getBot(1, old.id)).sizeUsd, 80);
  const moved = await botsService.updateBot(1, old.id, {
    ...INPUT, sizingMode: 'pct_equity', pctEquity: 5, acceptParity: true,
  }, { actor: person });
  assert.deepEqual([moved.executionProfile, moved.sizingMode, moved.pctEquity], ['parity', 'pct_equity', 5]);
  // Un agente que lo guarde después no lo devuelve a legacy.
  const after = await botsService.updateBot(1, old.id, { ...INPUT, sizingMode: 'usd' });
  assert.equal(after.executionProfile, 'parity');

  const created = await botsService.createBot(1, { ...INPUT, asset: 'ETH' }, { actor: person });
  assert.equal(created.executionProfile, 'parity');
  await rejects(botsService.createBot(1, { ...INPUT, sizingMode: 'pct_equity', pctEquity: 101 }, { actor: person }), 400, /pctEquity/);
});

test('con posición no se pasa a la ejecución nueva ni cambia el modo de tamaño', { skip }, async (t) => {
  const { ex } = await setupLab(t, DATABASE_URL);
  const bot = await botsService.createBot(1, INPUT);
  assert.equal(bot.executionProfile, 'legacy');
  ex.positions = [position('long', 1)];
  // Una persona que solo cambia el importe y acepta la ejecución nueva: con posición, no.
  await rejects(botsService.updateBot(1, bot.id, { ...INPUT, sizeUsd: 90, acceptParity: true }, { actor: mintWebPerson(1) }), 400, /posición abierta/);
  const kept = await botsService.getBot(1, bot.id);
  assert.deepEqual([kept.executionProfile, kept.sizeUsd], ['legacy', 100]);
  // Sin aceptar ni cambiar de ejecución, el importe sí se puede cambiar con posición.
  assert.equal((await botsService.updateBot(1, bot.id, { ...INPUT, sizeUsd: 90 })).sizeUsd, 90);

  ex.positions = [];
  const moved = await botsService.updateBot(1, bot.id, { ...INPUT, sizeUsd: 90, acceptParity: true }, { actor: mintWebPerson(1) });
  assert.equal(moved.executionProfile, 'parity');
  ex.positions = [position('long', 1)];
  await rejects(botsService.updateBot(1, bot.id, { ...INPUT, sizingMode: 'pct_equity', pctEquity: 5 }, { actor: mintWebPerson(1) }), 400, /posición abierta/);
  assert.equal((await botsService.getBot(1, bot.id)).sizingMode, 'usd');
  assert.equal((await botsService.updateBot(1, bot.id, { ...INPUT, sizeUsd: 70 }, { actor: mintWebPerson(1) })).sizeUsd, 70, 'en parity, el importe sí');
});

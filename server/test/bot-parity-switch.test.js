/**
 * Interruptor BOTS_PARITY_ENABLED: apagado, ningún bot pasa a la ejecución nueva y uno
 * que ya la tenga no se activa; encendido, como hasta ahora. Lo que toca la base corre
 * solo con BOTS_TEST_DATABASE_URL.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const config = require('../src/config');
const botsService = require('../src/services/bots.service');
const botRegistry = require('../src/services/bot.registry');
const { setupLab } = require('./helpers/bot-lab');
const { mintWebPerson } = require('../src/services/session-actor');

const DATABASE_URL = process.env.BOTS_TEST_DATABASE_URL;
const skip = !DATABASE_URL && 'BOTS_TEST_DATABASE_URL no definido';
const INPUT = { strategyId: 1, accountId: 1, asset: 'BTC', timeframe: '1h', sizeUsd: 100, leverage: 1, params: {} };
const PERSON = { actor: mintWebPerson(1) }; // una persona con su sesión web (session-actor.js)
const OFF = { status: 403, code: 'BOT_PARITY_DISABLED', message: /ejecución nueva.*aún no está activada/ };

test('apagado salvo que valga exactamente true', () => {
  const read = (value) => execFileSync(process.execPath, ['-e', "process.stdout.write(String(require('./src/config').bots.parityEnabled))"], {
    cwd: path.resolve(__dirname, '..'),
    env: { PATH: process.env.PATH, NODE_ENV: 'test', ...(value !== undefined && { BOTS_PARITY_ENABLED: value }) },
    stdio: ['ignore', 'pipe', 'ignore'],
  }).toString();
  assert.deepEqual([undefined, '', 'false', '1', 'TRUE', 'true'].map(read), ['false', 'false', 'false', 'false', 'false', 'true']);
});

test('el laboratorio y el contrato v2 no dependen del interruptor', () => {
  const src = path.resolve(__dirname, '../src');
  const files = (dir) => fs.readdirSync(dir, { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name)) : [path.join(dir, e.name)]));
  const readers = [path.join(src, 'services/lab'), path.join(src, 'strategy-runner'), path.join(src, 'mcp')]
    .filter((dir) => fs.existsSync(dir)).flatMap(files)
    .filter((file) => /parityEnabled|BOTS_PARITY_ENABLED/.test(fs.readFileSync(file, 'utf8')));
  assert.deepEqual(readers, []);
});

/** Con el interruptor como `isOn` (setupLab lo enciende; se restaura al acabar). */
async function setup(t, isOn) {
  const lab = await setupLab(t, DATABASE_URL);
  config.bots.parityEnabled = isOn;
  t.after(() => botRegistry.destroyAll());
  return lab;
}

const rejects = (promise, status, pattern) => assert.rejects(promise, (err) => {
  assert.equal(err.status, status, err.stack);
  assert.match(err.message, pattern);
  return true;
});

test('apagado: crear o guardar desde la web deja el bot legacy, sin pedir aceptar nada', { skip }, async (t) => {
  await setup(t, false);
  const created = await botsService.createBot(1, INPUT, PERSON);
  assert.deepEqual([created.executionProfile, created.parityEnabled, created.activationBlock], ['legacy', false, null]);
  const saved = await botsService.updateBot(1, created.id, { ...INPUT, sizeUsd: 80 }, PERSON);
  assert.deepEqual([saved.executionProfile, saved.sizeUsd], ['legacy', 80], 'sin 409: guardar no la cambia');
  const accepted = await botsService.updateBot(1, created.id, { ...INPUT, sizeUsd: 70, acceptParity: true }, PERSON);
  assert.equal(accepted.executionProfile, 'legacy', 'ni aceptándola');
  const updated = await botsService.updateBotVersion(1, created.id, { ...PERSON, acceptParity: true });
  assert.equal(updated.executionProfile, 'legacy');
  await rejects(botsService.createBot(1, { ...INPUT, asset: 'ETH', sizingMode: 'pct_equity', pctEquity: 5 }, PERSON), 400, /% del capital.*aún no está activada/);
  await rejects(botsService.updateBot(1, created.id, { ...INPUT, sizingMode: 'pct_equity', pctEquity: 5 }, PERSON), 400, /aún no está activada/);
  // Un legacy se activa como siempre.
  await botRegistry.activate(1, created.id);
  assert.equal((await botsService.getBot(1, created.id)).status, 'active');
});

test('apagado: un bot que ya usa la ejecución nueva no se puede activar, y lo dice', { skip }, async (t) => {
  const { pool, botRow } = await setup(t, false);
  const bot = await botsService.createBot(1, INPUT);
  await pool.query("UPDATE bot_instances SET execution_profile = 'parity' WHERE id = $1", [bot.id]);
  const { activationBlock } = await botsService.getBot(1, bot.id);
  assert.equal(activationBlock.code, OFF.code);
  assert.match(activationBlock.message, OFF.message);
  await assert.rejects(botRegistry.activate(1, bot.id), OFF);
  assert.equal((await botRow(bot.id)).status, 'draft');
  // Guardarlo sigue siendo posible y no lo devuelve a legacy.
  assert.equal((await botsService.updateBot(1, bot.id, { ...INPUT, sizeUsd: 60 }, PERSON)).executionProfile, 'parity');
  // También en testnet: el interruptor es de la ejecución, no de la red.
  const original = config.hyperliquid.isTestnet;
  config.hyperliquid.isTestnet = true;
  t.after(() => { config.hyperliquid.isTestnet = original; });
  await assert.rejects(botRegistry.activate(1, bot.id), OFF);
});

test('encendido: la web pasa el bot a la ejecución nueva y se puede activar', { skip }, async (t) => {
  const { botRow } = await setup(t, true);
  const created = await botsService.createBot(1, INPUT, PERSON);
  assert.deepEqual([created.executionProfile, created.parityEnabled, created.activationBlock], ['parity', true, null]);
  await botRegistry.activate(1, created.id);
  assert.equal((await botRow(created.id)).status, 'active');
});

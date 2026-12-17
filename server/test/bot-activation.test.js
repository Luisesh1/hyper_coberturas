/** Interruptor de activación de bots con dinero real (BOTS_LIVE_ACTIVATION_ENABLED). */
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const path = require('node:path');

const config = require('../src/config');
const botsService = require('../src/services/bots.service');
const botRegistry = require('../src/services/bot.registry');
const { position, setupLab } = require('./helpers/bot-lab');

const DATABASE_URL = process.env.BOTS_TEST_DATABASE_URL;
const skip = !DATABASE_URL && 'BOTS_TEST_DATABASE_URL no definido';
const INPUT = { strategyId: 1, accountId: 1, asset: 'BTC', timeframe: '1h', sizeUsd: 100, leverage: 1, params: {} };
const OFF = { status: 403, code: 'BOT_LIVE_ACTIVATION_DISABLED', message: /dinero real.*desactivad/ };

test('apagado salvo que valga exactamente true', () => {
  const read = (value) => execFileSync(process.execPath, ['-e', "process.stdout.write(String(require('./src/config').bots.liveActivationEnabled))"], {
    cwd: path.resolve(__dirname, '..'),
    env: { PATH: process.env.PATH, NODE_ENV: 'test', ...(value !== undefined && { BOTS_LIVE_ACTIVATION_ENABLED: value }) },
    stdio: ['ignore', 'pipe', 'ignore'],
  }).toString();
  assert.deepEqual([undefined, '', 'false', '1', 'TRUE', 'true'].map(read), ['false', 'false', 'false', 'false', 'false', 'true']);
});

/** Un bot con el interruptor apagado, en la red indicada. */
async function setup(t, { isTestnet = false } = {}) {
  const lab = await setupLab(t, DATABASE_URL);
  const original = config.hyperliquid.isTestnet;
  config.hyperliquid.isTestnet = isTestnet;
  t.after(async () => { config.hyperliquid.isTestnet = original; await botRegistry.destroyAll(); });
  const bot = await botsService.createBot(1, INPUT);
  return { ...lab, id: bot.id, turn: (isOn) => { config.bots.liveActivationEnabled = isOn; } };
}

test('apagado en mainnet: activar se rechaza con su motivo, que también va en el bot', { skip }, async (t) => {
  const s = await setup(t);
  s.turn(false);
  await assert.rejects(botRegistry.activate(1, s.id), OFF);
  assert.equal((await s.botRow(s.id)).status, 'draft');
  const { activationBlock } = await botsService.getBot(1, s.id);
  assert.equal(activationBlock.code, OFF.code);
  assert.match(activationBlock.message, OFF.message);
  assert.deepEqual((await botsService.listBots(1))[0].activationBlock, activationBlock);
  await assert.rejects(botRegistry.activate(2, s.id), { status: 404 }, 'el de otro sigue sin existir');
  s.turn(true);
  assert.equal((await botsService.getBot(1, s.id)).activationBlock, null);
  await botRegistry.activate(1, s.id);
  assert.equal((await s.botRow(s.id)).status, 'active');
});

test('apagado en testnet: se puede activar', { skip }, async (t) => {
  const s = await setup(t, { isTestnet: true });
  s.turn(false);
  assert.equal((await botsService.getBot(1, s.id)).activationBlock, null);
  await botRegistry.activate(1, s.id);
  assert.equal((await s.botRow(s.id)).status, 'active');
});

test('apagado no toca a un bot ya activo: se carga al arrancar, protege, cierra y se pausa', { skip }, async (t) => {
  const s = await setup(t);
  await s.pool.query('UPDATE bot_instances SET stop_loss_pct = 2');
  await botRegistry.activate(1, s.id);
  s.turn(false);
  await botRegistry.destroyAll(); // reinicio
  const [runtime] = await botRegistry.getOrCreateActiveForUser(1);
  assert.notEqual(runtime.timer, null, 'sigue evaluando');
  runtime.stopLoop();
  const step = (signal) => { s.ex.signal = signal; return runtime.evaluateLatest({ force: true }); };
  await step('long');
  assert.deepEqual(s.ex.orders, ['open_long', 'sltp']);
  await step('close');
  assert.deepEqual(s.ex.orders, ['open_long', 'sltp', 'close']);
  s.ex.positions = [position('long', 1)];
  await botRegistry.pause(1, s.id);
  assert.equal((await s.botRow(s.id)).status, 'paused');
  await botRegistry.stop(1, s.id);
  assert.equal((await s.botRow(s.id)).status, 'stopped');
});

/**
 * El monitor de coberturas corre cada 10 s. Una vuelta puede tardar mas (una
 * lectura de Hyperliquid tarda hasta 10 s, mas reintentos): si la siguiente
 * empieza encima, trabaja con una foto de ordenes anterior a lo que la primera
 * acaba de colocar y puede duplicar la entrada (auditoria M2).
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const config = require('../src/config');
const HedgeService = require('../src/services/hedge.service');

test('M2: una vuelta del monitor no empieza mientras la anterior sigue en curso', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let reads = 0;
  let release;
  const slow = new Promise((resolve) => { release = resolve; });
  const hl = {
    getOpenOrders: async () => { reads += 1; if (reads === 1) await slow; return []; },
    getPosition: async () => null,
    getUserFills: async () => [],
    getAllMids: async () => ({ ETH: '2500' }),
  };
  const quiet = new Proxy({}, { get: () => () => {} });
  const repo = { create: async () => 1, save: async () => {}, saveCycle: async () => {}, loadAllByUser: async () => [] };
  const service = new HedgeService(1, { id: 9 }, hl, null, { repo, notifier: quiet });
  await service.init();
  t.after(() => service.stopMonitor());
  service.hedges.set(1, {
    id: 1, asset: 'ETH', direction: 'short', status: 'open_protected', slOid: 5, entryPrice: 2400, exitPrice: 2450,
    size: 0.1, leverage: 5, _ordersChangedAt: 0, cycles: [],
  });
  service._monitorOpenProtected = async () => {};

  const tick = async () => {
    t.mock.timers.tick(config.intervals.hedgeMonitorMs);
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  await tick();
  await tick();
  await tick();
  assert.equal(reads, 1, 'las vueltas 2 y 3 no arrancan encima de la 1');

  release();
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
  await tick();
  assert.equal(reads, 2, 'terminada la 1, la siguiente vuelta corre normal');
});

test('I-5: una vuelta colgada se reporta y deja de bloquear el monitor', async (t) => {
  const logger = require('../src/services/logger.service');
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1_000_000 });
  const errors = [];
  t.mock.method(logger, 'error', (message, meta) => { errors.push({ message, meta }); });
  let reads = 0;
  const hl = {
    // La primera vuelta no vuelve nunca (p. ej. un mutex que nadie suelta).
    getOpenOrders: async () => { reads += 1; if (reads === 1) await new Promise(() => {}); return []; },
    getPosition: async () => null,
    getUserFills: async () => [],
    getAllMids: async () => ({ ETH: '2500' }),
  };
  const quiet = new Proxy({}, { get: () => () => {} });
  const repo = { create: async () => 1, save: async () => {}, saveCycle: async () => {}, loadAllByUser: async () => [] };
  const service = new HedgeService(1, { id: 9 }, hl, null, { repo, notifier: quiet });
  await service.init();
  t.after(() => service.stopMonitor());
  service.hedges.set(1, {
    id: 1, asset: 'ETH', direction: 'short', status: 'open_protected', slOid: 5, entryPrice: 2400, exitPrice: 2450,
    size: 0.1, leverage: 5, _ordersChangedAt: 0, cycles: [],
  });
  service._monitorOpenProtected = async () => {};

  const tick = async () => {
    t.mock.timers.tick(config.intervals.hedgeMonitorMs);
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  for (let i = 0; i < 5; i += 1) await tick();
  assert.equal(reads, 1, 'mientras no pasa el limite, no se arranca otra encima');
  assert.deepEqual(errors.filter((e) => e.message === 'hedge_monitor_run_stuck'), []);

  for (let i = 0; i < 2; i += 1) await tick();
  assert.equal(errors.filter((e) => e.message === 'hedge_monitor_run_stuck').length, 1, 'se reporta una vez');
  assert.equal(reads, 2, 'pasado el limite, el monitor vuelve a correr');
  await tick();
  assert.equal(reads, 3, 'y sigue corriendo en cada vuelta');
});

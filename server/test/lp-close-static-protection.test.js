/**
 * Cerrar el LP desde la app con una proteccion normal (estatica) o dinamica:
 * sus entradas stop en Hyperliquid tienen que cancelarse, como al pulsar
 * "desactivar". Antes solo se marcaba `inactive` en la base de datos y los
 * stops seguian armados: al siguiente toque abrian una posicion sin LP detras.
 *
 * Exchange de mentira con ordenes en reposo; el HedgeService es el real.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const HedgeService = require('../src/services/hedge.service');
const hedgeRegistry = require('../src/services/hedge.registry');
const hedgeRepository = require('../src/repositories/hedge.repository');
const protectedPoolRepo = require('../src/repositories/protected-uniswap-pool.repository');
const protectedPoolRefreshService = require('../src/services/protected-pool-refresh.service');
const timeInRangeService = require('../src/services/time-in-range.service');
const { updateProtectionRecords } = require('../src/services/uniswap/actions/finalize');

function fakeExchange() {
  const ex = { resting: new Map(), sent: [], cancelFails: false };
  ex.hl = {
    getOpenOrders: async () => [...ex.resting.values()],
    getPosition: async () => null,
    getUserFills: async () => [],
    getAllMids: async () => ({ ETH: '3200' }),
    getAssetMeta: async () => ({ index: 1, szDecimals: 4 }),
    updateLeverage: async () => ({}),
    cancelOrder: async (_asset, oid) => {
      if (ex.cancelFails) throw new Error('fetch failed');
      ex.resting.delete(Number(oid));
    },
    placeTriggerEntry: async (args) => { ex.sent.push(['trigger', args]); return 999; },
    placeOrder: async (args) => { ex.sent.push(['order', args]); return { oid: 998 }; },
    placeSL: async (args) => { ex.sent.push(['sl', args]); return 997; },
  };
  return ex;
}

function restingHedge(id, direction, entryPrice, oid) {
  return {
    id, asset: 'ETH', direction, entryPrice, exitPrice: direction === 'short' ? entryPrice * 1.0005 : entryPrice * 0.9995,
    dynamicAnchorPrice: entryPrice, size: 1, leverage: 5, status: 'entry_pending', entryOid: oid,
    assetIndex: 1, szDecimals: 4, entryPlacedAt: Date.now() - 60_000, _stopPlacedAt: Date.now() - 60_000,
    cycles: [], cycleCount: 0, protectedPoolId: 31, protectedRole: direction === 'short' ? 'downside' : 'upside',
  };
}

function setup(t, protectionMode) {
  const ex = fakeExchange();
  const quiet = new Proxy({}, { get: () => () => {} });
  const repo = { create: async () => 1, save: async () => {}, saveCycle: async () => {}, loadAllByUser: async () => [] };
  const hedges = new HedgeService(1, { id: 9 }, ex.hl, null, { repo, notifier: quiet });
  hedges.hedges.set(1, restingHedge(1, 'short', 3000, 101));
  hedges.hedges.set(2, restingHedge(2, 'long', 3500, 102));
  ex.resting.set(101, { oid: 101, coin: 'ETH', side: 'A', triggerPx: '3000' });
  ex.resting.set(102, { oid: 102, coin: 'ETH', side: 'B', triggerPx: '3500' });

  const row = {
    id: 31, userId: 1, accountId: 9, status: 'active', protectionMode, inferredAsset: 'ETH',
    network: 'arbitrum', version: 'v3', positionIdentifier: '555', walletAddress: '0xabc',
    lastOnchainAction: null, poolSnapshot: {}, strategyState: null,
  };
  // Como el JOIN del repo: el estado de cada cobertura es el guardado.
  const view = () => ({
    ...row,
    hedges: row.unlinked ? { downside: null, upside: null } : {
      downside: { id: 1, status: hedges.getById(1).status },
      upside: { id: 2, status: hedges.getById(2).status },
    },
  });
  t.mock.method(protectedPoolRepo, 'findByPositionIdentifier', async () => [view()]);
  t.mock.method(protectedPoolRepo, 'getById', async () => view());
  t.mock.method(protectedPoolRepo, 'updateOnchainOperation', async (_u, _id, op) => { row.lastOnchainAction = op.lastOnchainAction; });
  t.mock.method(protectedPoolRepo, 'deactivate', async () => { row.status = 'inactive'; });
  t.mock.method(hedgeRepository, 'unlinkByProtectedPoolId', async () => { row.unlinked = true; });
  t.mock.method(hedgeRegistry, 'getOrCreate', async () => hedges);
  t.mock.method(timeInRangeService, 'computeIncrementalRangeMetrics', async () => null);
  t.mock.method(protectedPoolRefreshService, 'refreshUser', async () => {});
  return { ex, hedges, row, view };
}

const closeLp = () => updateProtectionRecords({
  userId: 1, network: 'arbitrum', version: 'v3', walletAddress: '0xabc', action: 'close-to-usdc',
  oldPositionIdentifier: '555', newPositionIdentifier: null, txHashes: ['0x1'], refreshedSnapshot: null,
});

for (const protectionMode of ['static', 'dynamic']) {
  test(`cerrar el LP con proteccion ${protectionMode} cancela sus stops y ya no puede dispararse nada`, async (t) => {
    const { ex, hedges, row } = setup(t, protectionMode);

    await closeLp();

    assert.deepEqual([...ex.resting.keys()], [], 'no queda ninguna entrada en reposo en Hyperliquid');
    assert.equal(hedges.getById(1).status, 'cancelled');
    assert.equal(hedges.getById(2).status, 'cancelled');
    assert.equal(row.status, 'inactive');

    // El precio cruza los dos niveles y pasa el monitor: no sale ninguna orden.
    hedges.onPriceUpdate('ETH', 2900);
    hedges.onPriceUpdate('ETH', 3600);
    await hedges._monitorPositions();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(ex.sent, []);
  });
}

test('si cancelar falla al cerrar el LP, la proteccion sigue activa y el reintento la termina', async (t) => {
  const { ex, hedges, row, view } = setup(t, 'static');
  ex.cancelFails = true;

  await closeLp();

  assert.equal(row.status, 'active', 'no se marca inactive con los stops armados');
  assert.equal(ex.resting.size, 2);
  assert.equal(row.lastOnchainAction, 'close-to-usdc', 'queda la marca de LP cerrado para reintentar');

  // Hyperliquid vuelve. El bucle de refresco reintenta la desactivacion.
  ex.cancelFails = false;
  const { ProtectedPoolRefreshService } = protectedPoolRefreshService;
  const refresh = new ProtectedPoolRefreshService({
    protectedPoolRepository: { listActiveForRefresh: async () => (row.status === 'active' ? [view()] : []) },
    uniswapService: {},
    logger: { info() {}, warn() {}, error() {} },
  });
  refresh.refreshGroup = async () => {};
  await refresh.refreshAll();

  assert.deepEqual([...ex.resting.keys()], []);
  assert.equal(hedges.getById(1).status, 'cancelled');
  assert.equal(hedges.getById(2).status, 'cancelled');
  assert.equal(row.status, 'inactive');
});

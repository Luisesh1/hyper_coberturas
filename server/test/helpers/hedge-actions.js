/**
 * Recorre las órdenes de una cobertura con el exchange simulado y devuelve, tal
 * cual, lo que se habría enviado: acción, nonce y firma. Reloj y cloid fijos.
 *
 * test/fixtures/hedge-actions-golden.json se generó con este mismo archivo sobre
 * el código anterior a reservar las wallets (commit 1866b37).
 */
const httpClient = require('../../src/shared/platform/http/http-client');
const HyperliquidService = require('../../src/services/hyperliquid.service');
const HedgeService = require('../../src/services/hedge.service');
const TradingService = require('../../src/services/trading.service');
const balanceCacheService = require('../../src/services/balance-cache.service');
const { ProtectedPoolDeltaNeutralService } = require('../../src/services/protected-pool-delta-neutral.service');

// Clave pública de pruebas (cuenta de ejemplo de Hardhat): no es de nadie.
const TEST_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const ADDRESS = `0x${'a'.repeat(40)}`;
const NOW = 1_800_000_000_000;

const META = { universe: [{ name: 'BTC', szDecimals: 5, maxLeverage: 40 }, { name: 'ETH', szDecimals: 4, maxLeverage: 25 }] };

function infoReply(body, position) {
  switch (body.type) {
    case 'meta': return META;
    case 'allMids': return { BTC: '60000', ETH: '2500' };
    case 'openOrders': return [];
    case 'clearinghouseState': return {
      withdrawable: '5000',
      marginSummary: { accountValue: '9000', totalMarginUsed: '0', totalNtlPos: '0' },
      assetPositions: position ? [{ position }] : [],
    };
    default: throw new Error(`consulta inesperada: ${body.type}`);
  }
}

async function recordHedgeActions() {
  const sent = [];
  const state = { position: null };
  let oid = 100;
  let cloid = 0;
  const original = {
    post: httpClient.post, now: Date.now,
    newCloid: HyperliquidService.prototype._newCloid, refresh: balanceCacheService.refreshSnapshot,
  };
  Date.now = () => NOW;
  balanceCacheService.refreshSnapshot = async () => ({});
  HyperliquidService.prototype._newCloid = () => { cloid += 1; return `0x${String(cloid).padStart(32, '0')}`; };
  httpClient.post = async (url, body) => {
    if (url.endsWith('/info')) return { data: infoReply(body, state.position) };
    sent.push(JSON.parse(JSON.stringify(body)));
    const statuses = (body.action.orders || []).map((order) => {
      oid += 1;
      return order.t.limit?.tif === 'Ioc'
        ? { filled: { oid, totalSz: order.s, avgPx: order.p } }
        : { resting: { oid } };
    });
    return { data: { status: 'ok', response: { data: { statuses } } } };
  };
  try {
    const base = new HyperliquidService({ privateKey: TEST_KEY, address: ADDRESS });
    const hl = base.withOrigin ? base.withOrigin('hedge') : base;
    const tg = new Proxy({}, { get: () => () => {} });

    await hl.placeOrder({ assetIndex: 1, isBuy: false, size: '1.2345', price: '2490.5', tif: 'Ioc' });
    await hl.placeOrder({ assetIndex: 1, isBuy: true, size: '1.2345', price: '2510', reduceOnly: true, tif: 'Ioc', cloid: `0x${'f'.repeat(32)}` });
    await hl.placeLimit({ assetIndex: 0, isBuy: true, size: '0.01', price: '59000' });
    await hl.placeTriggerEntry({ assetIndex: 1, isBuy: false, size: '0.5', triggerPx: '2400' });
    await hl.placeSL({ assetIndex: 1, isBuy: true, size: '0.5', triggerPx: '2600.5' });
    await hl.placeTP({ assetIndex: 1, isBuy: true, size: '0.5', triggerPx: '2200' });
    await hl.placeStopEntryWithSL({ assetIndex: 1, isBuy: false, size: '0.5', entryTriggerPx: '2400', exitTriggerPx: '2500' });
    await hl.cancelOrder(1, 4242);
    await hl.updateLeverage(1, false, 7);
    await hl.updateIsolatedMargin(1, false, 25);
    await hl.updateIsolatedMargin(1, false, -11);

    const trading = new TradingService(1, { id: 9 }, hl, tg);
    await trading.openPosition({ asset: 'ETH', side: 'short', size: 0.4, leverage: 5, marginMode: 'isolated', maxSlippageBps: 10, cloid: `0x${'c'.repeat(32)}` });
    state.position = { coin: 'ETH', szi: '-0.4', entryPx: '2500', marginUsed: '200', leverage: { type: 'isolated', value: 5, rawUsd: '1200' } };
    await trading.setSLTP({ asset: 'ETH', side: 'short', size: 0.4, slPrice: 2700, tpPrice: 2300 });
    await trading.closePosition({ asset: 'ETH', size: 0.1 });
    await trading.closePosition({ asset: 'ETH' });

    const deltaNeutral = new ProtectedPoolDeltaNeutralService({ logger: { info() {}, warn() {}, error() {} } });
    await deltaNeutral._ensureIsolatedMarginBuffer({ id: 1, inferredAsset: 'ETH', leverage: 5 }, hl, 2500, 1, 0.4);

    state.position = null;
    const repo = { create: async () => 1, save: async () => {}, saveCycle: async () => {}, loadAllByUser: async () => [] };
    const notifier = new Proxy({}, { get: () => () => {} });
    const hedges = new HedgeService(1, { id: 9 }, hl, tg, { repo, notifier });
    const hedge = await hedges.createHedge({ asset: 'ETH', entryPrice: 2400, exitPrice: 2450, size: 0.3, leverage: 4, direction: 'short' });
    if (hedge.error) throw new Error(hedge.error);
    await hedges.cancelHedge(hedge.id);
  } finally {
    httpClient.post = original.post;
    Date.now = original.now;
    HyperliquidService.prototype._newCloid = original.newCloid;
    balanceCacheService.refreshSnapshot = original.refresh;
  }
  return sent;
}

module.exports = { recordHedgeActions };

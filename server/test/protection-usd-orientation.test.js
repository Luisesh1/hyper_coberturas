/**
 * Proteccion "normal" (estatica) y dinamica: los precios que llegan a
 * Hyperliquid tienen que estar en USD por unidad del volatil, que es como
 * cotiza el perp. El pool cotiza token1 por token0: con el estable como token1
 * (WETH/USDC) eso ya es USD; con el estable como token0 (USDC/WETH en
 * Ethereum) es WETH por USDC, ~0.0003, y hay que invertirlo (auditoria H1).
 *
 * Se graba lo que se habria firmado y enviado con el exchange simulado de
 * helpers/hedge-actions.js: reloj, nonce y cloid fijos.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const httpClient = require('../src/shared/platform/http/http-client');
const HyperliquidService = require('../src/services/hyperliquid.service');
const HedgeService = require('../src/services/hedge.service');
const balanceCacheService = require('../src/services/balance-cache.service');
const walletPurposesRepository = require('../src/repositories/wallet-purposes.repository');
const { createProtectedPool } = require('../src/services/uniswap-protection.service');
const { ProtectedPoolDynamicService } = require('../src/services/protected-pool-dynamic.service');
const { freeWallets } = require('./helpers/free-wallets');

const TEST_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const ADDRESS = `0x${'a'.repeat(40)}`;
const NOW = 1_800_000_000_000;
const ETH_USD = 3200;
const META = { universe: [{ name: 'BTC', szDecimals: 5, maxLeverage: 40 }, { name: 'ETH', szDecimals: 4, maxLeverage: 25 }] };
const GOLDEN = path.join(__dirname, 'fixtures/protection-token1-stable-golden.json');

function lpPool(stableIsToken0) {
  const addr = (n) => `0x${String(n).padStart(40, '0')}`;
  const base = {
    mode: 'lp_position', version: 'v3', network: 'ethereum', identifier: '321',
    owner: addr(1), creator: addr(1), poolAddress: addr(2),
    currentValueUsd: 3200, inRange: true,
  };
  // El mismo LP de ETH entre $3000 y $3500 con ETH a $3200, en los dos ordenes.
  return stableIsToken0
    ? {
      ...base,
      token0: { symbol: 'USDC', decimals: 6 }, token1: { symbol: 'WETH', decimals: 18 },
      token0Address: addr(3), token1Address: addr(4),
      rangeLowerPrice: 1 / 3500, rangeUpperPrice: 1 / 3000, priceCurrent: 1 / ETH_USD,
    }
    : {
      ...base,
      token0: { symbol: 'WETH', decimals: 18 }, token1: { symbol: 'USDC', decimals: 6 },
      token0Address: addr(4), token1Address: addr(3),
      rangeLowerPrice: 3000, rangeUpperPrice: 3500, priceCurrent: ETH_USD,
    };
}

function infoReply(body, mids = { BTC: '60000', ETH: String(ETH_USD) }) {
  switch (body.type) {
    case 'meta': return META;
    case 'allMids': return mids;
    case 'openOrders': return [];
    case 'clearinghouseState': return {
      withdrawable: '50000',
      marginSummary: { accountValue: '90000', totalMarginUsed: '0', totalNtlPos: '0' },
      assetPositions: [],
    };
    default: throw new Error(`consulta inesperada: ${body.type}`);
  }
}

/** Crea la proteccion y devuelve lo que se habria enviado a Hyperliquid. */
async function recordProtection(t, {
  stableIsToken0, protectionMode, pool = lpPool(stableIsToken0), asset = 'ETH', mid = ETH_USD, activeForUser = [],
}) {
  const sent = [];
  const records = [];
  let oid = 100;
  let cloid = 0;
  t.mock.method(Date, 'now', () => NOW);
  t.mock.method(balanceCacheService, 'refreshSnapshot', async () => ({}));
  t.mock.method(walletPurposesRepository, 'get', async () => 'hedge');
  t.mock.method(HyperliquidService.prototype, '_newCloid', () => { cloid += 1; return `0x${String(cloid).padStart(32, '0')}`; });
  t.mock.method(httpClient, 'post', async (url, body) => {
    if (url.endsWith('/info')) return { data: infoReply(body, { BTC: '60000', ETH: String(ETH_USD), [asset]: String(mid) }) };
    sent.push(JSON.parse(JSON.stringify(body)));
    const statuses = (body.action.orders || []).map(() => { oid += 1; return { resting: { oid } }; });
    return { data: { status: 'ok', response: { data: { statuses } } } };
  });

  const base = new HyperliquidService({ privateKey: TEST_KEY, address: ADDRESS });
  const hl = base.withOrigin ? base.withOrigin('hedge') : base;
  const quiet = new Proxy({}, { get: () => () => {} });
  let nextHedgeId = 0;
  const hedgeRepo = {
    create: async () => { nextHedgeId += 1; return nextHedgeId; },
    save: async () => {}, saveCycle: async () => {}, loadAllByUser: async () => [],
  };
  const hedges = new HedgeService(1, { id: 9 }, hl, quiet, { repo: hedgeRepo, notifier: quiet });

  await createProtectedPool({
    userId: 1,
    pool,
    accountId: 9,
    leverage: 5,
    configuredNotionalUsd: 3200,
    stopLossDifferencePct: 0.05,
    protectionMode,
  }, {
    availableAssets: [{ name: asset, maxLeverage: 25 }],
    mids: { [asset]: String(mid) },
    hyperliquidAccountsService: { resolveAccount: async () => ({ id: 9, alias: 'test', address: ADDRESS }) },
    protectedPoolRepository: {
      findReusableByIdentity: async () => null,
      listActiveByUser: async () => { if (activeForUser instanceof Error) throw activeForUser; return activeForUser; },
      create: async (record) => { records.push(record); return 77; },
      updateSnapshot: async () => 77,
      getById: async () => ({ id: 77, status: 'active' }),
    },
    hedgeRepository: { unlinkByProtectedPoolId: async () => {} },
    hedgeRegistry: { getOrCreate: async () => hedges },
    walletPurposeService: freeWallets,
    timeInRangeService: {
      computeRangeMetricsForPool: async () => null,
      applyRangeMetricsToSnapshot: (snapshot) => snapshot,
    },
  });

  const placed = hedges.getAll().map((h) => ({
    role: h.protectedRole, direction: h.direction, entryPrice: h.entryPrice, exitPrice: h.exitPrice,
    status: h.status, error: h.error,
  }));
  return { sent, record: records[0], placed };
}

function triggerOrders(sent) {
  return sent.flatMap((body) => (body.action.orders || []))
    .filter((order) => order.t?.trigger)
    .map((order) => ({ isBuy: order.b, triggerPx: Number(order.t.trigger.triggerPx), tpsl: order.t.trigger.tpsl }));
}

for (const protectionMode of ['static', 'dynamic']) {
  test(`H1 ${protectionMode}: con el estable como token1 se envia exactamente lo de antes`, async (t) => {
    const { sent, record } = await recordProtection(t, { stableIsToken0: false, protectionMode });
    if (process.env.WRITE_PROTECTION_GOLDEN) {
      // Solo para regenerar la referencia sobre el codigo anterior al arreglo.
      const all = fs.existsSync(GOLDEN) ? JSON.parse(fs.readFileSync(GOLDEN, 'utf8')) : {};
      all[protectionMode] = { sent, dynamicState: record.dynamicState };
      fs.writeFileSync(GOLDEN, `${JSON.stringify(all, null, 1)}\n`);
    }
    const golden = JSON.parse(fs.readFileSync(GOLDEN, 'utf8'))[protectionMode];
    assert.equal(JSON.stringify(sent, null, 1), JSON.stringify(golden.sent, null, 1));
    assert.equal(JSON.stringify(record.dynamicState), JSON.stringify(golden.dynamicState));
    assert.equal(record.rangeLowerPrice, 3000, 'la fila guarda el rango del pool');
  });

  test(`H1 ${protectionMode}: con el estable como token0 los disparos van en USD y a cada lado del precio`, async (t) => {
    const { sent, record, placed } = await recordProtection(t, { stableIsToken0: true, protectionMode });
    const triggers = triggerOrders(sent);
    const sell = triggers.find((o) => !o.isBuy);
    const buy = triggers.find((o) => o.isBuy);
    assert.ok(sell && buy, `faltan disparos: ${JSON.stringify(triggers)} ${JSON.stringify(placed)}`);
    // Short abajo: ETH cae por debajo de $3000 (= 1 / borde superior del pool).
    assert.equal(sell.triggerPx, 3000);
    // Long arriba: ETH sube por encima de $3500 (= 1 / borde inferior del pool).
    assert.equal(buy.triggerPx, 3500);
    assert.ok(sell.triggerPx < ETH_USD && ETH_USD < buy.triggerPx);

    const short = placed.find((h) => h.direction === 'short');
    const long = placed.find((h) => h.direction === 'long');
    assert.equal(short.role, 'downside');
    assert.equal(long.role, 'upside');
    assert.ok(Math.abs(short.exitPrice - 3000 * 1.0005) < 1e-6, `salida del short: ${short.exitPrice}`);
    assert.ok(Math.abs(long.exitPrice - 3500 * 0.9995) < 1e-6, `salida del long: ${long.exitPrice}`);
    assert.equal(record.rangeLowerPrice, 1 / 3500, 'la fila guarda el rango del pool, sin tocar');
    assert.equal(record.hedgePriceOrientation, 'volatile_usd', 'la fila dice en que orden van sus disparos');
    if (protectionMode === 'dynamic') {
      assert.ok(Math.abs(record.dynamicState.lowerReentryPrice - 3000 * (1 + record.reentryBufferPct)) < 1e-6);
      assert.ok(Math.abs(record.dynamicState.upperReentryPrice - 3500 * (1 - record.reentryBufferPct)) < 1e-6);
    }
  });
}

// El motor dinamico compara el mid de Hyperliquid (USD) con el rango guardado
// (orden del pool). Con el estable como token0 tiene que ver el rango en USD.
function dynamicRow(stableIsToken0, { hedgePriceOrientation = 'volatile_usd' } = {}) {
  const pool = lpPool(stableIsToken0);
  return {
    id: 5, userId: 1, accountId: 9, inferredAsset: 'ETH', protectionMode: 'dynamic', hedgePriceOrientation,
    token0Symbol: pool.token0.symbol, token1Symbol: pool.token1.symbol,
    rangeLowerPrice: pool.rangeLowerPrice, rangeUpperPrice: pool.rangeUpperPrice,
    stopLossDifferencePct: 0.05, reentryBufferPct: 0.01,
    breakoutConfirmDistancePct: 0.5, breakoutConfirmDurationSec: 0,
    dynamicState: { phase: 'neutral', regime: 'neutral' },
    hedges: { downside: { id: 1 }, upside: { id: 2 } },
  };
}

const USD_HEDGES = {
  1: { id: 1, status: 'waiting', direction: 'short', entryPrice: 3000, dynamicAnchorPrice: 3000, exitPrice: 3000 * 1.0005 },
  2: { id: 2, status: 'waiting', direction: 'long', entryPrice: 3500, dynamicAnchorPrice: 3500, exitPrice: 3500 * 0.9995 },
};

async function runDynamicTick(row, midUsd, hedges = USD_HEDGES) {
  const saved = [];
  const retargets = [];
  const svc = new ProtectedPoolDynamicService({
    protectedPoolRepository: { updateDynamicState: async (_u, _id, payload) => { saved.push(payload.dynamicState); } },
    hedgeRegistry: {
      getOrCreate: async () => ({
        getById: (id) => hedges[id],
        retargetPendingHedge: async (id, payload) => { retargets.push({ id, ...payload }); },
        updateOpenHedgeDynamicAnchor: async (id, payload) => { retargets.push({ id, ...payload }); },
      }),
    },
    marketService: { getAllPrices: async () => ({ ETH: String(midUsd) }) },
    logger: { info() {}, warn() {}, error() {} },
  });
  await svc.evaluateProtection(row);
  return { saved, retargets };
}

test('H1 dinamica: el motor lee el rango en USD con el estable como token0 (igual que con token1)', async () => {
  // ETH a $2900: por debajo del rango, rompe el borde inferior.
  const token1 = await runDynamicTick(dynamicRow(false), 2900);
  const token0 = await runDynamicTick(dynamicRow(true), 2900);
  assert.equal(token1.saved.at(-1).phase, 'lower_regime_confirmed');
  assert.equal(token0.saved.at(-1).phase, 'lower_regime_confirmed', JSON.stringify(token0.saved.at(-1)));
  assert.equal(token0.retargets.length, token1.retargets.length);
  token0.retargets.forEach((r, i) => {
    assert.ok(Math.abs(r.entryPrice - token1.retargets[i].entryPrice) < 1e-6, JSON.stringify([r, token1.retargets[i]]));
  });
});

test('H1 dinamica: una proteccion ya creada con disparos en el orden del pool se pausa y no se mueve nada', async () => {
  // Lo que dejo el codigo anterior en un pool USDC/WETH: disparos a ~0.0003.
  const legacy = {
    1: { id: 1, status: 'waiting', direction: 'short', entryPrice: 1 / 3500, dynamicAnchorPrice: 1 / 3500, exitPrice: (1 / 3500) * 1.0005 },
    2: { id: 2, status: 'waiting', direction: 'long', entryPrice: 1 / 3000, dynamicAnchorPrice: 1 / 3000, exitPrice: (1 / 3000) * 0.9995 },
  };
  const { saved, retargets } = await runDynamicTick(dynamicRow(true, { hedgePriceOrientation: null }), ETH_USD, legacy);
  assert.deepEqual(retargets, []);
  assert.equal(saved.at(-1).phase, 'paused');
  assert.equal(saved.at(-1).recoveryStatus, 'price_orientation_unknown');
});

for (const protectionMode of ['static', 'dynamic']) {
  test(`C-1 ${protectionMode}: sin un estable y un volatil no se crea (no hay forma de pasar a USD)`, async () => {
    const pool = lpPool(false);
    const exotic = { ...pool, token0: { symbol: 'WETH', decimals: 18 }, token1: { symbol: 'cbBTC', decimals: 8 },
      rangeLowerPrice: 0.03, rangeUpperPrice: 0.04, priceCurrent: 0.035 };
    await assert.rejects(
      createProtectedPool({
        userId: 1, pool: exotic, accountId: 9, leverage: 5, configuredNotionalUsd: 3200,
        stopLossDifferencePct: 0.05, protectionMode,
      }, {
        availableAssets: [{ name: 'ETH', maxLeverage: 25 }],
        mids: { ETH: String(ETH_USD), BTC: '60000' },
        hyperliquidAccountsService: { resolveAccount: async () => { throw new Error('no deberia llegar aqui'); } },
        protectedPoolRepository: { create: async () => { throw new Error('no deberia crear'); } },
        hedgeRegistry: { getOrCreate: async () => { throw new Error('no deberia armar coberturas'); } },
        walletPurposeService: freeWallets,
      }),
      (err) => err.name === 'ValidationError' && /no se puede proteger/i.test(err.message),
    );
  });
}

// Revision I-4: USDC/WBTC en Optimism (USDC es token0; cbBTC en Base igual,
// pero cbBTC aun no se mapea a BTC). El snapshot redondea los
// precios del pool a 6 decimales: con BTC a ~$100k eso es 0.00001 y un rango
// estrecho colapsa. Los disparos tienen que salir de los ticks a precision
// completa y redondearse solo al tick de Hyperliquid (5 cifras).
const { tickToPrice, compactNumber } = require('../src/services/uniswap/pool-math');
const { formatPrice } = require('../src/utils/format');

function btcPool({ lowUsd, highUsd, midUsd }) {
  const addr = (n) => `0x${String(n).padStart(40, '0')}`;
  // precio del pool = cbBTC por USDC = 1.0001^tick * 10^(6-8)
  const tickFor = (usd) => Math.round(Math.log(100 / usd) / Math.log(1.0001));
  const tickLower = tickFor(highUsd);
  const tickUpper = tickFor(lowUsd);
  const currentTick = tickFor(midUsd);
  const price = (tick) => compactNumber(tickToPrice(tick, 6, 8), 6);
  return {
    mode: 'lp_position', version: 'v3', network: 'optimism', identifier: '654',
    owner: addr(1), creator: addr(1), poolAddress: addr(2), currentValueUsd: 5000, inRange: true,
    token0: { symbol: 'USDC', decimals: 6 }, token1: { symbol: 'WBTC', decimals: 8 },
    token0Address: addr(3), token1Address: addr(5),
    tickLower, tickUpper, currentTick,
    rangeLowerPrice: price(tickLower), rangeUpperPrice: price(tickUpper), priceCurrent: price(currentTick),
  };
}

for (const protectionMode of ['static', 'dynamic']) {
  test(`I-4 ${protectionMode}: USDC/WBTC con rango estrecho, disparos desde los ticks a precision completa`, async (t) => {
    const pool = btcPool({ lowUsd: 98_000, highUsd: 102_000, midUsd: 100_500 });
    // El snapshot ya viene colapsado: los tres precios son 0.00001.
    assert.equal(pool.rangeLowerPrice, pool.rangeUpperPrice);
    const { sent, placed } = await recordProtection(t, { protectionMode, pool, asset: 'BTC', mid: 100_500 });
    const triggers = triggerOrders(sent);
    const sell = triggers.find((o) => !o.isBuy);
    const buy = triggers.find((o) => o.isBuy);
    assert.ok(sell && buy, `faltan disparos: ${JSON.stringify(triggers)} ${JSON.stringify(placed)}`);
    const usdLow = 1 / tickToPrice(pool.tickUpper, 6, 8);
    const usdHigh = 1 / tickToPrice(pool.tickLower, 6, 8);
    assert.equal(sell.triggerPx, Number(formatPrice(usdLow)));
    assert.equal(buy.triggerPx, Number(formatPrice(usdHigh)));
    assert.ok(Math.abs(sell.triggerPx - 98_000) < 20 && Math.abs(buy.triggerPx - 102_000) < 20, JSON.stringify(triggers));
    assert.ok(sell.triggerPx < 100_500 && 100_500 < buy.triggerPx);
  });
}

test('I-4: sin ticks, un rango que colapsa al pasarlo a USD no se crea', async (t) => {
  const { tickLower: _l, tickUpper: _u, currentTick: _c, ...pool } = btcPool({ lowUsd: 98_000, highUsd: 102_000, midUsd: 100_500 });
  await assert.rejects(
    recordProtection(t, { protectionMode: 'static', pool, asset: 'BTC', mid: 100_500 }),
    (err) => err.name === 'ValidationError',
  );
});

test('I-4: un disparo ya cruzado contra el mid de Hyperliquid en un LP en rango no se crea', async (t) => {
  // LP en rango 3000-3500 segun la cadena, pero Hyperliquid marca 3600: el BUY stop a 3500 saltaria al instante.
  await assert.rejects(
    recordProtection(t, { stableIsToken0: true, protectionMode: 'static', mid: 3600, asset: 'ETH' }),
    (err) => err.name === 'ValidationError' && /cruzad/i.test(err.message),
  );
});

// Revision 2, N-3: cancelar una cobertura normal o dinamica cierra cualquier
// posicion del activo en la cuenta. Por eso, como en delta-neutral, no se crea
// una segunda proteccion activa en la misma cuenta y el mismo activo.
for (const protectionMode of ['static', 'dynamic']) {
  for (const otherMode of ['delta_neutral', 'static', 'dynamic']) {
    test(`N-3 ${protectionMode}: con una ${otherMode} activa en la misma cuenta y activo no se crea`, async (t) => {
      await assert.rejects(
        recordProtection(t, {
          stableIsToken0: false, protectionMode,
          activeForUser: [{ id: 40, accountId: 9, inferredAsset: 'ETH', status: 'active', protectionMode: otherMode }],
        }),
        (err) => err.name === 'ValidationError' && err.message === 'Ya existe otra proteccion activa en ETH para esta cuenta.',
      );
    });
  }

  test(`N-3 ${protectionMode}: otra cuenta u otro activo no lo impiden`, async (t) => {
    const { record } = await recordProtection(t, {
      stableIsToken0: false, protectionMode,
      activeForUser: [
        { id: 40, accountId: 10, inferredAsset: 'ETH', status: 'active', protectionMode: 'delta_neutral' },
        { id: 41, accountId: 9, inferredAsset: 'BTC', status: 'active', protectionMode: 'static' },
      ],
    });
    assert.equal(record.protectionMode, protectionMode);
  });
}

for (const protectionMode of ['static', 'dynamic']) {
  test(`${protectionMode}: si no se pueden leer las demas protecciones, no se crea y se pide reintentar`, async (t) => {
    await assert.rejects(
      recordProtection(t, { stableIsToken0: false, protectionMode, activeForUser: new Error('connection terminated') }),
      (err) => err.status === 409 && err.code === 'PROTECTION_CHECK_UNAVAILABLE' && /vuelve a intentarlo/i.test(err.message),
    );
  });
}

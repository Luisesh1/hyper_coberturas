const test = require('node:test');
const assert = require('node:assert/strict');

const TradingService = require('../src/services/trading.service');
const balanceCacheService = require('../src/services/balance-cache.service');

function withPatched(object, patches) {
  const originals = {};
  for (const [key, value] of Object.entries(patches)) {
    originals[key] = object[key];
    object[key] = value;
  }
  return () => {
    for (const [key, value] of Object.entries(originals)) {
      object[key] = value;
    }
  };
}

function createTrading(overrides = {}) {
  const hl = {
    getAssetMeta: async () => ({ index: 0, szDecimals: 3 }),
    getAllMids: async () => ({ BTC: '50000' }),
    getClearinghouseState: async () => ({
      marginSummary: { accountValue: '1000', totalMarginUsed: '100', totalNtlPos: '500' },
      withdrawable: '900',
      assetPositions: [],
    }),
    updateLeverage: async () => {},
    placeOrder: async () => ({ statuses: ['ok'] }),
    getOpenOrders: async () => [],
    getAssetIndex: async () => 0,
    cancelOrder: async () => ({ ok: true }),
    ...overrides.hl,
  };

  const tgCalls = [];
  const tg = {
    notifyTradeOpen: (payload) => tgCalls.push(['open', payload]),
    notifyTradeClose: (payload) => tgCalls.push(['close', payload]),
    ...overrides.tg,
  };

  const account = {
    id: 8,
    alias: 'Cuenta Alpha',
    address: '0x00000000000000000000000000000000000000AA',
    shortAddress: '0x0000...00AA',
    label: 'Cuenta Alpha · 0x0000...00AA',
  };

  return {
    account,
    tgCalls,
    service: new TradingService(1, account, hl, tg),
  };
}

test('getAccountState reutiliza snapshot cacheado y expone metadata de cuenta', async () => {
  const { service, account } = createTrading();
  const release = withPatched(balanceCacheService, {
    getSnapshot: async () => ({
      accountValue: 1200,
      totalMarginUsed: 150,
      totalNtlPos: 600,
      withdrawable: 1050,
      positions: [{ asset: 'BTC', side: 'long' }],
      openOrders: [],
      lastUpdatedAt: 456,
    }),
  });

  try {
    const state = await service.getAccountState();
    assert.equal(state.account.alias, account.alias);
    assert.equal(state.accountValue, 1200);
    assert.equal(state.positions.length, 1);
  } finally {
    release();
  }
});

test('openPosition refresca cache y notifica incluyendo la cuenta', async () => {
  const { service, tgCalls, account } = createTrading();
  const cacheCalls = [];
  const release = withPatched(balanceCacheService, {
    refreshSnapshot: async (userId, accountId) => cacheCalls.push([userId, accountId]),
  });

  try {
    const result = await service.openPosition({
      asset: 'BTC',
      side: 'long',
      size: 0.01,
      leverage: 5,
      marginMode: 'cross',
    });

    assert.equal(result.account.alias, account.alias);
    assert.deepEqual(cacheCalls, [[1, 8]]);
    assert.equal(tgCalls[0][0], 'open');
    assert.equal(tgCalls[0][1].account.alias, account.alias);
  } finally {
    release();
  }
});

test('openPosition propaga el cloid idempotente hasta Hyperliquid', async () => {
  const placed = [];
  const { service } = createTrading({
    hl: {
      placeOrder: async (input) => {
        placed.push(input);
        return { statuses: ['ok'] };
      },
    },
  });
  const release = withPatched(balanceCacheService, {
    refreshSnapshot: async () => {},
  });

  try {
    await service.openPosition({
      asset: 'BTC',
      side: 'short',
      size: 0.01,
      leverage: 5,
      marginMode: 'isolated',
      cloid: '0x0123456789abcdef0123456789abcdef',
    });
    assert.equal(placed[0].cloid, '0x0123456789abcdef0123456789abcdef');
  } finally {
    release();
  }
});

test('closePosition refresca cache y notifica incluyendo la cuenta', async () => {
  const { service, tgCalls, account } = createTrading({
    hl: {
      getClearinghouseState: async () => ({
        assetPositions: [{
          position: {
            coin: 'BTC',
            szi: '0.015',
            entryPx: '50000',
          },
        }],
      }),
      getAssetMeta: async () => ({ index: 0, szDecimals: 3 }),
      getAllMids: async () => ({ BTC: '51000' }),
      placeOrder: async () => ({ statuses: ['ok'] }),
    },
  });
  const cacheCalls = [];
  const release = withPatched(balanceCacheService, {
    refreshSnapshot: async (userId, accountId) => cacheCalls.push([userId, accountId]),
  });

  try {
    const result = await service.closePosition({
      asset: 'BTC',
      size: 0.01,
    });

    assert.equal(result.account.alias, account.alias);
    assert.equal(result.action, 'close');
    assert.equal(result.closedSize, 0.01);
    assert.equal(result.openPrice, 50000);
    assert.equal(result.pnl, 8.98);
    assert.deepEqual(cacheCalls, [[1, 8]]);
    assert.equal(tgCalls[0][0], 'close');
    assert.equal(tgCalls[0][1].account.alias, account.alias);
    assert.equal(tgCalls[0][1].openPrice, 50000);
    assert.equal(tgCalls[0][1].pnl, 8.98);
  } finally {
    release();
  }
});

test('closePosition calcula pnl para posiciones short', async () => {
  const { service, tgCalls } = createTrading({
    hl: {
      getClearinghouseState: async () => ({
        assetPositions: [{
          position: {
            coin: 'BTC',
            szi: '-0.02',
            entryPx: '50000',
          },
        }],
      }),
      getAssetMeta: async () => ({ index: 0, szDecimals: 3 }),
      getAllMids: async () => ({ BTC: '49000' }),
      placeOrder: async () => ({ statuses: ['ok'] }),
    },
  });
  const release = withPatched(balanceCacheService, {
    refreshSnapshot: async () => {},
  });

  try {
    const result = await service.closePosition({ asset: 'BTC' });
    assert.equal(result.closedSide, 'short');
    assert.equal(result.openPrice, 50000);
    assert.equal(result.pnl, 18.04);
    assert.equal(tgCalls[0][1].pnl, 18.04);
  } finally {
    release();
  }
});

test('closePosition con lado esperado no envia nada si la posicion es del otro', async () => {
  let orders = 0;
  const service = new TradingService(1, { id: 1 }, {
    getClearinghouseState: async () => ({ assetPositions: [{ position: { coin: 'BTC', szi: '-0.5', entryPx: '100' } }] }),
    placeOrder: async () => { orders += 1; },
  }, {});
  await assert.rejects(service.closePosition({ asset: 'BTC', side: 'long', size: 0.5 }), /SHORT/);
  assert.equal(orders, 0);
});

test('closePosition falla si no existe posicion abierta y no refresca cache', async () => {
  const { service, tgCalls } = createTrading({
    hl: {
      getClearinghouseState: async () => ({
        assetPositions: [],
      }),
    },
  });
  const cacheCalls = [];
  const release = withPatched(balanceCacheService, {
    refreshSnapshot: async (userId, accountId) => cacheCalls.push([userId, accountId]),
  });

  try {
    await assert.rejects(
      () => service.closePosition({ asset: 'BTC' }),
      /No existe posicion abierta en BTC/
    );
    assert.deepEqual(cacheCalls, []);
    assert.deepEqual(tgCalls, []);
  } finally {
    release();
  }
});

test('cancelOrder refresca cache y devuelve la cuenta', async () => {
  const { service, account } = createTrading({
    hl: {
      getAssetIndex: async () => 5,
      cancelOrder: async () => ({ ok: true, cancelled: 123 }),
    },
  });
  const cacheCalls = [];
  const release = withPatched(balanceCacheService, {
    refreshSnapshot: async (userId, accountId) => cacheCalls.push([userId, accountId]),
  });

  try {
    const result = await service.cancelOrder('BTC', 123);

    assert.equal(result.success, true);
    assert.equal(result.account.alias, account.alias);
    assert.equal(result.result.cancelled, 123);
    assert.deepEqual(cacheCalls, [[1, 8]]);
  } finally {
    release();
  }
});

const TRIGGER = {
  coin: 'BTC', side: 'A', isTrigger: true, reduceOnly: true, isPositionTpsl: false,
  orderType: 'Stop Market', sz: '0.5', triggerPx: '49000.0', timestamp: 5, oid: 9,
};

test('getProtectionOrders devuelve solo los trigger reduce-only del lado de cierre', async () => {
  const rows = [
    TRIGGER,
    { ...TRIGGER, orderType: 'Take Profit Limit', triggerPx: '60000.0', sz: '0.0', isPositionTpsl: true },
    { ...TRIGGER, side: 'B' },
    { ...TRIGGER, coin: 'ETH' },
    { coin: 'ETH' },
    { ...TRIGGER, reduceOnly: false },
    // Ordenes limite corrientes del usuario: ni protegen ni bloquean.
    { ...TRIGGER, orderType: 'Limit', isTrigger: false, reduceOnly: false, triggerPx: '0.0' },
    { ...TRIGGER, orderType: 'Limit', isTrigger: false, side: 'B', triggerPx: undefined },
  ];
  const { service } = createTrading({ hl: { getFrontendOpenOrders: async () => rows } });
  assert.deepEqual(await service.getProtectionOrders({ asset: 'btc', side: 'long' }), [
    { kind: 'sl', oid: 9, triggerPx: 49000, size: 0.5, coversPosition: false, timestamp: 5 },
    { kind: 'tp', oid: 9, triggerPx: 60000, size: 0, coversPosition: true, timestamp: 5 },
  ]);
});

test('getProtectionOrders falla si no puede leer o interpretar las ordenes', async () => {
  const bad = [
    { orderType: 'Raro' }, { side: 'Sell' }, { side: undefined }, { isTrigger: undefined }, { isTrigger: 'true' },
    { reduceOnly: undefined }, { sz: undefined }, { sz: 'x' }, { sz: '' }, { triggerPx: undefined }, { triggerPx: null },
    { timestamp: undefined }, { sz: '0.0' }, { sz: '0.0', isPositionTpsl: undefined }, { coin: undefined },
  ].map((change) => async () => [{ ...TRIGGER, ...change }]);
  for (const getFrontendOpenOrders of [async () => { throw new Error('HL down'); }, async () => null, ...bad]) {
    const { service } = createTrading({ hl: { getFrontendOpenOrders } });
    await assert.rejects(service.getProtectionOrders({ asset: 'BTC', side: 'long' }), getFrontendOpenOrders.toString());
  }
});

test('getMarkPrice lee el mark del activo y falla si no esta', async () => {
  const hl = { getMetaAndAssetCtxs: async () => [{ universe: [{ name: 'ETH' }, { name: 'BTC' }] }, [{ markPx: '3000' }, { markPx: '50000.5' }]] };
  const { service } = createTrading({ hl });
  assert.equal(await service.getMarkPrice({ asset: 'btc' }), 50000.5);
  await assert.rejects(service.getMarkPrice({ asset: 'SOL' }), /mark no disponible/);
});

test('openPosition distingue un fallo previo al envio de uno posterior', async () => {
  const args = { asset: 'BTC', side: 'long', size: 0.001, leverage: 5, marginMode: 'cross' };
  const release = withPatched(balanceCacheService, { refreshSnapshot: async () => {} });
  const fail = (message) => async () => { throw new Error(message); };
  try {
    for (const hl of [{ getAllMids: fail('x') }, { updateLeverage: fail('x') }, { getAllMids: async () => ({}) }]) {
      await assert.rejects(createTrading({ hl }).service.openPosition(args), (err) => err.orderNotSent === true);
    }
    await assert.rejects(createTrading().service.openPosition({ ...args, size: 100 }), (err) => /Margen/.test(err.message) && err.orderNotSent);
    const afterSend = [
      createTrading({ hl: { placeOrder: fail('timeout') } }),
      createTrading({ tg: { notifyTradeOpen: () => { throw new Error('tg'); } } }),
    ];
    for (const { service } of afterSend) {
      await assert.rejects(service.openPosition(args), (err) => err.orderNotSent === undefined);
    }
  } finally {
    release();
  }
});

test('getMidPrice lee el mid del activo y falla si no esta', async () => {
  const { service } = createTrading();
  assert.equal(await service.getMidPrice({ asset: 'btc' }), 50000);
  await assert.rejects(service.getMidPrice({ asset: 'SOL' }), /no disponible/);
});

test('un fallo tras enviar la entrada lleva el mid con el que se calculo la orden', async () => {
  const args = { asset: 'BTC', side: 'long', size: 0.001, leverage: 5, marginMode: 'cross' };
  const { service } = createTrading({ hl: { placeOrder: async () => { throw new Error('timeout'); } } });
  await assert.rejects(service.openPosition(args), (err) => err.orderMidPrice === 50000);
});

test('setSLTP pone el identificador pedido a cada orden y devuelve sus oid', async () => {
  const sent = [];
  const { service } = createTrading({
    hl: {
      getPosition: async () => ({ szi: '1' }),
      placeSL: async (args) => { sent.push(args.cloid); return 11; },
      placeTP: async (args) => { sent.push(args.cloid); return 12; },
    },
  });
  const restore = withPatched(balanceCacheService, { refreshSnapshot: async () => {} });
  try {
    const { result } = await service.setSLTP({ asset: 'BTC', side: 'long', size: 1, slPrice: 90, tpPrice: 110, slCloid: '0xa', tpCloid: '0xb' });
    assert.deepEqual([result.slOid, result.tpOid, sent], [11, 12, ['0xa', '0xb']]);
  } finally {
    restore();
  }
});

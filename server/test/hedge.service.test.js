const test = require('node:test');
const assert = require('node:assert/strict');

const HedgeService = require('../src/services/hedge.service');

function createService({ hlOverrides = {}, notifierOverrides = {} } = {}) {
  const repo = {
    create: async () => 2,
    save: async () => {},
    saveCycle: async () => {},
    loadAllByUser: async () => [],
  };

  const events = {
    created: 0,
    updated: 0,
    errors: [],
    partialCoverage: [],
  };

  const notifier = {
    created: () => { events.created += 1; },
    updated: () => { events.updated += 1; },
    opened: () => {},
    reconciled: () => {},
    protectionMissing: () => {},
    partialCoverage: (_hedge, payload) => { events.partialCoverage.push(payload); },
    cycleComplete: () => {},
    cancelled: () => {},
    error: (_hedge, err) => { events.errors.push(err.message); },
    ...notifierOverrides,
  };

  const hl = {
    getOpenOrders: async () => [],
    getPosition: async () => null,
    getUserFills: async () => [],
    cancelOrder: async () => ({}),
    placeOrder: async () => ({ oid: 999 }),
    getAllMids: async () => ({ BTC: '69900', ETH: '2490' }),
    getAssetMeta: async () => ({ index: 0, szDecimals: 5 }),
    updateLeverage: async () => ({}),
    ...hlOverrides,
  };

  const service = new HedgeService(
    1,
    { id: 10, alias: 'Test', address: '0x123' },
    hl,
    null,
    { repo, notifier }
  );

  service._placeEntryOrder = async () => {};
  return { service, events };
}

function buildHedge(overrides = {}) {
  return {
    id: 1,
    userId: 1,
    accountId: 10,
    account: { id: 10, alias: 'Test', address: '0x123' },
    asset: 'BTC',
    direction: 'short',
    entryPrice: 70000,
    exitPrice: 71000,
    dynamicAnchorPrice: 70000,
    size: 0.00771,
    leverage: 5,
    label: 'BTC Hedge',
    marginMode: 'isolated',
    status: 'entry_pending',
    createdAt: Date.now() - 60_000,
    openedAt: null,
    closedAt: null,
    openPrice: null,
    closePrice: null,
    unrealizedPnl: null,
    entryOid: 111,
    slOid: null,
    assetIndex: 0,
    szDecimals: 5,
    positionSize: null,
    error: null,
    cycles: [],
    cycleCount: 0,
    positionKey: '1:10:1:1:0',
    closingStartedAt: null,
    slPlacedAt: null,
    lastFillAt: null,
    lastReconciledAt: Date.now() - 60_000,
    entryFillOid: null,
    entryFillTime: null,
    entryFeePaid: 0,
    fundingAccum: 0,
    entryPlacedAt: Date.now() - 20_000,
    partialCoverageInfo: null,
    ...overrides,
  };
}

function bindRealPlaceEntryOrder(service) {
  service._placeEntryOrder = HedgeService.prototype._placeEntryOrder.bind(service);
}

test('permite una cobertura long y una short del mismo activo', async () => {
  const { service } = createService();

  service.hedges.set(1, {
    id: 1,
    asset: 'BTC',
    direction: 'short',
    status: 'entry_pending',
  });

  const hedge = await service.createHedge({
    asset: 'BTC',
    direction: 'long',
    entryPrice: 70000,
    exitPrice: 69000,
    size: 0.001,
    leverage: 5,
  });

  assert.equal(hedge.asset, 'BTC');
  assert.equal(hedge.direction, 'long');
});

test('rechaza una segunda cobertura activa con el mismo activo y direccion', async () => {
  const { service } = createService();

  service.hedges.set(1, {
    id: 1,
    asset: 'BTC',
    direction: 'short',
    status: 'entry_pending',
  });

  await assert.rejects(
    () =>
      service.createHedge({
        asset: 'BTC',
        direction: 'short',
        entryPrice: 70000,
        exitPrice: 71000,
        size: 0.001,
        leverage: 5,
      }),
    /Ya existe una cobertura SHORT activa para BTC/
  );
});

test('retarget pending hedge ignora al propio hedge en validacion de duplicados', async () => {
  let cancelCalls = 0;
  let placed = 0;
  const { service } = createService({
    hlOverrides: {
      cancelOrder: async () => { cancelCalls += 1; },
    },
  });
  const hedge = buildHedge({
    id: 5,
    asset: 'ETH',
    direction: 'long',
    entryPrice: 3500,
    exitPrice: 3325,
    size: 0.5,
    entryOid: 909,
    status: 'entry_pending',
  });
  service.hedges.set(hedge.id, hedge);
  service._ensureEntryConfig = async () => {};
  service._placeEntryOrder = async () => { placed += 1; };

  await service.retargetPendingHedge(hedge.id, {
    entryPrice: 3000,
    exitPrice: 2850,
    label: 'ETH Reentrada long',
  });

  assert.equal(cancelCalls, 1);
  assert.equal(placed, 1);
  assert.equal(hedge.entryPrice, 3000);
  assert.equal(hedge.exitPrice, 2850);
  assert.equal(hedge.label, 'ETH Reentrada long');
});

test('update open hedge exit ignora al propio hedge en validacion de duplicados', async () => {
  let ensured = 0;
  const { service } = createService();
  const hedge = buildHedge({
    id: 6,
    asset: 'ETH',
    direction: 'long',
    entryPrice: 3500,
    exitPrice: 3325,
    size: 0.5,
    status: 'open_protected',
    slOid: 888,
  });
  service.hedges.set(hedge.id, hedge);
  service._ensureEntryConfig = async () => {};
  service._ensureStopLoss = async () => {
    ensured += 1;
    hedge.status = 'open_protected';
    return { placed: true, transitioned: false };
  };

  await service.updateOpenHedgeExit(hedge.id, 3200);

  assert.equal(hedge.exitPrice, 3200);
  assert.equal(ensured, 1);
});

test('update open hedge dynamic anchor conserva entryPrice historico y recoloca SL', async () => {
  let ensured = 0;
  const { service } = createService();
  const hedge = buildHedge({
    id: 7,
    asset: 'ETH',
    direction: 'long',
    entryPrice: 90.9,
    dynamicAnchorPrice: 90.9,
    exitPrice: 90.85455,
    size: 0.5,
    status: 'open_protected',
    slOid: 777,
  });
  service.hedges.set(hedge.id, hedge);
  service._ensureEntryConfig = async () => {};
  service._ensureStopLoss = async () => {
    ensured += 1;
    hedge.status = 'open_protected';
    hedge.slOid = 999;
    return { placed: true, transitioned: false };
  };

  await service.updateOpenHedgeDynamicAnchor(hedge.id, {
    dynamicAnchorPrice: 110,
    exitPrice: 109.945,
    label: 'ETH Proteccion alza',
  });

  assert.equal(hedge.entryPrice, 90.9);
  assert.equal(hedge.dynamicAnchorPrice, 110);
  assert.equal(hedge.exitPrice, 109.945);
  assert.equal(hedge.label, 'ETH Proteccion alza');
  assert.equal(ensured, 1);
});

test('prioriza fill existente antes de forzar una IOC', async () => {
  let placeCalls = 0;
  let recovered = 0;
  const { service } = createService({
    hlOverrides: {
      getPosition: async () => ({ szi: '-0.00771', entryPx: '69920', unrealizedPnl: '0' }),
      placeOrder: async () => {
        placeCalls += 1;
        return { oid: 555 };
      },
    },
  });
  const hedge = buildHedge();

  service._recoverEntryFromExchange = async (target) => {
    recovered += 1;
    target.status = 'entry_filled_pending_sl';
    return true;
  };

  await service._reconcileTriggeredEntry(hedge, {
    currentPrice: 69900,
    openOrders: [{ oid: 111 }],
    openOrdersAvailable: true,
    source: 'monitor',
  });

  assert.equal(recovered, 1);
  assert.equal(placeCalls, 0);
  assert.equal(hedge.status, 'entry_filled_pending_sl');
});

test('regresion: monitor y websocket no pueden abrir dos veces el mismo ciclo', async () => {
  let getOpenOrdersCalls = 0;
  let cancelCalls = 0;
  let placeCalls = 0;
  const { service } = createService({
    hlOverrides: {
      getOpenOrders: async () => {
        getOpenOrdersCalls += 1;
        return getOpenOrdersCalls === 1 ? [{ oid: 111 }] : [];
      },
      cancelOrder: async () => {
        cancelCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 10));
      },
      placeOrder: async () => {
        placeCalls += 1;
        return { oid: 222 };
      },
    },
  });
  const hedge = buildHedge();

  service._ensureEntryConfig = async () => {};
  service._recoverEntryFromExchange = async () => false;

  await Promise.all([
    service._reconcileTriggeredEntry(hedge, { currentPrice: 69900, source: 'monitor' }),
    service._handleEntryTrigger(hedge, 69900),
  ]);

  assert.equal(cancelCalls, 1);
  assert.equal(placeCalls, 1);
  assert.equal(hedge.entryOid, 222);
});

test('no envia IOC si la cancelacion del trigger falla', async () => {
  let placeCalls = 0;
  const { service } = createService({
    hlOverrides: {
      getOpenOrders: async () => [{ oid: 111 }],
      cancelOrder: async () => {
        throw new Error('cancel failed');
      },
      placeOrder: async () => {
        placeCalls += 1;
        return { oid: 333 };
      },
    },
  });
  const hedge = buildHedge();

  service._ensureEntryConfig = async () => {};
  service._recoverEntryFromExchange = async () => false;

  await service._reconcileTriggeredEntry(hedge, {
    currentPrice: 69900,
    openOrders: [{ oid: 111 }],
    openOrdersAvailable: true,
    source: 'monitor',
  });

  assert.equal(placeCalls, 0);
  assert.equal(hedge.entryOid, 111);
  assert.match(hedge.error, /cancelacion no confirmada/);
  assert.equal(hedge.status, 'entry_pending');
});

test('si la orden desaparece pero la posicion ya existe, reconcilia sin abrir otra entrada', async () => {
  let placeCalls = 0;
  let recovered = 0;
  const { service } = createService({
    hlOverrides: {
      getOpenOrders: async () => [],
      getPosition: async () => ({ szi: '-0.00771', entryPx: '69920', unrealizedPnl: '0' }),
      placeOrder: async () => {
        placeCalls += 1;
        return { oid: 444 };
      },
    },
  });
  const hedge = buildHedge();

  service._recoverEntryFromExchange = async (target) => {
    recovered += 1;
    target.status = 'entry_filled_pending_sl';
    return true;
  };

  await service._reconcileTriggeredEntry(hedge, {
    currentPrice: 69900,
    openOrders: [],
    openOrdersAvailable: true,
    source: 'monitor',
  });

  assert.equal(recovered, 1);
  assert.equal(placeCalls, 0);
  assert.equal(hedge.status, 'entry_filled_pending_sl');
});

test('si la orden desaparece sin fill ni posicion, permite una sola IOC', async () => {
  let placeCalls = 0;
  const { service } = createService({
    hlOverrides: {
      getOpenOrders: async () => [],
      getPosition: async () => null,
      getUserFills: async () => [],
      placeOrder: async () => {
        placeCalls += 1;
        return { oid: 555 };
      },
    },
  });
  const hedge = buildHedge({
    asset: 'ETH',
    label: 'ETH Hedge',
    entryPrice: 2500,
    exitPrice: 2550,
    size: 0.2,
    entryOid: 777,
  });

  service._ensureEntryConfig = async () => {};

  await service._reconcileTriggeredEntry(hedge, {
    currentPrice: 2490,
    openOrders: [],
    openOrdersAvailable: true,
    source: 'monitor',
  });

  assert.equal(placeCalls, 1);
  assert.equal(hedge.entryOid, 555);
  assert.equal(hedge.asset, 'ETH');
});

test('bloquea una nueva stop entry mientras el rescate IOC sigue en progreso', async () => {
  let placeTriggerEntryCalls = 0;
  let resolvePlaceOrder;
  let markPlaceOrderStarted;
  const placeOrderStarted = new Promise((resolve) => { markPlaceOrderStarted = resolve; });
  const placeOrderPending = new Promise((resolve) => { resolvePlaceOrder = resolve; });
  const { service } = createService({
    hlOverrides: {
      cancelOrder: async () => ({}),
      getOpenOrders: async () => [],
      getPosition: async () => null,
      placeOrder: async () => {
        markPlaceOrderStarted();
        return placeOrderPending;
      },
      placeTriggerEntry: async () => {
        placeTriggerEntryCalls += 1;
        return 4321;
      },
    },
  });
  const hedge = buildHedge();

  service._ensureEntryConfig = async () => {};
  service._recoverEntryFromExchange = async () => false;
  bindRealPlaceEntryOrder(service);

  const rescuePromise = service._reconcileTriggeredEntry(hedge, {
    currentPrice: 69900,
    openOrders: [{ oid: 111 }],
    openOrdersAvailable: true,
    source: 'monitor',
  });

  await placeOrderStarted;
  const placeResult = await service._placeEntryOrder(hedge, {
    openOrders: [],
    openOrdersAvailable: true,
  });

  assert.equal(placeResult.placed, false);
  assert.equal(placeResult.reason, 'transition_in_progress');
  assert.equal(placeTriggerEntryCalls, 0);

  resolvePlaceOrder({ oid: 222 });
  await rescuePromise;
  assert.equal(hedge.entryOid, 222);
});

test('monitor no rearma una entry faltante si el rescate sigue en progreso', async () => {
  let placeTriggerEntryCalls = 0;
  const { service } = createService({
    hlOverrides: {
      getOpenOrders: async () => [],
      getPosition: async () => null,
      placeTriggerEntry: async () => {
        placeTriggerEntryCalls += 1;
        return 1234;
      },
    },
  });
  const hedge = buildHedge({
    entryOid: null,
    entryPlacedAt: null,
  });

  hedge._entryRescueInProgress = true;
  service.hedges.set(hedge.id, hedge);
  bindRealPlaceEntryOrder(service);
  service._ensureEntryConfig = async () => {};

  await service._monitorPositions();

  assert.equal(placeTriggerEntryCalls, 0);
  assert.equal(hedge.entryOid, null);
});

test('monitor no recoloca una entry desaparecida si el rescate sigue en progreso', async () => {
  let placeTriggerEntryCalls = 0;
  let recoverCalls = 0;
  const { service } = createService({
    hlOverrides: {
      getOpenOrders: async () => [],
      getPosition: async () => null,
      placeTriggerEntry: async () => {
        placeTriggerEntryCalls += 1;
        return 9876;
      },
    },
  });
  const hedge = buildHedge();

  hedge._entryRescueInProgress = true;
  service.hedges.set(hedge.id, hedge);
  bindRealPlaceEntryOrder(service);
  service._ensureEntryConfig = async () => {};
  service._recoverEntryFromExchange = async () => {
    recoverCalls += 1;
    return false;
  };

  await service._monitorPositions();

  assert.equal(placeTriggerEntryCalls, 0);
  assert.equal(recoverCalls, 0);
  assert.equal(hedge.entryOid, 111);
});

test('marca error si detecta una posicion mayor al tamano esperado', async () => {
  let placeCalls = 0;
  const cancelledOids = [];
  const { service, events } = createService({
    hlOverrides: {
      getOpenOrders: async () => [{ oid: 111, coin: 'BTC', side: 'A', sz: '0.00771', reduceOnly: false }],
      cancelOrder: async (_assetIndex, oid) => { cancelledOids.push(oid); },
      getPosition: async () => ({ szi: '-0.01542', entryPx: '69920', unrealizedPnl: '0' }),
      placeOrder: async () => {
        placeCalls += 1;
        return { oid: 666 };
      },
    },
  });
  const hedge = buildHedge();

  await service._reconcileTriggeredEntry(hedge, {
    currentPrice: 69900,
    openOrders: [{ oid: 111 }],
    openOrdersAvailable: true,
    source: 'monitor',
  });

  assert.equal(placeCalls, 0);
  assert.equal(hedge.status, 'error');
  assert.match(hedge.error, /Posicion sobredimensionada detectada/);
  assert.equal(events.errors.length, 1);
  assert.deepEqual(cancelledOids, [111]);
});

test('fill parcial cancela entradas remanentes y notifica cobertura insuficiente', async () => {
  const cancelledOids = [];
  let ensured = 0;
  const { service, events } = createService({
    hlOverrides: {
      getAllMids: async () => ({ BTC: '69960', ETH: '2490' }),
      getPosition: async () => ({ szi: '-0.004', entryPx: '69950', unrealizedPnl: '0' }),
      getOpenOrders: async () => [
        { oid: 991, coin: 'BTC', side: 'A', sz: '0.00771', reduceOnly: false },
      ],
      cancelOrder: async (_assetIndex, oid) => { cancelledOids.push(oid); },
    },
  });
  const hedge = buildHedge();

  service._ensureStopLoss = async (target) => {
    ensured += 1;
    target.status = 'open_protected';
    return { placed: true, transitioned: true };
  };

  await service._onEntryFill(hedge, {
    oid: 111,
    px: '69950',
    sz: '0.004',
    time: Date.now(),
    fee: '0.01',
  });

  assert.equal(ensured, 1);
  assert.equal(hedge.status, 'open_protected');
  assert.equal(hedge.positionSize, 0.004);
  assert.deepEqual(cancelledOids, [991]);
  assert.equal(events.partialCoverage.length, 1);
  assert.match(events.partialCoverage[0].message, /Cobertura parcial detectada/);
});

test('fill parcial cancela todas las entradas relacionadas aunque tengan tamano distinto', async () => {
  const cancelledOids = [];
  let ensured = 0;
  const { service, events } = createService({
    hlOverrides: {
      getAllMids: async () => ({ BTC: '69960', ETH: '2490' }),
      getPosition: async () => ({ szi: '-0.004', entryPx: '69950', unrealizedPnl: '0' }),
      getOpenOrders: async () => [
        { oid: 991, coin: 'BTC', side: 'A', sz: '0.00771', reduceOnly: false },
        { oid: 992, coin: 'BTC', side: 'A', sz: '0.00321', reduceOnly: false },
        { oid: 993, coin: 'BTC', side: 'B', sz: '0.004', reduceOnly: true },
      ],
      cancelOrder: async (_assetIndex, oid) => { cancelledOids.push(oid); },
    },
  });
  const hedge = buildHedge();

  service._ensureStopLoss = async (target) => {
    ensured += 1;
    target.status = 'open_protected';
    return { placed: true, transitioned: true };
  };

  await service._onEntryFill(hedge, {
    oid: 111,
    px: '69950',
    sz: '0.004',
    time: Date.now(),
    fee: '0.01',
  });

  assert.equal(ensured, 1);
  assert.equal(hedge.status, 'open_protected');
  assert.equal(hedge.positionSize, 0.004);
  assert.deepEqual(cancelledOids.sort((a, b) => a - b), [991, 992]);
  assert.equal(events.partialCoverage.length, 1);
});

test('no duplica la alerta de cobertura parcial si el tamano abierto no cambia', async () => {
  const { service, events } = createService();
  const hedge = buildHedge();

  const first = await service._notifyPartialCoverage(hedge, 0.004, 'entry_fill');
  const second = await service._notifyPartialCoverage(hedge, 0.004, 'entry_fill');

  assert.ok(first);
  assert.equal(second, first);
  assert.equal(events.partialCoverage.length, 1);
  assert.equal(hedge.partialCoverageInfo.actualSize, 0.004);
  assert.ok(Math.abs(hedge.partialCoverageInfo.missingSize - 0.00371) < 1e-12);
});

test('reutiliza un SL existente si slOid se perdio antes de recolocarlo', async () => {
  let placeSlCalls = 0;
  const { service } = createService({
    hlOverrides: {
      getPosition: async () => ({ szi: '-0.00771', entryPx: '69920', unrealizedPnl: '0' }),
      getOpenOrders: async () => [{
        oid: 4321,
        coin: 'BTC',
        side: 'B',
        sz: '0.00771',
        reduceOnly: true,
      }],
      placeSL: async () => {
        placeSlCalls += 1;
        return 9999;
      },
    },
  });
  const hedge = buildHedge({
    status: 'entry_filled_pending_sl',
    entryOid: null,
    slOid: null,
    positionSize: 0.00771,
  });

  const result = await service._ensureStopLoss(hedge);

  assert.equal(placeSlCalls, 0);
  assert.equal(result.placed, false);
  assert.equal(hedge.slOid, 4321);
  assert.equal(hedge.status, 'open_protected');
});

// Regresion: `getPosition` fallaba (timeout, 429) y el `.catch` devolvia
// `null`, lo mismo que "sin posicion". El monitor cerraba el ciclo con un PnL
// inventado, olvidaba el SL que seguia vivo y colocaba una entrada NUEVA con
// la posicion anterior aun abierta: exposicion duplicada por un solo tick.
for (const status of ['open_protected', 'entry_filled_pending_sl', 'closing']) {
  test(`monitor no cierra el ciclo en ${status} si getPosition falla`, async () => {
    let entryOrders = 0;
    let cyclesClosed = 0;
    const { service } = createService({
      hlOverrides: {
        getOpenOrders: async () => [{ oid: 222 }],
        getPosition: async () => { throw new Error('ETIMEDOUT'); },
        getUserFills: async () => { throw new Error('ETIMEDOUT'); },
      },
    });
    service._placeEntryOrder = async () => { entryOrders += 1; };
    service._completeCycleWithoutExitFill = async () => { cyclesClosed += 1; };
    const hedge = buildHedge({
      status,
      entryOid: null,
      slOid: 222,
      openPrice: 70000,
      openedAt: Date.now() - 60_000,
      positionSize: 0.00771,
      closingStartedAt: status === 'closing' ? Date.now() - 1_000 : null,
    });
    service.hedges.set(hedge.id, hedge);

    await service._monitorPositions();

    assert.equal(hedge.status, status);
    assert.equal(hedge.slOid, 222);
    assert.equal(cyclesClosed, 0);
    assert.equal(entryOrders, 0);
  });
}

test('entry fill con exit cruzado no re-entra si getPosition falla', async () => {
  let entryOrders = 0;
  let closeCalls = 0;
  let positionCalls = 0;
  const { service } = createService({
    hlOverrides: {
      getAllMids: async () => ({ BTC: '71500' }),
      getPosition: async () => {
        positionCalls += 1;
        if (positionCalls === 1) return { szi: '-0.00771', entryPx: '70000' };
        throw new Error('ETIMEDOUT');
      },
    },
  });
  service._placeEntryOrder = async () => { entryOrders += 1; };
  service._closePositionReduceOnly = async () => { closeCalls += 1; };
  const hedge = buildHedge();
  service.hedges.set(hedge.id, hedge);

  await service._onEntryFill(hedge, { px: '70000', sz: '0.00771', oid: 111, time: Date.now(), fee: '0' });

  assert.equal(hedge.status, 'closing');
  assert.equal(entryOrders, 0);
  assert.equal(closeCalls, 0);
});

test('rescate de entrada no envia la IOC si getPosition falla', async () => {
  let iocCalls = 0;
  const { service } = createService({
    hlOverrides: {
      getOpenOrders: async () => [],
      getPosition: async () => { throw new Error('ETIMEDOUT'); },
      placeOrder: async () => { iocCalls += 1; return { oid: 555 }; },
    },
  });
  service._recoverEntryFromExchange = async () => false;
  const hedge = buildHedge({ entryPlacedAt: Date.now() - 60_000 });
  service.hedges.set(hedge.id, hedge);

  const result = await service._reconcileTriggeredEntry(hedge, { currentPrice: 69900, openOrders: [], source: 'monitor' });

  assert.equal(iocCalls, 0);
  assert.equal(hedge.status, 'entry_pending');
  assert.equal(result?.acted, false);
});

test('_placeEntryOrder no coloca la entrada si getPosition falla', async () => {
  let triggerCalls = 0;
  const { service } = createService({
    hlOverrides: {
      getPosition: async () => { throw new Error('ETIMEDOUT'); },
      placeTriggerEntry: async () => { triggerCalls += 1; return 1234; },
    },
  });
  bindRealPlaceEntryOrder(service);
  service._ensureEntryConfig = async () => {};
  const hedge = buildHedge({ status: 'waiting', entryOid: null });
  service.hedges.set(hedge.id, hedge);

  await assert.rejects(() => service._placeEntryOrder(hedge, { openOrders: [] }));
  assert.equal(triggerCalls, 0);
});

for (const failing of ['getPosition', 'getOpenOrders']) {
  test(`cancel_pending no se da por cancelado si ${failing} falla tras cancelar`, async () => {
    let calls = 0;
    const { service } = createService({
      hlOverrides: {
        getOpenOrders: failing === 'getOpenOrders'
          ? async () => { calls += 1; if (calls > 1) throw new Error('ETIMEDOUT'); return []; }
          : async () => [],
        getPosition: failing === 'getPosition'
          ? async () => { calls += 1; if (calls > 1) throw new Error('ETIMEDOUT'); return null; }
          : async () => null,
      },
    });
    const hedge = buildHedge({ status: 'cancel_pending', cancelStartedAt: Date.now() });
    service.hedges.set(hedge.id, hedge);

    await service._reconcileCancelPending(hedge);

    assert.equal(hedge.status, 'cancel_pending');
  });
}

// Regresion: `waiting` es transitorio (se asigna justo antes de colocar la
// entrada) pero el monitor no lo recorria. Si `_placeEntryOrder` fallaba al
// cerrar un ciclo, o el proceso se reiniciaba con el hedge en `waiting`, nadie
// volvia a colocar la entrada y el hedge quedaba varado sin avisar.
test('monitor coloca la entrada de un hedge varado en waiting', async () => {
  let triggerCalls = 0;
  const { service } = createService({
    hlOverrides: {
      getOpenOrders: async () => [],
      getPosition: async () => null,
      placeTriggerEntry: async () => { triggerCalls += 1; return 4321; },
    },
  });
  bindRealPlaceEntryOrder(service);
  service._ensureEntryConfig = async () => {};
  const hedge = buildHedge({ status: 'waiting', entryOid: null, entryPlacedAt: null });
  service.hedges.set(hedge.id, hedge);

  await service._monitorPositions();

  assert.equal(triggerCalls, 1);
  assert.equal(hedge.status, 'entry_pending');
  assert.equal(hedge.entryOid, 4321);
});

test('monitor adopta la entrada que ya existe en el exchange en vez de duplicarla', async () => {
  let triggerCalls = 0;
  const { service } = createService({
    hlOverrides: {
      getOpenOrders: async () => [{ oid: 777, coin: 'BTC', side: 'A', sz: '0.00771', reduceOnly: false }],
      getPosition: async () => null,
      placeTriggerEntry: async () => { triggerCalls += 1; return 4321; },
    },
  });
  bindRealPlaceEntryOrder(service);
  service._ensureEntryConfig = async () => {};
  const hedge = buildHedge({ status: 'waiting', entryOid: null, entryPlacedAt: null });
  service.hedges.set(hedge.id, hedge);

  await service._monitorPositions();

  assert.equal(triggerCalls, 0);
  assert.equal(hedge.status, 'entry_pending');
  assert.equal(hedge.entryOid, 777);
});

test('monitor no toca un hedge en waiting si no puede leer las ordenes abiertas', async () => {
  let triggerCalls = 0;
  const { service } = createService({
    hlOverrides: {
      getOpenOrders: async () => { throw new Error('ETIMEDOUT'); },
      placeTriggerEntry: async () => { triggerCalls += 1; return 4321; },
    },
  });
  bindRealPlaceEntryOrder(service);
  service._ensureEntryConfig = async () => {};
  const hedge = buildHedge({ status: 'waiting', entryOid: null, entryPlacedAt: null });
  service.hedges.set(hedge.id, hedge);

  await service._monitorPositions();

  assert.equal(triggerCalls, 0);
  assert.equal(hedge.status, 'waiting');
});

test('waiting reintenta la entrada y pasa a error al agotar los intentos', async () => {
  let triggerCalls = 0;
  const errors = [];
  const { service } = createService({
    hlOverrides: {
      getOpenOrders: async () => [],
      getPosition: async () => null,
      placeTriggerEntry: async () => { triggerCalls += 1; throw new Error('Insufficient margin'); },
    },
    notifierOverrides: { error: (_hedge, err) => { errors.push(err.message); } },
  });
  bindRealPlaceEntryOrder(service);
  service._ensureEntryConfig = async () => {};
  const hedge = buildHedge({ status: 'waiting', entryOid: null, entryPlacedAt: null });
  service.hedges.set(hedge.id, hedge);

  await service._monitorPositions();
  assert.equal(hedge.status, 'waiting');
  assert.match(hedge.error, /intento 1\/8.*Insufficient margin/);

  for (let i = 0; i < 8; i += 1) await service._monitorPositions();

  assert.equal(hedge.status, 'error');
  assert.equal(triggerCalls, 8);
  assert.equal(errors.length, 1);
  assert.match(hedge.error, /Insufficient margin/);
});

test('un reintento exitoso de la entrada reinicia el contador', async () => {
  let fail = true;
  const { service } = createService({
    hlOverrides: {
      getOpenOrders: async () => [],
      getPosition: async () => null,
      placeTriggerEntry: async () => { if (fail) throw new Error('429'); return 4321; },
    },
  });
  bindRealPlaceEntryOrder(service);
  service._ensureEntryConfig = async () => {};
  const hedge = buildHedge({ status: 'waiting', entryOid: null, entryPlacedAt: null });
  service.hedges.set(hedge.id, hedge);

  await service._monitorPositions();
  assert.equal(hedge.entryRetryCount, 1);
  fail = false;
  await service._monitorPositions();

  assert.equal(hedge.status, 'entry_pending');
  assert.equal(hedge.entryRetryCount, 0);
  assert.equal(hedge.error, null);
});

test('cierre reduceOnly respeta szDecimals = 0 en vez de caer a 4 decimales', async () => {
  const orders = [];
  const { service } = createService({
    hlOverrides: {
      getAllMids: async () => ({ DOGE: '0.2' }),
      placeOrder: async (order) => { orders.push(order); return { oid: 1 }; },
    },
  });
  const hedge = buildHedge({ asset: 'DOGE', szDecimals: 0, assetIndex: 12 });

  await service._closePositionReduceOnly(hedge, { szi: '-150' });

  assert.equal(orders.length, 1);
  assert.equal(orders[0].size, '150');
});

test('monitor registra el funding con signo recibido (cumFunding es positivo al pagar)', async () => {
  const { service } = createService({
    hlOverrides: {
      getOpenOrders: async () => [{ oid: 222, coin: 'BTC', side: 'B', sz: '0.00771', reduceOnly: true }],
      getPosition: async () => ({ szi: '-0.00771', unrealizedPnl: '1.0', cumFunding: { sinceOpen: '3.5' } }),
      getAllMids: async () => ({ BTC: '70000' }),
    },
  });
  const hedge = buildHedge({
    status: 'open_protected', entryOid: null, slOid: 222,
    openPrice: 70000, openedAt: Date.now() - 60_000, positionSize: 0.00771,
  });
  service.hedges.set(hedge.id, hedge);

  await service._monitorPositions();

  assert.equal(hedge.fundingAccum, -3.5);
});

// ─── Pins del lote 4e: rescate de entrada, SL pendiente y precio en tiempo real ───
//
// Fijan lo que hace hoy cada rama que no tenia prueba, llamando como llaman el
// monitor (`_monitorPositions` / `_monitorPendingSl`) y el WebSocket
// (`onPriceUpdate`). Ninguna orden sale: el Hyperliquid es el falso de arriba.

// Hyperliquid falso que apunta cada orden: `log` recoge cancelaciones e IOC.
function recordingHl(overrides = {}) {
  const log = { cancels: [], orders: [], sls: [], openOrdersReads: 0, positionReads: 0 };
  const hl = {
    cancelOrder: async (_assetIndex, oid) => { log.cancels.push(Number(oid)); return {}; },
    placeOrder: async (order) => { log.orders.push(order); return { oid: 222 }; },
    placeSL: async (order) => { log.sls.push(order); return 333; },
    ...overrides,
  };
  return { log, hl };
}

// Deja correr los callbacks encadenados por el mutex del WebSocket.
const settle = async () => { for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve)); };

test('rescate: un hedge que no esta en entry_pending no toca el exchange', async () => {
  const { log, hl } = recordingHl({ getOpenOrders: async () => { throw new Error('no deberia leer'); } });
  const { service } = createService({ hlOverrides: hl });
  for (const hedge of [buildHedge({ status: 'open_protected' }), buildHedge({ entryOid: null })]) {
    const result = await service._reconcileTriggeredEntry(hedge, { currentPrice: 69900, source: 'monitor' });
    assert.deepEqual(result, { acted: false, reason: 'not_pending' });
  }
  assert.deepEqual(log.cancels, []);
  assert.deepEqual(log.orders, []);
});

test('rescate: con otro rescate en curso no actua y no le quita la marca', async () => {
  const { log, hl } = recordingHl();
  const { service } = createService({ hlOverrides: hl });
  const hedge = buildHedge();
  hedge._entryRescueInProgress = true;

  const result = await service._reconcileTriggeredEntry(hedge, { currentPrice: 69900, source: 'ws' });

  assert.deepEqual(result, { acted: false, reason: 'in_progress' });
  assert.equal(hedge._entryRescueInProgress, true, 'la marca es del otro rescate');
  assert.deepEqual(log.orders, []);
});

test('rescate: dentro de los 15 s de gracia tras colocar la entrada no actua', async () => {
  const { log, hl } = recordingHl();
  const { service } = createService({ hlOverrides: hl });
  const hedge = buildHedge({ entryPlacedAt: Date.now() - 5_000 });

  const result = await service._reconcileTriggeredEntry(hedge, { currentPrice: 69900, source: 'ws' });

  assert.deepEqual(result, { acted: false, reason: 'grace_period' });
  assert.equal(hedge._entryRescueInProgress, false);
  assert.deepEqual(log.cancels, []);
});

test('rescate: sin precio dado lo lee de allMids; si allMids falla no actua', async () => {
  const { log, hl } = recordingHl({ getAllMids: async () => { throw new Error('429'); } });
  const { service } = createService({ hlOverrides: hl });
  const hedge = buildHedge();

  const result = await service._reconcileTriggeredEntry(hedge, { currentPrice: null, source: 'monitor' });

  assert.deepEqual(result, { acted: false, reason: 'condition_not_met' });
  assert.deepEqual(log.cancels, []);

  // Con allMids por debajo de la entrada del short, el rescate si sigue.
  service.hl.getAllMids = async () => ({ BTC: '69900' });
  service.hl.getOpenOrders = async () => { throw new Error('ETIMEDOUT'); };
  const next = await service._reconcileTriggeredEntry(hedge, { source: 'monitor' });
  assert.equal(next.reason, 'open_orders_unavailable');
});

test('rescate: con el precio aun del lado de espera (short por encima, long por debajo) no actua', async () => {
  const { log, hl } = recordingHl();
  const { service } = createService({ hlOverrides: hl });

  const short = await service._reconcileTriggeredEntry(buildHedge(), { currentPrice: 70000.5, source: 'ws' });
  const long = await service._reconcileTriggeredEntry(
    buildHedge({ direction: 'long', entryPrice: 70000, exitPrice: 69000 }),
    { currentPrice: 69999.5, source: 'ws' },
  );

  assert.equal(short.reason, 'condition_not_met');
  assert.equal(long.reason, 'condition_not_met');
  assert.deepEqual(log.cancels, []);
});

test('rescate: si el precio ya cruzo tambien la salida, pasa a error sin ordenar', async () => {
  // Solo se llega con niveles incoherentes (salida del short por debajo de la
  // entrada): la validacion de crear/re-apuntar no lo admite.
  const { log, hl } = recordingHl();
  const { service } = createService({ hlOverrides: hl });
  const hedge = buildHedge({ entryPrice: 70000, exitPrice: 69000 });

  const result = await service._reconcileTriggeredEntry(hedge, { currentPrice: 69500, source: 'ws' });

  assert.deepEqual(result, { acted: false, reason: 'exit_breached' });
  assert.equal(hedge.status, 'error');
  assert.match(hedge.error, /Precio \(69500\) cruzó nivel de salida \(69000\)/);
  assert.deepEqual(log.cancels, []);
  assert.deepEqual(log.orders, []);
});

test('rescate: si no puede leer las ordenes abiertas, deja el error y no cancela', async () => {
  const { log, hl } = recordingHl({ getOpenOrders: async () => { throw new Error('ETIMEDOUT'); } });
  const { service } = createService({ hlOverrides: hl });
  const hedge = buildHedge();

  const result = await service._reconcileTriggeredEntry(hedge, { currentPrice: 69900, source: 'ws' });

  assert.deepEqual(result, { acted: false, reason: 'open_orders_unavailable' });
  assert.match(hedge.error, /no se pudo confirmar estado de orden \(ETIMEDOUT\)/);
  assert.equal(hedge.status, 'entry_pending');
  assert.equal(hedge.entryOid, 111);
  assert.deepEqual(log.cancels, []);
});

test('rescate: un fill que llega mientras se lee la posicion detiene el rescate', async () => {
  const { log, hl } = recordingHl();
  const { service } = createService({ hlOverrides: hl });
  const hedge = buildHedge();
  service.hl.getPosition = async () => {
    // El fill por WebSocket mueve el ciclo mientras se espera la lectura.
    hedge.status = 'entry_filled_pending_sl';
    return null;
  };

  const result = await service._reconcileTriggeredEntry(hedge, {
    currentPrice: 69900, openOrders: [{ oid: 111 }], openOrdersAvailable: true, source: 'ws',
  });

  assert.deepEqual(result, { acted: false, reason: 'state_changed' });
  assert.deepEqual(log.cancels, []);
  assert.deepEqual(log.orders, []);
});

test('rescate: sin la posicion confirmada tras recuperar una orden desaparecida no hay IOC', async () => {
  const { log, hl } = recordingHl({ getOpenOrders: async () => [] });
  const { service } = createService({ hlOverrides: hl });
  const hedge = buildHedge();
  // La orden ya no esta; la recuperacion no encuentra fill pero el estado cambio.
  service._recoverEntryFromExchange = async (target) => { target.status = 'cancel_pending'; return false; };

  const result = await service._reconcileTriggeredEntry(hedge, { currentPrice: 69900, openOrders: [], openOrdersAvailable: true, source: 'monitor' });

  assert.deepEqual(result, { acted: false, reason: 'state_changed' });
  assert.deepEqual(log.orders, []);
});

test('rescate: si tras cancelar no se pueden releer las ordenes, no manda la IOC', async () => {
  let reads = 0;
  const { log, hl } = recordingHl({
    getOpenOrders: async () => { reads += 1; throw new Error('ETIMEDOUT'); },
  });
  const { service } = createService({ hlOverrides: hl });
  const hedge = buildHedge();

  const result = await service._reconcileTriggeredEntry(hedge, {
    currentPrice: 69900, openOrders: [{ oid: 111 }], openOrdersAvailable: true, source: 'monitor',
  });

  assert.deepEqual(result, { acted: false, reason: 'cancel_unconfirmed' });
  assert.equal(reads, 1, 'solo la relectura tras cancelar');
  assert.deepEqual(log.cancels, [111]);
  assert.deepEqual(log.orders, []);
  assert.equal(hedge.entryOid, 111, 'el oid se conserva: la cancelacion no consta');
  assert.match(hedge.error, /cancelacion solicitada pero no se pudo confirmar \(ETIMEDOUT\)/);
});

for (const [label, positionSzi, recovers, expectedReason] of [
  ['completo', '-0.00771', true, 'recovered_after_cancel'],
  ['parcial', '-0.004', true, 'recovered_after_cancel'],
  ['sin recuperar', '-0.00771', false, 'position_open_after_cancel'],
]) {
  test(`rescate: un fill ${label} que llega entre la cancelacion y la IOC se adopta, sin IOC`, async () => {
    let positionReads = 0;
    const recovered = [];
    const { log, hl } = recordingHl({
      getOpenOrders: async () => [],
      // Antes de cancelar no hay posicion; despues si: el stop se lleno en medio.
      getPosition: async () => { positionReads += 1; return positionReads === 1 ? null : { szi: positionSzi, entryPx: '69950' }; },
    });
    const { service } = createService({ hlOverrides: hl });
    const hedge = buildHedge();
    service._recoverEntryFromExchange = async () => { recovered.push(hedge.status); return recovers; };

    const result = await service._reconcileTriggeredEntry(hedge, {
      currentPrice: 69900, openOrders: [{ oid: 111 }], openOrdersAvailable: true, source: 'ws',
    });

    assert.deepEqual(result, { acted: false, reason: expectedReason });
    assert.deepEqual(log.cancels, [111]);
    assert.deepEqual(log.orders, []);
    assert.equal(recovered.length, 1);
    assert.equal(hedge.status, 'entry_pending');
  });
}

test('rescate: una posicion sobredimensionada tras cancelar detiene la cobertura', async () => {
  let positionReads = 0;
  const { log, hl } = recordingHl({
    getOpenOrders: async () => [],
    getPosition: async () => { positionReads += 1; return positionReads === 1 ? null : { szi: '-0.02', entryPx: '69950' }; },
  });
  const { service, events } = createService({ hlOverrides: hl });
  const hedge = buildHedge();

  const result = await service._reconcileTriggeredEntry(hedge, {
    currentPrice: 69900, openOrders: [{ oid: 111 }], openOrdersAvailable: true, source: 'ws',
  });

  assert.deepEqual(result, { acted: false, reason: 'oversized_position' });
  assert.equal(hedge.status, 'error');
  assert.match(hedge.error, /sobredimensionada detectada \(ws:post_cancel_position\)/);
  assert.equal(events.errors.length, 1);
  assert.deepEqual(log.orders, []);
});

test('rescate: si el ciclo cambia mientras se relee la posicion tras cancelar, no manda la IOC', async () => {
  let positionReads = 0;
  const { log, hl } = recordingHl({ getOpenOrders: async () => [] });
  const { service } = createService({ hlOverrides: hl });
  const hedge = buildHedge();
  service.hl.getPosition = async () => {
    positionReads += 1;
    if (positionReads === 2) hedge.status = 'cancel_pending';
    return null;
  };

  const result = await service._reconcileTriggeredEntry(hedge, {
    currentPrice: 69900, openOrders: [{ oid: 111 }], openOrdersAvailable: true, source: 'ws',
  });

  assert.deepEqual(result, { acted: false, reason: 'state_changed' });
  assert.deepEqual(log.cancels, [111]);
  assert.deepEqual(log.orders, []);
});

test('rescate: si la orden sigue abierta tras cancelar, omite la IOC', async () => {
  const { log, hl } = recordingHl({ getOpenOrders: async () => [{ oid: 111 }] });
  const { service } = createService({ hlOverrides: hl });
  const hedge = buildHedge();

  const result = await service._reconcileTriggeredEntry(hedge, {
    currentPrice: 69900, openOrders: [{ oid: 111 }], openOrdersAvailable: true, source: 'ws',
  });

  assert.deepEqual(result, { acted: false, reason: 'order_still_open' });
  assert.equal(hedge.error, 'Entrada pendiente: cancelacion no confirmada; IOC omitida para evitar duplicados.');
  assert.equal(hedge.entryOid, 111);
  assert.deepEqual(log.orders, []);
});

test('rescate: un fill tardio de la entrada cancelada se encuentra antes de la IOC', async () => {
  const { log, hl } = recordingHl({ getOpenOrders: async () => [] });
  const { service } = createService({ hlOverrides: hl });
  const hedge = buildHedge();
  service._recoverEntryFromExchange = async (target) => { target.status = 'entry_filled_pending_sl'; return true; };

  const result = await service._reconcileTriggeredEntry(hedge, {
    currentPrice: 69900, openOrders: [{ oid: 111 }], openOrdersAvailable: true, source: 'ws',
  });

  assert.deepEqual(result, { acted: false, reason: 'recovered_after_cancel_check' });
  assert.deepEqual(log.cancels, [111]);
  assert.deepEqual(log.orders, []);
});

test('rescate: una posicion que aparece en la ultima lectura antes de la IOC se adopta', async () => {
  let positionReads = 0;
  let recoverCalls = 0;
  const { log, hl } = recordingHl({
    getOpenOrders: async () => [],
    getPosition: async () => { positionReads += 1; return positionReads < 2 ? null : { szi: '-0.00771', entryPx: '69950' }; },
  });
  const { service } = createService({ hlOverrides: hl });
  const hedge = buildHedge();
  service._recoverEntryFromExchange = async () => { recoverCalls += 1; return false; };

  const result = await service._reconcileTriggeredEntry(hedge, {
    currentPrice: 69900, openOrders: [], openOrdersAvailable: true, source: 'monitor',
  });

  assert.deepEqual(result, { acted: false, reason: 'position_open_pre_ioc' });
  assert.equal(recoverCalls, 2, 'una por la orden desaparecida y otra por la posicion');
  assert.deepEqual(log.orders, []);
});

test('rescate: si el ciclo cambia durante la ultima lectura, no manda la IOC', async () => {
  let positionReads = 0;
  const { log, hl } = recordingHl({ getOpenOrders: async () => [] });
  const { service } = createService({ hlOverrides: hl });
  const hedge = buildHedge();
  service._recoverEntryFromExchange = async () => false;
  service.hl.getPosition = async () => {
    positionReads += 1;
    if (positionReads === 2) hedge.status = 'entry_filled_pending_sl';
    return null;
  };

  const result = await service._reconcileTriggeredEntry(hedge, {
    currentPrice: 69900, openOrders: [], openOrdersAvailable: true, source: 'monitor',
  });

  assert.deepEqual(result, { acted: false, reason: 'state_changed' });
  assert.deepEqual(log.orders, []);
});

test('rescate: la IOC forzada sale con el tamano del hedge y el precio con deslizamiento', async () => {
  const { log, hl } = recordingHl({ getOpenOrders: async () => [] });
  const { service } = createService({ hlOverrides: hl });
  service._ensureEntryConfig = async () => {};
  service._recoverEntryFromExchange = async () => false;
  const short = buildHedge({ slOid: 5, slPlacedAt: 1, error: 'viejo' });

  const result = await service._reconcileTriggeredEntry(short, {
    currentPrice: 70000, openOrders: [], openOrdersAvailable: true, source: 'monitor',
  });

  assert.deepEqual(result, { acted: true, reason: 'forced_ioc' });
  assert.equal(log.orders.length, 1);
  assert.deepEqual(log.orders[0], {
    assetIndex: 0, isBuy: false, size: '0.00771', price: '69860', reduceOnly: false, tif: 'Ioc',
  });
  assert.equal(short.entryOid, 222);
  assert.equal(short.slOid, null);
  assert.equal(short.slPlacedAt, null);
  assert.equal(short.error, null);
  assert.equal(short._stopPlacedAt, null);
  assert.ok(Date.now() - short.entryPlacedAt < 1_000);

  const long = buildHedge({ direction: 'long', entryPrice: 70000, exitPrice: 69000, entryOid: 112 });
  await service._reconcileTriggeredEntry(long, { currentPrice: 70000, openOrders: [], openOrdersAvailable: true, source: 'ws' });
  assert.equal(log.orders[1].isBuy, true);
  assert.equal(log.orders[1].price, '70140');
});

test('rescate: si la IOC falla queda sin entrada, con el error, y el rescate se puede repetir', async () => {
  const { hl } = recordingHl({
    getOpenOrders: async () => [],
    placeOrder: async () => { throw new Error('Insufficient margin'); },
  });
  const { service } = createService({ hlOverrides: hl });
  service._ensureEntryConfig = async () => {};
  service._recoverEntryFromExchange = async () => false;
  const hedge = buildHedge();

  const result = await service._reconcileTriggeredEntry(hedge, {
    currentPrice: 69900, openOrders: [], openOrdersAvailable: true, source: 'ws',
  });

  assert.deepEqual(result, { acted: false, reason: 'ioc_failed' });
  assert.equal(hedge.status, 'entry_pending');
  assert.equal(hedge.entryOid, null, 'la entrada vieja se dio por cancelada antes de la IOC');
  assert.equal(hedge.error, 'Error entrada forzada: Insufficient margin');
  assert.equal(hedge._entryRescueInProgress, false);
});

// _monitorPendingSl: posicion abierta y SL aun sin confirmar.

function pendingSlHedge(overrides = {}) {
  return buildHedge({
    status: 'entry_filled_pending_sl',
    entryOid: null,
    openPrice: 70000,
    openedAt: Date.now() - 60_000,
    positionSize: 0.00771,
    ...overrides,
  });
}

const OPEN_SHORT = { szi: '-0.00771', entryPx: '70000', unrealizedPnl: '0' };

function pendingSlService(hlOverrides = {}, notifierOverrides = {}) {
  const calls = { opened: 0, protectionMissing: 0 };
  const { log, hl } = recordingHl({ getPosition: async () => OPEN_SHORT, getOpenOrders: async () => [], ...hlOverrides });
  const { service, events } = createService({
    hlOverrides: hl,
    notifierOverrides: {
      opened: () => { calls.opened += 1; },
      protectionMissing: () => { calls.protectionMissing += 1; },
      ...notifierOverrides,
    },
  });
  return { service, events, calls, log };
}

test('SL pendiente: sin posicion y con el fill del SL encontrado, cierra el ciclo con ese fill', async () => {
  const slFill = { oid: 333, px: '71000', sz: '0.00771', time: Date.now(), fee: '0.1' };
  const { service } = pendingSlService({ getPosition: async () => null, getUserFills: async () => [slFill] });
  const seen = [];
  service._onSlFill = async (_hedge, fill, opts) => { seen.push({ fill, opts }); };
  service._completeCycleWithoutExitFill = async () => { throw new Error('no deberia cerrarse sin fill'); };
  const hedge = pendingSlHedge({ slOid: 333 });

  await service._monitorPendingSl(hedge, { openOrders: [], openOidSet: new Set(), openOrdersAvailable: true });

  assert.equal(seen.length, 1);
  assert.equal(seen[0].fill, slFill);
  assert.deepEqual(seen[0].opts, { flat: true });
});

test('SL pendiente: sin posicion justo despues de confirmar la entrada, espera; pasado el margen cierra el ciclo', async () => {
  const { service } = pendingSlService({ getPosition: async () => null, getUserFills: async () => [] });
  let completed = 0;
  service._completeCycleWithoutExitFill = async () => { completed += 1; };
  const hedge = pendingSlHedge({ _openConfirmedAt: Date.now() - 2_000 });
  const args = { openOrders: [], openOidSet: new Set(), openOrdersAvailable: true };

  await service._monitorPendingSl(hedge, args);
  assert.equal(completed, 0, 'una lectura recien confirmada puede ir atrasada');

  hedge._openConfirmedAt = Date.now() - 11_000;
  await service._monitorPendingSl(hedge, args);
  assert.equal(completed, 1);
});

test('SL pendiente: una posicion mayor a la esperada detiene la cobertura sin poner SL', async () => {
  const { service, log } = pendingSlService({ getPosition: async () => ({ szi: '-0.02', entryPx: '70000' }) });
  const hedge = pendingSlHedge();

  await service._monitorPendingSl(hedge, { openOrders: [], openOidSet: new Set(), openOrdersAvailable: true });

  assert.equal(hedge.status, 'error');
  assert.match(hedge.error, /sobredimensionada detectada \(entry_filled_pending_sl\)/);
  assert.equal(hedge.positionSize, 0.02);
  assert.deepEqual(log.sls, []);
});

const leftoverEntry = (oid, overrides = {}) => ({ oid, coin: 'BTC', side: 'A', sz: '0.00771', reduceOnly: false, ...overrides });
const ordersArgs = (orders) => ({ openOrders: orders, openOidSet: new Set(orders.map((o) => Number(o.oid))), openOrdersAvailable: true });

test('4e bug 4: SL pendiente con la posicion abierta cancela toda entrada sobrante, tambien la primera', async () => {
  const { service, log } = pendingSlService({ getAllMids: async () => ({ BTC: '70000' }) });
  service._ensureStopLoss = async () => ({ placed: true, transitioned: true });
  const hedge = pendingSlHedge();

  await service._monitorPendingSl(hedge, ordersArgs([leftoverEntry(444)]));
  assert.deepEqual(log.cancels, [444]);

  log.cancels.length = 0;
  await service._monitorPendingSl(hedge, ordersArgs([leftoverEntry(444), leftoverEntry(445)]));
  assert.deepEqual(log.cancels, [444, 445]);
});

test('4e bug 4: open_protected con la posicion abierta cancela toda entrada sobrante', async () => {
  const { service, log } = pendingSlService({ getAllMids: async () => ({ BTC: '70000' }) });
  const hedge = pendingSlHedge({ status: 'open_protected', slOid: 333 });
  const sl = { oid: 333, coin: 'BTC', side: 'B', sz: '0.00771', reduceOnly: true };

  await service._monitorOpenProtected(hedge, ordersArgs([leftoverEntry(444), sl]));

  assert.deepEqual(log.cancels, [444], 'cancela la entrada y deja el SL');
});

test('4e bug 4: con la posicion abierta no cancela la entrada que es de otro hedge seguido', async () => {
  const { service, log } = pendingSlService({ getAllMids: async () => ({ BTC: '70000' }) });
  service._ensureStopLoss = async () => ({ placed: true, transitioned: true });
  const hedge = pendingSlHedge();
  const other = buildHedge({ id: 2, status: 'entry_pending', entryOid: 445 });
  service.hedges.set(hedge.id, hedge);
  service.hedges.set(other.id, other);

  await service._monitorPendingSl(hedge, ordersArgs([leftoverEntry(444), leftoverEntry(445)]));

  assert.deepEqual(log.cancels, [444]);
});

test('4e bug 4: la regla de coincidencia no cambia: otro tamano, otro lado, otro activo o reduce-only no se cancelan', async () => {
  const { service, log } = pendingSlService({ getAllMids: async () => ({ BTC: '70000' }) });
  service._ensureStopLoss = async () => ({ placed: true, transitioned: true });
  const hedge = pendingSlHedge();

  await service._monitorPendingSl(hedge, ordersArgs([
    leftoverEntry(501, { sz: '0.01' }),
    leftoverEntry(502, { side: 'B' }),
    leftoverEntry(503, { coin: 'ETH' }),
    leftoverEntry(504, { reduceOnly: true }),
  ]));

  assert.deepEqual(log.cancels, []);
});

test('4e bug 4: _placeEntryOrder con la posicion ya abierta cancela toda entrada sobrante salvo la de otro hedge', async () => {
  const { service, log } = pendingSlService({ getAllMids: async () => ({ BTC: '70000' }) });
  const hedge = buildHedge({ status: 'entry_pending', entryOid: null, openedAt: Date.now() - 60_000 });
  const other = buildHedge({ id: 2, status: 'entry_pending', entryOid: 446 });
  bindRealPlaceEntryOrder(service);
  service._ensureEntryConfig = async () => {};
  service.hedges.set(hedge.id, hedge);
  service.hedges.set(other.id, other);
  const sl = { oid: 333, coin: 'BTC', side: 'B', sz: '0.00771', reduceOnly: true };

  const result = await service._placeEntryOrder(hedge, { openOrders: [leftoverEntry(444), leftoverEntry(445), leftoverEntry(446), sl], openOrdersAvailable: true });

  assert.equal(result.reason, 'position_open');
  assert.deepEqual(log.cancels, [444, 445]);
  assert.deepEqual(log.orders, [], 'no coloca ninguna entrada nueva');
});

test('SL pendiente: si el SL ya aparece entre las ordenes abiertas, pasa a open_protected', async () => {
  const { service, calls, log } = pendingSlService();
  const hedge = pendingSlHedge({ slOid: 333 });

  await service._monitorPendingSl(hedge, { openOrders: [], openOidSet: new Set([333]), openOrdersAvailable: true });

  assert.equal(hedge.status, 'open_protected');
  assert.equal(calls.opened, 1);
  assert.deepEqual(log.sls, []);
});

test('SL pendiente: con el precio ya pasado la salida cierra a mercado en vez de poner SL', async () => {
  const { service, log } = pendingSlService({ getAllMids: async () => ({ BTC: '71000' }) });
  const hedge = pendingSlHedge();

  await service._monitorPendingSl(hedge, { openOrders: [], openOidSet: new Set(), openOrdersAvailable: true });

  assert.equal(hedge.status, 'closing');
  assert.ok(hedge.closingStartedAt);
  assert.deepEqual(log.sls, []);
  assert.equal(log.orders.length, 1);
  assert.equal(log.orders[0].reduceOnly, true);
  assert.equal(log.orders[0].isBuy, true);
  assert.equal(log.orders[0].size, '0.00771');
});

test('SL pendiente: si el cierre a mercado falla queda en closing para el siguiente tick', async () => {
  const { service } = pendingSlService({
    getAllMids: async () => ({ BTC: '72000' }),
    placeOrder: async () => { throw new Error('rejected'); },
  });
  const hedge = pendingSlHedge({ direction: 'long', entryPrice: 70000, exitPrice: 72500 });
  // Long: la salida se cruza con el precio por debajo.
  service.hl.getPosition = async () => ({ szi: '0.00771', entryPx: '70000' });

  await service._monitorPendingSl(hedge, { openOrders: [], openOidSet: new Set(), openOrdersAvailable: true });

  assert.equal(hedge.status, 'closing');
});

test('SL pendiente: sin ordenes abiertas legibles y con un SL ya puesto, no pone otro', async () => {
  const { service, log } = pendingSlService();
  const hedge = pendingSlHedge({ slOid: 333, slPlacedAt: Date.now() - 120_000 });

  await service._monitorPendingSl(hedge, { openOrders: [], openOidSet: new Set(), openOrdersAvailable: false });

  assert.equal(hedge.status, 'entry_filled_pending_sl');
  assert.equal(hedge.slOid, 333);
  assert.equal(hedge.slRetryCount, undefined);
  assert.deepEqual(log.sls, []);
});

test('SL pendiente: un SL recien puesto que aun no aparece se espera 30 s sin contar intento', async () => {
  const { service, log } = pendingSlService();
  const hedge = pendingSlHedge({ slOid: 333, slPlacedAt: Date.now() - 10_000 });

  await service._monitorPendingSl(hedge, { openOrders: [], openOidSet: new Set(), openOrdersAvailable: true });

  assert.equal(hedge.status, 'entry_filled_pending_sl');
  assert.equal(hedge.slRetryCount, undefined);
  assert.deepEqual(log.sls, []);
});

test('SL pendiente: si poner el SL falla, cuenta el intento, avisa y sigue pendiente', async () => {
  const { service, calls } = pendingSlService({ placeSL: async () => { throw new Error('Order would immediately trigger'); } });
  const hedge = pendingSlHedge();

  await service._monitorPendingSl(hedge, { openOrders: [], openOidSet: new Set(), openOrdersAvailable: true });

  assert.equal(hedge.status, 'entry_filled_pending_sl');
  assert.equal(hedge.slRetryCount, 1);
  assert.equal(hedge.error, 'SL pendiente (intento 1/8): Order would immediately trigger');
  assert.equal(calls.protectionMissing, 1);
  assert.equal(calls.opened, 0);
});

test('SL pendiente: el octavo intento aun se hace', async () => {
  const { service, log } = pendingSlService({ placeSL: async () => { throw new Error('rejected'); } });
  const hedge = pendingSlHedge({ slRetryCount: 7 });

  await service._monitorPendingSl(hedge, { openOrders: [], openOidSet: new Set(), openOrdersAvailable: true });

  assert.equal(hedge.status, 'entry_filled_pending_sl');
  assert.equal(hedge.error, 'SL pendiente (intento 8/8): rejected');
  assert.deepEqual(log.sls, []);
});

test('SL pendiente: al noveno fallo pasa a error sin volver a intentarlo', async () => {
  const { service, calls, log } = pendingSlService();
  const hedge = pendingSlHedge({ slRetryCount: 8 });

  await service._monitorPendingSl(hedge, { openOrders: [], openOidSet: new Set(), openOrdersAvailable: true });

  assert.equal(hedge.status, 'error');
  assert.equal(hedge.slRetryCount, 9);
  assert.match(hedge.error, /SL falló 8 veces seguidas/);
  assert.equal(calls.protectionMissing, 1);
  assert.deepEqual(log.sls, []);
});

test('SL pendiente: un SL puesto con exito protege, reinicia la cuenta y avisa una vez', async () => {
  const { service, calls, log } = pendingSlService();
  const hedge = pendingSlHedge({ slRetryCount: 3 });

  await service._monitorPendingSl(hedge, { openOrders: [], openOidSet: new Set(), openOrdersAvailable: true });

  assert.equal(hedge.status, 'open_protected');
  assert.equal(hedge.slOid, 333);
  assert.equal(hedge.slRetryCount, 0);
  assert.equal(calls.opened, 1);
  assert.equal(log.sls.length, 1);
  assert.equal(log.sls[0].isBuy, true);
  assert.equal(log.sls[0].size, '0.00771');
  assert.equal(log.sls[0].triggerPx, '71000');
});

// onPriceUpdate: el camino del WebSocket.

test('onPriceUpdate guarda el ultimo precio en mayusculas', () => {
  const { service } = createService();
  service.onPriceUpdate('eth', 2500);
  assert.equal(service._lastPrices.get('ETH').price, 2500);
});

test('onPriceUpdate dispara el rescate de entrada solo al cruzar la entrada, por direccion', async () => {
  const { service } = createService();
  const seen = [];
  service._reconcileTriggeredEntry = async (hedge, opts) => { seen.push([hedge.id, opts.currentPrice, opts.source]); return { acted: false }; };
  service.hedges.set(1, buildHedge({ id: 1 }));
  service.hedges.set(2, buildHedge({ id: 2, direction: 'long', entryPrice: 70000, exitPrice: 69000 }));

  service.onPriceUpdate('BTC', 70000.5);
  await settle();
  assert.deepEqual(seen, [[2, 70000.5, 'ws']], 'por encima de la entrada: solo el long');

  service.onPriceUpdate('BTC', 70000);
  await settle();
  assert.deepEqual(seen.slice(1), [[1, 70000, 'ws'], [2, 70000, 'ws']], 'en la entrada: los dos');
});

test('onPriceUpdate ignora otro activo, estados en transicion y entradas sin orden', async () => {
  const { service } = createService();
  let rescues = 0;
  let exits = 0;
  service._reconcileTriggeredEntry = async () => { rescues += 1; };
  service._handleExitTrigger = async () => { exits += 1; };
  const statuses = ['waiting', 'entry_filled_pending_sl', 'closing', 'cancel_pending', 'open', 'error', 'cancelled'];
  statuses.forEach((status, i) => service.hedges.set(i + 1, buildHedge({ id: i + 1, status, slOid: 9 })));
  service.hedges.set(50, buildHedge({ id: 50, entryOid: null }));
  service.hedges.set(51, buildHedge({ id: 51, asset: 'ETH' }));

  // Precio que cruzaria la entrada (69000) y la salida (72000) de un short.
  service.onPriceUpdate('BTC', 69000);
  service.onPriceUpdate('BTC', 72000);
  await settle();

  assert.equal(rescues, 0);
  assert.equal(exits, 0);
});

// Bug 3 (4e): Hyperliquid manda `kPEPE` (allMids y WebSocket) y el hedge guarda
// `KPEPE`. La comparacion y las busquedas en mids no dependen de mayusculas.
test('onPriceUpdate compara el activo sin distinguir mayusculas: kPEPE llega a un hedge KPEPE', async () => {
  const { service } = createService();
  let rescues = 0;
  service._reconcileTriggeredEntry = async () => { rescues += 1; };
  service.hedges.set(1, buildHedge({ asset: 'KPEPE', entryPrice: 0.01, exitPrice: 0.011 }));
  service.hedges.set(2, buildHedge({ id: 2, asset: 'PEPE', entryPrice: 0.01, exitPrice: 0.011 }));

  service.onPriceUpdate('kPEPE', 0.009);
  await settle();

  assert.equal(rescues, 1, 'solo el hedge de KPEPE, no el de PEPE');
  assert.equal(service._lastPrices.get('KPEPE').price, 0.009);
});

test('SL pendiente: el precio de mids se encuentra aunque Hyperliquid lo mande en minusculas (kPEPE)', async () => {
  const { service } = pendingSlService({ getAllMids: async () => ({ kPEPE: '0.012' }) });
  const hedge = pendingSlHedge({ asset: 'KPEPE', entryPrice: 0.01, exitPrice: 0.011, openPrice: 0.01 });

  await service._monitorPendingSl(hedge, { openOrders: [], openOidSet: new Set(), openOrdersAvailable: true });

  assert.equal(hedge.status, 'closing', 'con el precio ya pasado la salida cierra a mercado');
});

test('midForAsset: la clave exacta primero y, si no, sin distinguir mayusculas', () => {
  const { midForAsset } = require('../src/services/hedge.state');
  assert.equal(midForAsset({ kPEPE: '0.012', BTC: '1' }, 'KPEPE'), '0.012');
  assert.equal(midForAsset({ BTC: '1' }, 'BTC'), '1');
  assert.equal(midForAsset({ BTC: '1' }, 'ETH'), undefined);
  assert.equal(midForAsset(null, 'BTC'), undefined);
});

test('onPriceUpdate: con la salida cruzada cancela el SL, pasa a closing y cierra reduceOnly', async () => {
  const { log, hl } = recordingHl({
    getPosition: async () => OPEN_SHORT,
    getAllMids: async () => ({ BTC: '71000' }),
  });
  const { service } = createService({ hlOverrides: hl });
  const hedge = buildHedge({ status: 'open_protected', entryOid: null, slOid: 333 });
  service.hedges.set(hedge.id, hedge);

  service.onPriceUpdate('BTC', 70999);
  await settle();
  assert.deepEqual(log.cancels, [], 'aun no se cruza');

  service.onPriceUpdate('BTC', 71000);
  await settle();

  assert.deepEqual(log.cancels, [333]);
  assert.equal(hedge.slOid, null);
  assert.equal(hedge.status, 'closing');
  assert.ok(hedge.closingStartedAt);
  assert.equal(log.orders.length, 1);
  assert.deepEqual(
    { isBuy: log.orders[0].isBuy, reduceOnly: log.orders[0].reduceOnly, tif: log.orders[0].tif, size: log.orders[0].size },
    { isBuy: true, reduceOnly: true, tif: 'Ioc', size: '0.00771' },
  );
});

test('onPriceUpdate: un long protegido sale con el precio por debajo de la salida', async () => {
  const { log, hl } = recordingHl({
    getPosition: async () => ({ szi: '0.00771', entryPx: '70000' }),
    getAllMids: async () => ({ BTC: '69000' }),
  });
  const { service } = createService({ hlOverrides: hl });
  const hedge = buildHedge({ status: 'open_protected', direction: 'long', entryPrice: 70000, exitPrice: 69000, entryOid: null, slOid: 333 });
  service.hedges.set(hedge.id, hedge);

  service.onPriceUpdate('BTC', 69000);
  await settle();

  assert.equal(hedge.status, 'closing');
  assert.equal(log.orders[0].isBuy, false);
});

test('salida por WebSocket: aunque cancelar el SL falle cierra; sin posicion no ordena', async () => {
  const { log, hl } = recordingHl({
    cancelOrder: async () => { throw new Error('already filled'); },
    getPosition: async () => null,
  });
  const { service } = createService({ hlOverrides: hl });
  const hedge = buildHedge({ status: 'open_protected', entryOid: null, slOid: 333 });

  await service._handleExitTrigger(hedge, 71500);

  assert.equal(hedge.status, 'closing');
  assert.equal(hedge.slOid, null);
  assert.deepEqual(log.orders, []);
});

test('salida por WebSocket: si el cierre a mercado falla, queda en closing sin lanzar', async () => {
  const { hl } = recordingHl({
    getPosition: async () => OPEN_SHORT,
    getAllMids: async () => ({ BTC: '71500' }),
    placeOrder: async () => { throw new Error('rejected'); },
  });
  const { service } = createService({ hlOverrides: hl });
  const hedge = buildHedge({ status: 'open_protected', entryOid: null, slOid: 333 });

  await service._handleExitTrigger(hedge, 71500);

  assert.equal(hedge.status, 'closing');
  assert.equal(hedge.error, null);
});

test('salida por WebSocket: si el ciclo ya cambio cuando le toca el mutex, no hace nada', async () => {
  const { log, hl } = recordingHl({ getPosition: async () => OPEN_SHORT });
  const { service } = createService({ hlOverrides: hl });
  const hedge = buildHedge({ status: 'closing', entryOid: null, slOid: 333 });

  await service._handleExitTrigger(hedge, 71500);

  assert.equal(hedge.status, 'closing');
  assert.equal(hedge.slOid, 333);
  assert.deepEqual(log.cancels, []);
  assert.deepEqual(log.orders, []);
});

test('onPriceUpdate: un fallo del rescate deja la cobertura en error', async () => {
  const { service, events } = createService();
  service._reconcileTriggeredEntry = async () => { throw new Error('boom'); };
  const hedge = buildHedge();
  service.hedges.set(hedge.id, hedge);

  service.onPriceUpdate('BTC', 69000);
  await settle();

  assert.equal(hedge.status, 'error');
  assert.equal(hedge.error, 'boom');
  assert.deepEqual(events.errors, ['boom']);
});

test('onPriceUpdate: varios ticks seguidos con la entrada cruzada mandan una sola IOC', async () => {
  let openOrdersReads = 0;
  const { log, hl } = recordingHl({
    getOpenOrders: async () => { openOrdersReads += 1; return openOrdersReads === 1 ? [{ oid: 111 }] : []; },
    getPosition: async () => null,
    cancelOrder: async (_i, oid) => { log.cancels.push(Number(oid)); await new Promise((resolve) => setTimeout(resolve, 5)); },
  });
  const { service } = createService({ hlOverrides: hl });
  service._ensureEntryConfig = async () => {};
  service._recoverEntryFromExchange = async () => false;
  const hedge = buildHedge();
  service.hedges.set(hedge.id, hedge);

  service.onPriceUpdate('BTC', 69900);
  service.onPriceUpdate('BTC', 69850);
  service.onPriceUpdate('BTC', 69800);
  await new Promise((resolve) => setTimeout(resolve, 50));
  await settle();

  assert.deepEqual(log.cancels, [111]);
  assert.equal(log.orders.length, 1);
  assert.equal(hedge.entryOid, 222);
});

// updateOpenHedgeExit y updateOpenHedgeDynamicAnchor: hoy son gemelos. Se fijan
// los dos con los mismos casos para poder unirlos despues sin cambiar nada.

const updateLevels = {
  updateOpenHedgeExit: (service, id, exitPrice) => service.updateOpenHedgeExit(id, exitPrice),
  updateOpenHedgeDynamicAnchor: (service, id, exitPrice) => service.updateOpenHedgeDynamicAnchor(id, {
    dynamicAnchorPrice: 70200, exitPrice, label: 'nuevo',
  }),
};

for (const [name, update] of Object.entries(updateLevels)) {
  test(`${name}: en un hedge sin posicion abierta solo cambia el nivel, no toca el SL`, async () => {
    const { log, hl } = recordingHl();
    const { service, events } = createService({ hlOverrides: hl });
    let ensured = 0;
    service._ensureStopLoss = async () => { ensured += 1; };
    const hedge = buildHedge({ status: 'entry_pending', slOid: 333, error: 'viejo' });
    service.hedges.set(hedge.id, hedge);

    const result = await update(service, hedge.id, 71500);

    assert.equal(result, hedge);
    assert.equal(hedge.exitPrice, 71500);
    assert.equal(hedge.status, 'entry_pending');
    assert.equal(hedge.slOid, 333);
    assert.equal(hedge.error, null);
    assert.equal(ensured, 0);
    assert.deepEqual(log.cancels, []);
    assert.equal(events.updated, 1);
  });

  test(`${name}: con posicion cancela el SL viejo y pone el nuevo`, async () => {
    const { log, hl } = recordingHl({ getPosition: async () => OPEN_SHORT, getOpenOrders: async () => [] });
    const { service } = createService({ hlOverrides: hl });
    service._ensureEntryConfig = async () => {};
    const statusesSeen = [];
    service.notifier.updated = (h) => statusesSeen.push(h.status);
    const hedge = buildHedge({ status: 'open_protected', entryOid: null, slOid: 333, slPlacedAt: 1, positionSize: 0.00771 });
    service.hedges.set(hedge.id, hedge);
    service.hl.placeSL = async (order) => { log.sls.push(order); return 444; };

    await update(service, hedge.id, 71500);

    assert.deepEqual(log.cancels, [333]);
    assert.equal(log.sls.length, 1);
    assert.equal(log.sls[0].triggerPx, '71500');
    assert.equal(hedge.slOid, 444);
    assert.equal(hedge.status, 'open_protected');
    assert.deepEqual(statusesSeen, ['entry_filled_pending_sl', 'open_protected']);
  });

  test(`4e bug 5: ${name}: si no puede cancelar el SL viejo falla sin poner otro y deja el nivel del SL vivo`, async () => {
    const { log, hl } = recordingHl({ cancelOrder: async () => { throw new Error('rate limited'); } });
    const { service, events } = createService({ hlOverrides: hl });
    service._ensureEntryConfig = async () => {};
    const hedge = buildHedge({ status: 'open_protected', entryOid: null, slOid: 333, slPlacedAt: 1, error: 'viejo' });
    service.hedges.set(hedge.id, hedge);

    await assert.rejects(update(service, hedge.id, 71500), /No se pudo cancelar el stop actual: rate limited/);

    assert.equal(hedge.slOid, 333);
    assert.equal(hedge.slPlacedAt, 1);
    assert.equal(hedge.status, 'open_protected');
    assert.deepEqual(log.sls, []);
    // Memoria (y lo que el monitor guardara) = el SL que sigue en el exchange.
    assert.equal(hedge.exitPrice, 71000);
    assert.equal(hedge.dynamicAnchorPrice, 70000);
    assert.equal(hedge.label, 'BTC Hedge');
    assert.equal(hedge.error, 'viejo');
    assert.equal(events.updated, 0);
  });

  test(`4e bug 5: ${name}: reintentar tras un cancel fallido termina igual que si hubiera ido bien a la primera`, async () => {
    let failCancel = true;
    const { log, hl } = recordingHl({ getPosition: async () => OPEN_SHORT, getOpenOrders: async () => [] });
    const recordCancel = hl.cancelOrder;
    hl.cancelOrder = async (assetIndex, oid) => {
      if (failCancel) throw new Error('rate limited');
      return recordCancel(assetIndex, oid);
    };
    const { service } = createService({ hlOverrides: hl });
    service._ensureEntryConfig = async () => {};
    const hedge = buildHedge({ status: 'open_protected', entryOid: null, slOid: 333, slPlacedAt: 1, positionSize: 0.00771 });
    service.hedges.set(hedge.id, hedge);
    service.hl.placeSL = async (order) => { log.sls.push(order); return 444; };

    await assert.rejects(update(service, hedge.id, 71500));
    failCancel = false;
    await update(service, hedge.id, 71500);

    assert.deepEqual(log.cancels, [333]);
    assert.equal(log.sls.length, 1);
    assert.equal(log.sls[0].triggerPx, '71500');
    assert.equal(hedge.exitPrice, 71500);
    assert.equal(hedge.slOid, 444);
    assert.equal(hedge.status, 'open_protected');
  });

  test(`${name}: un nivel invalido se rechaza antes de tocar nada`, async () => {
    const { log, hl } = recordingHl();
    const { service } = createService({ hlOverrides: hl });
    const hedge = buildHedge({ status: 'open_protected', entryOid: null, slOid: 333 });
    service.hedges.set(hedge.id, hedge);

    await assert.rejects(update(service, hedge.id, 69000), /exitPrice debe ser mayor/);

    assert.equal(hedge.exitPrice, 71000);
    assert.deepEqual(log.cancels, []);
  });
}

test('4e bug 5: si cancelar el SL falla, el motor dinamico ve la diferencia y vuelve a reanclar', async () => {
  const { ProtectedPoolDynamicService } = require('../src/services/protected-pool-dynamic.service');
  const engine = new ProtectedPoolDynamicService();
  let failCancel = true;
  const { log, hl } = recordingHl({ getPosition: async () => OPEN_SHORT, getOpenOrders: async () => [] });
  const recordCancel = hl.cancelOrder;
  hl.cancelOrder = async (assetIndex, oid) => {
    if (failCancel) throw new Error('rate limited');
    return recordCancel(assetIndex, oid);
  };
  const { service } = createService({ hlOverrides: hl });
  service._ensureEntryConfig = async () => {};
  const hedge = buildHedge({ status: 'open_protected', entryOid: null, slOid: 333, slPlacedAt: 1, positionSize: 0.00771 });
  service.hedges.set(hedge.id, hedge);
  service.hl.placeSL = async (order) => { log.sls.push(order); return 444; };

  await assert.rejects(engine._reanchorOpenHedge(service, hedge, 70200, 71500, 'nuevo'));
  failCancel = false;
  const retried = await engine._reanchorOpenHedge(service, hedge, 70200, 71500, 'nuevo');

  assert.equal(retried, true, 'no lo da por hecho tras el fallo');
  assert.equal(hedge.dynamicAnchorPrice, 70200);
  assert.equal(hedge.exitPrice, 71500);
  assert.equal(hedge.slOid, 444);
  assert.equal(log.sls[0].triggerPx, '71500');
  assert.equal(await engine._reanchorOpenHedge(service, hedge, 70200, 71500, 'nuevo'), false, 'ya alineado: no repite');
});

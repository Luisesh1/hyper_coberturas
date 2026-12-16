/**
 * Ejecuciones de coberturas en tiempo real: un Hyperliquid falso (WebSocket con
 * los mensajes documentados + órdenes y posición en memoria) contra el cliente WS,
 * el enrutado y HedgeService reales. No sale ninguna conexión de esta máquina.
 */
process.env.WS_RECONNECT_DELAY_MS = '50';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const WebSocket = require('ws');

const config = require('../src/config');
const hedgeRegistry = require('../src/services/hedge.registry');
const botRegistry = require('../src/services/bot.registry');
const hlRegistry = require('../src/services/hyperliquid.registry');
const hlWsClient = require('../src/websocket/hyperliquidWs');
const { createWsServer } = require('../src/websocket/wsServer');
const HedgeService = require('../src/services/hedge.service');

const CLOSED_URL = 'ws://127.0.0.1:1'; // fuera de cada test: nunca la de verdad, ni por descuido
config.hyperliquid.wsUrl = CLOSED_URL;

const ADDRESS = '0xAbCd000000000000000000000000000000000001';
const OTHER_ADDRESS = '0xAbCd000000000000000000000000000000000002';
const ENTRY_OID = 111;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(condition, what, timeoutMs = 4_000) {
  const limit = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > limit) assert.fail(`no ocurrió: ${what}`);
    await sleep(5);
  }
}

/** Órdenes, posición y trades de una cuenta. `stale` simula un HTTP que va por detrás. */
class FakeExchange {
  constructor() {
    this.szi = 0;
    this.orders = new Map([[ENTRY_OID, { oid: ENTRY_OID, coin: 'BTC', side: 'A', sz: '1', reduceOnly: false }]]);
    this.fills = [];
    this.sent = [];
    this.nextOid = 200;
    this.mid = 69_900;
    this.stale = {};
    this.positionReads = 0;
  }

  fill(oid, sz = null) {
    const order = this.orders.get(oid);
    const size = sz ?? Number(order.sz);
    const remaining = Number(order.sz) - size;
    if (remaining > 0) order.sz = String(remaining); else this.orders.delete(oid);
    this.szi += order.side === 'B' ? size : -size;
    const fill = {
      coin: 'BTC', px: order.side === 'B' ? '71000' : '70000', sz: String(size), side: order.side, time: Date.now(),
      startPosition: '0', dir: '', closedPnl: '0', hash: '0x0', oid, crossed: true, fee: '0.1',
      tid: this.fills.length + 1, feeToken: 'USDC',
    };
    this.fills.unshift(fill);
    return fill;
  }

  _place(kind, order) {
    const oid = this.nextOid++;
    this.sent.push({ kind, oid, size: Number(order.size) });
    if (kind !== 'ioc') {
      this.orders.set(oid, { oid, coin: 'BTC', side: order.isBuy ? 'B' : 'A', sz: String(order.size), reduceOnly: kind === 'sl' });
    }
    return oid;
  }

  count(kind) { return this.sent.filter((item) => item.kind === kind).length; }

  client() {
    return {
      address: ADDRESS,
      getOpenOrders: async () => { await sleep(1); return this.stale.orders ?? [...this.orders.values()].map((order) => ({ ...order })); },
      getPosition: async () => {
        this.positionReads += 1;
        const hook = this.onPositionRead;
        this.onPositionRead = null;
        hook?.();
        await sleep(1);
        if (this.stale.positionError) throw new Error('HTTP caído');
        const szi = this.stale.szi ?? this.szi;
        return szi === 0 ? null : { coin: 'BTC', szi: String(szi), entryPx: '70000', unrealizedPnl: '0' };
      },
      getUserFills: async () => [...this.fills],
      getAllMids: async () => ({ BTC: String(this.mid) }),
      getAssetMeta: async () => ({ index: 0, szDecimals: 2 }),
      updateLeverage: async () => ({}),
      cancelOrder: async (_asset, oid) => {
        if (!this.orders.delete(Number(oid))) throw new Error('Order was never placed, already canceled, or filled');
      },
      placeTriggerEntry: async (order) => this._place('entry', order),
      placeSL: async (order) => this._place('sl', order),
      placeOrder: async (order) => ({ oid: this._place('ioc', order) }),
    };
  }
}

/** WebSocket con las formas de mensaje de la documentación pública. */
class FakeHyperliquidWs {
  constructor() { this.received = []; this.snapshot = []; }

  async start() {
    this.server = new WebSocket.Server({ host: '127.0.0.1', port: 0 });
    this.server.on('connection', (socket) => socket.on('message', (raw) => {
      const { method, subscription } = JSON.parse(raw);
      if (method !== 'subscribe') return;
      this.received.push(subscription);
      socket.send(JSON.stringify({ channel: 'subscriptionResponse', data: { method, subscription } }));
      if (subscription.type === 'userFills') {
        socket.send(JSON.stringify({ channel: 'userFills', data: { isSnapshot: true, user: subscription.user.toLowerCase(), fills: this.snapshot } }));
      }
    }));
    await new Promise((resolve) => this.server.once('listening', resolve));
    return `ws://127.0.0.1:${this.server.address().port}`;
  }

  sendRaw(text) { this.server.clients.forEach((socket) => socket.send(text)); }

  /** Cada trade llega por los dos canales: `user` (sin dirección) y `userFills`. */
  sendFills(fills, user = ADDRESS) {
    this.sendRaw(JSON.stringify({ channel: 'user', data: { fills } }));
    this.sendRaw(JSON.stringify({ channel: 'userFills', data: { user: user.toLowerCase(), fills } }));
  }

  dropConnections() { this.server.clients.forEach((socket) => socket.terminate()); }
  subscriptionsOf(type) { return this.received.filter((item) => item.type === type).length; }
}

function buildHedge(overrides = {}) {
  return {
    id: 1, userId: 1, accountId: 10, asset: 'BTC', direction: 'short', entryPrice: 70_000, exitPrice: 71_000,
    dynamicAnchorPrice: 70_000, size: 1, leverage: 5, label: 'BTC', marginMode: 'isolated', status: 'entry_pending',
    openedAt: null, openPrice: null, entryOid: ENTRY_OID, slOid: null, assetIndex: 0, szDecimals: 2, positionSize: null,
    error: null, cycles: [], cycleCount: 0, entryFeePaid: 0, fundingAccum: 0, entryPlacedAt: Date.now() - 20_000,
    partialCoverageInfo: null, ...overrides,
  };
}

function createHedgeService(exchange, hedges = [buildHedge()], { accountId = 10, address = ADDRESS } = {}) {
  const repo = { create: async () => 2, save: async () => {}, saveHedgeWithCycle: async () => {}, loadAllByUser: async () => [] };
  const telegram = new Proxy({}, { get: () => () => {} });
  const service = new HedgeService(1, { id: accountId, address }, exchange.client(), telegram, { repo });
  service.on('error', () => {});
  hedges.forEach((hedge) => service.hedges.set(hedge.id, hedge));
  return service;
}

async function withRealtime(fn, { snapshot = [], szi = 0 } = {}) {
  const originals = [
    [hedgeRegistry, 'onCreate'], [hedgeRegistry, 'get'], [hedgeRegistry, 'getAll'], [botRegistry, 'onCreate'], [hlRegistry, 'get'],
  ].map(([target, key]) => [target, key, target[key]]);
  const services = new Map();
  let onCreate;
  hedgeRegistry.onCreate = (callback) => { onCreate = callback; };
  hedgeRegistry.get = (_userId, accountId) => services.get(accountId) || null;
  hedgeRegistry.getAll = () => [...services.values()];
  botRegistry.onCreate = () => {};
  hlRegistry.get = (_userId, accountId) => ({ address: services.get(accountId).account.address });

  const hl = new FakeHyperliquidWs();
  hl.snapshot = snapshot;
  config.hyperliquid.wsUrl = await hl.start();
  const server = http.createServer();
  const wss = createWsServer(server);
  const register = async (service) => { services.set(service.accountId, service); await onCreate(service); };
  const exchange = new FakeExchange();
  exchange.szi = szi;
  const service = createHedgeService(exchange);
  try {
    await register(service);
    hlWsClient.connect();
    await until(() => hl.subscriptionsOf('allMids') === 1, 'conexión');
    await fn({ hl, exchange, service, register, hedge: service.hedges.get(1) });
  } finally {
    hlWsClient.ws?.removeAllListeners('close'); // que el cierre no programe otra conexión
    hlWsClient.disconnect();
    hlWsClient.isConnected = false;
    hlWsClient._reconnectAttempts = 0;
    hlWsClient.subscriptions = [];
    hlWsClient.subscribers.clear();
    hl.server.clients.forEach((socket) => socket.terminate());
    hl.server.close();
    wss.close();
    config.hyperliquid.wsUrl = CLOSED_URL;
    originals.forEach(([target, key, value]) => { target[key] = value; });
  }
}

function protectedHedge(exchange) {
  exchange.orders.clear();
  exchange.szi = -1;
  exchange.orders.set(150, { oid: 150, coin: 'BTC', side: 'B', sz: '1', reduceOnly: true });
  return buildHedge({ status: 'open_protected', entryOid: null, slOid: 150, openPrice: 70_000, openedAt: Date.now(), positionSize: 1 });
}

test('la ejecución de la entrada coloca el SL sin esperar al monitor', async () => {
  await withRealtime(async ({ hl, exchange, hedge }) => {
    hl.sendFills([exchange.fill(ENTRY_OID)]);
    await until(() => hedge.status === 'open_protected', 'SL colocado');
    assert.equal(exchange.count('sl'), 1);
    assert.equal(exchange.sent.length, 1);
  });
});

test('la ejecución del SL cierra un ciclo y coloca una sola entrada', async () => {
  await withRealtime(async ({ hl, exchange, service }) => {
    const hedge = protectedHedge(exchange);
    service.hedges.set(1, hedge);
    const fill = exchange.fill(150);
    hl.sendFills([fill]);
    hl.sendFills([fill]);
    await until(() => exchange.count('entry') === 1 && hedge.status === 'entry_pending', 'nueva entrada');
    hl.sendFills([fill]);
    await sleep(50);
    await service._monitorPositions();
    assert.equal(hedge.cycles.length, 1);
    assert.equal(exchange.sent.length, 1);
  });
});

test('la foto inicial y la de una reconexión no disparan nada, y el tiempo real sigue después', async () => {
  const old = { oid: ENTRY_OID, px: '70000', sz: '1', time: 1, fee: '0', tid: 1 };
  await withRealtime(async ({ hl, exchange, hedge }) => {
    await sleep(50);
    hl.dropConnections();
    await until(() => hl.subscriptionsOf('userFills') === 2, 'resuscripción');
    await sleep(50);
    assert.equal(exchange.sent.length, 0);
    assert.equal(hedge.status, 'entry_pending');

    exchange.szi = 0;
    const fill = exchange.fill(ENTRY_OID);
    hl.sendFills([fill]);
    await until(() => hedge.status === 'open_protected', 'SL colocado');
    hl.snapshot = [fill];
    hl.dropConnections();
    await until(() => hl.subscriptionsOf('userFills') === 3, 'segunda resuscripción');
    hl.sendFills([fill]); // reenviado sin marcar
    await sleep(50);
    assert.equal(exchange.count('sl'), 1);
    assert.equal(hedge.status, 'open_protected');
  }, { snapshot: [old], szi: -1 }); // aunque la posición "confirmara" el trade de la foto
});

test('el trade solo llega a la cobertura de su dirección', async () => {
  await withRealtime(async ({ hl, exchange, hedge, register }) => {
    const otherExchange = new FakeExchange();
    const other = createHedgeService(otherExchange, [buildHedge()], { accountId: 20, address: OTHER_ADDRESS });
    await register(other);
    otherExchange.szi = -1;
    hl.sendFills([exchange.fill(ENTRY_OID)]);
    await until(() => hedge.status === 'open_protected', 'SL colocado');
    await sleep(30);
    assert.equal(otherExchange.sent.length, 0);
    assert.equal(other.hedges.get(1).status, 'entry_pending');
  });
});

test('mensajes inesperados y errores al tratarlos no rompen el socket, la cobertura ni a otros suscriptores', async () => {
  await withRealtime(async ({ hl, exchange, service, hedge }) => {
    const seen = [];
    hlWsClient.addSubscriber((message) => seen.push(message.channel));
    for (const data of [null, {}, { fills: {} }, { user: 5, fills: [null, {}] }, { user: ADDRESS, fills: [null, 7, {}] }]) {
      hl.sendRaw(JSON.stringify({ channel: 'userFills', data }));
    }
    const onFill = service.onFill;
    service.onFill = () => { throw new Error('fallo'); };
    hl.sendFills([{ oid: ENTRY_OID }]);
    await until(() => seen.length >= 7, 'reparto a los demás suscriptores');
    service.onFill = onFill;

    const fill = exchange.fill(ENTRY_OID);
    service._onEntryFill = async () => { throw new Error('fallo interno'); };
    hl.sendFills([fill]);
    await sleep(50);
    assert.equal(hedge.status, 'entry_pending'); // no pasa a `error`: el monitor la recoge
    delete service._onEntryFill;
    hedge._fillHandledAt = null;
    await service._monitorPositions();
    assert.equal(hedge.status, 'open_protected');
    assert.equal(exchange.count('sl'), 1);
  });
});

test('una entrada en varios trades de un mensaje coloca un solo SL por el total y sin IOC', async () => {
  await withRealtime(async ({ hl, exchange, hedge }) => {
    const fills = [exchange.fill(ENTRY_OID, 0.25), exchange.fill(ENTRY_OID, 0.5), exchange.fill(ENTRY_OID, 0.25)];
    hl.sendFills([fills[2], fills[0], fills[1]]);
    await until(() => hedge.status === 'open_protected', 'SL colocado');
    await sleep(50);
    assert.deepEqual(exchange.sent.map(({ kind, size }) => [kind, size]), [['sl', 1]]);
  });
});

test('una entrada a medias no completa con IOC ni cancela: espera al resto', async () => {
  await withRealtime(async ({ hl, exchange, hedge }) => {
    hl.sendFills([exchange.fill(ENTRY_OID, 0.4)]);
    await sleep(100);
    assert.equal(exchange.sent.length, 0);
    assert.equal(hedge.entryOid, ENTRY_OID);
    assert.equal(exchange.orders.has(ENTRY_OID), true);
    hl.sendFills([exchange.fill(ENTRY_OID, 0.6)]);
    await until(() => hedge.status === 'open_protected', 'SL colocado');
    assert.deepEqual(exchange.sent.map(({ kind, size }) => [kind, size]), [['sl', 1]]);
  });
});

test('si el HTTP aún no muestra la posición, no actúa con datos viejos y reintenta', async () => {
  await withRealtime(async ({ hl, exchange, hedge }) => {
    exchange.stale.szi = 0;
    hl.sendFills([exchange.fill(ENTRY_OID)]);
    await sleep(100);
    assert.equal(hedge.status, 'entry_pending');
    assert.equal(exchange.sent.length, 0);
    exchange.stale = {};
    await until(() => hedge.status === 'open_protected', 'SL tras el reintento');
    assert.deepEqual(exchange.sent.map(({ kind }) => kind), ['sl']);
  });
});

test('si no se puede confirmar, los reintentos son pocos y lo resuelve el monitor', async () => {
  await withRealtime(async ({ hl, exchange, service, hedge }) => {
    exchange.stale.positionError = true;
    const fill = exchange.fill(ENTRY_OID);
    hl.sendFills(Array(50).fill(fill));
    await sleep(2_600);
    assert.ok(exchange.positionReads <= 5, `${exchange.positionReads} lecturas`);
    assert.equal(hedge.status, 'entry_pending');
    exchange.stale = {};
    await service._monitorPositions();
    assert.equal(hedge.status, 'open_protected');
    assert.equal(exchange.count('sl'), 1);
  });
});

test('un SL a medias o una posición sin actualizar no cierran el ciclo', async () => {
  await withRealtime(async ({ hl, exchange, service }) => {
    const hedge = protectedHedge(exchange);
    service.hedges.set(1, hedge);
    hl.sendFills([exchange.fill(150, 0.4)]);
    await sleep(100);
    assert.equal(hedge.status, 'open_protected');
    assert.equal(hedge.cycles.length, 0);
    exchange.stale.szi = -0.6;
    hl.sendFills([exchange.fill(150, 0.6)]);
    await sleep(100);
    assert.equal(exchange.sent.length, 0);
    exchange.stale = {};
    await until(() => hedge.cycles.length === 1 && hedge.status === 'entry_pending', 'ciclo cerrado');
    assert.deepEqual(exchange.sent.map(({ kind }) => kind), ['entry']);
  });
});

test('una posición del lado contrario no confirma la entrada', async () => {
  await withRealtime(async ({ hl, exchange, hedge }) => {
    const fill = exchange.fill(ENTRY_OID);
    exchange.szi = 1;
    hl.sendFills([fill]);
    await sleep(100);
    assert.equal(hedge.status, 'entry_pending');
    assert.equal(exchange.sent.length, 0);
  });
});

/** El segundo llega cuando el primero ya tiene el mutex y está leyendo la posición. */
async function raceMonitorAndFill({ exchange, service, fill, first }) {
  const steps = { monitor: () => service._monitorPositions(), fill: () => service.onFill(fill) };
  let second;
  const reached = new Promise((resolve) => {
    exchange.onPositionRead = () => { second = steps[first === 'monitor' ? 'fill' : 'monitor'](); resolve(); };
  });
  const running = steps[first]();
  await reached;
  await Promise.all([running, second]);
}

for (const first of ['monitor', 'fill']) {
  test(`entrada: monitor y WebSocket a la vez (primero ${first}) colocan un solo SL`, async () => {
    await withRealtime(async ({ exchange, service, hedge }) => {
      const fill = exchange.fill(ENTRY_OID);
      const opened = [];
      service.on('opened', () => opened.push(1));
      await raceMonitorAndFill({ exchange, service, fill, first });
      await until(() => hedge.status === 'open_protected', 'SL colocado');
      await sleep(80);
      assert.equal(exchange.sent.length, 1);
      assert.equal(exchange.count('sl'), 1);
      assert.equal(opened.length, 1);
      assert.equal(hedge.status, 'open_protected');
    });
  });

  test(`salida: monitor y WebSocket a la vez (primero ${first}) cierran un ciclo y re-entran una vez`, async () => {
    await withRealtime(async ({ exchange, service }) => {
      const hedge = protectedHedge(exchange);
      service.hedges.set(1, hedge);
      const fill = exchange.fill(150);
      await raceMonitorAndFill({ exchange, service, fill, first });
      await until(() => hedge.status === 'entry_pending', 'nueva entrada');
      await sleep(80);
      assert.equal(hedge.cycles.length, 1);
      assert.deepEqual(exchange.sent.map(({ kind }) => kind), ['entry']);
    });
  });
}

/** El monitor lee las órdenes, y antes de que actúe llega y se trata el trade. */
async function monitorWithOldOrders({ exchange, service, fill, settled }) {
  let release;
  const oldOrders = [...exchange.orders.values()].map((order) => ({ ...order }));
  const { getOpenOrders } = service.hl;
  service.hl.getOpenOrders = () => new Promise((resolve) => { release = () => resolve(oldOrders); });
  const tick = service._monitorPositions();
  service.hl.getOpenOrders = getOpenOrders;
  service.onFill(fill());
  await until(settled, 'trade tratado');
  return { tick, release };
}

test('el monitor no repone el SL por mirar órdenes leídas antes de la ejecución', async () => {
  await withRealtime(async ({ exchange, service, hedge }) => {
    const { tick, release } = await monitorWithOldOrders({
      exchange, service, fill: () => exchange.fill(ENTRY_OID), settled: () => hedge.status === 'open_protected',
    });
    exchange.stale.orders = []; // y la segunda lectura tampoco lo muestra todavía
    release();
    await tick;
    assert.equal(exchange.count('sl'), 1);
    assert.equal(hedge.slOid, 200);
    // Un ciclo del monitor justo después, con el HTTP aún por detrás, tampoco.
    await service._monitorPositions();
    assert.equal(exchange.count('sl'), 1);
  });
});

test('el monitor no repite la re-entrada por mirar órdenes leídas antes del cierre', async () => {
  await withRealtime(async ({ exchange, service }) => {
    const hedge = protectedHedge(exchange);
    service.hedges.set(1, hedge);
    const { tick, release } = await monitorWithOldOrders({
      exchange, service, fill: () => exchange.fill(150), settled: () => hedge.status === 'entry_pending',
    });
    release();
    await tick;
    exchange.stale.orders = [];
    await service._monitorPositions();
    assert.equal(exchange.count('entry'), 1);
    assert.equal(hedge.entryOid, 200);
  });
});

test('el monitor vuelve a vigilar la cobertura pasado el margen', async () => {
  await withRealtime(async ({ exchange, service, hedge }) => {
    service.onFill(exchange.fill(ENTRY_OID));
    await until(() => hedge.status === 'open_protected', 'SL colocado');
    exchange.orders.clear(); // alguien borró el SL
    await service._monitorPositions();
    assert.equal(exchange.count('sl'), 1);
    hedge._fillHandledAt -= 60_000;
    await service._monitorPositions();
    assert.equal(exchange.count('sl'), 2);
  });
});

test('un reajuste de la entrada que esperaba a la ejecución no devuelve la cobertura a pendiente', async () => {
  await withRealtime(async ({ exchange, service, hedge }) => {
    const fill = exchange.fill(ENTRY_OID);
    service.onFill(fill);
    await sleep(0);
    const retarget = service.retargetPendingHedge(1, { entryPrice: 69_500, exitPrice: 70_500 });
    await assert.rejects(retarget, /ya esta abierta/);
    assert.equal(hedge.status, 'open_protected');
    assert.equal(hedge.entryPrice, 70_000);
    assert.equal(hedge.slOid, 200);
    assert.deepEqual(exchange.sent.map(({ kind }) => kind), ['sl']);
  });
});

test('un servicio ya detenido no actúa con un trade que estaba confirmando', async () => {
  await withRealtime(async ({ exchange, service, hedge }) => {
    exchange.stale.szi = 0;
    service.onFill(exchange.fill(ENTRY_OID));
    await sleep(50);
    service.stopMonitor();
    exchange.stale = {};
    await sleep(700);
    assert.equal(exchange.sent.length, 0);
    assert.equal(hedge.status, 'entry_pending');
  });
});

test('solo ocupan sitio las cuentas con coberturas, y nunca más de 10 direcciones', async () => {
  await withRealtime(async ({ hl, exchange, register }) => {
    const addressOf = (n) => `0x${String(n).padStart(40, '0')}`;
    const idle = createHedgeService(exchange, [], { accountId: 99, address: addressOf(99) });
    await register(idle);
    const cancelled = createHedgeService(exchange, [buildHedge({ status: 'cancelled' })], { accountId: 98, address: addressOf(98) });
    await register(cancelled);
    const users = () => new Set(hlWsClient.subscriptions.filter(({ user }) => user).map(({ user }) => user.toLowerCase()));
    assert.deepEqual([...users()], [ADDRESS.toLowerCase()]);

    idle.hedges.set(1, buildHedge()); // su primera cobertura
    idle.notifier.created(idle.hedges.get(1));
    assert.equal(users().has(addressOf(99)), true);
    for (let n = 30; n < 42; n += 1) {
      await register(createHedgeService(exchange, [buildHedge()], { accountId: n, address: addressOf(n) }));
    }
    assert.equal(users().size, 10);
    await until(() => hl.subscriptionsOf('userFills') === 10, '10 suscripciones');
    await sleep(30);
    assert.equal(hl.subscriptionsOf('userFills'), 10);
  });
});

test('un fallo al suscribir no impide crear la cobertura', async () => {
  await withRealtime(async ({ exchange, register }) => {
    const idle = createHedgeService(exchange, [], { accountId: 99, address: OTHER_ADDRESS });
    await register(idle);
    const { subscribe } = hlWsClient;
    hlWsClient.subscribe = () => { throw new Error('fallo'); };
    try {
      const hedge = await idle.createHedge({ asset: 'BTC', entryPrice: 70_000, exitPrice: 71_000, size: 1, leverage: 5 });
      assert.equal(hedge.status, 'entry_pending');
      assert.equal(exchange.count('entry'), 1);
    } finally {
      hlWsClient.subscribe = subscribe;
    }
  });
});
